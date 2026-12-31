import assert from 'node:assert/strict';
import { sendAgentFrame } from '../helpers/agent-websocket.mjs';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { applyD1Migrations } from '../helpers/apply-d1-migrations.mjs';
import { workerBundlePlugins } from '../helpers/bundle-worker.mjs';

const fixture = JSON.parse(readFileSync('test/fixtures/agent-direct-monitor-probes.json', 'utf8'));
const compiled = await build({ entryPoints: ['shared/agent-monitor-probes.ts'], bundle: true, write: false, format: 'esm' });
const shared = await import(`data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text).toString('base64')}`);
const patchSample = item => {
  const sample = { ...fixture.base, ...item.patch };
  for (const key of item.omit ?? []) delete sample[key];
  return sample;
};
assert.equal(shared.DIRECT_MONITOR_PROBE_CAPABILITY, fixture.capability);
assert.equal(await shared.monitorTargetsVersion(fixture.targets), fixture.version);
assert.equal(await shared.monitorTargetsVersion([...fixture.targets].reverse()), fixture.version);
assert.equal(await shared.monitorTargetsVersion([]), 'e3b0c44298fc1c14');
for (const item of fixture.samples) assert.equal(shared.parseDirectMonitorProbeSamples({ samples: [patchSample(item)] }) !== null, item.valid, item.name);
for (const item of fixture.details) assert.equal(shared.directMonitorProbeStatus(patchSample(item), fixture.targets[0], fixture.now), item.status, item.name);
for (const samples of [[], [null], Array(65).fill(fixture.base)]) assert.equal(shared.parseDirectMonitorProbeSamples({ samples }), null);
for (const value of [NaN, Infinity, -Infinity]) {
  for (const key of ['latency_ms', 'observed_at', 'scheduled_at', 'status_code', 'status']) assert.equal(shared.parseDirectMonitorProbeSamples({ samples: [{ ...fixture.base, [key]: value }] }), null);
}
for (const length of [128, 129]) assert.equal(shared.parseDirectMonitorProbeSamples({ samples: [{ ...fixture.base, message: '🛰'.repeat(length) }] }) !== null, length === 128);

const bundle = await build({ stdin: { resolveDir: process.cwd(), loader: 'ts', contents: `
import { api } from './backends/worker/src/api';
import { runTick } from './backends/worker/src/lib/jobs/tick';
import { invalidateConfig, invalidateLive } from './backends/worker/src/lib/monitor/store';
import { scheduleAgentProbeJobs, latestAgentProbeObservation, sourceVersion } from './backends/worker/src/lib/agent/probes';
import { getDB } from './backends/worker/src/lib/db/factory';
import { D1Adapter } from './backends/worker/src/lib/db/d1';
let now = ${fixture.now - 1}; Date.now = () => now * 1000;
const sampleQueries = [];
let beforeCommit;
const commit = D1Adapter.prototype.commit;
D1Adapter.prototype.commit = async function(writes) {
  if (beforeCommit && writes.some(write => write.sql.includes('INSERT INTO monitor_probe_samples'))) {
    const change = beforeCommit; beforeCommit = undefined;
    await this.execute(change.sql, change.params);
  }
  return commit.call(this, writes);
};
for (const method of ['query', 'queryOne']) {
  const original = D1Adapter.prototype[method];
  D1Adapter.prototype[method] = function(sql, params) {
    if (sql.includes('FROM monitor_probe_samples')) sampleQueries.push({sql, params});
    return original.call(this, sql, params);
  };
}
export default { async fetch(request, env, ctx) {
  const url = new URL(request.url);
  if (url.pathname === '/__before-commit') { beforeCommit = await request.json(); return Response.json({ok:true}); }
  if (url.pathname === '/__clock') { now = Number(url.searchParams.get('now')); invalidateConfig(); invalidateLive(); return Response.json({ok:true}); }
  if (url.pathname === '/__schedule') { await scheduleAgentProbeJobs(env, await getDB(env).query('SELECT * FROM monitors'), now); return Response.json({ok:true}); }
  if (url.pathname === '/__tick') { await runTick(env, now); return Response.json({ok:true}); }
  if (url.pathname === '/__queries') return Response.json(sampleQueries);
  if (url.pathname === '/__observation') {
    const monitor = await getDB(env).queryOne('SELECT * FROM monitors WHERE id=?', [url.searchParams.get('id')]);
    return Response.json({observation: await latestAgentProbeObservation(env, monitor, Number(url.searchParams.get('after') || 0), now), version: await sourceVersion(monitor, {type:'agent', agent_id:url.searchParams.get('agent')})});
  }
  return api.fetch(request, env, ctx);
}};` }, bundle: true, write: false, format: 'esm', target: 'es2022', plugins: workerBundlePlugins() });
const mf = new Miniflare({ modules: true, script: bundle.outputFiles[0].text, compatibilityDate: '2025-01-01', compatibilityFlags: ['nodejs_compat'], bindings: { ADMIN_TOKEN: 'direct-monitors' }, d1Databases: { DB: 'direct-monitors' }, kvNamespaces: ['CONFIG'] });
try {
  const db = await mf.getD1Database('DB');
  await applyD1Migrations(db);
  const fetch = (path, method = 'GET', body, headers = {}) => mf.dispatchFetch(`http://localhost${path}`, { method, headers: { authorization: 'Bearer direct-monitors', 'content-type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const request = async (path, method = 'GET', body, status = 200) => {
    const response = await fetch(path, method, body);
    const result = await response.json();
    assert.equal(response.status, status, `${path}: ${JSON.stringify(result)}`);
    return result;
  };
  const now = fixture.now - 1;
  const clock = async at => { await request(`/__clock?now=${at}`); await db.prepare('UPDATE machine_live SET reported_at=?').bind(at).run(); };
  const agents = [];
  const caps = [fixture.capability, 'direct_latency_v1', 'probe_http', 'probe_tcp'];
  const report = (agent, capabilities) => request(`/api/public/agent/push/${agent.token}`, 'POST', { method: 'basicReport', params: { name: 'Probe', cpu_cores: 1, mem_total: 1024, version: '0.3.3', transport: 'http', report_interval_secs: 60, capabilities } });
  for (const capabilities of [caps, [fixture.capability, 'probe_http'], ['probe_http']]) {
    const agent = await request('/api/admin/agents', 'POST', { name: 'Probe' }, 201);
    agents.push(agent); await report(agent, capabilities);
  }
  await clock(now);
  const [agent, second, legacy] = agents;
  const create = async options => request('/api/monitors', 'POST', { name: 'Probe', type: 'http', target: 'https://example.test', interval_sec: 60, options_json: { alert_fail_threshold: 1, alert_recovery_threshold: 1, ...options } }, 201);
  const single = await create({ check_source: { type: 'agent', agent_id: agent.id } });
  const multi = await create({ check_sources: [agent, second].map(a => ({ type: 'agent', agent_id: a.id })), check_consensus: 'any_down' });
  const old = await create({ check_source: { type: 'agent', agent_id: legacy.id } });
  const foreign = await create({ check_source: { type: 'agent', agent_id: second.id } });
  const paused = await create({ check_source: { type: 'agent', agent_id: agent.id } });
  await db.prepare('UPDATE monitors SET active=0 WHERE id=?').bind(paused.id).run();
  const configPath = `/api/public/agent/config/${agent.token}`;
  const configBody = { config: { sample_interval_secs: 5, report_interval_secs: 60, include_nics: [], exclude_nics: [], include_mounts: [], exclude_mounts: [], auto_update: false }, revision: null, installation: { service_tier: null, config_path: '/config', executable_path: '/pa', auto_update_supported: false } };
  await request('/__schedule');
  const jobCount = async id => (await db.prepare('SELECT COUNT(*) n FROM agent_probe_jobs WHERE agent_id=?').bind(id).first()).n;
  assert.equal(await jobCount(agent.id), 0); assert.equal(await jobCount(second.id), 0); assert.equal(await jobCount(legacy.id), 1);
  const response = await fetch(configPath), config = await response.json();
  assert.equal(response.status, 200);
  assert.match(config.monitor_targets_version, /^[0-9a-f]{16}$/);
  assert.equal(config.monitor_targets_version, await shared.monitorTargetsVersion(config.monitor_targets));
  assert.deepEqual(config.monitor_targets.map(t => t.monitor_id), [single.id, multi.id].sort());
  for (const t of config.monitor_targets) for (const key of ['check_source', 'check_sources', 'check_consensus']) assert.equal(t.options[key], undefined);
  const etag = response.headers.get('etag');
  assert.equal(etag, `"${config.latency_targets_version}.${config.monitor_targets_version}"`);
  for (const match of [etag, `W/${etag}`, `"other", ${etag}`, '*']) assert.equal((await fetch(configPath, 'GET', undefined, { 'If-None-Match': match })).status, 304);
  assert.deepEqual(await request(configPath, 'POST', configBody), { ok: true, runtime_config: null, ...config });
  assert.deepEqual(await request(configPath, 'POST', { ...configBody, monitor_targets_version: config.monitor_targets_version, latency_targets_version: config.latency_targets_version }), { ok: true, runtime_config: null, monitor_targets_version: config.monitor_targets_version, monitor_targets_unchanged: true, latency_targets_version: config.latency_targets_version, latency_targets_unchanged: true });
  await request(configPath, 'POST', { ...configBody, monitor_targets_version: null }, 400);
  const secondConfig = await request(`/api/public/agent/config/${second.token}`);
  assert.equal(secondConfig.latency_targets, undefined);
  assert.equal((await fetch(`/api/public/agent/config/${second.token}`)).headers.get('etag'), `"${secondConfig.monitor_targets_version}"`);
  assert.deepEqual(await request(`/api/public/agent/config/${legacy.token}`, 'POST', configBody), { ok: true, runtime_config: null });
  const observationPath = `/__observation?id=${single.id}&agent=${agent.id}`;
  const singleTarget = config.monitor_targets.find(t => t.monitor_id === single.id);
  assert.equal((await request(observationPath)).version, singleTarget.source_version);
  const sample = { ...fixture.base, monitor_id: single.id, source_version: singleTarget.source_version };
  const multiSample = { ...sample, monitor_id: multi.id, source_version: config.monitor_targets.find(t => t.monitor_id === multi.id).source_version };
  const path = `/api/public/agent/probe-results/${agent.token}`, push = `/api/public/agent/push/${agent.token}`;
  const frame = samples => ({ jsonrpc: '2.0', id: 1, method: 'probe_results', params: { samples } });
  const upgrade = await fetch(`/api/public/agent/${agent.token}`, 'GET', undefined, { Upgrade: 'websocket' });
  assert.equal(upgrade.status, 101);
  const ws = upgrade.webSocket; ws.accept();
  const send = message => sendAgentFrame(ws, message);
  const reject = async (samples, status, error, code) => {
    assert.equal((await request(path, 'POST', { samples }, status)).error, error);
    assert.equal((await request(push, 'POST', frame(samples), status)).error, error);
    assert.deepEqual((await send(frame(samples))).error, { code, message: error, data: { status } });
  };
  await clock(fixture.now);
  for (const item of fixture.samples.filter(item => !item.valid)) {
    const invalid = { ...sample, ...item.patch };
    for (const key of item.omit ?? []) delete invalid[key];
    await reject([sample, invalid], 400, 'probe_results_invalid', -32602);
  }
  for (const item of fixture.details.filter(item => item.status === null)) await reject([{ ...sample, ...item.patch }], 400, 'probe_results_invalid', -32602);
  for (const samples of [[], [null], Array(65).fill(sample)]) await reject(samples, 400, 'probe_results_invalid', -32602);
  for (const id of ['missing', foreign.id, paused.id]) await reject([sample, { ...sample, monitor_id: id }], 403, 'monitor_target_forbidden', -32003);
  await reject([{ ...sample, source_version: 'old-version' }], 409, 'monitor_target_stale', -32009);
  await report(agent, [fixture.capability, 'direct_latency_v1']);
  await reject([sample], 403, 'monitor_target_forbidden', -32003);
  assert.deepEqual((await request(configPath)).monitor_targets, []);
  await report(agent, caps.filter(c => c !== fixture.capability));
  await reject([sample], 403, 'monitor_target_forbidden', -32003);
  await report(agent, caps);
  const count = async () => (await db.prepare('SELECT COUNT(*) n FROM monitor_probe_samples').first()).n;
  assert.equal(await count(), 0);
  await db.prepare("CREATE TRIGGER direct_probe_fail BEFORE INSERT ON monitor_probe_samples WHEN NEW.latency_ms=77 BEGIN SELECT RAISE(ABORT,'fixture failure'); END").run();
  for (const endpoint of [path, push]) await request(endpoint, 'POST', endpoint === path ? { samples: [sample, { ...multiSample, latency_ms: 77 }] } : frame([sample, { ...multiSample, latency_ms: 77 }]), 500);
  assert.equal(await count(), 0);
  await db.prepare('DROP TRIGGER direct_probe_fail').run();
  assert.deepEqual(await request(path, 'POST', { samples: [sample, multiSample, sample] }), { ok: true, accepted: 2, duplicate: 1, rejected: 0 });
  const races = [
    { sql: 'UPDATE agents SET token=? WHERE id=?', values: ['rotated', agent.id], restore: [agent.token, agent.id], status: 401, error: 'invalid token' },
    { sql: 'UPDATE agents SET active=? WHERE id=?', values: [0, agent.id], restore: [1, agent.id], status: 403, error: 'agent_probe_disabled' },
    { sql: 'UPDATE agents SET options_json=? WHERE id=?', values: ['{"probe_enabled":false}', agent.id], restore: [(await db.prepare('SELECT options_json FROM agents WHERE id=?').bind(agent.id).first()).options_json, agent.id], status: 403, error: 'agent_probe_disabled' },
    { sql: 'UPDATE machine_live SET probe_capabilities=? WHERE agent_id=?', values: ['["probe_http"]', agent.id], restore: [JSON.stringify(caps), agent.id], status: 403, error: 'monitor_target_forbidden' },
    { sql: 'UPDATE monitors SET active=? WHERE id=?', values: [0, single.id], restore: [1, single.id], status: 403, error: 'monitor_target_forbidden' },
    { sql: 'UPDATE monitors SET target=? WHERE id=?', values: ['https://changed.example', single.id], restore: ['https://example.test', single.id], status: 409, error: 'monitor_target_stale' },
    { sql: 'UPDATE monitors SET options_json=? WHERE id=?', values: [JSON.stringify({ check_source: { type: 'agent', agent_id: second.id } }), single.id], restore: [(await db.prepare('SELECT options_json FROM monitors WHERE id=?').bind(single.id).first()).options_json, single.id], status: 403, error: 'monitor_target_forbidden' },
  ];
  for (const race of races) {
    for (const samples of [[sample], [sample, { ...multiSample, scheduled_at: now - 120 }]]) {
      const before = await count();
      await request('/__before-commit', 'POST', { sql: race.sql, params: race.values });
      assert.equal((await request(path, 'POST', { samples }, race.status)).error, race.error);
      assert.equal(await count(), before, 'snapshot conflicts must not insert or count duplicates');
      await db.prepare(race.sql).bind(...race.restore).run();
    }
  }
  const duplicate = { ack: true, ignored: false, ok: true, accepted: 0, duplicate: 2, rejected: 0 };
  assert.deepEqual((await request(push, 'POST', frame([sample, multiSample]))).acks, [{ id: 1, ...duplicate }]);
  assert.deepEqual((await send(frame([sample, multiSample]))).result, duplicate);
  assert.equal((await send(frame([{ ...sample, scheduled_at: now - 60 }]))).result.accepted, 1);
  assert.equal((await request(push, 'POST', frame([{ ...multiSample, scheduled_at: now - 60 }]))).acks[0].accepted, 1);
  const batch = Array(64).fill(sample);
  assert.equal((await send(frame(batch))).result.duplicate, 64);
  assert.equal((await request(push, 'POST', frame(batch))).acks[0].duplicate, 64);
  await request(push, 'POST', [frame(batch), frame([sample])], 413);
  const secondSample = { ...multiSample, source_version: secondConfig.monitor_targets.find(t => t.monitor_id === multi.id).source_version, status: 0 };
  const concurrent = await Promise.all([1, 2].map(() => request(`/api/public/agent/probe-results/${second.token}`, 'POST', { samples: [secondSample] })));
  assert.equal(concurrent.reduce((sum, r) => sum + r.accepted, 0), 1);
  assert.equal(concurrent.reduce((sum, r) => sum + r.duplicate, 0), 1);
  const row = await db.prepare('SELECT * FROM monitor_probe_samples WHERE monitor_id=? AND node_id=? AND scheduled_at=?').bind(single.id, agent.id, now).first();
  assert.deepEqual([row.source_version, row.status, row.latency_ms], [sample.source_version, 1, 12.5]);
  assert.equal((await request(observationPath)).observation.status, 1);
  assert.equal((await request(`${observationPath}&after=${fixture.now}`)).observation, null);
  const jobs = (await request(`/api/public/agent/jobs/${legacy.token}`)).jobs;
  const job = jobs.find(j => j.monitor_id === old.id); assert.ok(job);
  const diagnostic = 'HTTP destination blocked by Agent policy';
  const oldSample = { run_id: job.run_id, lease_token: job.lease_token, observed_at: fixture.now, status: 0, status_code: 0, latency_ms: 3, message: diagnostic, addons: {} };
  await request(`/api/public/agent/results/${legacy.token}`, 'POST', oldSample);
  assert.equal((await request(`/api/public/agent/results/${legacy.token}`, 'POST', oldSample)).duplicate, true);
  assert.equal((await request(`/__observation?id=${old.id}&agent=${legacy.id}`)).observation.message, diagnostic);
  await clock(now + 60); await request('/__tick');
  const live = JSON.parse((await db.prepare("SELECT json FROM live_state WHERE id='all'").first()).json);
  assert.equal(live[single.id].st, 1); assert.equal(live[single.id].v, 12.5);
  assert.equal(live[multi.id].st, 0); assert.equal(live[old.id].st, 0);
  assert.equal((await request('/api/overview')).monitors.find(row => row.id === old.id).msg, diagnostic);
  assert.equal(await jobCount(agent.id), 0); assert.equal(await jobCount(second.id), 0);
  for (const { sql, params } of await request('/__queries')) {
    const plan = await db.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...params).all();
    assert.ok(plan.results.some(row => /SEARCH monitor_probe_samples USING INDEX|SEARCH monitor_probe_samples USING COVERING INDEX/.test(row.detail)), JSON.stringify(plan.results));
    assert.ok(!plan.results.some(row => /SCAN monitor_probe_samples/.test(row.detail)));
  }
  const mixed = await create({ check_sources: [agent, legacy].map(a => ({ type: 'agent', agent_id: a.id })), check_consensus: 'any_down' });
  await request('/__schedule');
  await clock(now + 61);
  const mixedTarget = (await request(configPath)).monitor_targets.find(t => t.monitor_id === mixed.id);
  const mixedSample = { ...sample, monitor_id: mixed.id, source_version: mixedTarget.source_version, scheduled_at: now + 60, observed_at: now + 61 };
  assert.equal((await request(push, 'POST', frame([mixedSample]))).acks[0].accepted, 1);
  const mixedJob = (await request(`/api/public/agent/jobs/${legacy.token}`)).jobs.find(j => j.monitor_id === mixed.id);
  assert.ok(mixedJob);
  await request(`/api/public/agent/results/${legacy.token}`, 'POST', { ...oldSample, run_id: mixedJob.run_id, lease_token: mixedJob.lease_token, observed_at: now + 61, status: 0 });
  await clock(now + 120); await request('/__tick');
  const mixedLive = JSON.parse((await db.prepare("SELECT json FROM live_state WHERE id='all'").first()).json)[mixed.id];
  assert.equal(mixedLive.st, 0);
  assert.equal(await jobCount(agent.id), 0);
  await db.prepare('UPDATE monitors SET timeout_ms=timeout_ms+1 WHERE id=?').bind(single.id).run();
  const changed = await fetch(configPath, 'GET', undefined, { 'If-None-Match': etag });
  assert.equal(changed.status, 200); assert.notEqual(changed.headers.get('etag'), etag);
  await reject([sample], 409, 'monitor_target_stale', -32009);
  assert.equal((await request(observationPath)).observation, null);
  for (const change of ['probe', 'active']) {
    const endpoint = `/api/admin/agents/${agent.id}/${change}`;
    await request(endpoint, 'POST', change === 'probe' ? { enabled: false } : { active: false });
    assert.deepEqual((await request(configPath)).monitor_targets, []);
    await reject([sample], 403, 'agent_probe_disabled', -32003);
    await request(endpoint, 'POST', change === 'probe' ? { enabled: true } : { active: true });
  }
  for (const endpoint of ['/api/public/agent/probe-results/bad', '/api/public/agent/push/bad']) await request(endpoint, 'POST', frame([sample]), 401);
  await request('/api/public/agent/config/bad', 'GET', undefined, 401);
  await clock(fixture.now);
  const newTarget = (await request(configPath)).monitor_targets.find(target => target.monitor_id === single.id);
  const revised = { ...sample, source_version: newTarget.source_version, status_code: 201, message: 'new configuration' };
  assert.equal((await request(path, 'POST', { samples: [revised] })).accepted, 1, 'new version in the same slot is not a duplicate');
  assert.equal((await request(path, 'POST', { samples: [revised] })).duplicate, 1);
  assert.equal((await request(observationPath)).observation.message, revised.message);
  assert.equal((await request(observationPath)).observation.statusCode, 201);

  for (const node of [agent, second]) await report(node, [...caps, 'probe_ssl', 'probe_domain', 'probe_dns', 'probe_tls', 'probe_rdap', 'probe_http_chain']);
  const details = [
    { type: 'http', target: 'https://example.test', result: { status: 0, status_code: 0, message: 'HTTP connection refused' } },
    { type: 'http', target: 'https://example.test', check_ssl: 1, check_domain: 1, check_dns: 1, result: { status: 0, addons: {
      ssl: { status: 2, message: 'untrusted', observed_at: fixture.now, tls_valid: false, days_left: 2 },
      domain: { status: 1, message: 'registered', observed_at: fixture.now, days_left: 300 },
      dns: { status: 1, message: 'resolved', observed_at: fixture.now, records: ['192.0.2.1'], rcode: 'NOERROR' },
    } } },
    { type: 'rdap', target: 'example.test', result: { status_code: 200, days_left: 45, registration: { registrar: 'Example Registrar', statuses: ['ACTIVE','active'] } } },
    { type: 'tls', target: 'example.test:443', result: { days_left: 42 } },
    { type: 'dns', target: 'example.test', result: { records: ['192.0.2.2'] } },
    { type: 'http_chain', target: JSON.parse(readFileSync('test/fixtures/agent-probe-capabilities.json', 'utf8')).find(f => f.type === 'http_chain').target, options: JSON.parse(readFileSync('test/fixtures/agent-probe-capabilities.json', 'utf8')).find(f => f.type === 'http_chain').options,
      result: { steps: [{ index: 1, name: 'first', ok: true, statusCode: 201, latencyMs: 3, message: 'created' }] } },
  ];
  for (const detail of details) {
    const monitor = await request('/api/monitors', 'POST', { name: detail.type, type: detail.type, target: detail.target, interval_sec: 60,
      check_ssl: detail.check_ssl ?? 0, check_domain: detail.check_domain ?? 0, check_dns: detail.check_dns ?? 0,
      options_json: { ...detail.options, check_source: { type: 'agent', agent_id: agent.id } } }, 201);
    const target = (await request(configPath)).monitor_targets.find(target => target.monitor_id === monitor.id);
    const input = { ...sample, monitor_id: monitor.id, source_version: target.source_version, status_code: 201, message: 'probe detail', ...detail.result };
    assert.equal((await request(path, 'POST', { samples: [input] })).accepted, 1);
    const stored = await db.prepare('SELECT * FROM monitor_probe_samples WHERE monitor_id=?').bind(monitor.id).first();
    const read = await request(`/__observation?id=${monitor.id}&agent=${agent.id}`);
    const observation = read.observation;
    const multiple = await request('/api/monitors', 'POST', { name: detail.type, type: detail.type, target: detail.target, interval_sec: 60,
      check_ssl: detail.check_ssl ?? 0, check_domain: detail.check_domain ?? 0, check_dns: detail.check_dns ?? 0,
      options_json: { ...detail.options, check_sources: [agent, second].map(node => ({ type: 'agent', agent_id: node.id })), check_consensus: 'any_down' } }, 201);
    const multiTarget = (await request(configPath)).monitor_targets.find(target => target.monitor_id === multiple.id);
    assert.equal((await request(path, 'POST', { samples: [{ ...input, monitor_id: multiple.id, source_version: multiTarget.source_version }] })).accepted, 1);
    const node = (await request(`/api/monitors/${multiple.id}`)).probe_nodes.find(node => node.node_id === agent.id);
    assert.equal(stored.status_code, input.status_code);
    assert.equal(stored.message, input.message);
    assert.equal(observation.statusCode, input.status_code);
    if (input.registration) {
      assert.deepEqual(observation.registration,{registrar:'example registrar',statuses:['active']});
      assert.deepEqual(node.registration,observation.registration);
    }
    assert.equal(observation.message, input.message);
    if (input.steps) { assert.deepEqual(JSON.parse(stored.steps_json), input.steps); assert.deepEqual(observation.steps, input.steps); assert.deepEqual(node.steps, input.steps); }
    if (input.days_left !== undefined) { assert.equal(stored.days_left, input.days_left); assert.equal(observation.daysLeft, input.days_left); assert.equal(node.daysLeft, input.days_left); }
    if (input.records) { assert.deepEqual(JSON.parse(stored.records_json), input.records); assert.deepEqual(observation.records, input.records); assert.deepEqual(node.records, input.records); }
    if (input.addons) {
      assert.deepEqual(JSON.parse(stored.addons_json), input.addons);
      assert.equal(observation.addons.ssl.tls_valid, false);
      assert.equal(observation.addons.ssl.days, 2);
      assert.equal(observation.addons.domain.days, 300);
      assert.deepEqual(observation.addons.dns.records, ['192.0.2.1']);
    }
  }
  ws.close();
  console.log('PASS direct monitor probes: shared contract, config/ETag, all transports, atomic/idempotent inserts, indexed observations, consensus, legacy queue');
} finally { await mf.dispose(); }
