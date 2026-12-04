import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { migrationPlan } from '../../scripts/db/build-schema-bootstrap.mjs';

const fixtures = JSON.parse(readFileSync('test/monitors/fixtures/http-chain.json', 'utf8'));
const harness = `
import { api } from './backends/worker/src/api';
import { runTick } from './backends/worker/src/lib/jobs/tick';
import worker from './backends/worker/src/index';
import { invalidateLive } from './backends/worker/src/lib/monitor/store';
let plan = [], hits = [], checks = [], dnsPrivate = false, dnsHang = false;
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(input);
  if (url.hostname === 'cloudflare-dns.com') {
    if (dnsHang) return new Promise(() => {});
    return Response.json({Status:0,Answer:url.searchParams.get('type') === 'A' ? [{type:1,data:dnsPrivate?'10.0.0.1':'1.1.1.1'}] : []});
  }
  const row = plan[hits.length]; hits.push(url.href);
  if (!row) throw new Error('unexpected request');
  const headers = new Headers(init.headers);
  const expected = row.expect || {};
  if (expected.url && expected.url !== url.href) checks.push('url');
  if (expected.method && expected.method !== init.method) checks.push('method');
  for (const [name,value] of Object.entries(expected.headers || {})) if(headers.get(name)!==value) checks.push('header '+name);
  for (const name of expected.absentHeaders || []) if(headers.has(name)) checks.push('forwarded '+name);
  if (expected.body !== undefined && expected.body !== init.body) checks.push('body');
  if (row.delay) await new Promise((resolve,reject)=>{
    const timer=setTimeout(resolve,row.delay);
    init.signal?.addEventListener('abort',()=>{clearTimeout(timer);reject(new Error('aborted'));},{once:true});
  });
  if (row.error) throw new Error(row.error);
  if (row.bodyHang) return new Response(new ReadableStream({start(controller){controller.enqueue(new TextEncoder().encode('partial'));}}));
  return new Response(init.method === 'HEAD' ? null : row.repeat ? 'x'.repeat(row.repeat) : row.body || '', {status:row.status || 200,headers:row.headers});
};
export default { queue(batch,env,ctx){return worker.queue(batch,env,ctx);}, async fetch(request, env, ctx) {
  const url = new URL(request.url);
  if(url.pathname==='/__plan') { const body=await request.json();plan=body.responses||[];hits=[];checks=[];dnsPrivate=!!body.dnsPrivate;dnsHang=!!body.dnsHang;return Response.json({ok:true}); }
  if(url.pathname==='/__hits')return Response.json({hits:hits.length,checks});
  if(url.pathname==='/__tick')return Response.json(await runTick(env,Math.floor(Date.now()/1000)));
  if(url.pathname==='/__invalidate'){invalidateLive();return Response.json({ok:true});}
  return api.fetch(request,env,ctx);
} };
`;
const bundle = await build({ stdin: { contents: harness, resolveDir: process.cwd(), loader: 'ts' }, bundle: true, write: false,
  format: 'esm', platform: 'neutral', target: 'es2022', external: ['cloudflare:sockets', 'cloudflare:workers'], logLevel: 'error',
  plugins: [{ name: 'unused-postgres', setup(b) {
    b.onResolve({ filter: /^postgres$/ }, () => ({ path: 'postgres', namespace: 'stub' }));
    b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export default function postgres(){throw new Error("unused postgres")}' }));
  } }],
});
const adminToken = 'chain-fixture-admin';
const mf = new Miniflare({ modules: true, script: bundle.outputFiles[0].text, compatibilityDate: '2025-01-01',
  compatibilityFlags: ['nodejs_compat'], bindings: { ADMIN_TOKEN: adminToken }, d1Databases: { DB: 'http-chain' },
  queueProducers: { CHECK_QUEUE: 'http-chain-checks' }, queueConsumers: { 'http-chain-checks': { maxBatchSize: 1, maxBatchTimeout: 0, retryDelay: 1 } } });
try {
  const db = await mf.getD1Database('DB');
  const migrations = migrationPlan();
  for (const file of migrations.filter(file => file.name !== '0058_http_chain.sql' && file.statements.length)) await db.batch(file.statements.map(sql => db.prepare(sql)));
  await db.prepare("INSERT INTO monitors(id,num_id,name,type,target,created_at,updated_at) VALUES('preserved',1,'preserved','http','https://example.com',1,1)").run();
  await db.prepare("INSERT INTO agent_uptime_daily VALUES('preserved','2026-01-01',3,2,1,1)").run();
  await db.prepare("INSERT INTO monitor_probe_samples VALUES('preserved','worker',1,'version',1,1,12)").run();
  await db.batch(migrations.find(file => file.name === '0058_http_chain.sql').statements.map(sql => db.prepare(sql)));
  assert.equal((await db.prepare('SELECT total FROM agent_uptime_daily').first()).total, 3);
  assert.equal((await db.prepare('SELECT latency_ms FROM monitor_probe_samples').first()).latency_ms, 12);
  assert.equal((await db.prepare('PRAGMA foreign_key_check').all()).results.length, 0);
  await db.prepare("DELETE FROM monitors WHERE id='preserved'").run();
  assert.equal((await db.prepare('SELECT * FROM monitor_probe_samples').all()).results.length, 0);
  const request = async (path, method = 'GET', input, expected = 200) => {
    const response = await mf.dispatchFetch(`http://localhost${path}`, { method,
      headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' },
      ...(input === undefined ? {} : { body: JSON.stringify(input) }) });
    const text = await response.text();
    assert.equal(response.status, expected, `${method} ${path}: ${text}`);
    return JSON.parse(text);
  };
  const payload = options => ({ name: 'Chain', type: 'http_chain', timeout_ms: 1000, interval_sec: 60, options_json: options });
  const base = fixtures.validation[0].options;
  const created = await request('/api/monitors', 'POST', payload(base), 201);
  const id = created.id;
  assert.equal((await db.prepare('SELECT target FROM monitors WHERE id=?').bind(id).first()).target, base.steps[0].url);
  for (const row of fixtures.validation.filter(row => row.error)) {
    for (const [method, path] of [['POST', '/api/monitors'], ['PUT', `/api/monitors/${id}`], ['POST', '/api/monitors/check']]) {
      const result = await request(path, method, payload(row.options), 400);
      assert.equal(result.error, row.error, row.name);
    }
  }
  for (const { error, ...fields } of fixtures.fields) {
    for (const [method, path] of [['POST', '/api/monitors'], ['PUT', `/api/monitors/${id}`], ['POST', '/api/monitors/check']]) {
      assert.equal((await request(path, method, { ...payload(base), ...fields }, 400)).error, error);
    }
  }
  for (const row of fixtures.execution) {
    await request('/__plan', 'POST', row);
    const result = await request('/api/monitors/check', 'POST', { ...payload(row.options), timeout_ms: row.timeoutMs ?? 10000 });
    assert.equal(result.status, row.status, `${row.name}: ${JSON.stringify(result)}`);
    assert.equal(result.message, row.message, row.name);
    const calls = await request('/__hits');
    assert.equal(calls.hits, row.responses.length, row.name);
    assert.deepEqual(calls.checks, [], row.name);
    assert.ok(result.steps.length, row.name);
    assert.equal(result.latencyMs, result.steps.reduce((sum, step) => sum + step.latencyMs, 0));
    for (const [index, step] of result.steps.entries()) {
      assert.equal(step.index, index + 1);
      if (row.redactedNames?.[step.index]) assert.equal(step.name, row.redactedNames[step.index]);
    }
    if (row.status === 0) assert.equal(result.steps.at(-1).ok, false);
    for (const secret of row.secrets ?? []) assert.ok(!JSON.stringify(result).includes(secret), `${row.name}: leaked secret`);
  }
  await request('/__plan', 'POST', { dnsPrivate: true });
  let result = await request('/api/monitors/check', 'POST', payload(base));
  assert.equal(result.message, 'step 1: destination blocked');
  assert.equal((await request('/__hits')).hits, 0);
  await request('/__plan', 'POST', { dnsHang: true });
  result = await request('/api/monitors/check', 'POST', payload({ ...base, stepTimeoutMs: 100 }));
  assert.equal(result.message, 'step 1: request timed out');
  assert.ok(result.latencyMs < 1000);

  const changed = structuredClone(base);
  changed.steps[0].url = 'https://example.com/changed';
  await request(`/api/monitors/${id}`, 'PUT', { options_json: changed });
  assert.equal((await db.prepare('SELECT target FROM monitors WHERE id=?').bind(id).first()).target, changed.steps[0].url);

  const scenario = fixtures.execution.find(row => row.name === 'upstream exception sanitized');
  const options = { ...scenario.options, alert_fail_threshold: 1, alert_recovery_threshold: 2, notificationEnabled: false };
  await request(`/api/monitors/${id}`, 'PUT', { options_json: options });
  await request('/__plan', 'POST', scenario);
  result = await request(`/api/monitors/${id}/check`, 'POST');
  assert.equal(result.status, 0);
  assert.equal(result.primary.steps.length, 2);
  for (const table of ['live_state', 'events', 'pending_notifications', 'heartbeat_ring']) {
    const rows = await db.prepare(`SELECT * FROM ${table}`).all();
    assert.doesNotMatch(JSON.stringify(rows), /private-value-001|"extract"/);
    if (table !== 'live_state') assert.doesNotMatch(JSON.stringify(rows), /"steps"/);
  }
  for (const expected of [0, 1]) {
    await request('/__plan', 'POST', { responses: [scenario.responses[0], {}] });
    result = await request(`/api/monitors/${id}/check`, 'POST');
    assert.equal(result.status, expected, 'recovery threshold');
  }
  await request('/__plan', 'POST', { responses: [scenario.responses[0], {}] });
  await db.prepare("UPDATE live_state SET json='{}' WHERE id='all'").run();
  await request('/__tick');
  assert.equal((await request('/__hits')).hits, 2, 'cron executes chain');
  const poll = async read => {
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) { if (await read()) return; await new Promise(resolve => setTimeout(resolve, 100)); }
    assert.fail('queue timed out');
  };
  let queue = await request('/api/admin/check-queue');
  await request('/api/admin/check-queue/probe', 'POST', { revision: queue.revision }, 202);
  await poll(async () => (await request('/api/admin/check-queue')).verification.state === 'passed');
  queue = await request('/api/admin/check-queue');
  await request('/api/admin/check-queue', 'PUT', { revision: queue.revision, enabled: true });
  await db.prepare("UPDATE live_state SET json='{}' WHERE id='all'").run();
  await db.prepare('UPDATE cron_tick_lease SET completed_minute=0').run();
  await request('/__plan', 'POST', { responses: [scenario.responses[0], {}] });
  await request('/__tick');
  await poll(async () => (await request('/__hits')).hits === 2 && (await request('/api/admin/check-queue')).pendingTasks === 0);
  const persisted = JSON.parse((await db.prepare("SELECT json FROM live_state WHERE id='all'").first()).json);
  assert.equal(persisted[id].st, 1, 'queue consumer persists chain');
  persisted[id].ts = 1;
  await db.prepare("UPDATE live_state SET json=? WHERE id='all'").bind(JSON.stringify(persisted)).run();
  await request('/__invalidate');
  const monitor = await db.prepare('SELECT num_id FROM monitors WHERE id=?').bind(id).first();
  assert.equal((await request('/api/public/monitors/' + monitor.num_id)).source_available, false, 'stale public source');
  const capabilities = await request('/api/capabilities');
  assert.ok(capabilities.monitoring.nativeTypes.includes('http_chain'));
  console.log(`PASS HTTP chain Worker: ${fixtures.execution.length} execution fixtures, create/update/check, DNS, timeouts, cron, persistence, alerts and D1 migration`);
} finally { await mf.dispose(); }
