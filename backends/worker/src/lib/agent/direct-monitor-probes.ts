import { parseProbeResultDetails } from '../../../../../shared/probe-results';
import type { Context } from 'hono';
import { DIRECT_MONITOR_PROBE_CAPABILITY, directMonitorProbeStatus, directProbeConfigVersion, monitorTargetsVersion, parseDirectMonitorProbeSamples, type DirectMonitorProbeTarget, type MonitorProbeResults, type MonitorTargetsConfig } from '../../../../../shared/agent-monitor-probes';
import { DIRECT_LATENCY_CAPABILITY, latencyETagMatches } from '../../../../../shared/agent-latency';
import { isActiveProbeType, requiredProbeCapabilities } from '../../../../../shared/probe-capabilities';
import { parseOptions, type Agent, type Env, type Monitor } from '../../types';
import { getDB } from '../db/factory';
import type { DBAdapter } from '../db/adapter';
import { hostSQL } from './host-monitor';
import { agentLatencyCapabilities, agentLatencyConfig } from './direct-latency';
import { monitorProbeCapabilitySelection, monitorProbeSources, sourceVersion } from './probes';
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
    requiredProbeCapabilities(monitor.type, monitorProbeCapabilitySelection(monitor)).every(capability => capabilities.includes(capability));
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
  const samples = parseDirectMonitorProbeSamples(input);
  if (!samples) throw new MonitorProbeRequestError('probe_results_invalid', 400);
  const ids = [...new Set(samples.map(sample => sample.monitor_id))];
  const prepare = async (reader: DBAdapter, lock = '') => {
    const current = await reader.queryOne<Agent>(hostSQL(reader,
      'SELECT * FROM agents WHERE id=? AND token=?' + lock), [agent.id, agent.token]);
    if (!current) throw new MonitorProbeRequestError('invalid token', 401);
    if (!current.active || parseOptions<{ probe_enabled?: boolean }>(current.options_json).probe_enabled === false) throw new MonitorProbeRequestError('agent_probe_disabled', 403);
    const live = await reader.queryOne<{ probe_capabilities: string | null }>(hostSQL(reader,
      'SELECT probe_capabilities FROM machine_live WHERE agent_id=?' + lock), [agent.id]);
    const capabilities: string[] = JSON.parse(live?.probe_capabilities ?? '[]');
    const monitors = await reader.query<Monitor>(hostSQL(reader,
      `SELECT * FROM monitors WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY id` + lock), ids);
    if (!capabilities.includes(DIRECT_MONITOR_PROBE_CAPABILITY) || monitors.length !== ids.length || monitors.some(monitor => !assigned(monitor, agent.id, capabilities))) throw new MonitorProbeRequestError('monitor_target_forbidden', 403);
    const targets = new Map((await Promise.all(monitors.map(monitor => monitorTarget(monitor, agent.id)))).map(target => [target.monitor_id, target]));
    const writes = samples.map(sample => {
      const target = targets.get(sample.monitor_id)!;
      if (sample.source_version !== target.source_version) throw new MonitorProbeRequestError('monitor_target_stale', 409);
      const status = directMonitorProbeStatus(sample, target, now);
      if (status === null) throw new MonitorProbeRequestError('probe_results_invalid', 400);
      const addons = sample.registration ? { ...sample.addons as object, primary: { registration: parseProbeResultDetails(target.type, sample, 0)!.registration } } : sample.addons;
      return { sql: hostSQL(reader, 'INSERT INTO monitor_probe_samples(monitor_id,node_id,scheduled_at,source_version,observed_at,status,latency_ms,status_code,message,steps_json,days_left,records_json,addons_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(monitor_id,node_id,scheduled_at,source_version) DO NOTHING'),
        params: [sample.monitor_id, agent.id, sample.scheduled_at, sample.source_version, sample.observed_at, status, sample.latency_ms,
          sample.status_code, sample.message, JSON.stringify(sample.steps ?? null), sample.days_left ?? null, JSON.stringify(sample.records ?? null), JSON.stringify(addons ?? {})] };
    });
    return { current, live: live!, monitors, writes };
  };
  let counts: number[];
  if (db.type === 'postgres') {
    counts = await db.transaction(async tx => {
      const { writes } = await prepare(tx, ' FOR UPDATE');
      const counts: number[] = [];
      for (const write of writes) counts.push((await tx.execute(write.sql, write.params)).rowsAffected);
      return counts;
    });
  } else {
    const { current, live, monitors, writes } = await prepare(db);
    const fields = ['active', 'type', 'target', 'method', 'expected_status', 'keyword', 'interval_sec', 'timeout_ms', 'warn_days', 'check_ssl', 'check_domain', 'check_dns', 'options_json'];
    const mismatch = fields.map(field => `m.${field} IS NOT json_extract(snapshot.value, '$.${field}')`).join(' OR ');
    // A separate NOT NULL guard must run even when every sample is a duplicate.
    // 独立的 NOT NULL 守卫保证重复样本也不能绕过快照校验。
    const guard = {
      sql: `INSERT INTO monitor_probe_samples(monitor_id,node_id,scheduled_at,source_version,observed_at,status,latency_ms)
        SELECT NULL,?1,0,'',0,0,0 WHERE NOT EXISTS (
          SELECT 1 FROM agents a JOIN machine_live l ON l.agent_id=a.id
          WHERE a.id=?1 AND a.token=?2 AND a.active=?3 AND a.options_json IS ?4 AND l.probe_capabilities IS ?5
        ) OR EXISTS (
          SELECT 1 FROM json_each(?6) snapshot LEFT JOIN monitors m ON m.id=json_extract(snapshot.value,'$.id')
          WHERE m.id IS NULL OR ${mismatch}
        )`,
      params: [agent.id, current.token, current.active, current.options_json, live.probe_capabilities, JSON.stringify(monitors)],
    };
    try {
      counts = (await db.commit([guard, ...writes])).slice(1);
    } catch (error) {
      if (!String(error).includes('NOT NULL constraint failed: monitor_probe_samples.monitor_id')) throw error;
      await prepare(db);
      throw new MonitorProbeRequestError('monitor_target_stale', 409);
    }
  }
  const accepted = counts.reduce((sum, count) => sum + count, 0);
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
