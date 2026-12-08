import type { Context } from 'hono';
import { latencyETagMatches, latencyTargetsVersion, parseDirectLatencySamples, type DirectLatencyTarget, type LatencyResults, type LatencyTargetsConfig } from '../../../../../shared/agent-latency';
import type { Agent, Env } from '../../types';
import { parseOptions } from '../../types';
import { getDB } from '../db/factory';
import { hostSQL } from './host-monitor';
import { latencyTarget, loadLatencyTargets } from './latency';
import { findAgentByToken } from './registry';

export class LatencyRequestError extends Error {
  constructor(message: string, readonly status: 400 | 401 | 403) { super(message); }
  rpc() {
    return { code: this.status === 400 ? -32602 : this.status === 401 ? -32001 : -32003, message: this.message, data: { status: this.status } };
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
    for (const target of await loadLatencyTargets(env)) {
      if (!target.enabled || target.agent_ids.length && !target.agent_ids.includes(agent.id) || !capabilities.includes(`probe_${target.protocol}`)) continue;
      targets.push({ id: target.id, protocol: target.protocol, host: target.host, port: target.port,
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
  const current = await db.queryOne<Agent & { probe_capabilities: string | null }>(hostSQL(db,
    'SELECT a.*,m.probe_capabilities FROM agents a LEFT JOIN machine_live m ON m.agent_id=a.id WHERE a.id=? AND a.token=?'), [agent.id, agent.token]);
  if (!current) throw new LatencyRequestError('invalid token', 401);
  if (!current.active || parseOptions<{ probe_enabled?: boolean }>(current.options_json).probe_enabled === false) throw new LatencyRequestError('agent_probe_disabled', 403);
  const samples = parseDirectLatencySamples(input, now);
  if (!samples) throw new LatencyRequestError('latency_results_invalid', 400);
  const capabilities: string[] = JSON.parse(current.probe_capabilities ?? '[]');
  const ids = [...new Set(samples.map(sample => sample.target_id))];
  const targets = (await db.query<Record<string, unknown>>(hostSQL(db,
    `SELECT * FROM agent_latency_targets WHERE id IN (${ids.map(() => '?').join(',')})`), ids)).map(latencyTarget);
  if (targets.length !== ids.length || targets.some(target => !target.enabled || target.agent_ids.length > 0 && !target.agent_ids.includes(agent.id) || !capabilities.includes(`probe_${target.protocol}`))) {
    throw new LatencyRequestError('latency_target_forbidden', 403);
  }
  const counts = await db.commit(samples.map(sample => ({ sql: hostSQL(db,
    'INSERT INTO agent_latency_samples(id,target_id,agent_id,latency_ms,success,error,checked_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING'),
  params: [`direct:${sample.target_id}:${agent.id}:${sample.observed_at}`, sample.target_id, agent.id, sample.latency_ms, Number(sample.success), sample.error, new Date(sample.observed_at * 1000).toISOString()] })));
  const accepted = counts.reduce((sum, count) => sum + count, 0);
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
