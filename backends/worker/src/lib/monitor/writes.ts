import type { Env, LiveState, Monitor } from '../../types';
import type { DBAdapter } from '../db/adapter';
import { getDB } from '../db/factory';
import { liveStateSQL } from '../db/sql/live-state';
import { monitorSQL } from '../db/sql/monitors';
import { invalidateConfig, invalidateLive } from './store';
import { invalidateVisibilityRevisionCache, visibilityRevisionWrite } from '../public/cache';
import { monitorAlertParent } from './alerts';
import { monitorAlertParentError } from '../../../../../shared/monitor-alerts';
import { parseLiveState } from './stored-json';

const CHECK_FIELDS = ['active', 'name', 'type', 'target', 'method', 'expected_status', 'keyword', 'timeout_ms', 'interval_sec', 'warn_days', 'check_ssl', 'check_domain', 'check_dns', 'options_json', 'group_id', 'agent_id', 'is_public', 'updated_at'] as const;
const INVALID_D1_LIVE_STATE = `EXISTS (SELECT 1 FROM live_state current WHERE current.id='all' AND (
  json_type(current.json) IS NOT 'object' OR EXISTS (
    SELECT 1 FROM json_each(current.json) entry
    WHERE json_type(entry.value) IS NOT 'object'
      OR COALESCE(json_extract(entry.value,'$.st') IN (0,1,2,4),0)=0
      OR COALESCE(json_type(entry.value,'$.ts') IN ('integer','real'),0)=0
  )
))`;

export class MonitorChanged extends Error {}
export class MonitorAlertParentInvalid extends Error {}

interface LiveSnapshot { previous: LiveState; ids: string[] }
export interface MonitorWrite {
  sql: string;
  params: unknown[];
  liveSnapshot?: LiveSnapshot;
}

export async function lockLiveSnapshots(tx: DBAdapter, previous: LiveState, ids: string[]): Promise<void> {
  await tx.execute("INSERT INTO live_state(id,json,updated_at) VALUES('all','{}',0) ON CONFLICT(id) DO NOTHING");
  const expected = Object.fromEntries(ids.map(id => [id, previous[id] ?? null]));
  const row = await tx.queryOne<{ json: string; unchanged: boolean }>(`SELECT json, NOT EXISTS (
    SELECT 1 FROM jsonb_each($1::text::jsonb) snapshot
    WHERE COALESCE(live_state.json::jsonb->snapshot.key,'null'::jsonb) IS DISTINCT FROM snapshot.value
  ) AS unchanged FROM live_state WHERE id='all' FOR UPDATE`, [JSON.stringify(expected)]);
  if (!row) throw new Error('live state missing under lock');
  parseLiveState(row.json);
  if (!row.unchanged) throw new MonitorChanged('live_revision_conflict');
}

export async function commitMonitorConfiguration(db: DBAdapter, id: string, optionsJson: string, now: number,
  writes: { sql: string; params: unknown[] }[], refs: { groupId?: string | null; tagIds?: string[] } = {}): Promise<number[]> {
  const parent = monitorAlertParent({ options_json: optionsJson });
  const tags = [...new Set(refs.tagIds ?? [])];
  const hasRefs = Boolean(refs.groupId || tags.length);
  if (parent === undefined && !hasRefs) return db.commit(writes);
  const snapshot = async (reader: DBAdapter): Promise<Monitor[]> => {
    const monitors = await reader.query<Monitor>(monitorSQL[reader.type].listAll);
    const parents = new Map(monitors.map(m => [m.id, monitorAlertParent(m)]));
    const error = monitorAlertParentError(id, parent, parents);
    if (error) throw new MonitorAlertParentInvalid(error);
    const ids = new Set([id]);
    for (let ancestor: string | undefined = parent; ancestor !== undefined; ancestor = parents.get(ancestor)) ids.add(ancestor);
    return monitors.filter(m => ids.has(m.id));
  };
  if (db.type === 'postgres') {
    return db.transaction(async tx => {
      if (refs.groupId && !await tx.queryOne('SELECT id FROM monitor_groups WHERE id=$1 FOR KEY SHARE', [refs.groupId])) throw new MonitorChanged('group_not_found');
      if (tags.length) {
        const rows = await tx.query('SELECT id FROM tags WHERE id=ANY($1::text[]) ORDER BY id FOR KEY SHARE', [tags]);
        if (rows.length !== tags.length) throw new MonitorChanged('tag_not_found');
      }
      if (parent !== undefined) {
        await tx.execute('LOCK TABLE monitors IN SHARE ROW EXCLUSIVE MODE');
        await snapshot(tx);
      }
      const changes: number[] = [];
      for (const write of writes) changes.push((await tx.execute(write.sql, write.params)).rowsAffected);
      return changes;
    });
  }
  const guards = [];
  if (hasRefs) guards.push({
    sql: `INSERT INTO live_state(id,json,updated_at)
      SELECT 'all', NULL, ?3 WHERE NOT (NOT ${INVALID_D1_LIVE_STATE}
        AND (?1 IS NULL OR EXISTS(SELECT 1 FROM monitor_groups WHERE id=?1))
        AND NOT EXISTS(SELECT 1 FROM json_each(?2) expected LEFT JOIN tags t ON t.id=expected.value WHERE t.id IS NULL)
      )`,
    params: [refs.groupId ?? null, JSON.stringify(tags), now],
  });
  if (parent !== undefined) guards.push(monitorSnapshotGuard(await snapshot(db), now));
  try {
    const changes = await db.commit([...guards, ...writes]);
    return changes.slice(guards.length);
  } catch (error) {
    if (!String(error).includes('NOT NULL constraint failed: live_state.json')) throw error;
    if (parent !== undefined) await snapshot(db);
    else if (hasRefs) throw new MonitorChanged('group_or_tag_changed');
    throw new MonitorChanged();
  }
}
export async function monitorQueueVersion(monitor: Monitor): Promise<string> {
  const input=JSON.stringify(CHECK_FIELDS.map(field=>monitor[field]??null));
  const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(input));
  return [...new Uint8Array(digest)].map(value=>value.toString(16).padStart(2,'0')).join('');
}

export function monitorSnapshotGuard(monitors: Monitor[], now: number): { sql: string; params: unknown[] } {
  const mismatch = CHECK_FIELDS.map((field) => `m.${field} IS NOT json_extract(snapshot.value, '$.${field}')`).join(' OR ');
  return {
    // A failed NOT NULL check rolls back the entire D1 batch, including history and outbox.
    // NOT NULL 检查失败会回滚整个 D1 批次，包括历史记录和待发送通知。
    sql: `INSERT INTO live_state (id, json, updated_at)
      SELECT 'all', NULL, ?2 WHERE ${INVALID_D1_LIVE_STATE} OR EXISTS (
        SELECT 1 FROM json_each(?1) snapshot LEFT JOIN monitors m ON m.id=json_extract(snapshot.value, '$.id')
        WHERE m.id IS NULL OR ${mismatch}
      )`,
    params: [JSON.stringify(monitors), now],
  };
}

export function guardMonitorWrites(monitors: Monitor[], now: number, writes: MonitorWrite[], snapshot?: LiveSnapshot): MonitorWrite[] {
  const mismatch = CHECK_FIELDS.map(field => `m.${field} IS NOT json_extract(snapshot.value, '$.${field}')`).join(' OR ');
  const guard = (live?: LiveSnapshot) => {
    const conditions = [`NOT ${INVALID_D1_LIVE_STATE}`];
    const params: unknown[] = [];
    if (monitors.length) {
      conditions.push(`NOT EXISTS (
      SELECT 1 FROM json_each(?) snapshot LEFT JOIN monitors m ON m.id=json_extract(snapshot.value, '$.id')
      WHERE m.id IS NULL OR ${mismatch}
    )`);
      params.push(JSON.stringify(monitors));
    }
    if (live) {
      conditions.push(`NOT EXISTS (
        SELECT 1 FROM json_each(?) snapshot
        WHERE json_extract(COALESCE((SELECT json FROM live_state WHERE id='all'),'{}'),
          '$.' || json_quote(json_extract(snapshot.value,'$.id'))) IS NOT json_extract(snapshot.value,'$.entry')
      )`);
      params.push(JSON.stringify(live.ids.map(id => ({ id, entry: live.previous[id] ?? null }))));
    }
    return { condition: conditions.join(' AND '), params };
  };
  if (!writes.some(write => write.sql === liveStateSQL.d1.merge)) {
    if (!monitors.length && !snapshot) return writes;
    const { condition, params } = guard(snapshot);
    return [{
      sql: `INSERT INTO live_state(id,json,updated_at)
        SELECT 'all', NULL, ? WHERE NOT (${condition})`,
      params: [now, ...params],
    }, ...writes];
  }
  return writes.map(write => {
    if (write.sql !== liveStateSQL.d1.merge) return write;
    const { condition, params } = guard(write.liveSnapshot ?? snapshot);
    return {
      sql: write.sql.replace('VALUES (?, ?, ?)', `VALUES (?, CASE WHEN ${condition} THEN ? ELSE NULL END, ?)`),
      params: [write.params[0], ...params, write.params[1], write.params[2]],
    };
  });
}

export async function lockMonitorSnapshots(tx: DBAdapter, monitors: Monitor[]): Promise<void> {
  if (!monitors.length) return;
  // 按固定顺序加锁，降低并发更新多个监控时的死锁风险。
  // Lock in a fixed order to reduce deadlocks when updating multiple monitors concurrently.
  const rows = await tx.query<Monitor>('SELECT * FROM monitors WHERE id = ANY($1::text[]) ORDER BY id FOR UPDATE', [monitors.map((monitor) => monitor.id)]);
  const current = new Map(rows.map((row) => [row.id, row]));
  if (monitors.some((snapshot) => {
    const row = current.get(snapshot.id);
    return !row || CHECK_FIELDS.some((field) => row[field] !== snapshot[field]);
  })) throw new MonitorChanged();
}

/** 提交前核对探测时的监控快照，拒绝将旧配置结果写入已变更的监控。 / Check the probe's monitor snapshot before committing to reject results for a changed configuration. */
export async function commitMonitorWrites(db: DBAdapter, monitor: Monitor, now: number, writes: { sql: string; params: unknown[] }[], previous: LiveState): Promise<void> {
  if (db.type === 'postgres') {
    await db.transaction(async (tx) => {
      await lockMonitorSnapshots(tx, [monitor]);
      await lockLiveSnapshots(tx, previous, [monitor.id]);
      for (const write of writes) await tx.execute(write.sql, write.params);
    });
    return;
  }
  try {
    await db.commit(guardMonitorWrites([monitor], now, writes, { previous, ids: [monitor.id] }));
  } catch (error) {
    if (String(error).includes('NOT NULL constraint failed: live_state.json')) throw new MonitorChanged();
    throw error;
  }
}

export async function deleteMonitor(env: Env, id: string): Promise<{ numId: number } | null> {
  const db = getDB(env);
  const monitor = await db.queryOne<{ num_id: number; type: string }>(monitorSQL[db.type].byId, [id]);
  if (!monitor) return null;

  const sql = monitorSQL[db.type];
  const changes = await db.commit([
    { sql: sql.delete, params: [id] },
    { sql: sql.clearAlertParent, params: [Math.floor(Date.now() / 1000), id] },
    visibilityRevisionWrite(Math.floor(Date.now() / 1000), db.type === 'postgres'),
    { sql: sql.deleteUptime, params: [id] },
    { sql: sql.deleteEvents, params: [id] },
    { sql: sql.deleteHeartbeatRing, params: [id] },
    { sql: sql.deletePushHeartbeats, params: [id] },
    { sql: sql.deleteMonitorTags, params: [id] },
    { sql: sql.deleteAgentAvailability, params: [id] },
    { sql: sql.deleteAgentProbeJobs, params: [id] },
    { sql: sql.deletePendingNotifications, params: [id] },
    { sql: sql.removeLiveEntry, params: [db.type === 'postgres' ? id : '$.' + JSON.stringify(id)] },
  ]);
  invalidateVisibilityRevisionCache(env);
  if (changes[0] === 0) return null;
  invalidateConfig();
  invalidateLive();
  return { numId: monitor.num_id };
}
