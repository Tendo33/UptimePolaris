import assert from 'node:assert/strict';
import type { DBAdapter } from '../../backends/worker/src/lib/db/adapter';
import type { Env, LiveState, Monitor } from '../../backends/worker/src/types';
import type { Subscription, SubscriptionItem } from '../../shared/subscriptions';
import { SubscriptionStore } from '../../backends/worker/src/lib/subscriptions/store';
import { commitMonitorWrites, MonitorChanged, commitMonitorConfiguration } from '../../backends/worker/src/lib/monitor/writes';
import { liveStateSQL } from '../../backends/worker/src/lib/db/sql/live-state';
import { dailySyncSQL } from '../../backends/worker/src/lib/db/sql/daily-sync';
import { monitorSQL } from '../../backends/worker/src/lib/db/sql/monitors';
import { monitorTagWrites } from '../../backends/worker/src/lib/group/tags';
import { invalidateConfig, loadLiveFresh, loadPushHeartbeats, loadUptime, upsertDay } from '../../backends/worker/src/lib/monitor/store';
import { writeSettings, readAll, resetSettingsCache, SettingsConflict } from '../../backends/worker/src/lib/settings/store';
import { runMonitorCheck, runClaimedTick } from '../../backends/worker/src/lib/jobs/tick';
import { ExternalRequestBudget } from '../../backends/worker/src/lib/http/request-budget';

const gate = () => {
  let release!: () => void;
  return { wait: new Promise<void>(resolve => { release = resolve; }), release: () => release() };
};

export async function testPhase1Database(db: DBAdapter, env: Env): Promise<void> {
  const pg = db.type === 'postgres', now = Math.floor(Date.now() / 1000);
  const store = new SubscriptionStore(db), id = crypto.randomUUID();
  const initial = { id, revision: 'r1', syncRevision: 's1', enabled: true, archivedAt: null, isPublic: true, runtime: { nextDueAt: 0 } } as Subscription;
  const insert = store.write('INSERT INTO subscriptions(id,json,revision,sync_revision) VALUES(?,?,?,?)', [id, JSON.stringify(initial), 'r1', 's1']);
  await db.execute(insert.sql, insert.params);
  const updates = await Promise.allSettled([
    store.update(initial, { ...initial, revision: 'r2', isPublic: false }),
    store.update(initial, { ...initial, revision: 'r3', isPublic: false }),
  ]);
  assert.equal(updates.filter(result => result.status === 'fulfilled').length, 1);
  const conflict = updates.find(result => result.status === 'rejected') as PromiseRejectedResult;
  assert.equal(conflict.reason.code, 'revision_conflict');
  assert.equal((await store.get(id)).isPublic, false);
  const current = await store.get(id);
  assert.equal(await store.claim(id, current.syncRevision, 'run-token', now), true);
  const item = { id: `${id}-item`, subscriptionId: id, sourceItemId: 'one', revision: 'item-r1', selected: true, isPublic: true } as SubscriptionItem;
  const itemWrite = store.itemWrite(item);
  await db.execute(itemWrite.sql, itemWrite.params);
  const revoked = { ...item, revision: 'item-r2', isPublic: false };
  const revokeWrite = store.itemWrite(revoked);
  await db.execute(revokeWrite.sql, revokeWrite.params);
  await assert.rejects(store.commitRun(current, 'run-token', [...store.guardItem(item), store.itemWrite(item)]));
  assert.equal((await store.item(item.id)).isPublic, false);
  await store.update(current, { ...current, revision: 'r4', enabled: false });
  await assert.rejects(store.commitRun(current, 'run-token', [store.itemWrite(item)]));
  assert.equal((await store.item(item.id)).isPublic, false);

  if (pg) {
    await store.update(await store.get(id), { ...current, revision: 'r5' });
    const active = await store.get(id);
    assert.equal(await store.claim(id, active.syncRevision, 'second-run', now + 100), true);
    const guarded = gate(), finish = gate();
    const adapter = new Proxy(db, { get(target, key) {
      if (key !== 'transaction') return Reflect.get(target, key, target);
      return (work: (tx: DBAdapter) => Promise<void>) => target.transaction(tx => work(new Proxy(tx, { get(t, method) {
        if (method !== 'execute') return Reflect.get(t, method, t);
        return async (sql: string, params: unknown[]) => {
          const result = await t.execute(sql, params);
          if (sql.includes("VALUES('guard'") && params.includes('second-run')) { guarded.release(); await finish.wait; }
          return result;
        };
      } })));
    } });
    const run = new SubscriptionStore(adapter).commitRun(active, 'second-run', [...store.guardItem(revoked), store.itemWrite({ ...revoked, isPublic: true })]);
    await guarded.wait;
    let revocationCommitted = false;
    const change = db.execute(store.sql('UPDATE subscription_items SET is_public=0,json=?,revision=? WHERE id=?'), [JSON.stringify({ ...revoked, revision: 'last' }), 'last', item.id]).then(() => { revocationCommitted = true; });
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(revocationCommitted, false, 'item revocation waits for the sync transaction row lock');
    finish.release();
    await Promise.all([run, change]);
    assert.equal((await store.item(item.id)).isPublic, false);
  }
  console.log(`PASS ${db.type}: subscription revision conflicts and in-flight revocation`);

  const monitorId = crypto.randomUUID();
  const params = [monitorId, 'Phase 1', 'http', 'https://phase1.test', 'GET', '200-299', null, 60, 1000, 14, 0, 0, 0, '{}', null, null, 1, null, now, now];
  if (pg) {
    const otherId = crypto.randomUUID();
    const rows = await Promise.all([params, [otherId, ...params.slice(1)]].map(values => db.queryOne<{ num_id: number }>(monitorSQL.postgres.insert + ' RETURNING num_id', values)));
    assert.ok(rows.every(row => Number(row?.num_id) > 0));
    assert.notEqual(rows[0]?.num_id, rows[1]?.num_id);
    await assert.rejects(db.execute('UPDATE monitors SET num_id=$1 WHERE id=$2', [rows[0]!.num_id, otherId]));
  } else await db.execute(monitorSQL.d1.insert, params);
  const monitor = (await db.queryOne<Monitor>(monitorSQL[db.type].byId, [monitorId]))!;
  const old = await loadLiveFresh(env);
  const entry = { st: 1 as const, ts: now, v: 1, code: 200, msg: 'new reading', fails: 0, revision: 'first' };
  const merge = (state: LiveState) => ({ sql: liveStateSQL[db.type].merge, params: ['all', JSON.stringify(state), now] });
  await commitMonitorWrites(db, monitor, now, [merge({ [monitorId]: entry })], old);
  const event = store.write('INSERT INTO events(monitor_id,status,message,created_at) VALUES(?,?,?,?)', [monitorId, 0, 'stale-event', now]);
  await assert.rejects(commitMonitorWrites(db, monitor, now, [merge({ [monitorId]: { ...entry, st: 0 } }), event], old), MonitorChanged);
  assert.equal((await loadLiveFresh(env))[monitorId].st, 1);
  assert.equal((await db.query(store.sql('SELECT id FROM events WHERE monitor_id=?'), [monitorId])).length, 0);
  const fresh = await loadLiveFresh(env);
  const unrelated = { ...old, [crypto.randomUUID()]: entry };
  await db.execute(merge(unrelated).sql, merge(unrelated).params);
  await commitMonitorWrites(db, monitor, now, [merge({ [monitorId]: { ...entry, revision: 'second' } })], fresh);
  console.log(`PASS ${db.type}: same-monitor CAS rolls back live state and alert events`);

  const badWrites = [
    store.write('UPDATE monitors SET name=?,group_id=? WHERE id=?', ['must roll back', 'group-new', monitorId]),
    ...monitorTagWrites(db, monitorId, ['tag-one', 'tag-one']),
  ];
  // Force a join failure after the monitor and its first tag were written.
  badWrites.push(store.write('INSERT INTO monitor_tags(monitor_id,tag_id) VALUES(?,?)', [monitorId, 'tag-one']));
  await assert.rejects(commitMonitorConfiguration(db, monitorId, '{}', now, badWrites));
  const unchanged = (await db.queryOne<Monitor>(monitorSQL[db.type].byId, [monitorId]))!;
  assert.equal(unchanged.name, 'Phase 1'); assert.equal(unchanged.group_id, null);
  assert.equal((await db.query(store.sql('SELECT tag_id FROM monitor_tags WHERE monitor_id=?'), [monitorId])).length, 0);
  await assert.rejects(commitMonitorConfiguration(db, monitorId, '{}', now, [badWrites[0]], { groupId: 'deleted-group', tagIds: ['deleted-tag'] }), MonitorChanged);
  assert.equal((await db.queryOne<Monitor>(monitorSQL[db.type].byId, [monitorId]))?.name, 'Phase 1');
  console.log(`PASS ${db.type}: monitor, group and tags roll back as one write set`);

  await db.execute(liveStateSQL[db.type].upsert, ['sync-meta', JSON.stringify({ retryAt: now + 10 }), now]);
  const claimParams = [JSON.stringify({ retryAt: now + 600 }), now, '2026-12-01', now];
  assert.equal((await db.execute(dailySyncSQL[db.type], claimParams)).rowsAffected, 0);
  await db.execute(liveStateSQL[db.type].upsert, ['sync-meta', JSON.stringify({ retryAt: 0 }), now]);
  assert.equal((await db.execute(dailySyncSQL[db.type], claimParams)).rowsAffected, 1);
  await db.execute(liveStateSQL[db.type].upsert, ['sync-meta', 'broken-json', now]);
  await assert.rejects(db.execute(dailySyncSQL[db.type], claimParams));
  await db.execute(liveStateSQL[db.type].upsert, ['sync-meta', '{}', now]);

  const beforeCorruption = await loadLiveFresh(env);
  const damagedStates = ['{', 'null', '[]', '{"bad":null}', '{"bad":{}}', JSON.stringify({
    [monitorId]: { ...entry, availability: { endMinute: Math.floor(now / 60), minutes: 'broken', daily: null } },
  })];
  for (const damaged of damagedStates) {
    await db.execute(liveStateSQL[db.type].upsert, ['all', damaged, now]);
    await assert.rejects(loadLiveFresh(env));
    await assert.rejects(commitMonitorWrites(db, monitor, now, [merge({ [monitorId]: entry })], {}));
    assert.equal((await db.queryOne<{ json: string }>(liveStateSQL[db.type].read, ['all']))?.json, damaged);
  }
  await db.execute(liveStateSQL[db.type].upsert, ['all', JSON.stringify(beforeCorruption), now]);
  await db.execute(monitorSQL[db.type].uptimeUpsert, [monitorId, '{', now]);
  await assert.rejects(loadUptime(env, [monitorId]));
  await assert.rejects(upsertDay(env, monitorId, { d: '2026-12-01', t: 1, u: 1, w: 0, avg: 1 }));
  assert.equal((await db.queryOne<{ days_json: string }>(monitorSQL[db.type].uptimeDaysForOne, [monitorId]))?.days_json, '{');
  await db.execute(monitorSQL[db.type].deleteUptime, [monitorId]);

  resetSettingsCache();
  await writeSettings(env, { 'site.title': 'SQL authority' });
  await env.CONFIG?.put('settings', JSON.stringify({ 'site.title': 'KV must not win' }));
  resetSettingsCache();
  assert.equal((await readAll(env)).values['site.title'], 'SQL authority');
  const concurrent = await Promise.allSettled([writeSettings(env, { 'site.title': 'one' }), writeSettings(env, { 'site.description': 'two' })]);
  assert.ok(concurrent.some(result => result.status === 'fulfilled'));
  for (const result of concurrent) if (result.status === 'rejected') assert.ok(result.reason instanceof SettingsConflict);
  const stored = await db.queryOne<{ json: string }>("SELECT json FROM runtime_settings WHERE id='main'");
  await db.execute("UPDATE runtime_settings SET json='broken' WHERE id='main'");
  resetSettingsCache();
  await assert.rejects(writeSettings(env, { 'site.title': 'must not overwrite corruption' }));
  await assert.rejects(readAll(env));
  assert.equal((await db.queryOne<{ json: string }>("SELECT json FROM runtime_settings WHERE id='main'"))?.json, 'broken');
  await db.execute(store.sql("UPDATE runtime_settings SET json=? WHERE id='main'"), [stored!.json]);
  resetSettingsCache();
  console.log(`PASS ${db.type}: daily sync TEXT JSON, corrupt storage and SQL-only settings`);

  if (!pg) {
    const originalFetch = globalThis.fetch, started = gate(), finish = gate();
    globalThis.fetch = async () => { started.release(); await finish.wait; return new Response('old probe'); };
    const checking = runMonitorCheck(env, monitor);
    await started.wait;
    const newer = { ...entry, revision: 'preempted', msg: 'newer probe' };
    await db.execute(merge({ [monitorId]: newer }).sql, merge({ [monitorId]: newer }).params);
    finish.release();
    try { assert.equal((await checking).status, 'superseded'); } finally { globalThis.fetch = originalFetch; }
    assert.equal((await loadLiveFresh(env))[monitorId].msg, 'newer probe');
    const pushMonitorId = crypto.randomUUID();
    await db.execute(monitorSQL.d1.insert, [pushMonitorId, 'Phase 1 Push', 'push', '', 'GET', '200-299', null, 60, 1000, 14, 0, 0, 0, '{}', 'push-token', null, 1, null, now, now]);
    invalidateConfig();
    const broken = { ...env, DB: new Proxy(env.DB, { get(target, key) {
      if (key !== 'prepare') return Reflect.get(target, key, target);
      return (sql: string) => { if (sql.includes('push_heartbeats')) throw new Error('push query unavailable'); return target.prepare(sql); };
    } }) };
    await assert.rejects(loadPushHeartbeats(broken), /push query unavailable/);
    const before = await loadLiveFresh(env);
    await assert.rejects(runClaimedTick(broken, now + 1000, 'owner', async () => {}, new ExternalRequestBudget()), /push query unavailable/);
    assert.deepEqual(await loadLiveFresh(env), before);
    console.log('PASS d1: probe-in-flight CAS and Push read failures never advance DOWN');
  }
}
