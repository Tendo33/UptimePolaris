import { Hono } from 'hono';
import { HostValidationError, validateAgentLatencyPresets, validateHostPatch, validateLatencyTarget, type AgentLatencyPreset } from '../../../../../shared/host-monitor';
import type { Env } from '../../types';
import { getDB } from '../db/factory';
import { deploymentEnv } from '../db/setup-control';
import { invalidateVisibilityRevisionCache, visibilityRevisionWrite } from '../public/cache';
import { loadFleet } from './fleet';
import { hostSQL } from './host-monitor';
import { invalidateLatencyTargetsCache, latencyTarget, loadLatencyTargets } from './latency';
import { invalidateAgentTokenCache } from './registry';

// The endpoint epoch is storage-only, not part of the editable target.
// 端点代次仅用于存储，不属于可编辑的目标配置。
function targetConfig({ endpoint_epoch: _epoch, ...target }: ReturnType<typeof latencyTarget>) {
  return target;
}

export const hostRoutes = new Hono<{ Bindings: Env }>();
hostRoutes.use('/api/admin/*', async (c, next) => {
  c.header('cache-control', 'private, no-store');
  await next();
});
hostRoutes.get('/api/admin/agent-latency-presets', async c => {
  const presets = await deploymentEnv(c.env).CONFIG?.get<AgentLatencyPreset[]>('agent_latency_presets', 'json') ?? [];
  return c.json({ presets });
});
hostRoutes.put('/api/admin/agent-latency-presets', async c => {
  let presets;
  try { presets = validateAgentLatencyPresets(await c.req.json().catch(() => null)); }
  catch (error) { if (error instanceof HostValidationError) return c.json({ error: error.code }, 400); throw error; }
  const namespace = deploymentEnv(c.env).CONFIG;
  if (!namespace) throw new Error('settings_unavailable');
  await namespace.put('agent_latency_presets', JSON.stringify(presets));
  return c.json({ presets });
});
hostRoutes.on(['PUT', 'PATCH'], '/api/admin/agents/:id', async c => {
  let patch;
  try { patch = validateHostPatch(await c.req.json().catch(() => null)); }
  catch (error) { if (error instanceof HostValidationError) return c.json({ error: error.code }, 400); throw error; }
  const db = getDB(c.env), id = c.req.param('id'), now = Math.floor(Date.now() / 1000);
  if (!await db.queryOne(hostSQL(db, 'SELECT id FROM agents WHERE id=?'), [id])) return c.json({ error: 'agent_not_found' }, 404);
  const entries = Object.entries(patch);
  await db.commit([{ sql: hostSQL(db, `UPDATE agents SET ${entries.map(([key]) => `${key}=?`).join(',')},updated_at=? WHERE id=?`),
    params: [...entries.map(([, value]) => typeof value === 'boolean' ? Number(value) : value), now, id] }, visibilityRevisionWrite(now, db.type === 'postgres')]);
  invalidateVisibilityRevisionCache(c.env);
  invalidateAgentTokenCache(c.env, { id });
  return c.json({ ok: true, agent: (await loadFleet(c.env, now)).find(row => row.id === id) });
});
hostRoutes.get('/api/admin/agent-latency-targets', async c => c.json({ targets: (await loadLatencyTargets(c.env)).map(targetConfig) }));
hostRoutes.on(['POST', 'PUT'], ['/api/admin/agent-latency-targets', '/api/admin/agent-latency-targets/:id'], async c => {
  const db = getDB(c.env), id = c.req.param('id');
  if (c.req.method === 'PUT' && !id || c.req.method === 'POST' && id) return c.json({ error: 'not_found' }, 404);
  const previous = id ? await db.queryOne<Record<string, unknown>>(hostSQL(db, 'SELECT * FROM agent_latency_targets WHERE id=?'), [id]) : null;
  if (id && !previous) return c.json({ error: 'latency_target_not_found' }, 404);
  const priorConfig = previous ? targetConfig(latencyTarget(previous)) : undefined;
  let parsed;
  try { parsed = validateLatencyTarget(await c.req.json().catch(() => null), priorConfig); }
  catch (error) { if (error instanceof HostValidationError) return c.json({ error: error.code }, 400); throw error; }
  for (const agentId of parsed.agent_ids) {
    if (!await db.queryOne(hostSQL(db, 'SELECT id FROM agents WHERE id=?'), [agentId])) return c.json({ error: 'agent_not_found' }, 404);
  }
  const now = new Date(Math.max(Date.now(), previous ? Date.parse(String(previous.updated_at)) + 1 : 0)).toISOString();
  const target = { ...parsed, id: id ?? crypto.randomUUID(), created_at: previous ? String(previous.created_at) : now, updated_at: now };
  const fields = ['name','protocol','host','port','interval_seconds','timeout_ms','expected_ms','agent_ids','is_public','enabled','sort_order','created_at','updated_at'] as const;
  const params = fields.map(key => key === 'agent_ids' ? JSON.stringify(target[key]) : typeof target[key] === 'boolean' ? Number(target[key]) : target[key]);
  // Compare against the row at write time, not the earlier validation snapshot.
  const write = id ? { sql: hostSQL(db, `UPDATE agent_latency_targets SET
      endpoint_epoch=CASE WHEN protocol<>? OR host<>? OR COALESCE(port,0)<>? THEN ? ELSE endpoint_epoch END,
      ${fields.map(key => `${key}=?`).join(',')} WHERE id=?`),
    params: [target.protocol, target.host, target.port ?? 0, crypto.randomUUID(), ...params, id] }
    : { sql: hostSQL(db, `INSERT INTO agent_latency_targets(${fields.join(',')},id) VALUES (${[...fields,'id'].map(() => '?').join(',')})`), params: [...params, target.id] };
  await db.commit([write, ...(id ? [{ sql: hostSQL(db, "UPDATE agent_probe_jobs SET state='expired' WHERE latency_target_id=? AND state IN ('pending','leased')"), params: [id] }] : []), visibilityRevisionWrite(Math.floor(Date.now() / 1000), db.type === 'postgres')]);
  invalidateVisibilityRevisionCache(c.env);
  invalidateLatencyTargetsCache(c.env);
  return c.json({ target }, id ? 200 : 201);
});
hostRoutes.delete('/api/admin/agent-latency-targets/:id', async c => {
  const db = getDB(c.env), id = c.req.param('id');
  const result = await db.commit([{ sql: hostSQL(db, 'DELETE FROM agent_latency_targets WHERE id=?'), params: [id] }, visibilityRevisionWrite(Math.floor(Date.now() / 1000), db.type === 'postgres')]);
  invalidateVisibilityRevisionCache(c.env);
  invalidateLatencyTargetsCache(c.env);
  if (!result[0]) return c.json({ error: 'latency_target_not_found' }, 404);
  return c.json({ ok: true });
});
