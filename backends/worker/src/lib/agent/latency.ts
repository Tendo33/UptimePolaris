import { latencyAssigned } from '../../../../../shared/latency-scope';
import { LATENCY_BASELINE_MIN_SAMPLES, LATENCY_BASELINE_WINDOW_SEC, latencySummary, type LatencyTarget, type LatencyPoint, type LatencySummary } from '../../../../../shared/host-monitor';
import type { Agent, Env } from '../../types';
import { parseOptions } from '../../types';
import { getDB } from '../db/factory';
import { databaseIdentity } from '../db/setup-control';
import { hostSQL } from './host-monitor';
import { agentIsOnline, agentStaleAfterSec } from './liveness';
import type { ProbeJob } from './probes';
import { DIRECT_LATENCY_CAPABILITY } from '../../../../../shared/agent-latency';

const LATENCY_TARGETS_CACHE_TTL_MS = 30_000;
const LATENCY_SUMMARY_CACHE_TTL_MS = 30_000;
type StoredLatencyTarget = LatencyTarget & { endpoint_epoch: string };
interface LatencyTargetsCacheEntry { at: number; targets: StoredLatencyTarget[] }
type LatencySummaryItem = LatencySummary & { avg_ms?: number | null; p95_ms?: number | null };

export function publicLatencyFields(agent: Record<string, unknown> | null, targets: LatencySummaryItem[]) {
  return {
    latency_summaries: targets,
    ...(targets.length > 0 && parseOptions<{ probe_enabled?: boolean }>(agent?.options_json as string | null | undefined).probe_enabled === false
      ? { latency_probes_paused: true as const } : {}),
  };
}
interface LatencySummaryCacheEntry { at: number; result: Map<string, LatencySummaryItem[]> }
let d1LatencyTargetsCache = new WeakMap<D1Database, LatencyTargetsCacheEntry>();
const postgresLatencyTargetsCache = new Map<string, LatencyTargetsCacheEntry>();
let d1LatencySummaryCache = new WeakMap<D1Database, Map<string, LatencySummaryCacheEntry>>();
const postgresLatencySummaryCache = new Map<string, Map<string, LatencySummaryCacheEntry>>();

export function invalidateLatencyTargetsCache(env?: Env): void {
  if (!env) {
    d1LatencyTargetsCache = new WeakMap();
    postgresLatencyTargetsCache.clear();
    d1LatencySummaryCache = new WeakMap();
    postgresLatencySummaryCache.clear();
    return;
  }
  const target = databaseIdentity(env);
  if (typeof target === 'string') {
    postgresLatencyTargetsCache.delete(target);
    postgresLatencySummaryCache.delete(target);
  } else {
    d1LatencyTargetsCache.delete(target);
    d1LatencySummaryCache.delete(target);
  }
}

export function latencyTarget(row: Record<string, unknown>): StoredLatencyTarget {
  return { id: String(row.id), name: String(row.name), protocol: row.protocol as 'tcp' | 'icmp', host: String(row.host),
    port: row.port == null ? null : Number(row.port), interval_seconds: Number(row.interval_seconds), timeout_ms: Number(row.timeout_ms),
    expected_ms: row.expected_ms == null ? null : Number(row.expected_ms),
    agent_ids: JSON.parse(String(row.agent_ids)), group_ids: JSON.parse(String(row.group_ids)),
    excluded_agent_ids: JSON.parse(String(row.excluded_agent_ids)), is_public: Number(row.is_public) === 1, enabled: Number(row.enabled) === 1,
    sort_order: Number(row.sort_order), created_at: String(row.created_at), updated_at: String(row.updated_at), endpoint_epoch: String(row.endpoint_epoch) };
}
export async function loadLatencyTargets(env: Env): Promise<StoredLatencyTarget[]> {
  const target = databaseIdentity(env), now = Date.now();
  const cached = typeof target === 'string' ? postgresLatencyTargetsCache.get(target) : d1LatencyTargetsCache.get(target);
  if (cached && now - cached.at < LATENCY_TARGETS_CACHE_TTL_MS) return structuredClone(cached.targets);
  const targets = (await getDB(env).query<Record<string, unknown>>('SELECT * FROM agent_latency_targets ORDER BY sort_order,name,id')).map(latencyTarget);
  const entry = { at: now, targets };
  if (typeof target === 'string') postgresLatencyTargetsCache.set(target, entry);
  else d1LatencyTargetsCache.set(target, entry);
  return structuredClone(targets);
}
const targetAddress = (target: LatencyTarget) => target.protocol === 'icmp' ? target.host : `${target.host.includes(':') ? `[${target.host}]` : target.host}:${target.port}`;
export const latencyVersion = (target: LatencyTarget) => JSON.stringify([target.protocol, target.host, target.port, target.interval_seconds, target.timeout_ms, target.agent_ids, target.enabled, target.updated_at]);

export async function scheduleLatencyJobs(env: Env, now: number, agentId?: string, loadedTargets?: LatencyTarget[]): Promise<void> {
  const db = getDB(env), targets = (loadedTargets ?? await loadLatencyTargets(env)).filter(target => target.enabled);
  if (!targets.length) return;
  const agents = await db.query<Record<string, unknown>>(hostSQL(db, `SELECT a.id,a.group_id,a.active,a.options_json,m.reported_at,m.report_interval_secs,m.probe_capabilities
    FROM agents a JOIN machine_live m ON m.agent_id=a.id WHERE a.active=1${agentId ? ' AND a.id=?' : ''}`), agentId ? [agentId] : []);
  const writes = [];
  for (const agent of agents) {
    if (!agentIsOnline(agent.reported_at as number, now, agentStaleAfterSec(agent.report_interval_secs as number)) || parseOptions<{ probe_enabled?: boolean }>(String(agent.options_json)).probe_enabled === false) continue;
    const capabilities: string[] = JSON.parse(String(agent.probe_capabilities ?? '[]'));
    if (capabilities.includes(DIRECT_LATENCY_CAPABILITY)) continue;
    for (const target of targets) {
      if (!latencyAssigned(target, String(agent.id), agent.group_id as string | null) || !capabilities.includes(`probe_${target.protocol}`)) continue;
      const scheduled = Math.floor(now / target.interval_seconds) * target.interval_seconds;
      const run = `latency:${target.id}:${agent.id}:${scheduled}`;
      writes.push({ sql: hostSQL(db, `INSERT INTO agent_probe_jobs (run_id,monitor_id,agent_id,target,probe_type,method,options_json,expected_status,timeout_ms,interval_sec,scheduled_at,source_version,latency_target_id)
        VALUES (?,?,?,?,?,'GET','{}','200-299',?,?,?,?,?) ON CONFLICT DO NOTHING`),
      params: [run, `latency:${target.id}`, agent.id, targetAddress(target), target.protocol, target.timeout_ms, target.interval_seconds, scheduled, latencyVersion(target), target.id] });
    }
  }
  for (let i = 0; i < writes.length; i += 80) await db.commit(writes.slice(i, i + 80));
}

export async function pollLatencyJobs(env: Env, agent: Agent, now: number, limit = 4): Promise<ProbeJob[]> {
  if (!agent.active || parseOptions<{ probe_enabled?: boolean }>(agent.options_json).probe_enabled === false) return [];
  const db = getDB(env), targets = await loadLatencyTargets(env);
  const live = await db.queryOne<{ probe_capabilities: string | null; group_id: string | null }>(hostSQL(db,
    'SELECT m.probe_capabilities,a.group_id FROM machine_live m JOIN agents a ON a.id=m.agent_id WHERE m.agent_id=?'), [agent.id]);
  const capabilities: string[] = JSON.parse(live?.probe_capabilities ?? '[]');
  const rows = await db.query<Record<string, unknown>>(hostSQL(db, `SELECT * FROM agent_probe_jobs${db.type === 'd1' ? ' INDEXED BY idx_agent_probe_jobs_active' : ''} WHERE agent_id=? AND latency_target_id IS NOT NULL
    AND scheduled_at<=? AND state IN ('pending', 'leased') AND (state='pending' OR (state='leased' AND lease_until<=?)) ORDER BY scheduled_at,run_id LIMIT 32`), [agent.id, now, now]);
  const jobs: ProbeJob[] = [];
  for (const row of rows) {
    const target = targets.find(t => t.id === row.latency_target_id);
    if (!target || !target.enabled || !latencyAssigned(target, agent.id, live?.group_id ?? null) || !capabilities.includes(`probe_${target.protocol}`) || latencyVersion(target) !== row.source_version || Number(row.scheduled_at) + Number(row.interval_sec) + 90 < now || Number(row.attempts) >= 3) {
      await db.execute(hostSQL(db, "UPDATE agent_probe_jobs SET state='expired' WHERE run_id=? AND (state='pending' OR (state='leased' AND lease_until<=?))"), [row.run_id, now]);
      continue;
    }
    if (jobs.length >= limit) break;
    const lease = crypto.randomUUID(), until = now + Math.ceil(target.timeout_ms / 1000) + 30;
    const claim = await db.execute(hostSQL(db, `UPDATE agent_probe_jobs SET state='leased',lease_token=?,lease_until=?,attempts=attempts+1
      WHERE run_id=? AND attempts<3 AND (state='pending' OR (state='leased' AND lease_until<=?))
      AND EXISTS (SELECT 1 FROM agent_latency_targets t WHERE t.id=latency_target_id AND t.enabled=1 AND t.updated_at=?)
      AND EXISTS (SELECT 1 FROM agents a WHERE a.id=agent_id AND COALESCE(a.group_id,'')=?)`), [lease, until, row.run_id, now, target.updated_at, live?.group_id ?? '']);
    if (!claim.rowsAffected) continue;
    jobs.push({ run_id: String(row.run_id), monitor_id: String(row.monitor_id), target: String(row.target), type: target.protocol,
      method: 'GET', options: {}, expected_status: '200-299', keyword: null, timeout_ms: target.timeout_ms, addons: {}, lease_token: lease, lease_expires_at: until * 1000 });
  }
  return jobs;
}

export async function submitLatencyResult(env: Env, agent: Agent, job: Record<string, unknown>, input: Record<string, unknown>, now: number): Promise<'accepted' | 'duplicate' | 'invalid' | 'stale'> {
  const db = getDB(env);
  const row = await db.queryOne<Record<string, unknown>>(hostSQL(db, 'SELECT * FROM agent_latency_targets WHERE id=?'), [job.latency_target_id]);
  if (!row) return 'stale';
  const target = latencyTarget(row);
  const live = await db.queryOne<{ probe_capabilities: string | null; group_id: string | null }>(hostSQL(db,
    'SELECT m.probe_capabilities,a.group_id FROM machine_live m JOIN agents a ON a.id=m.agent_id WHERE m.agent_id=?'), [agent.id]);
  if (!(JSON.parse(live?.probe_capabilities ?? '[]') as string[]).includes(`probe_${target.protocol}`)) return 'stale';
  if (!target.enabled || !latencyAssigned(target, agent.id, live?.group_id ?? null) || latencyVersion(target) !== job.source_version) return 'stale';
  const observed = Number(input.observed_at);
  if (observed < Number(job.scheduled_at) - 30 || observed > now + 15 || observed < now - Math.ceil(target.timeout_ms / 1000) - 120 || input.addons && Object.keys(input.addons as object).length) return 'invalid';
  const result = await db.commit([
    { sql: hostSQL(db, `UPDATE agent_probe_jobs SET state='completed',observed_at=?,status=?,status_code=?,latency_ms=?,message=?,completed_at=?,consumed_at=?
      WHERE run_id=? AND agent_id=? AND state='leased' AND lease_token=? AND lease_until>=?
      AND EXISTS (SELECT 1 FROM agent_latency_targets t WHERE t.id=latency_target_id AND t.enabled=1 AND t.updated_at=? AND t.endpoint_epoch=?)
      AND EXISTS (SELECT 1 FROM agents a WHERE a.id=agent_id AND COALESCE(a.group_id,'')=?)`),
      params: [observed, input.status, input.status_code, input.latency_ms, input.message, now, now, input.run_id, agent.id, input.lease_token, now, target.updated_at, target.endpoint_epoch, live?.group_id ?? ''] },
    { sql: hostSQL(db, `INSERT INTO agent_latency_samples(id,target_id,agent_id,latency_ms,success,error,checked_at,endpoint_epoch)
      SELECT run_id,latency_target_id,agent_id,CASE WHEN status=1 THEN latency_ms ELSE NULL END,CASE WHEN status=1 THEN 1 ELSE 0 END,CASE WHEN status=1 THEN NULL ELSE message END,?,?
      FROM agent_probe_jobs WHERE run_id=? AND agent_id=? AND state='completed' AND lease_token=? ON CONFLICT(id) DO NOTHING`),
      params: [new Date(observed * 1000).toISOString(), target.endpoint_epoch, input.run_id, agent.id, input.lease_token] },
  ]);
  if (result[0]) {
    invalidateLatencyTargetsCache(env);
    return 'accepted';
  }
  const current = await db.queryOne<{ state: string; lease_token: string }>(hostSQL(db, 'SELECT state,lease_token FROM agent_probe_jobs WHERE run_id=?'), [input.run_id]);
  return current?.state === 'completed' && current.lease_token === input.lease_token ? 'duplicate' : 'stale';
}

function summaryCacheBucket(env: Env): Map<string, LatencySummaryCacheEntry> {
  const target = databaseIdentity(env);
  if (typeof target === 'string') {
    let bucket = postgresLatencySummaryCache.get(target);
    if (!bucket) { bucket = new Map(); postgresLatencySummaryCache.set(target, bucket); }
    return bucket;
  }
  let bucket = d1LatencySummaryCache.get(target);
  if (!bucket) { bucket = new Map(); d1LatencySummaryCache.set(target, bucket); }
  return bucket;
}

function chunkList<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export async function latencySummaries(env: Env, agents: { id: string; group_id: string | null }[], publicView: boolean, since?: number, now = Math.floor(Date.now() / 1000)) {
  const result = new Map<string, LatencySummaryItem[]>();
  if (!agents.length) return result;
  const groups = new Map(agents.map(agent => [agent.id, agent.group_id]));
  const assigned = (target: LatencyTarget, id: string) => latencyAssigned(target, id, groups.get(id) ?? null);
  const db = getDB(env);
  // The same target snapshot selects the series for every statistic and keys the cached result.
  const targets = (await db.query<Record<string, unknown>>('SELECT * FROM agent_latency_targets ORDER BY sort_order,name,id'))
    .map(latencyTarget).filter(t => !publicView || t.enabled && t.is_public);
  const uniqueIds = [...groups.keys()];
  const relevantTargets = targets.filter(t => uniqueIds.some(id => assigned(t, id)));
  if (!relevantTargets.length) {
    for (const id of uniqueIds) result.set(id, []);
    return result;
  }

  const cacheKey = `${publicView ? '1' : '0'}|${since ?? 'latest'}|${Math.floor(now / 30)}|${JSON.stringify([[...uniqueIds].sort().map(id => [id, groups.get(id)]), relevantTargets.map(t => [t.id, t.updated_at, t.endpoint_epoch])])}`;
  const bucket = summaryCacheBucket(env);
  const nowMs = Date.now();
  const cached = bucket.get(cacheKey);
  if (cached && nowMs - cached.at < LATENCY_SUMMARY_CACHE_TTL_MS) {
    const out = new Map<string, LatencySummaryItem[]>();
    for (const id of uniqueIds) out.set(id, structuredClone(cached.result.get(id) ?? []));
    return out;
  }

  const nowIso = new Date(now * 1000).toISOString();
  const baselineSinceIso = new Date((now - LATENCY_BASELINE_WINDOW_SEC) * 1000).toISOString();
  const sinceIso = since === undefined ? null : new Date(since * 1000).toISOString();

  const pointsByPair = new Map<string, LatencyPoint[]>();
  const baselineByPair = new Map<string, { baseline_ms: number | null; baseline_sample_count: number; jitter_ms: number | null }>();
  const addPoints = (rows: Record<string, unknown>[]) => {
    for (const r of rows) {
      const key = `${r.agent_id}\0${r.target_id}`;
      let list = pointsByPair.get(key);
      if (!list) { list = []; pointsByPair.set(key, list); }
      list.push({ checked_at: String(r.checked_at), latency_ms: r.latency_ms == null ? null : Number(r.latency_ms), success: Number(r.success) === 1 });
    }
  };

  if (sinceIso === null) {
    // Each series is limited by its index; the 7-day window is for the baseline only.
    // 每条序列通过索引只取最近 20 行；7 天窗口仅用于基线。
    const pairs = relevantTargets.flatMap(t => uniqueIds.filter(id => assigned(t, id)).map(id => [id, t.id, t.endpoint_epoch]));
    const latest = `SELECT * FROM (
      SELECT agent_id,target_id,latency_ms,success,checked_at,id FROM agent_latency_samples
      WHERE agent_id=? AND target_id=? AND endpoint_epoch=? AND checked_at<=?
      ORDER BY checked_at DESC,id DESC LIMIT 20
    ) AS recent`;
    for (const batch of chunkList(pairs, 24)) {
      const statements = batch.map(pair => ({ sql: latest, params: [...pair, nowIso] }));
      // D1 limits compound SELECTs. Batch independent index seeks without a request per series.
      const rows = db.type === 'd1'
        ? (await db.queryBatch<Record<string, unknown>>(statements)).flat()
        : await db.query<Record<string, unknown>>(hostSQL(db, statements.map(s => s.sql).join(' UNION ALL ')), statements.flatMap(s => s.params));
      // Sort the bounded result, not the stored history. Keep timestamp ties stable by ID.
      rows.sort((a, b) => {
        const checked = String(a.checked_at).localeCompare(String(b.checked_at));
        if (checked || a.id === b.id) return checked;
        return String(a.id) < String(b.id) ? -1 : 1;
      });
      addPoints(rows);
    }
  }

  // Bind the target snapshot once per chunk to seek the same series as the latest reads.
  for (const targetChunk of chunkList(relevantTargets, 24)) {
    for (const agentChunk of chunkList(uniqueIds, 40)) {
      const aPlace = agentChunk.map(() => '?').join(',');
      const targetEpochs = `selected_targets(selected_id, epoch) AS (VALUES ${targetChunk.map(() => '(CAST(? AS TEXT),CAST(? AS TEXT))').join(',')})`;
      const baseParams = [...targetChunk.flatMap(t => [t.id, t.endpoint_epoch]), ...agentChunk];

      if (sinceIso !== null) {
        const pointsSql = `WITH ${targetEpochs}
           SELECT agent_id,target_id,latency_ms,success,checked_at
           FROM selected_targets JOIN agent_latency_samples ON target_id=selected_id AND endpoint_epoch=epoch
           WHERE agent_id IN (${aPlace})
             AND checked_at<=? AND checked_at>=?
           ORDER BY agent_id,target_id,checked_at ASC,id ASC`;
        addPoints(await db.query<Record<string, unknown>>(hostSQL(db, pointsSql), [...baseParams, nowIso, sinceIso]));
      }

      const baselineSql = `WITH ${targetEpochs}, ranked AS (
          SELECT agent_id,target_id,latency_ms,
                 ROW_NUMBER() OVER (PARTITION BY agent_id,target_id ORDER BY latency_ms ASC,id ASC) AS rn,
                 COUNT(*) OVER (PARTITION BY agent_id,target_id) AS cnt
          FROM selected_targets JOIN agent_latency_samples ON target_id=selected_id AND endpoint_epoch=epoch
          WHERE agent_id IN (${aPlace})
            AND checked_at>=? AND checked_at<=?
            AND success=1 AND latency_ms IS NOT NULL
        )
        SELECT agent_id,target_id,
               MAX(cnt) AS sample_count,
               MAX(CASE WHEN cnt>=${LATENCY_BASELINE_MIN_SAMPLES} AND rn=((cnt+9)/10) THEN latency_ms END) AS p10_ms,
               MAX(CASE WHEN cnt>=${LATENCY_BASELINE_MIN_SAMPLES} AND rn=((cnt+1)/2) THEN latency_ms END) AS p50_ms,
               MAX(CASE WHEN cnt>=${LATENCY_BASELINE_MIN_SAMPLES} AND rn=((19*cnt+19)/20) THEN latency_ms END) AS p95_ms
        FROM ranked
        WHERE rn IN (1, (cnt+9)/10, (cnt+1)/2, (19*cnt+19)/20)
        GROUP BY agent_id,target_id`;
      const baselineRows = await db.query<Record<string, unknown>>(hostSQL(db, baselineSql), [...baseParams, baselineSinceIso, nowIso]);
      for (const r of baselineRows) {
        const key = `${r.agent_id}\0${r.target_id}`;
        const sampleCount = Number(r.sample_count ?? 0);
        const p10 = r.p10_ms == null ? null : Number(r.p10_ms);
        const p50 = r.p50_ms == null ? null : Number(r.p50_ms);
        const p95 = r.p95_ms == null ? null : Number(r.p95_ms);
        baselineByPair.set(key, {
          baseline_ms: sampleCount >= LATENCY_BASELINE_MIN_SAMPLES && p10 != null && Number.isFinite(p10) ? p10 : null,
          baseline_sample_count: sampleCount,
          jitter_ms: sampleCount >= LATENCY_BASELINE_MIN_SAMPLES && p50 != null && p95 != null && Number.isFinite(p50) && Number.isFinite(p95) ? Math.max(0, p95 - p50) : null,
        });
      }
    }
  }

  for (const id of uniqueIds) {
    result.set(id, relevantTargets.filter(t => assigned(t, id)).map(target => {
      const key = `${id}\0${target.id}`;
      const points = pointsByPair.get(key) ?? [];
      const summary = latencySummary(points);
      const baseline = baselineByPair.get(key) ?? { baseline_ms: null, baseline_sample_count: 0, jitter_ms: null };
      return {
        target_id: target.id,
        name: target.name,
        protocol: target.protocol,
        expected_ms: target.expected_ms,
        latest_ms: summary.latest_ms,
        loss_percent: summary.loss_percent,
        baseline_ms: baseline.baseline_ms,
        baseline_sample_count: baseline.baseline_sample_count,
        jitter_ms: baseline.jitter_ms,
        points: summary.points,
        ...(since === undefined ? {} : { avg_ms: summary.avg_ms, p95_ms: summary.p95_ms }),
      };
    }));
  }

  if (bucket.size > 64) bucket.clear();
  bucket.set(cacheKey, { at: nowMs, result: structuredClone(result) });
  return result;
}

export async function pruneLatency(env: Env, now: number, detailDays: number): Promise<void> {
  const db = getDB(env);
  const cutoff = new Date((now - detailDays * 86400) * 1000).toISOString();
  const agents = await db.query<{ id: string }>('SELECT id FROM agents');
  for (const agent of agents) {
    const targets = await db.query<{ target_id: string }>(hostSQL(db,
      'SELECT DISTINCT target_id FROM agent_latency_samples WHERE agent_id=?'), [agent.id]);
    for (const target of targets) await db.execute(hostSQL(db,
      'DELETE FROM agent_latency_samples WHERE agent_id=? AND target_id=? AND checked_at<?'), [agent.id, target.target_id, cutoff]);
  }
}
