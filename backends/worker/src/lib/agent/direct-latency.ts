import { latencyAssigned } from '../../../../../shared/latency-scope';
import type { Context } from 'hono';
import { DIRECT_LATENCY_CAPABILITY, latencyETagMatches, latencyTargetVersion, latencyTargetsVersion, parseDirectLatencySamples, type DirectLatencyTarget, type LatencyResults, type LatencyTargetsConfig } from '../../../../../shared/agent-latency';
import type { Agent, Env } from '../../types';
import { parseOptions } from '../../types';
import { getDB } from '../db/factory';
import { hostSQL } from './host-monitor';
import { invalidateLatencyTargetsCache, latencyTarget, loadLatencyTargets } from './latency';
import { findAgentByToken } from './registry';

export class LatencyRequestError extends Error {
  constructor(message: string, readonly status: 400 | 401 | 403 | 409) { super(message); }
  rpc() {
    return { code: this.status === 400 ? -32602 : this.status === 401 ? -32001 : this.status === 409 ? -32009 : -32003, message: this.message, data: { status: this.status } };
  }
}

export async function agentLatencyCapabilities(env: Env, id: string): Promise<string[]> {
  const db = getDB(env);
  const live = await db.queryOne<{ probe_capabilities: string | null }>(hostSQL(db, 'SELECT probe_capabilities FROM machine_live WHERE agent_id=?'), [id]);
  return JSON.parse(live?.probe_capabilities ?? '[]');
}

export async function agentLatencyConfig(env: Env, agent: Agent, capabilities: string[]): Promise<LatencyTargetsConfig> {
  const targets: DirectLatencyTarget[] = [];
  if (agent.active && parseOptions<{ probe_enabled?: boolean }>(agent.options_json).probe_enabled !== false) {
    const configured = await loadLatencyTargets(env);
    const db = getDB(env);
    const membership = configured.some(target => target.group_ids.length)
      ? await db.queryOne<{ group_id: string | null }>(hostSQL(db, 'SELECT group_id FROM agents WHERE id=?'), [agent.id]) : null;
    for (const target of configured) {
      if (!target.enabled || !latencyAssigned(target, agent.id, membership?.group_id ?? null) || !capabilities.includes(`probe_${target.protocol}`)) continue;
      targets.push({ id: target.id, target_version: await latencyTargetVersion(target), protocol: target.protocol, host: target.host, port: target.port,
        target: target.protocol === 'icmp' ? target.host : `${target.host.includes(':') ? `[${target.host}]` : target.host}:${target.port}`,
        interval_seconds: target.interval_seconds, timeout_ms: target.timeout_ms });
    }
  }
  targets.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return { latency_targets_version: await latencyTargetsVersion(targets), latency_targets: targets };
}

export async function handleAgentLatencyConfig(c: Context<{ Bindings: Env }>): Promise<Response> {
  const agent = await findAgentByToken(c.env, c.req.param('token') ?? '');
  if (!agent) return c.json({ error: 'invalid token' }, 401);
  const config = await agentLatencyConfig(c.env, agent, await agentLatencyCapabilities(c.env, agent.id));
  c.header('Cache-Control', 'private, no-cache');
  c.header('ETag', `"${config.latency_targets_version}"`);
  if (latencyETagMatches(c.req.header('If-None-Match'), config.latency_targets_version)) return c.body(null, 304);
  return c.json(config);
}

export async function submitDirectLatencyResults(env: Env, agent: Agent, input: unknown, now = Math.floor(Date.now() / 1000)): Promise<LatencyResults> {
  const db = getDB(env);
  const current = await db.queryOne<Agent & { group_id: string | null; probe_capabilities: string | null }>(hostSQL(db,
    'SELECT a.*,m.probe_capabilities FROM agents a LEFT JOIN machine_live m ON m.agent_id=a.id WHERE a.id=? AND a.token=?'), [agent.id, agent.token]);
  if (!current) throw new LatencyRequestError('invalid token', 401);
  if (!current.active || parseOptions<{ probe_enabled?: boolean }>(current.options_json).probe_enabled === false) throw new LatencyRequestError('agent_probe_disabled', 403);
  const samples = parseDirectLatencySamples(input, now);
  if (!samples) throw new LatencyRequestError('latency_results_invalid', 400);
  const capabilities: string[] = JSON.parse(current.probe_capabilities ?? '[]');
  const ids = [...new Set(samples.map(sample => sample.target_id))];
  const targetRows = await db.query<Record<string, unknown>>(hostSQL(db,
    `SELECT * FROM agent_latency_targets WHERE id IN (${ids.map(() => '?').join(',')})`), ids);
  const targets = targetRows.map(row => ({ ...latencyTarget(row), storedAgentIds: row.agent_ids }));
  if (!capabilities.includes(DIRECT_LATENCY_CAPABILITY) || targets.length !== ids.length || targets.some(target => !target.enabled || !latencyAssigned(target, agent.id, current.group_id) || !capabilities.includes(`probe_${target.protocol}`))) {
    throw new LatencyRequestError('latency_target_forbidden', 403);
  }
  const byId = new Map(await Promise.all(targets.map(async target =>
    [target.id, { ...target, version: await latencyTargetVersion(target) }] as const)));
  const writes = samples.map(sample => {
    const target = byId.get(sample.target_id);
    if (!target || sample.target_version !== target.version) throw new LatencyRequestError('latency_target_stale', 409);
    return { sql: hostSQL(db, `INSERT INTO agent_latency_samples(id,target_id,agent_id,latency_ms,success,error,checked_at,target_version,endpoint_epoch)
      VALUES (?,CASE WHEN EXISTS (
        SELECT 1 FROM agents a JOIN machine_live m ON m.agent_id=a.id JOIN agent_latency_targets t ON t.id=?
        WHERE a.id=? AND a.token=? AND COALESCE(a.group_id,'')=? AND a.active=1 AND a.options_json=? AND m.probe_capabilities=?
          AND t.enabled=1 AND t.agent_ids=? AND t.protocol=? AND t.host=? AND COALESCE(t.port,0)=?
          AND t.interval_seconds=? AND t.timeout_ms=? AND t.updated_at=? AND t.endpoint_epoch=?
      ) THEN ? ELSE NULL END,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`),
    params: [`direct:${sample.target_id}:${agent.id}:${sample.observed_at}:${sample.target_version}`,
      target.id, agent.id, agent.token, current.group_id ?? '', current.options_json, current.probe_capabilities,
      target.storedAgentIds, target.protocol, target.host, target.port ?? 0, target.interval_seconds, target.timeout_ms, target.updated_at, target.endpoint_epoch,
      target.id, agent.id, sample.latency_ms, Number(sample.success), sample.error, new Date(sample.observed_at * 1000).toISOString(), sample.target_version, target.endpoint_epoch] };
  });
  let counts: number[];
  try { counts = await db.commit(writes); }
  catch (error) {
    if (!String(error).includes('target_id') || !/not.null|null value/i.test(String(error))) throw error;
    const current = await db.queryOne<Agent>(hostSQL(db, 'SELECT * FROM agents WHERE id=? AND token=?'), [agent.id, agent.token]);
    if (!current) throw new LatencyRequestError('invalid token', 401);
    if (!current.active || parseOptions<{ probe_enabled?: boolean }>(current.options_json).probe_enabled === false) throw new LatencyRequestError('agent_probe_disabled', 403);
    throw new LatencyRequestError('latency_target_stale', 409);
  }
  const accepted = counts.reduce((sum, count) => sum + count, 0);
  if (accepted > 0) invalidateLatencyTargetsCache(env);
  return { ok: true, accepted, duplicate: samples.length - accepted, rejected: 0 };
}

export async function handleAgentLatencyResults(c: Context<{ Bindings: Env }>): Promise<Response> {
  const agent = await findAgentByToken(c.env, c.req.param('token') ?? '');
  if (!agent) return c.json({ error: 'invalid token' }, 401);
  let input: unknown;
  try { input = await c.req.json(); }
  catch { return c.json({ error: 'latency_results_invalid' }, 400); }
  try { return c.json(await submitDirectLatencyResults(c.env, agent, input)); }
  catch (error) {
    if (error instanceof LatencyRequestError) return c.json({ error: error.message }, error.status);
    throw error;
  }
}
