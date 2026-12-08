import type { Context } from 'hono';
import { DIRECT_MONITOR_PROBE_CAPABILITY, directMonitorProbeStatus, directProbeConfigVersion, monitorTargetsVersion, parseDirectMonitorProbeSamples, type DirectMonitorProbeTarget, type MonitorProbeResults, type MonitorTargetsConfig } from '../../../../../shared/agent-monitor-probes';
import { DIRECT_LATENCY_CAPABILITY, latencyETagMatches } from '../../../../../shared/agent-latency';
import { isActiveProbeType, requiredProbeCapabilities } from '../../../../../shared/probe-capabilities';
import { parseOptions, type Agent, type Env, type Monitor } from '../../types';
import { getDB } from '../db/factory';
import { hostSQL } from './host-monitor';
import { agentLatencyCapabilities, agentLatencyConfig } from './direct-latency';
import { monitorProbeSources, sourceVersion } from './probes';
import { findAgentByToken } from './registry';

export class MonitorProbeRequestError extends Error {
  constructor(message: string, readonly status: 400 | 401 | 403 | 409) { super(message); }
  rpc() { return { code: this.status === 400 ? -32602 : this.status === 401 ? -32001 : this.status === 409 ? -32009 : -32003, message: this.message, data: { status: this.status } }; }
}

export async function usesDirectMonitorProbes(env: Env, agentId: string): Promise<boolean> {
  return (await agentLatencyCapabilities(env, agentId)).includes(DIRECT_MONITOR_PROBE_CAPABILITY);
}

function assigned(monitor: Monitor, agentId: string, capabilities: string[]): boolean {
  return !!monitor.active && isActiveProbeType(monitor.type) && monitorProbeSources(monitor).some(source => source.type === 'agent' && source.agent_id === agentId) &&
    requiredProbeCapabilities(monitor.type, { ssl: !!monitor.check_ssl, domain: !!monitor.check_domain, dns: !!monitor.check_dns }).every(capability => capabilities.includes(capability));
}

async function monitorTarget(monitor: Monitor, agentId: string): Promise<DirectMonitorProbeTarget> {
  const { check_source, check_sources, check_consensus, ...options } = parseOptions<Record<string, unknown>>(monitor.options_json);
  return { monitor_id: monitor.id, source_version: await sourceVersion(monitor, { type: 'agent', agent_id: agentId }),
    type: monitor.type as DirectMonitorProbeTarget['type'], target: monitor.target, method: monitor.method, options,
    expected_status: monitor.expected_status, keyword: monitor.keyword, interval_sec: monitor.interval_sec, timeout_ms: monitor.timeout_ms,
    check_ssl: Number(monitor.check_ssl), check_domain: Number(monitor.check_domain), check_dns: Number(monitor.check_dns), warn_days: monitor.warn_days };
}

export async function agentMonitorConfig(env: Env, agent: Agent, capabilities: string[]): Promise<MonitorTargetsConfig> {
  const targets: DirectMonitorProbeTarget[] = [];
  if (agent.active && parseOptions<{ probe_enabled?: boolean }>(agent.options_json).probe_enabled !== false) {
    const monitors = await getDB(env).query<Monitor>('SELECT * FROM monitors WHERE active=1 ORDER BY id');
    for (const monitor of monitors) if (assigned(monitor, agent.id, capabilities)) targets.push(await monitorTarget(monitor, agent.id));
  }
  return { monitor_targets_version: await monitorTargetsVersion(targets), monitor_targets: targets };
}

export async function handleAgentDirectConfig(c: Context<{ Bindings: Env }>): Promise<Response> {
  const agent = await findAgentByToken(c.env, c.req.param('token') ?? '');
  if (!agent) return c.json({ error: 'invalid token' }, 401);
  const capabilities = await agentLatencyCapabilities(c.env, agent.id);
  const monitor = capabilities.includes(DIRECT_MONITOR_PROBE_CAPABILITY) ? await agentMonitorConfig(c.env, agent, capabilities) : undefined;
  const latency = !monitor || capabilities.includes(DIRECT_LATENCY_CAPABILITY) ? await agentLatencyConfig(c.env, agent, capabilities) : undefined;
  const version = monitor ? directProbeConfigVersion(latency?.latency_targets_version, monitor.monitor_targets_version) : latency!.latency_targets_version;
  c.header('Cache-Control', 'private, no-cache');
  c.header('ETag', `"${version}"`);
  if (latencyETagMatches(c.req.header('If-None-Match'), version)) return c.body(null, 304);
  return c.json({ ...latency, ...monitor });
}

export async function submitDirectMonitorProbeResults(env: Env, agent: Agent, input: unknown, now = Math.floor(Date.now() / 1000)): Promise<MonitorProbeResults> {
  const db = getDB(env);
  const current = await db.queryOne<Agent & { probe_capabilities: string | null }>(hostSQL(db,
    'SELECT a.*,m.probe_capabilities FROM agents a LEFT JOIN machine_live m ON m.agent_id=a.id WHERE a.id=? AND a.token=?'), [agent.id, agent.token]);
  if (!current) throw new MonitorProbeRequestError('invalid token', 401);
  if (!current.active || parseOptions<{ probe_enabled?: boolean }>(current.options_json).probe_enabled === false) throw new MonitorProbeRequestError('agent_probe_disabled', 403);
  const samples = parseDirectMonitorProbeSamples(input);
  if (!samples) throw new MonitorProbeRequestError('probe_results_invalid', 400);
  const capabilities: string[] = JSON.parse(current.probe_capabilities ?? '[]');
  const ids = [...new Set(samples.map(sample => sample.monitor_id))];
  const monitors = await db.query<Monitor>(hostSQL(db, `SELECT * FROM monitors WHERE id IN (${ids.map(() => '?').join(',')})`), ids);
  if (!capabilities.includes(DIRECT_MONITOR_PROBE_CAPABILITY) || monitors.length !== ids.length || monitors.some(monitor => !assigned(monitor, agent.id, capabilities))) throw new MonitorProbeRequestError('monitor_target_forbidden', 403);
  const targets = new Map((await Promise.all(monitors.map(monitor => monitorTarget(monitor, agent.id)))).map(target => [target.monitor_id, target]));
  const writes = samples.map(sample => {
    const target = targets.get(sample.monitor_id)!;
    if (sample.source_version !== target.source_version) throw new MonitorProbeRequestError('monitor_target_stale', 409);
    const status = directMonitorProbeStatus(sample, target, now);
    if (status === null) throw new MonitorProbeRequestError('probe_results_invalid', 400);
    return { sql: hostSQL(db, 'INSERT INTO monitor_probe_samples(monitor_id,node_id,scheduled_at,source_version,observed_at,status,latency_ms) VALUES (?,?,?,?,?,?,?) ON CONFLICT(monitor_id,node_id,scheduled_at) DO NOTHING'),
      params: [sample.monitor_id, agent.id, sample.scheduled_at, sample.source_version, sample.observed_at, status, sample.latency_ms] };
  });
  const accepted = (await db.commit(writes)).reduce((sum, count) => sum + count, 0);
  return { ok: true, accepted, duplicate: samples.length - accepted, rejected: 0 };
}

export async function handleAgentDirectProbeResults(c: Context<{ Bindings: Env }>): Promise<Response> {
  const agent = await findAgentByToken(c.env, c.req.param('token') ?? '');
  if (!agent) return c.json({ error: 'invalid token' }, 401);
  let input: unknown;
  try { input = await c.req.json(); } catch { return c.json({ error: 'probe_results_invalid' }, 400); }
  try { return c.json(await submitDirectMonitorProbeResults(c.env, agent, input)); }
  catch (error) {
    if (error instanceof MonitorProbeRequestError) return c.json({ error: error.message }, error.status);
    throw error;
  }
}
