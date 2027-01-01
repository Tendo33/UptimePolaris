import assert from 'node:assert/strict';
import { sendAgentFrame } from '../helpers/agent-websocket.mjs';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { applyD1Migrations } from '../helpers/apply-d1-migrations.mjs';
import { workerBundlePlugins } from '../helpers/bundle-worker.mjs';

const fixture = JSON.parse(readFileSync('test/fixtures/agent-direct-latency.json', 'utf8'));
const compiled = await build({ entryPoints: ['shared/agent-latency.ts'], bundle: true, write: false, format: 'esm' });
const shared = await import(`data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text).toString('base64')}`);
assert.equal(shared.DIRECT_LATENCY_CAPABILITY, fixture.capability);
const cases = fixture.samples.map(item => {
  const sample = { ...fixture.base, ...item.patch };
  for (const key of item.omit ?? []) delete sample[key];
  return { ...item, sample };
});
for (const { name, sample, valid } of cases) assert.equal(shared.parseDirectLatencySamples({ samples: [sample] }, fixture.now) !== null, valid, name);
for (const value of [null, [], {}, { samples: [] }, { samples: [null] }, { samples: Array(65).fill(fixture.base) }]) assert.equal(shared.parseDirectLatencySamples(value, fixture.now), null);
for (const value of [NaN, Infinity, -Infinity]) {
  for (const key of ['observed_at', 'latency_ms']) assert.equal(shared.parseDirectLatencySamples({ samples: [{ ...fixture.base, [key]: value }] }, fixture.now), null);
}
for (const length of [512, 513]) assert.equal(shared.parseDirectLatencySamples({ samples: [{ ...fixture.base, success: false, latency_ms: null, error: '😞'.repeat(length) }] }, fixture.now) !== null, length === 512);
assert.equal(await shared.latencyTargetsVersion(fixture.targets), fixture.version);
assert.equal(await shared.latencyTargetsVersion([]), 'e3b0c44298fc1c14');

const bundle = await build({ stdin: { resolveDir: process.cwd(), loader: 'ts', contents: `
import { api } from './backends/worker/src/api';
import { scheduleLatencyJobs, invalidateLatencyTargetsCache } from './backends/worker/src/lib/agent/latency';
import { D1Adapter } from './backends/worker/src/lib/db/d1';
const now = ${fixture.now}; Date.now = () => now * 1000;
let reads = 0, commits = 0, race;
const query = D1Adapter.prototype.query, commit = D1Adapter.prototype.commit;
D1Adapter.prototype.query = function(sql, params) { if (sql === 'SELECT * FROM agent_latency_targets ORDER BY sort_order,name,id') reads++; return query.call(this, sql, params); };
D1Adapter.prototype.commit = async function(statements) {
  if (statements.some(s => s.sql.includes('INSERT INTO agent_latency_samples'))) {
    commits++;
    if (race) { const write = race; race = undefined; await this.execute(write.sql, write.params); }
  }
  return commit.call(this, statements);
};
export default { async fetch(request, env, ctx) {
  const path = new URL(request.url).pathname;
  if (path === '/__race') { race = await request.json(); return Response.json({ok:true}); }
  if (path === '/__schedule') { await scheduleLatencyJobs(env, now); return Response.json({ok:true}); }
  if (path === '/__stats') return Response.json({reads, commits});
  if (path === '/__clear') { invalidateLatencyTargetsCache(env); reads = 0; return Response.json({ok:true}); }
  return api.fetch(request, env, ctx);
}};` }, bundle: true, write: false, format: 'esm', target: 'es2022', plugins: workerBundlePlugins() });
const mf = new Miniflare({ modules: true, script: bundle.outputFiles[0].text, compatibilityDate: '2025-01-01', compatibilityFlags: ['nodejs_compat'], bindings: { ADMIN_TOKEN: 'direct-latency' }, d1Databases: { DB: 'direct-latency' }, kvNamespaces: ['CONFIG'] });
try {
  const db = await mf.getD1Database('DB');
  await applyD1Migrations(db);
  const fetch = (path, method = 'GET', body, headers = {}) => mf.dispatchFetch(`http://localhost${path}`, { method, headers: { authorization: 'Bearer direct-latency', 'content-type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const request = async (path, method = 'GET', body, status = 200) => {
    const response = await fetch(path, method, body);
    const result = await response.json();
    assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(result)}`);
    return result;
  };
  const presentation = await request('/api/admin/presentation');
  await request('/api/admin/presentation', 'PUT', { config: { ...presentation.config, agentEnabled: true }, revision: presentation.revision });
  const agent = await request('/api/admin/agents', 'POST', { name: 'Direct' }, 201);
  const other = await request('/api/admin/agents', 'POST', { name: 'Legacy' }, 201);
  const basic = capabilities => ({ name: 'Probe', cpu_cores: 1, mem_total: 1024, version: '0.3.3', transport: 'http', report_interval_secs: 60, capabilities });
  const pushPath = `/api/public/agent/push/${agent.token}`;
  const report = (a, capabilities) => request(`/api/public/agent/push/${a.token}`, 'POST', { method: 'basicReport', params: basic(capabilities) });
  const capabilities = [shared.DIRECT_LATENCY_CAPABILITY, 'probe_tcp', 'probe_icmp'];
  await report(agent, capabilities);
  await report(other, ['probe_tcp', 'probe_icmp']);
  await db.prepare('UPDATE machine_live SET reported_at=?').bind(fixture.now).run();
  const target = async input => (await request('/api/admin/agent-latency-targets', 'POST', { name: 'Target', protocol: 'tcp', host: 'example.com', port: 443, ...input }, 201)).target;
  const tcp = await target({});
  const icmp = await target({ protocol: 'icmp', host: '2001:db8::1', port: null, agent_ids: [agent.id] });
  const ipv6 = await target({ host: '2001:db8::2', agent_ids: [agent.id] });
  const foreign = await target({ agent_ids: [other.id] });
  const disabled = await target({ enabled: false });
  await request('/__schedule');
  const jobCount = async id => (await db.prepare('SELECT COUNT(*) AS n FROM agent_probe_jobs WHERE agent_id=?').bind(id).first()).n;
  assert.equal(await jobCount(agent.id), 0);
  assert.equal(await jobCount(other.id), 2);
  const configPath = `/api/public/agent/config/${agent.token}`;
  const configBody = { config: { sample_interval_secs: 5, report_interval_secs: 60, include_nics: [], exclude_nics: [], include_mounts: [], exclude_mounts: [], auto_update: false }, revision: null, installation: { service_tier: null, config_path: '/config', executable_path: '/pa', auto_update_supported: false } };
  assert.deepEqual(await request(`/api/public/agent/config/${other.token}`, 'POST', configBody), { ok: true, runtime_config: null });
  await request('/__clear');
  const response = await fetch(configPath);
  const config = await response.json();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'private, no-cache');
  assert.deepEqual(config.latency_targets.map(t => t.id).sort(), [tcp.id, icmp.id, ipv6.id].sort());
  for (const row of config.latency_targets) assert.deepEqual(Object.keys(row).sort(), ['id', 'target_version', 'protocol', 'host', 'port', 'target', 'interval_seconds', 'timeout_ms'].sort());
  assert.equal(config.latency_targets.find(t => t.id === ipv6.id).target, '[2001:db8::2]:443');
  assert.equal(config.latency_targets.find(t => t.id === icmp.id).target, '2001:db8::1');
  assert.equal(config.latency_targets_version, await shared.latencyTargetsVersion(config.latency_targets));
  const etag = response.headers.get('etag');
  assert.equal(etag, `"${config.latency_targets_version}"`);
  for (const match of [etag, `W/${etag}`, `"other", ${etag}`, '*']) {
    const response = await fetch(configPath, 'GET', undefined, { 'If-None-Match': match });
    assert.equal(response.status, 304); assert.equal(await response.text(), ''); assert.equal(response.headers.get('etag'), etag);
  }
  assert.equal((await fetch(configPath, 'GET', undefined, { 'If-None-Match': '"other"' })).status, 200);
  assert.deepEqual(await request(configPath, 'POST', configBody), { ok: true, runtime_config: null, ...config });
  assert.deepEqual(await request(configPath, 'POST', { ...configBody, latency_targets_version: config.latency_targets_version }), { ok: true, runtime_config: null, latency_targets_version: config.latency_targets_version, latency_targets_unchanged: true });
  assert.equal((await request('/__stats')).reads, 1);
  await request(configPath, 'POST', { ...configBody, latency_targets_version: null }, 400);
  await request(`/api/admin/agent-latency-targets/${tcp.id}`, 'PUT', { interval_seconds: 90 });
  const changed = await fetch(configPath, 'GET', undefined, { 'If-None-Match': etag });
  assert.equal(changed.status, 200); assert.notEqual(changed.headers.get('etag'), etag);
  for (const [method, path] of [['GET', '/api/public/agent/config/bad'], ['POST', '/api/public/agent/latency-results/bad']]) assert.equal((await request(path, method, method === 'POST' ? {} : undefined, 401)).error, 'invalid token');

  const path = `/api/public/agent/latency-results/${agent.token}`;
  const group = await request('/api/admin/agent-groups', 'POST', { name: 'Direct group', weight: 0 }, 201);
  const scoped = await target({ group_ids: [group.id] });
  const membership = group_id => request(`/api/admin/agents/${agent.id}/taxonomy`, 'PUT', { group_id, tag_ids: [] });
  const inherited = async () => (await request(configPath)).latency_targets.find(item => item.id === scoped.id);
  assert.equal(await inherited(), undefined);
  await membership(group.id);
  const inheritedTarget = await inherited();
  assert.ok(inheritedTarget);
  assert.equal(inheritedTarget.group_ids, undefined);
  await membership(null);
  assert.equal(await inherited(), undefined);
  const oldSample = { ...fixture.base, target_id: scoped.id, target_version: inheritedTarget.target_version };
  assert.equal((await request(path, 'POST', { samples: [oldSample] }, 403)).error, 'latency_target_forbidden');
  await request(`/api/admin/agent-latency-targets/${scoped.id}`, 'DELETE');
  const versions = new Map((await request(configPath)).latency_targets.map(target => [target.id, target.target_version]));
  const sample = { ...fixture.base, target_id: tcp.id, target_version: versions.get(tcp.id) };
  const frame = samples => ({ jsonrpc: '2.0', id: 1, method: 'latency_results', params: { samples } });
  const upgrade = await fetch(`/api/public/agent/${agent.token}`, 'GET', undefined, { Upgrade: 'websocket' });
  assert.equal(upgrade.status, 101);
  const ws = upgrade.webSocket; ws.accept();
  const send = message => sendAgentFrame(ws, message);
  for (const item of cases.filter(item => !item.valid)) {
    const invalid = { ...item.sample, ...(Object.hasOwn(item.sample, 'target_id') && typeof item.sample.target_id === 'string' && item.sample.target_id.trim() ? { target_id: tcp.id } : {}) };
    assert.equal((await request(path, 'POST', { samples: [sample, invalid] }, 400)).error, 'latency_results_invalid', item.name);
    assert.equal((await request(pushPath, 'POST', frame([invalid]), 400)).error, 'latency_results_invalid', item.name);
    assert.deepEqual((await send(frame([invalid]))).error, { code: -32602, message: 'latency_results_invalid', data: { status: 400 } });
  }
  for (const samples of [[], [null], Array(65).fill(sample)]) {
    await request(path, 'POST', { samples }, 400);
    await request(pushPath, 'POST', frame(samples), 400);
    assert.equal((await send(frame(samples))).error.code, -32602);
  }
  const rejectTarget = async target_id => {
    const samples = [sample, { ...sample, target_id }];
    assert.equal((await request(path, 'POST', { samples }, 403)).error, 'latency_target_forbidden');
    assert.equal((await request(pushPath, 'POST', frame(samples), 403)).error, 'latency_target_forbidden');
    assert.deepEqual((await send(frame(samples))).error, { code: -32003, message: 'latency_target_forbidden', data: { status: 403 } });
  };
  for (const id of ['missing', foreign.id, disabled.id]) await rejectTarget(id);
  await report(agent, [shared.DIRECT_LATENCY_CAPABILITY, 'probe_tcp']);
  await rejectTarget(icmp.id);
  assert.ok(!(await request(configPath)).latency_targets.some(t => t.id === icmp.id));
  await report(agent, capabilities);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM agent_latency_samples').first()).n, 0);
  await db.prepare("CREATE TRIGGER direct_latency_fail BEFORE INSERT ON agent_latency_samples WHEN NEW.error='rollback' BEGIN SELECT RAISE(ABORT,'fixture failure'); END").run();
  const failing = [sample, { ...sample, target_id: icmp.id, target_version: versions.get(icmp.id), success: false, latency_ms: null, error: 'rollback' }];
  assert.equal((await request(path, 'POST', { samples: failing }, 500)).error, 'internal_error');
  assert.equal((await request(pushPath, 'POST', frame(failing), 500)).error, 'internal_error');
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM agent_latency_samples').first()).n, 0, 'failed batch rolls back every sample');
  await db.prepare('DROP TRIGGER direct_latency_fail').run();
  for (const [sql, params, restore, status] of [
    ['UPDATE agents SET token=? WHERE id=?', ['rotated', agent.id], ['UPDATE agents SET token=? WHERE id=?', [agent.token, agent.id]], 401],
    ['UPDATE agents SET active=0 WHERE id=?', [agent.id], ['UPDATE agents SET active=1 WHERE id=?', [agent.id]], 403],
    ['UPDATE agents SET options_json=? WHERE id=?', ['{"probe_enabled":false}', agent.id], ['UPDATE agents SET options_json=? WHERE id=?', [JSON.stringify({}), agent.id]], 403],
    ['UPDATE machine_live SET probe_capabilities=? WHERE agent_id=?', ['[]', agent.id], ['UPDATE machine_live SET probe_capabilities=? WHERE agent_id=?', [JSON.stringify(capabilities), agent.id]], 409],
    ['UPDATE agent_latency_targets SET host=? WHERE id=?', ['changed.example', icmp.id], ['UPDATE agent_latency_targets SET host=? WHERE id=?', [icmp.host, icmp.id]], 409],
    ['UPDATE agent_latency_targets SET enabled=0 WHERE id=?', [icmp.id], ['UPDATE agent_latency_targets SET enabled=1 WHERE id=?', [icmp.id]], 409],
    ['UPDATE agent_latency_targets SET agent_ids=? WHERE id=?', [JSON.stringify([other.id]), icmp.id], ['UPDATE agent_latency_targets SET agent_ids=? WHERE id=?', [JSON.stringify([agent.id]), icmp.id]], 409],
  ]) {
    await request('/__race', 'POST', { sql, params });
    await request(path, 'POST', { samples: [sample, { ...sample, target_id: icmp.id, target_version: versions.get(icmp.id) }] }, status);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM agent_latency_samples').first()).n, 0, 'authorization/version race rolls back every sample');
    await db.prepare(restore[0]).bind(...restore[1]).run();
  }
  const commitsBefore = (await request('/__stats')).commits;
  const samples = [sample, { ...sample, target_id: icmp.id, target_version: versions.get(icmp.id), success: false, latency_ms: null, error: 'timeout' }, sample];
  assert.deepEqual(await request(path, 'POST', { samples }), { ok: true, accepted: 2, duplicate: 1, rejected: 0 });
  assert.equal((await request('/__stats')).commits - commitsBefore, 1);
  const duplicate = { ack: true, ignored: false, ok: true, accepted: 0, duplicate: 3, rejected: 0 };
  assert.deepEqual((await request(pushPath, 'POST', frame(samples))).acks, [{ id: 1, ...duplicate }]);
  assert.deepEqual((await send(frame(samples))).result, duplicate);
  const concurrent = await Promise.all([1, 2].map(() => request(path, 'POST', { samples: [{ ...sample, observed_at: fixture.now - 1 }] })));
  assert.equal(concurrent.reduce((n, r) => n + r.accepted, 0), 1);
  assert.equal(concurrent.reduce((n, r) => n + r.duplicate, 0), 1);
  const batch = Array.from({ length: 64 }, (_, i) => ({ ...sample, observed_at: fixture.now - 2 - i }));
  assert.equal((await request(pushPath, 'POST', frame(batch))).acks[0].accepted, 64);
  assert.equal((await send(frame(batch))).result.duplicate, 64);
  assert.equal((await request(path, 'POST', { samples: batch })).duplicate, 64);
  await request(pushPath, 'POST', [frame(batch), frame([sample])], 413);
  assert.equal(await jobCount(agent.id), 0);
  const stored = await db.prepare('SELECT * FROM agent_latency_samples WHERE id=?').bind(`direct:${icmp.id}:${agent.id}:${fixture.now}:${versions.get(icmp.id)}`).first();
  assert.deepEqual([stored.success, stored.latency_ms, stored.error, stored.checked_at], [0, null, 'timeout', new Date(fixture.now * 1000).toISOString()]);

  for (const change of [{ probe_enabled: false }, { active: false }]) {
    if ('active' in change) await request(`/api/admin/agents/${agent.id}/active`, 'POST', change);
    else await request(`/api/admin/agents/${agent.id}/probe`, 'POST', { enabled: false });
    assert.deepEqual((await request(configPath)).latency_targets, []);
    assert.deepEqual((await request(configPath, 'POST', configBody)).latency_targets, []);
    assert.equal((await request(path, 'POST', { samples: [sample] }, 403)).error, 'agent_probe_disabled');
    assert.equal((await request(pushPath, 'POST', frame([sample]), 403)).error, 'agent_probe_disabled');
    assert.equal((await send(frame([sample]))).error.message, 'agent_probe_disabled');
    if ('active' in change) await request(`/api/admin/agents/${agent.id}/active`, 'POST', { active: true });
    else await request(`/api/admin/agents/${agent.id}/probe`, 'POST', { enabled: true });
  }
  const editPath = `/api/admin/agent-latency-targets/${tcp.id}`;
  const readSummary = async () => (await request(`/api/public/agents/${agent.id}`)).agent.latency_summaries.find(target => target.target_id === tcp.id);
  const readRange = async () => (await request(`/api/public/agents/${agent.id}/latency?range=24h`)).targets.find(target => target.target_id === tcp.id);
  const oldFailure = { ...sample, observed_at: fixture.now - 66, success: false, latency_ms: null, error: 'old port' };
  assert.equal((await request(path, 'POST', { samples: [oldFailure] })).accepted, 1);
  assert.equal((await readRange()).points.length, 67);
  const before = await readSummary();
  assert.equal(before.baseline_sample_count, 66);
  assert.equal(before.baseline_ms, sample.latency_ms);
  await request(editPath, 'PUT', { port: 22 });
  assert.deepEqual((await readSummary()).points, []);
  assert.equal((await readRange()).avg_ms, null);
  assert.equal((await request(path, 'POST', { samples: [sample] }, 409)).error, 'latency_target_stale');
  assert.equal((await send(frame([sample]))).error.code, -32009);
  const nextVersion = (await request(configPath)).latency_targets.find(target => target.id === tcp.id).target_version;
  assert.notEqual(nextVersion, sample.target_version);
  assert.equal((await request(path, 'POST', { samples: [{ ...sample, target_version: nextVersion, latency_ms: 3 }] })).accepted, 1);
  const current = await readSummary();
  assert.deepEqual(current.points.map(point => point.latency_ms), [3]);
  assert.equal(current.loss_percent, 0);
  assert.equal(current.baseline_sample_count, 1);
  assert.equal(current.baseline_ms, null);
  assert.equal(current.jitter_ms, null);
  assert.equal((await readRange()).avg_ms, 3);
  const renamed = await request(editPath, 'PUT', { name: 'Renamed', agent_ids: [agent.id], sort_order: 2 });
  assert.equal(Object.hasOwn(renamed.target, 'endpoint_epoch'), false);
  assert.doesNotMatch(JSON.stringify(await request('/api/admin/agent-latency-targets')), /endpoint_epoch/);
  assert.deepEqual((await readSummary()).points, current.points);
  await request(editPath, 'PUT', { port: 443 });
  assert.deepEqual((await readSummary()).points, []);
  assert.deepEqual((await readRange()).points, []);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM agent_latency_samples WHERE target_id=?').bind(tcp.id).first()).n, 68);
  await request(editPath, 'PUT', { enabled: false });
  await rejectTarget(tcp.id);
  ws.close();
  const jobs = (await request(`/api/public/agent/jobs/${other.token}`)).jobs;
  assert.ok(jobs.length);
  const legacy = { run_id: jobs[0].run_id, lease_token: jobs[0].lease_token, observed_at: fixture.now, status: 1, status_code: 0, latency_ms: 3, message: '', addons: {} };
  await request(`/api/public/agent/results/${other.token}`, 'POST', legacy);
  assert.equal((await request(`/api/public/agent/results/${other.token}`, 'POST', legacy)).duplicate, true);
  assert.ok(await db.prepare('SELECT id FROM agent_latency_samples WHERE id=?').bind(legacy.run_id).first());
  console.log('PASS direct latency: shared contract, cached config/ETag, HTTP/WS/push validation, atomic batch/idempotency, direct scheduling and v0.3.3 queue');
} finally { await mf.dispose(); }
