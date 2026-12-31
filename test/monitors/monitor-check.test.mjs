import { applyD1Migrations } from '../helpers/apply-d1-migrations.mjs';
/* 通过实际 API 和 D1 验证立即检查的拒绝条件、持久化及维护期通知抑制。
 * Use the API and D1 to check on-demand check refusals, persistence, and notification suppression during maintenance. */
import assert from 'node:assert/strict';
import { Miniflare } from 'miniflare';
import { build } from 'esbuild';
import { readFileSync, readdirSync } from 'node:fs';

const ADMIN_TOKEN = 'monitor-check-token';

const HARNESS = `
import { api } from './backends/worker/src/api';
import { runTick } from './backends/worker/src/lib/jobs/tick.ts';
import { D1Adapter } from './backends/worker/src/lib/db/d1.ts';

/**
 * The injected transport.
 *
 * Every check goes through the global fetch - the target request, the redirects
 * behind it and the DoH lookups the add-ons would run. Replacing it here is what
 * keeps the file deterministic: this machine sits behind a proxy in TUN/fake-IP
 * mode, so a real request to example.com measures the proxy, not the code.
 *
 * \`hits\` is the record of what was asked for, which is how "the interval was not
 * consulted" is asserted as an observable fact rather than as a promise.
 *
 * 注入的传输：目标请求、重定向及附加检查可能执行的 DoH 查询均经过全局 fetch。
 * 替换后测试可重复；此机器位于 TUN/fake-IP 代理后，实际请求 example.com 测量的是代理而非代码。
 * hits 记录请求，以可观察事实断言检查未参考间隔，而非只依赖承诺。
 */
let hits = 0;
let plan = null;
let clock = null;
const realNow = Date.now;
Date.now = () => clock ?? realNow();
let paired = false;
let pairReads = 0;
let pairGate;
let releasePair;
let heldProbe;
let heldConfiguration;
const commit = D1Adapter.prototype.commit;
D1Adapter.prototype.commit = async function(writes) {
  if (heldConfiguration && writes.some(write => write.sql.startsWith('UPDATE monitors SET') && write.params?.at(-1) === heldConfiguration.id)) {
    const held = heldConfiguration;
    heldConfiguration = null;
    held.started();
    await held.wait;
  }
  return commit.call(this, writes);
};
const queryOne = D1Adapter.prototype.queryOne;
D1Adapter.prototype.queryOne = async function(sql, params) {
  const result = await queryOne.call(this, sql, params);
  if (paired && sql === 'SELECT json FROM live_state WHERE id = ?') {
    pairReads++;
    if (pairReads === 2) { paired = false; releasePair(); }
    await pairGate;
  }
  return result;
};
globalThis.fetch = async (url, init) => {
  hits++;
  const target = String(url);
  if (heldProbe && target.includes('/lifecycle')) {
    heldProbe.started();
    await heldProbe.wait;
    return new Response('healthy');
  }
  if (plan === 'slow') { await new Promise((resolve) => setTimeout(resolve, 10)); return new Response('healthy', { status: 200 }); }
  if (plan === 'ok') return new Response('healthy', { status: 200 });
  if (plan === 'down') return new Response('boom', { status: 500 });
  if (plan === 'hang') return new Promise(() => {});
  // The DoH resolver the DNS add-on would use. No monitor here enables it, but a
  // route that accidentally ran an add-on would reach this branch and the URL in
  // the message says so.
  // DNS 附加检查使用的 DoH 解析器。本文件没有监控启用它；若路由误运行附加检查，
  // 会进入此分支，消息中的 URL 能指出问题。
  throw new Error('unexpected request: ' + target);
};

export default {
  async fetch(req, env, ctx) {
    const p = new URL(req.url).pathname;
    const json = (o) => Response.json(o);

    if (p === '/__clock') {
      clock = Date.parse(new URL(req.url).searchParams.get('at'));
      return json({ now: clock });
    }
    if (p === '/__tick') return json(await runTick(env, Math.floor(Date.now() / 1000)));
    if (p === '/__dependency-race') {
      const params = new URL(req.url).searchParams;
      const child = params.get('child');
      const parent = params.get('parent');
      let started, release;
      const ready = new Promise(resolve => { started = resolve; });
      heldConfiguration = { id: child, started, wait: new Promise(resolve => { release = resolve; }) };
      const update = (id, parentId) => api.fetch(new Request('http://localhost/api/monitors/' + id, {
        method: 'PUT', headers: { authorization: 'Bearer ' + env.ADMIN_TOKEN, 'content-type': 'application/json' },
        body: JSON.stringify({ options_json: { alert_parent_monitor_id: parentId } }),
      }), env, ctx);
      const checking = update(child, parent);
      await ready;
      let changed;
      try {
        changed = params.get('mode') === 'delete'
          ? await api.fetch(new Request('http://localhost/api/monitors/' + parent, { method: 'DELETE', headers: { authorization: 'Bearer ' + env.ADMIN_TOKEN } }), env, ctx)
          : await update(parent, child);
      } finally { release(); }
      const response = await checking;
      return json({ mutation: changed.status, check: response.status, body: await response.json() });
    }
    if (p === '/__lifecycle') {
      const params = new URL(req.url).searchParams;
      const id = params.get('id');
      let started, release;
      const ready = new Promise((resolve) => { started = resolve; });
      heldProbe = { started, wait: new Promise((resolve) => { release = resolve; }) };
      const checking = api.fetch(new Request('http://localhost/api/monitors/' + id + '/check', {
        method: 'POST', headers: { authorization: 'Bearer ' + env.ADMIN_TOKEN },
      }), env, ctx);
      await ready;
      const mode = params.get('mode');
      const changed = await api.fetch(new Request('http://localhost/api/monitors/' + id, {
        method: mode === 'delete' ? 'DELETE' : 'PUT',
        headers: { authorization: 'Bearer ' + env.ADMIN_TOKEN, 'content-type': 'application/json' },
        ...(mode === 'delete' ? {} : { body: JSON.stringify(mode === 'pause' ? { active: 0 } : { target: 'https://example.test/changed' }) }),
      }), env, ctx);
      release();
      const response = await checking;
      heldProbe = null;
      return json({ mutation: changed.status, check: response.status, body: await response.json() });
    }
    if (p === '/__pair') {
      paired = true;
      pairReads = 0;
      pairGate = new Promise((resolve) => { releasePair = resolve; });
      const ids = new URL(req.url).searchParams.get('ids').split(',');
      const responses = await Promise.all(ids.map((id) => api.fetch(new Request('http://localhost/api/monitors/' + id + '/check', {
        method: 'POST', headers: { authorization: 'Bearer ' + env.ADMIN_TOKEN },
      }), env, ctx)));
      return json({ readings: await Promise.all(responses.map((response) => response.json())), reads: pairReads });
    }

    if (p === '/__plan') {
      plan = new URL(req.url).searchParams.get('mode');
      hits = 0;
      return json({ ok: true, plan });
    }
    if (p === '/__hits') return json({ hits });

    return api.fetch(req, env, ctx);
  },
};
`;

async function harness() {
  const built = await build({
    stdin: { contents: HARNESS, resolveDir: process.cwd(), loader: 'ts' },
    bundle: true,
    format: 'esm',
    write: false,
    target: 'es2022',
    logLevel: 'error',
    plugins: [
      {
        name: 'stub-workers-modules',
        setup(b) {
          // The transport is the global fetch; sockets are only reached by tcp
          // and ssl checks, and no monitor in this file uses either.
          // 传输使用全局 fetch；只有 TCP 和 SSL 检查会访问 socket，本文件没有监控使用它们。
          b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: 'cloudflare:workers', external: true })); b.onResolve({ filter: /^cloudflare:sockets$/ }, () => ({ path: 'sockets', namespace: 'stub' }));
          b.onResolve({ filter: /^postgres$/ }, () => ({ path: 'postgres-stub', namespace: 'pgstub' }));
          b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
            contents: 'export const connect = () => { throw new Error("sockets are stubbed in this test bundle"); };',
          }));
          b.onLoad({ filter: /.*/, namespace: 'pgstub' }, () => ({
            contents: 'export default function postgres() { throw new Error("postgres is stubbed in this test bundle"); }',
          }));
        },
      },
    ],
  });

  const mf = new Miniflare({
    modules: true,
    script: built.outputFiles[0].text,
    compatibilityDate: '2025-01-01',
    bindings: { ADMIN_TOKEN },
    d1Databases: { DB: 'monitor-check-test' }, kvNamespaces: { CONFIG: 'monitor-check-config' },
    // Analytics Engine has no local emulation; the binding only needs to accept
    // writeDataPoint(), and the manual-check path calls it best-effort.
    // Analytics Engine 无本地模拟；绑定只需接受 writeDataPoint()，手动检查路径尽力调用它。
    analyticsEngineDatasets: { UPTIME: { dataset: 'uptime_heartbeats' } },
  });

  const db = await mf.getD1Database('DB');
  await applyD1Migrations(db);
  return { mf, db };
}

const { mf, db } = await harness();
const origin = 'http://localhost';

let pass = 0;
let fail = 0;

function check(label, cond, detail) {
  cond ? pass++ : fail++;
  console.log(`  ${cond ? 'PASS' : 'FAIL'}  ${label}`);
  if (!cond && detail !== undefined) console.log(`        ${JSON.stringify(detail)}`);
}

async function req(path, init) {
  const res = await mf.dispatchFetch(origin + path, init);
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, json: body };
}

const authed = { authorization: `Bearer ${ADMIN_TOKEN}`, 'content-type': 'application/json' };

/** Set the fake transport's next answer. / 设置模拟传输的下一次响应。 */
async function plan(mode) {
  await mf.dispatchFetch(`${origin}/__plan?mode=${mode}`);
}

async function hits() {
  return (await (await mf.dispatchFetch(`${origin}/__hits`)).json()).hits;
}

const now = Math.floor(Date.now() / 1000);

/** Insert a monitor directly: the route under test reads rows, it does not create them. / 直接插入监控；被测路由读取而非创建数据行。 */
async function seedMonitor(id, over) {
  const row = Object.assign({
    id,
    name: id,
    type: 'http',
    target: 'https://example.test/health',
    method: 'GET',
    expected_status: '200-299',
    keyword: null,
    interval_sec: 3600,
    timeout_ms: 2000,
    warn_days: 14,
    check_ssl: 0,
    check_domain: 0,
    check_dns: 0,
    options_json: '{}',
    push_token: null,
    agent_id: null,
    group_id: null,
    active: 1,
    created_at: now,
    updated_at: now,
  }, over);
  await db.prepare(
    `INSERT INTO monitors (id, name, type, target, method, expected_status, keyword,
       interval_sec, timeout_ms, warn_days, check_ssl, check_domain, check_dns,
       options_json, push_token, agent_id, group_id, active, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    row.id, row.name, row.type, row.target, row.method, row.expected_status, row.keyword,
    row.interval_sec, row.timeout_ms, row.warn_days, row.check_ssl, row.check_domain, row.check_dns,
    row.options_json, row.push_token, row.agent_id, row.group_id, row.active, row.created_at, row.updated_at,
  ).run();
}

async function liveEntry(id) {
  const row = await db.prepare("SELECT json FROM live_state WHERE id = 'all'").first();
  if (!row) return undefined;
  return JSON.parse(row.json)[id];
}

async function ringFor(id) {
  const row = await db.prepare('SELECT json FROM heartbeat_ring WHERE id = ?').bind(id).first();
  return row ? JSON.parse(row.json) : [];
}

async function eventsFor(id) {
  return (await db.prepare('SELECT status, message FROM events WHERE monitor_id = ? ORDER BY created_at').bind(id).all()).results;
}

async function count(sql, ...params) {
  const row = await db.prepare(sql).bind(...params).first();
  return row.n;
}

// ---------------------------------------------------------------- 404
// 未找到 / Not found

console.log('\n404: an unknown id is refused, and nothing is written');
{
  await plan('ok');
  const before = await count("SELECT COUNT(*) AS n FROM live_state");
  const r = await req('/api/monitors/no-such-monitor/check', { method: 'POST', headers: authed });
  check('unknown id is 404', r.status === 404, r);
  check('and uses the not_found code', r.json?.error === 'not_found', r.json);
  check('no live_state row was created', await count("SELECT COUNT(*) AS n FROM live_state") === before);
  check('and no check was run', await hits() === 0);
}

// ---------------------------------------------------------------- paused
// 已暂停 / Paused

console.log('\n409: a paused monitor is refused rather than silently checked');
{
  const id = 'paused-monitor';
  await seedMonitor(id, { active: 0, name: 'paused monitor' });
  await plan('ok');
  const r = await req(`/api/monitors/${id}/check`, { method: 'POST', headers: authed });
  check('paused monitor is 409', r.status === 409, r);
  check('with a stable code the console can branch on', r.json?.error === 'monitor_paused', r.json);
  check('the transport was never called', await hits() === 0);
  check('and live_state is untouched', (await liveEntry(id)) === undefined);
}

// ---------------------------------------------------------------- push / agent
// Push 与 Agent / Push and Agent

console.log('\n409: types with nothing to probe are refused, not fabricated');
{
  await seedMonitor('push-monitor', { type: 'push', target: '', push_token: 'push-secret' });
  await db.prepare("INSERT INTO agents(id,name,token,created_at,updated_at) VALUES('agent-secret','Machine','secret',1,1)").run();
  await seedMonitor('agent-monitor', { type: 'agent', target: '', agent_id: 'agent-secret' });
  await seedMonitor('agent-sourced', {
    type: 'http',
    options_json: JSON.stringify({ check_source: { type: 'agent', agent_id: '00000000-0000-4000-8000-000000000001' } }),
  });
  await plan('ok');

  const push = await req('/api/monitors/push-monitor/check', { method: 'POST', headers: authed });
  check('push is 409', push.status === 409, push);
  check('with push_not_probeable', push.json?.error === 'push_not_probeable', push.json);
  check('push wrote no reading', (await liveEntry('push-monitor')) === undefined);

  const agent = await req('/api/monitors/agent-monitor/check', { method: 'POST', headers: authed });
  check('agent is 409', agent.status === 409, agent);
  check('with agent_not_probeable', agent.json?.error === 'agent_not_probeable', agent.json);
  check('agent wrote no reading', (await liveEntry('agent-monitor')) === undefined);

  /**
   * An http row whose check_source is an agent: the probe belongs to the agent,
   * on its own schedule. Running it from the Worker would bypass the source the
   * operator chose and duplicate a probe the agent is already doing.
   * HTTP 行的 check_source 指向 Agent：探测由 Agent 按自己的计划执行。
   * Worker 若自行执行，会绕过操作员选择的来源并重复 Agent 已在做的探测。
   */
  const sourced = await req('/api/monitors/agent-sourced/check', { method: 'POST', headers: authed });
  check('agent-sourced http is 409', sourced.status === 409, sourced);
  check('with agent_source_not_probeable', sourced.json?.error === 'agent_source_not_probeable', sourced.json);

  check('none of the three reached the transport', await hits() === 0);
}

// ---------------------------------------------------------------- success
// 成功 / Success

console.log('\npersistence: a successful check writes what a tick writes');
{
  const id = 'healthy-monitor';
  await seedMonitor(id, { name: 'healthy', interval_sec: 3600 });
  await plan('ok');

  const r = await req(`/api/monitors/${id}/check`, { method: 'POST', headers: authed });
  check('the check succeeds', r.status === 200, r);
  check('ok:true', r.json?.ok === true, r.json);
  check('the monitor id is echoed', r.json?.monitor_id === id, r.json);
  check('the persisted badge is UP', r.json?.status === 1, r.json);
  check('the primary verdict is reported alongside', r.json?.primary?.status === 1, r.json);
  check('latency is a number', typeof r.json?.latencyMs === 'number' && r.json.latencyMs >= 0, r.json);
  check('the message is carried', typeof r.json?.message === 'string', r.json);

  const entry = await liveEntry(id);
  check('live_state carries the reading', entry?.st === 1, entry);
  check('live_state records when it ran', typeof entry?.ts === 'number' && entry.ts > 0, entry);
  check('live_state keeps a stable status for the retry logic', entry?.stable_st === 1, entry);

  const ring = await ringFor(id);
  check('the heartbeat ring got a point', ring.length === 1, ring);
  check('the ring point records the real status', ring[0]?.up === 1, ring[0]);
  check('the ring point plots the latency', typeof ring[0]?.ms === 'number', ring[0]);

  const availability = entry?.availability;
  check('the availability window was opened', Boolean(availability), availability);
  check('with one observed minute', availability?.endMinute === Math.floor(r.json.checked_at / 60), availability);
  const packed = typeof availability?.minutes === 'string' && availability.minutes.startsWith('v1:');
  check('stored in the packed window format', packed, typeof availability?.minutes);

  /**
   * A first-ever reading is not a transition, so no event row. That matches the
   * tick: announcing every monitor as UP on its first sighting would bury real
   * transitions in noise.
   * 首次读数不是状态转换，因此不产生事件行，与 tick 一致；首次看到每个监控都公告 UP 会淹没真实转换。
   */
  check('a first reading writes no event', (await eventsFor(id)).length === 0);

  /**
   * The interval is 3600s and the monitor was just checked. A due-filter check
   * would refuse; "check now" must not, which the second call proves.
   * 间隔为 3600 秒且刚检查过；按到期时间过滤会拒绝，但“立即检查”不能拒绝，第二次调用验证这一点。
   */
  await plan('ok');
  const second = await req(`/api/monitors/${id}/check`, { method: 'POST', headers: authed });
  check('a second check runs despite the 3600s interval', second.status === 200, second);
  check('and it really probed', await hits() === 1);
  const afterSecond = await liveEntry(id);
  check('the second reading replaced the first', afterSecond?.ts >= r.json.checked_at, afterSecond);
  /**
   * The stored ring holds transitions only: a second UP reading is not one, so
   * the row keeps its single point. The per-check view comes from the expanded
   * history instead, which keeps every evaluated minute.
   * 存储的环只记录状态变化：第二次仍是 UP，不构成变化，因此行里仍只有一点。
   * 逐次检查的视图来自展开后的历史，它保留每个已评估的分钟。
   */
  const ringAfter = await ringFor(id);
  check(
    'a repeated UP reading is not a ring transition',
    ringAfter.length === 1 && ringAfter[0]?.t === r.json.checked_at,
    { ring: ringAfter, first: r.json.checked_at },
  );

  /**
   * `/api/overview` is the console's single round trip. It must reflect the
   * reading without any cache-busting query, which is what `invalidateLive`
   * inside the check path is for.
   * /api/overview 是控制台单次往返接口，无需缓存破坏查询参数也必须反映读数；
   * 检查路径中的 invalidateLive 即为此目的。
   */
  const overview = await req('/api/overview', { headers: authed });
  const row = overview.json?.monitors?.find((m) => m.id === id);
  check('overview shows the new status', row?.st === 1, row);
  // The second check's latency, not the first's: the overview reads what the
  // latest write put there.
  // 显示第二次检查而非第一次的延迟：overview 读取最新写入。
  check('overview shows the latest latency', row?.v === second.json.latencyMs, { row: row?.v, latest: second.json.latencyMs });
  check('overview counts it as up', overview.json?.counts?.up >= 1, overview.json?.counts);
}

// ---------------------------------------------------------------- transition
// 状态转换 / Transition

console.log('\ntransition: a changed badge writes an event and queues an alert');
{
  const id = 'flipping-monitor';
  await seedMonitor(id, { name: 'flipping' });
  /**
   * A previous reading two failures into the retry budget, so this check is the
   * one that settles to DOWN. A first failure would land as PENDING (4), and
   * PENDING transitions deliberately do not notify - which would make the alert
   * assertion below pass for the wrong reason.
   * 先前读数已消耗两次失败预算，因此本次检查确定为 DOWN。首次失败为 PENDING (4)，
   * PENDING 转换有意不通知，否则下方告警断言会因错误原因通过。
   */
  await db.prepare("UPDATE live_state SET json = ?, updated_at = ? WHERE id = 'all'")
    .bind(JSON.stringify({ [id]: { st: 4, ts: now - 60, v: 10, code: 200, msg: '', fails: 2, stable_st: 1 } }), now - 60)
    .run();
  await db.prepare(
    "INSERT INTO notifications (id, name, type, config_json, active, created_at, updated_at) VALUES (?, ?, 'webhook', ?, 1, ?, ?)",
  ).bind('check-hook', 'check hook', JSON.stringify({ url: 'https://hooks.example.test/check' }), now, now).run();

  await plan('down');
  const r = await req(`/api/monitors/${id}/check`, { method: 'POST', headers: authed });
  check('a failing check still succeeds as a request', r.status === 200, r);
  /**
   * The third consecutive failure settles to DOWN, the same rule `buildReading`
   * applies to a scheduled check - this is the "retry budget spent" transition.
   * 连续第三次失败确定为 DOWN，与 buildReading 对定时检查的规则一致，即“重试预算耗尽”的转换。
   */
  check('the persisted badge settles to DOWN', r.json?.status === 0, r.json);
  check('the raw verdict is DOWN too', r.json?.primary?.status === 0, r.json);
  check('a transition was reported', r.json?.event === true, r.json);
  check('and an alert was queued', r.json?.notified === true, r.json);

  const events = await eventsFor(id);
  check('the event log has the transition', events.length === 1, events);
  check('with the settled DOWN status', events[0]?.status === 0, events[0]);
  check(
    'the outbox holds one row for the unscoped channel',
    await count("SELECT COUNT(*) AS n FROM pending_notifications WHERE event_id LIKE ?", `${id}:%`) === 1,
  );
}

// ---------------------------------------------------------------- maintenance
// 维护窗口 / Maintenance

console.log('\nmaintenance: the alert is held, the reading is still written');
{
  const id = 'window-monitor';
  await seedMonitor(id, { name: 'window' });
  // Two failures already spent, so this check settles to DOWN and *would* page.
  // 已消耗两次失败预算，本次会确定为 DOWN，原本应发出告警。
  await db.prepare("UPDATE live_state SET json = ?, updated_at = ? WHERE id = 'all'")
    .bind(JSON.stringify({ [id]: { st: 4, ts: now - 60, v: 10, code: 200, msg: '', fails: 2, stable_st: 1 } }), now - 60)
    .run();

  /* 通过设置 API 清除缓存；每日窗口在 UTC 23:59 的边界单独处理。
   * Write through the settings API to clear its cache; handle the UTC 23:59 window boundary separately. */
  const nowMinutes = new Date().getUTCHours() * 60 + new Date().getUTCMinutes();
  if (nowMinutes === 23 * 60 + 59) {
    console.log('  SKIP  the run landed in 23:59 UTC, the one minute a 00:00-23:59 window excludes');
  } else {
    const window = { kind: 'weekly', day: new Date().getUTCDay(), start: '00:00', end: '23:59' };
    const saved = await req('/api/admin/settings', {
      method: 'PUT',
      headers: authed,
      body: JSON.stringify({ 'maintenance.scheduleEnabled': true, 'alerts.maintenanceWindows': [window] }),
    });
    check('the maintenance window was stored', saved.status === 200, saved);

    try {
      await plan('down');
      const r = await req(`/api/monitors/${id}/check`, { method: 'POST', headers: authed });
      check('the check still runs inside the window', r.status === 200, r);
      check('and reports the window held the alert', r.json?.maintenance === true, r.json);
      check('nothing was queued', r.json?.notified === false, r.json);

      const entry = await liveEntry(id);
      check('live_state still carries the failing reading', entry?.st === 0, entry);
      const events = await eventsFor(id);
      check('the transition is still in the event log', events.length === 1, events);
      check(
        'but the outbox is empty',
        await count("SELECT COUNT(*) AS n FROM pending_notifications WHERE event_id LIKE ?", `${id}:%`) === 0,
      );
    } finally {
      await req('/api/admin/settings/alerts.maintenanceWindows', { method: 'DELETE', headers: authed });
      await req('/api/admin/settings/maintenance.scheduleEnabled', { method: 'DELETE', headers: authed });
    }
  }
}

// ---------------------------------------------------------------- interval
// 检查间隔 / Interval

console.log('\ninterval: "check now" does not wait for the due filter');
{
  const id = 'fresh-monitor';
  // A reading stamped one second ago and a 3600s interval: due-filter logic
  // would leave this monitor alone for another hour.
  // 读数时间是一秒前、间隔为 3600 秒；到期过滤会让该监控再等待约一小时。
  await seedMonitor(id, { name: 'fresh', interval_sec: 3600 });
  await db.prepare("UPDATE live_state SET json = ?, updated_at = ? WHERE id = 'all'")
    .bind(JSON.stringify({ [id]: { st: 1, ts: now, v: 10, code: 200, msg: '', fails: 0 } }), now)
    .run();
  await plan('ok');
  const r = await req(`/api/monitors/${id}/check`, { method: 'POST', headers: authed });
  check('the check runs anyway', r.status === 200, r);
  check('the transport was called once', await hits() === 1);
  const entry = await liveEntry(id);
  check('the reading was refreshed', entry?.ts >= now, entry);
}

// ---------------------------------------------------------------- auth
// 认证 / Authentication

console.log('\nauth: the route sits behind the same gate as the rest of the console');
{
  const r = await req('/api/monitors/healthy-monitor/check', { method: 'POST' });
  check('no token is 401', r.status === 401, r);
}

console.log('\nfirst abnormal readings notify once');
await req('/api/admin/settings', { method: 'PUT', headers: authed, body: JSON.stringify({ 'monitor.defaultRetries': 1 }) });
{
  await seedMonitor('first-down');
  await plan('down');
  const first = await req('/api/monitors/first-down/check', { method: 'POST', headers: authed });
  const second = await req('/api/monitors/first-down/check', { method: 'POST', headers: authed });
  check('a first failure is recorded and queued', first.json?.status === 0 && first.json.event && first.json.notified, first);
  check('a persistent failure does not create another alert', second.json?.notified === false && (await eventsFor('first-down')).length === 1, second);

  await seedMonitor('first-warning', { options_json: JSON.stringify({ maxLatencyMs: 1 }) });
  await plan('slow');
  const warning = await req('/api/monitors/first-warning/check', { method: 'POST', headers: authed });
  check('a first slow response is WARN and queued', warning.json?.status === 2 && warning.json.notified, warning);
  for (let round = 0; round < 3; round++) {
    const continued = await req('/api/monitors/first-warning/check', { method: 'POST', headers: authed });
    check('continued slow responses stay WARN without duplicate alerts', continued.json?.status === 2 && !continued.json.notified, continued);
  }
}

console.log('\nconcurrent checks preserve both monitors');
{
  for (const id of ['parallel-a', 'parallel-b']) {
    await seedMonitor(id);
    await plan('ok');
    await req('/api/monitors/' + id + '/check', { method: 'POST', headers: authed });
  }
  await plan('down');
  const pair = await req('/__pair?ids=parallel-a,parallel-b');
  check('both checks read the same starting state', pair.json.reads === 2, pair);
  check('both checks return DOWN', pair.json.readings.every((reading) => reading.status === 0), pair);
  check('both DOWN readings remain in live_state', (await liveEntry('parallel-a')).st === 0 && (await liveEntry('parallel-b')).st === 0);
}

console.log('\nmaintenance end reconciles the current condition');
{
  await req('/__clock?at=2026-10-26T02%3A10%3A00Z');
  await seedMonitor('still-down-after-maintenance', { interval_sec: 3600 });
  await plan('ok');
  await req('/api/monitors/still-down-after-maintenance/check', { method: 'POST', headers: authed });
  await req('/api/admin/settings', { method: 'PUT', headers: authed, body: JSON.stringify({
    'alerts.maintenanceWindows': [{ kind: 'weekly', day: 1, start: '02:00', end: '02:15' }],
    'maintenance.scheduleEnabled': true,
  }) });
  await plan('down');
  const inside = await req('/api/monitors/still-down-after-maintenance/check', { method: 'POST', headers: authed });
  check('maintenance holds the alert and marks it pending', !inside.json.notified && (await liveEntry('still-down-after-maintenance')).alert_pending === true, inside);
  await req('/__clock?at=2026-10-26T02%3A16%3A00Z');
  await req('/__tick');
  const after = await liveEntry('still-down-after-maintenance');
  check('the minute after maintenance rechecks an hourly monitor', after.ts === Date.parse('2026-10-26T02:16:00Z') / 1000, after);
  check('the persistent outage queues its current condition', await count("SELECT COUNT(*) AS n FROM pending_notifications WHERE event_id LIKE ?", 'still-down-after-maintenance:maintenance-ended@%') === 1);
  check('the maintenance marker is cleared', after.alert_pending === undefined, after);
  await req('/__clock?at=2026-10-26T02%3A17%3A00Z');
  await req('/__tick');
  check('later ticks do not queue another maintenance-end alert', await count("SELECT COUNT(*) AS n FROM pending_notifications WHERE event_id LIKE ?", 'still-down-after-maintenance:maintenance-ended@%') === 1);
  await req('/api/admin/settings/alerts.maintenanceWindows', { method: 'DELETE', headers: authed });
}

console.log('\npush deadlines run independently of the reporting interval');
{
  await req('/__clock?at=2026-10-26T06%3A00%3A00Z');
  await seedMonitor('hourly-push', { type: 'push', target: '', push_token: 'hourly-push-secret', interval_sec: 3600 });
  await req('/api/public/push/hourly-push', { method: 'POST', headers: { authorization: 'Bearer hourly-push-secret' } });
  await plan('ok');
  await req('/__tick');
  check('a received push starts UP', (await liveEntry('hourly-push')).st === 1);
  await req('/__clock?at=2026-10-26T07%3A01%3A00Z');
  await req('/__tick');
  check('the first minute past the deadline is DOWN', (await liveEntry('hourly-push')).st === 0, await liveEntry('hourly-push'));
  await req('/api/public/push/hourly-push', { method: 'POST', headers: { authorization: 'Bearer hourly-push-secret' } });
  await req('/__clock?at=2026-10-26T07%3A02%3A00Z');
  await req('/__tick');
  check('a new push restores UP on the next minute', (await liveEntry('hourly-push')).st === 1, await liveEntry('hourly-push'));
}

console.log('\ndefault timeout matches monitor validation');
{
  const invalid = await req('/api/admin/settings', { method: 'PUT', headers: authed, body: JSON.stringify({ 'monitor.defaultTimeoutMs': 120000 }) });
  check('the settings API rejects unsupported timeout defaults', invalid.status === 400, invalid);
  await req('/api/admin/settings', { method: 'PUT', headers: authed, body: JSON.stringify({ 'monitor.defaultTimeoutMs': 60000 }) });
  const created = await req('/api/monitors', { method: 'POST', headers: authed, body: JSON.stringify({ name: 'timeout boundary', type: 'http', target: 'https://example.test', timeout_ms: 60000 }) });
  check('the maximum default is accepted by monitor creation', created.status === 201, created);
  const saved = await db.prepare('SELECT timeout_ms FROM monitors WHERE id=?').bind(created.json.id).first();
  check('the saved timeout is the configured value', saved.timeout_ms === 60000, saved);
}

console.log('\nlifecycle: stale checks cannot recreate deleted or changed monitor data');
for (const mode of ['delete', 'pause', 'change']) {
  const id = `lifecycle-${mode}`;
  await seedMonitor(id, { target: 'https://example.test/lifecycle' });
  const result = await req(`/__lifecycle?id=${id}&mode=${mode}`);
  check(`${mode} succeeds while the target is pending`, result.json.mutation === 200, result);
  check(`${mode} supersedes the in-flight check`, result.json.check === 409 && result.json.body.error === 'monitor_changed', result);
  check(`${mode} writes no live state`, await liveEntry(id) === undefined);
  check(`${mode} writes no ring history`, await count('SELECT COUNT(*) AS n FROM heartbeat_ring WHERE id=?', id) === 0);
}

console.log('\nprobe source validation is identical for create, edit and test');
{
  const id = 'source-validation';
  const body = { name: id, type: 'http', target: 'https://example.test' };
  await seedMonitor(id, body);
  for (const check_source of [{ type: 'server' }, { type: 'worker', agent_id: 'extra' }, { type: 'agent', agent_id: 'bad' }, null]) {
    for (const [method, path] of [['POST', '/api/monitors'], ['PUT', '/api/monitors/' + id], ['POST', '/api/monitors/check']]) {
      const result = await req(path, { method, headers: authed, body: JSON.stringify({ ...body, options_json: { check_source } }) });
      assert.equal(result.status, 400, JSON.stringify(result));
      assert.equal(result.json.error, 'check_source_invalid');
    }
  }
  for (const [type, error] of [['push', 'options_json_invalid'], ['agent', 'agent_options_invalid']]) {
    const result = await req('/api/monitors/check', { method: 'POST', headers: authed,
      body: JSON.stringify({ name: id, type, target: '', options_json: { check_source: { type: 'server' } } }) });
    assert.equal(result.json.error, error);
  }
}

console.log('\nper-monitor alert options round-trip and reject invalid values');
for (const type of ['http', 'push']) {
  const options = { alert_fail_threshold: 2, alert_recovery_threshold: 2, alert_repeat_interval_sec: 60 };
  const body = { name: `alert options ${type}`, type, target: type === 'http' ? 'https://example.test' : '', options_json: options };
  const created = await req('/api/monitors', { method: 'POST', headers: authed, body: JSON.stringify(body) });
  assert.equal(created.status, 201, JSON.stringify(created));
  const id = created.json.id;
  for (const [field, min, max] of [['alert_fail_threshold', 1, 10], ['alert_recovery_threshold', 1, 10], ['alert_repeat_interval_sec', 0, 604800]]) {
    for (const value of [null, true, '2', [], {}, min - 1, max + 1, 1.5]) {
      for (const [method, path] of [['POST', '/api/monitors'], ['PUT', `/api/monitors/${id}`], ['POST', '/api/monitors/check']]) {
        const invalid = await req(path, { method, headers: authed, body: JSON.stringify({ ...body, options_json: { [field]: value } }) });
        assert.equal(invalid.status, 400, JSON.stringify(invalid));
        assert.equal(invalid.json.error, `${field}_invalid`);
      }
    }
    for (const value of [min, max]) {
      const saved = await req(`/api/monitors/${id}`, { method: 'PUT', headers: authed, body: JSON.stringify({ options_json: JSON.stringify({ [field]: value }) }) });
      assert.equal(saved.status, 200, JSON.stringify(saved));
    }
  }
  await req(`/api/monitors/${id}`, { method: 'PUT', headers: authed, body: JSON.stringify({ name: 'keep alert options' }) });
  const listed = await req('/api/monitors', { headers: authed });
  assert.deepEqual(JSON.parse(listed.json.monitors.find(row => row.id === id).options_json), { alert_repeat_interval_sec: 604800 });
  await req(`/api/monitors/${id}`, { method: 'PUT', headers: authed, body: JSON.stringify({ options_json: {} }) });
  const reset = await db.prepare('SELECT options_json FROM monitors WHERE id=?').bind(id).first();
  assert.equal(JSON.parse(reset.options_json).alert_repeat_interval_sec, undefined);
}

console.log('\nper-monitor thresholds and repeat intervals on manual and scheduled checks');
{
  const selected = await req('/api/notifications', { method: 'POST', headers: authed, body: JSON.stringify({ name: 'alert policy route', type: 'webhook', config: { url: 'https://hooks.example.test/policy' } }) });
  assert.equal(selected.status, 201, JSON.stringify(selected));
  const channelId = selected.json.id;
  const options = { alert_fail_threshold: 2, alert_recovery_threshold: 2, alert_repeat_interval_sec: 60, notificationChannelIds: [channelId] };
  await seedMonitor('alert-policy', { options_json: JSON.stringify(options) });
  const at = async time => req('/__clock?at=' + encodeURIComponent(`2026-10-27T${time}Z`));
  const reading = async (mode, status, notified) => {
    await plan(mode);
    const result = await req('/api/monitors/alert-policy/check', { method: 'POST', headers: authed });
    assert.equal(result.status, 200, JSON.stringify(result));
    assert.equal(result.json.status, status);
    assert.equal(result.json.notified, notified);
    return result.json;
  };
  await at('08:00:00');
  await reading('down', 4, false);
  await reading('down', 0, true);
  await at('08:00:59');
  await reading('down', 0, false);
  await at('08:01:00');
  assert.equal((await reading('down', 0, true)).event, false);
  await reading('ok', 0, false);
  await reading('down', 0, false);
  await reading('ok', 0, false);
  await reading('ok', 1, true);
  const pending = await db.prepare("SELECT channel_id, payload_json FROM pending_notifications WHERE event_id LIKE 'alert-policy:%'").all();
  assert.equal(pending.results.length, 3);
  assert.ok(pending.results.every(row => row.channel_id === channelId));
  assert.equal(pending.results.filter(row => JSON.parse(row.payload_json).event.eventKey === 'repeat').length, 1);

  await seedMonitor('scheduled-alert-policy', { interval_sec: 60, options_json: JSON.stringify(options) });
  await plan('down');
  await req('/__tick');
  assert.equal((await liveEntry('scheduled-alert-policy')).st, 4);
  await at('08:02:00');
  await req('/__tick');
  assert.equal((await liveEntry('scheduled-alert-policy')).st, 0);
  await plan('ok');
  await at('08:03:00');
  await req('/__tick');
  assert.equal((await liveEntry('scheduled-alert-policy')).st, 0);
  await at('08:04:00');
  await req('/__tick');
  assert.equal((await liveEntry('scheduled-alert-policy')).st, 1);

  await seedMonitor('push-alert-policy', { type: 'push', target: '', push_token: 'push-policy-token', options_json: JSON.stringify(options) });
  const push = async status => req('/api/public/push/push-alert-policy', { method: 'POST', headers: { authorization: 'Bearer push-policy-token', 'content-type': 'application/json' }, body: JSON.stringify({ status }) });
  await push(0);
  await at('08:05:00');
  await req('/__tick');
  assert.equal((await liveEntry('push-alert-policy')).st, 4);
  await at('08:06:00');
  await req('/__tick');
  assert.equal((await liveEntry('push-alert-policy')).st, 0);
  await push(1);
  await at('08:07:00');
  await req('/__tick');
  assert.equal((await liveEntry('push-alert-policy')).successes, 1);
  await at('08:08:00');
  await req('/__tick');
  assert.equal((await liveEntry('push-alert-policy')).st, 0);
  assert.equal((await liveEntry('push-alert-policy')).successes, 1);
  await push(1);
  await at('08:09:00');
  await req('/__tick');
  assert.equal((await liveEntry('push-alert-policy')).st, 1);

  await db.prepare("INSERT INTO agents(id,name,token,created_at,updated_at) VALUES('alert-agent','Alert Agent','alert-agent-token',1,1)").run();
  await db.prepare('INSERT INTO machine_live(agent_id,reported_at,updated_at,report_interval_secs,cpu_usage) VALUES(?,?,?,?,?)')
    .bind('alert-agent', Date.parse('2026-10-27T08:00:00Z') / 1000, 1, 30, 10).run();
  const agentCreated = await req('/api/monitors', { method: 'POST', headers: authed, body: JSON.stringify({ name: 'Agent alert policy', type: 'agent', agent_id: 'alert-agent', interval_sec: 60, options_json: options }) });
  assert.equal(agentCreated.status, 201, JSON.stringify(agentCreated));
  const agentId = agentCreated.json.id;
  await at('08:10:00');
  await req('/__tick');
  assert.equal((await liveEntry(agentId)).st, 4);
  await at('08:11:00');
  await req('/__tick');
  assert.equal((await liveEntry(agentId)).st, 0);
  await db.prepare('UPDATE machine_live SET reported_at=? WHERE agent_id=?').bind(Date.parse('2026-10-27T08:11:30Z') / 1000, 'alert-agent').run();
  await at('08:12:00');
  await req('/__tick');
  assert.equal((await liveEntry(agentId)).st, 0);
  assert.equal((await liveEntry(agentId)).successes, 1);
  const publicState = await req('/api/public/monitors', { headers: authed });
  const publicAgent = publicState.json.monitorGroups.flatMap(group => group.monitorList).find(row => row.name === 'Agent alert policy');
  assert.equal(publicState.json.data.heartbeatList[String(publicAgent.id)].at(-1).status, 0);
  await at('08:12:01');
  await req('/__tick');
  assert.equal((await liveEntry(agentId)).successes, 1);
  await db.prepare('UPDATE machine_live SET reported_at=? WHERE agent_id=?').bind(Date.parse('2026-10-27T08:12:30Z') / 1000, 'alert-agent').run();
  await at('08:13:00');
  await req('/__tick');
  assert.equal((await liveEntry(agentId)).st, 1);
}

console.log('\nparent dependencies: CRUD validation, suppression, release and deletion');
{
  const call = (method, path, body) => req(path, { method, headers: authed, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const create = async (type, options = {}, extra = {}) => {
    const result = await call('POST', '/api/monitors', { name: `dependency ${type}`, type, target: 'https://example.test/health', options_json: options, ...extra });
    assert.equal(result.status, 201, JSON.stringify(result));
    return result.json.id;
  };
  const parent = await create('push');
  const child = await create('http', { alert_parent_monitor_id: parent, alert_fail_threshold: 1, alert_repeat_interval_sec: 60 });
  const grandchild = await create('push', { alert_parent_monitor_id: child });
  const fixtures = JSON.parse(readFileSync('test/monitors/fixtures/monitor-alert-parents.json', 'utf8'));
  for (const type of ['http', 'push']) {
    for (const value of fixtures.invalid) {
      for (const options of [{ alert_parent_monitor_id: value }, JSON.stringify({ alert_parent_monitor_id: value })]) {
        for (const [method, path] of [['POST', '/api/monitors'], ['PUT', `/api/monitors/${child}`]]) {
          const result = await call(method, path, { name: 'invalid dependency', type, target: 'https://example.test', options_json: options });
          assert.equal(result.status, 400, JSON.stringify(result));
          assert.equal(result.json.error, 'alert_parent_monitor_id_invalid');
        }
      }
    }
  }
  for (const [method, path, parentId, error] of [
    ['PUT', `/api/monitors/${parent}`, parent, 'alert_parent_monitor_cycle'],
    ['PUT', `/api/monitors/${parent}`, child, 'alert_parent_monitor_cycle'],
    ['PUT', `/api/monitors/${parent}`, grandchild, 'alert_parent_monitor_cycle'],
    ['PUT', `/api/monitors/${parent}`, 'missing-parent', 'alert_parent_monitor_not_found'],
    ['POST', '/api/monitors', 'missing-parent', 'alert_parent_monitor_not_found'],
  ]) {
    const result = await call(method, path, { name: 'dependency graph', type: 'push', options_json: { alert_parent_monitor_id: parentId } });
    assert.equal(result.status, 400, JSON.stringify(result));
    assert.equal(result.json.error, error);
  }
  const credentials = await call('POST', '/api/monitors/push-credentials');
  const selfCreate = await call('POST', '/api/monitors', { name: 'self dependency', type: 'push', push_credentials: credentials.json, options_json: { alert_parent_monitor_id: credentials.json.id } });
  assert.equal(selfCreate.status, 400, JSON.stringify(selfCreate));
  assert.equal(selfCreate.json.error, 'alert_parent_monitor_cycle');
  for (const mode of ['cycle', 'delete']) {
    const a = await create('push');
    const b = await create('push');
    const race = await req('/__dependency-race?' + new URLSearchParams({ child: a, parent: b, mode }));
    assert.equal(race.json.mutation, 200, JSON.stringify(race));
    assert.equal(race.json.check, 400, JSON.stringify(race));
    assert.equal(race.json.body.error, mode === 'cycle' ? 'alert_parent_monitor_cycle' : 'alert_parent_monitor_not_found');
    const unchanged = await db.prepare('SELECT options_json FROM monitors WHERE id=?').bind(a).first();
    assert.equal(JSON.parse(unchanged.options_json).alert_parent_monitor_id, undefined);
  }
  assert.equal((await call('PUT', `/api/monitors/${child}`, { name: 'dependency preserved' })).status, 200);
  const listed = await req('/api/monitors', { headers: authed });
  assert.equal(JSON.parse(listed.json.monitors.find(row => row.id === child).options_json).alert_parent_monitor_id, parent);

  const putLive = async (id, entry) => {
    const current = await db.prepare("SELECT json FROM live_state WHERE id='all'").first();
    await db.prepare("UPDATE live_state SET json=? WHERE id='all'").bind(JSON.stringify({ ...JSON.parse(current.json), [id]: entry })).run();
  };
  const downEntry = { st: 0, stable_st: 0, ts: Date.parse('2026-10-28T08:00:00Z') / 1000, v: 1, code: 500, msg: 'down', fails: 1 };
  const at = async time => req('/__clock?at=' + encodeURIComponent(`2026-10-28T${time}Z`));
  await at('08:00:00');
  await putLive(parent, downEntry);
  await plan('down');
  const held = await call('POST', `/api/monitors/${child}/check`);
  assert.equal(held.status, 200, JSON.stringify(held));
  assert.equal(held.json.status, 0);
  assert.equal(held.json.notified, false);
  assert.equal((await liveEntry(child)).alert_pending, true);
  assert.equal((await liveEntry(child)).last_alert_at, undefined);
  assert.equal((await eventsFor(child)).length, 1);
  assert.equal((await ringFor(child)).length, 1);
  await putLive(parent, { ...downEntry, st: 1 });
  await at('08:00:01');
  const released = await call('POST', `/api/monitors/${child}/check`);
  assert.equal(released.json.notified, true, JSON.stringify(released));
  assert.equal((await liveEntry(child)).alert_pending, undefined);
  const lastAlert = (await liveEntry(child)).last_alert_at;
  assert.equal((await call('POST', `/api/monitors/${child}/check`)).json.notified, false);

  await putLive(parent, downEntry);
  await at('08:01:01');
  assert.equal((await call('POST', `/api/monitors/${child}/check`)).json.notified, false);
  assert.equal((await liveEntry(child)).last_alert_at, lastAlert);
  assert.equal((await liveEntry(child)).alert_pending, true);
  assert.equal((await call('DELETE', `/api/monitors/${parent}`)).status, 200);
  const saved = await db.prepare('SELECT options_json FROM monitors WHERE id=?').bind(child).first();
  assert.deepEqual(JSON.parse(saved.options_json), { alert_fail_threshold: 1, alert_repeat_interval_sec: 60 });
  const savedGrandchild = await db.prepare('SELECT options_json FROM monitors WHERE id=?').bind(grandchild).first();
  assert.equal(JSON.parse(savedGrandchild.options_json).alert_parent_monitor_id, child);
  assert.equal((await call('POST', `/api/monitors/${child}/check`)).json.notified, true);
  assert.equal((await call('PUT', `/api/monitors/${grandchild}`, { options_json: {} })).status, 200);
  const reset = await db.prepare('SELECT options_json FROM monitors WHERE id=?').bind(grandchild).first();
  assert.equal(JSON.parse(reset.options_json).alert_parent_monitor_id, undefined);

  const tickParent = await create('http', { alert_fail_threshold: 1 });
  const tickChild = await create('http', { alert_fail_threshold: 1, alert_parent_monitor_id: tickParent, notificationChannelIds: [] });
  await at('08:02:00');
  await req('/__tick');
  assert.equal((await liveEntry(tickParent)).st, 0);
  assert.equal((await liveEntry(tickChild)).st, 0);
  assert.equal((await liveEntry(tickChild)).alert_pending, true);
  await call('PUT', `/api/monitors/${tickParent}`, { active: false });
  await at('08:03:00');
  await req('/__tick');
  assert.equal((await liveEntry(tickChild)).alert_pending, undefined);
  assert.equal((await liveEntry(tickChild)).last_alert_at, Date.parse('2026-10-28T08:03:00Z') / 1000);
}

await mf.dispose();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
