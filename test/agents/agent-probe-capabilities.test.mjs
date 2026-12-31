import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { applyD1Migrations } from '../helpers/apply-d1-migrations.mjs';
import { workerBundlePlugins } from '../helpers/bundle-worker.mjs';
import { migrationPlan } from '../../scripts/db/build-schema-bootstrap.mjs';

const fixtures = JSON.parse(readFileSync('test/fixtures/agent-probe-capabilities.json', 'utf8'));
const compiled = await build({ entryPoints: ['shared/probe-results.ts'], bundle: true, write: false, format: 'esm' });
const { parseProbeResultDetails } = await import(`data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text).toString('base64')}`);
for (const fixture of JSON.parse(readFileSync('test/fixtures/agent-probe-results-invalid.json', 'utf8'))) {
  assert.equal(parseProbeResultDetails(fixture.type, fixture.input, 2), null);
}
for (const value of [NaN, Infinity, -Infinity]) assert.equal(parseProbeResultDetails('tls', { days_left: value }, 0), null);
assert.deepEqual(parseProbeResultDetails('tls', { days_left: 0 }, 0), { daysLeft: 0 });
assert.deepEqual(parseProbeResultDetails('dns', { records: [] }, 0), { records: [] });
assert.deepEqual(parseProbeResultDetails('http_chain', { steps: [] }, 2), { steps: [] });
// Keep every sample in the same polling interval, even on slow runners.
// 在较慢的测试环境中也让所有样本落在同一个拨测周期内。
const observedAt = Math.floor(Date.now() / 60000) * 60;
const bundle = await build({ stdin: { resolveDir: process.cwd(), loader: 'ts', contents: `
import { api } from './backends/worker/src/api';
import { scheduleAgentProbeJobs, latestAgentProbeObservation } from './backends/worker/src/lib/agent/probes';
import { getDB } from './backends/worker/src/lib/db/factory';
import { buildReading } from './backends/worker/src/lib/jobs/tick';
import { runTick } from './backends/worker/src/lib/jobs/tick';
import { invalidateLive } from './backends/worker/src/lib/monitor/store';
Date.now = () => ${observedAt} * 1000;
export default { async fetch(request, env, ctx) {
  const url = new URL(request.url), db = getDB(env), now = Math.floor(Date.now()/1000);
  if (url.pathname === '/__schedule') {
    const monitors = await db.query('SELECT * FROM monitors WHERE id=?', [url.searchParams.get('id')]);
    await scheduleAgentProbeJobs(env, monitors, now); return Response.json({ok:true});
  }
  if (url.pathname === '/__read') {
    const monitor = await db.queryOne('SELECT * FROM monitors WHERE id=?', [url.searchParams.get('id')]);
    const observation = await latestAgentProbeObservation(env, monitor, 0, now);
    return Response.json({observation, entry: buildReading(observation, observation.addons, undefined, now).entry});
  }
  if (url.pathname === '/__tick') { await runTick(env, now); invalidateLive(); return Response.json({ok:true}); }
  return api.fetch(request, env, ctx);
}};` }, bundle: true, write: false, format: 'esm', platform: 'neutral', plugins: workerBundlePlugins() });
const mf = new Miniflare({ modules: true, script: bundle.outputFiles[0].text, compatibilityDate: '2025-01-01', compatibilityFlags: ['nodejs_compat'], bindings: { ADMIN_TOKEN: 'probe-contract' }, d1Databases: { DB: 'probe-contract' }, kvNamespaces: ['CONFIG'] });
try {
  const db = await mf.getD1Database('DB');
  await applyD1Migrations(db);
  const request = async (path, method = 'GET', body, expected = 200) => {
    const response = await mf.dispatchFetch(`http://localhost${path}`, { method, headers: { authorization: 'Bearer probe-contract', 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const data = await response.json();
    assert.equal(response.status, expected, `${method} ${path}: ${JSON.stringify(data)}`);
    return data;
  };
  const agents = [];
  for (let i = 0; i < 2; i++) agents.push(await request('/api/admin/agents', 'POST', { name: `Contract ${i}` }, 201));
  const report = async (agent, capabilities) => { await request(`/api/public/agent/push/${agent.token}`, 'POST', { jsonrpc: '2.0', id: 1, method: 'basicReport', params: { kernel: 'fixture', mem_total: 1024, name: 'probe', os: 'linux', arch: 'x86_64', cpu_model: 'fixture', cpu_cores: 1, transport: 'http', version: '1.0.0', report_interval_secs: 60, capabilities } });
    await db.prepare('UPDATE machine_live SET reported_at=? WHERE agent_id=?').bind(observedAt, agent.id).run();
  };
  const savedIds = [];
  for (const fixture of fixtures) {
    const { type, target, options, result } = fixture;
    await report(agents[0], []); await report(agents[1], []);
    const check_source = { type: 'agent', agent_id: agents[0].id };
    const body = { name: type, type, target, warn_days: 30, interval_sec: 60, timeout_ms: 10000, options_json: { ...options, check_source } };
    assert.equal((await request('/api/monitors', 'POST', body, 400)).error, 'agent_probe_capability_required');
    await report(agents[0], [`probe_${type}`]);
    const { id } = await request('/api/monitors', 'POST', body, 201);
    savedIds.push([id, result]);
    const multiBody = { ...body, options_json: { ...options, check_sources: [check_source, { type: 'agent', agent_id: agents[1].id }], check_consensus: 'majority' } };
    assert.equal((await request('/api/monitors', 'POST', multiBody, 400)).error, 'agent_probe_capability_required');
    await report(agents[1], [`probe_${type}`]);
    const multi = await request('/api/monitors', 'POST', multiBody, 201);
    if (['redis', 'mqtt', 'sftp', 'snmp'].includes(type)) {
      const { password: secret, ...visible } = options;
      const path = '/api/monitors/' + id;
      const detail = await request(path);
      assert.equal(detail.monitor.hasPassword, true);
      assert.ok(!JSON.stringify(detail).includes(secret));
      await request(path, 'PUT', { options_json: { ...visible, check_source } });
      const { check_sources, check_consensus } = multiBody.options_json;
      for (const change of [{ check_source: check_sources[1] }, { check_sources, check_consensus }]) {
        const result = await request(path, 'PUT', { options_json: { ...visible, ...change } }, 400);
        assert.equal(result.error, 'middleware_credentials_invalid', type);
      }
      await request('/api/monitors/' + multi.id, 'PUT', {
        options_json: { ...visible, check_sources: [...check_sources].reverse(), check_consensus },
      });
    }
    await report(agents[0], []);
    assert.equal((await request(`/api/monitors/${id}`, 'PUT', { options_json: body.options_json }, 400)).error, 'agent_probe_capability_required');
    assert.equal((await request(`/api/monitors/${multi.id}`, 'PUT', { options_json: multiBody.options_json }, 400)).error, 'agent_probe_capability_required');
    await request(`/__schedule?id=${id}`);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM agent_probe_jobs WHERE monitor_id=?').bind(id).first()).n, 0);
    await report(agents[0], [`probe_${type}`]);
    await request(`/__schedule?id=${id}`);
    await report(agents[0], []);
    assert.equal((await request(`/api/public/agent/jobs/${agents[0].token}`)).jobs.length, 0);
    await report(agents[0], [`probe_${type}`]);
    const [job] = (await request(`/api/public/agent/jobs/${agents[0].token}`)).jobs;
    assert.ok(job, JSON.stringify({type, jobs: (await db.prepare('SELECT * FROM agent_probe_jobs WHERE monitor_id=?').bind(id).all()).results})); assert.equal(job.type, type); assert.deepEqual(job.options, options);
    if (type === 'tls' || type === 'rdap') assert.equal(job.warn_days, 30);
    const response = { run_id: job.run_id, lease_token: job.lease_token, observed_at: observedAt, status: 1, status_code: 200, latency_ms: 25, message: 'ok', addons: {}, ...result };
    const resultPath = `/api/public/agent/results/${agents[0].token}`;
    for (const bad of [{ records: [1] }, { days_left: null }, { steps: {} }]) await request(resultPath, 'POST', { ...response, ...bad }, 400);
    await request(resultPath, 'POST', response);
    assert.equal((await request(resultPath, 'POST', response)).duplicate, true);
    const expected = { ...result };
    if ('days_left' in expected) { expected.daysLeft = expected.days_left; delete expected.days_left; }
    const row = await db.prepare('SELECT * FROM agent_probe_jobs WHERE run_id=?').bind(job.run_id).first();
    assert.deepEqual(JSON.parse(row.addons_json).primary, expected);
    const read = await request(`/__read?id=${id}`);
    for (const [key, value] of Object.entries(expected)) { assert.deepEqual(read.observation[key], value); assert.deepEqual(read.entry[key], value); }
    await request(`/__schedule?id=${multi.id}`);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM agent_probe_jobs WHERE monitor_id=?').bind(multi.id).first()).n, 2);
    for (const agent of agents) {
      const [multiJob] = (await request(`/api/public/agent/jobs/${agent.token}`)).jobs;
      assert.ok(multiJob); assert.deepEqual(multiJob.options, options);
      await request(`/api/public/agent/results/${agent.token}`, 'POST', { ...response, run_id: multiJob.run_id, lease_token: multiJob.lease_token });
    }
    const detail = await request(`/api/monitors/${multi.id}`);

    for (const node of detail.probe_nodes) { assert.equal(node.status, 1); for (const [key, value] of Object.entries(expected)) assert.deepEqual(node[key], value); }
    await db.prepare('UPDATE monitors SET active=0 WHERE id=?').bind(multi.id).run();
  }
  await report(agents[0], fixtures.map(f => `probe_${f.type}`));
  await request('/__tick');
  for (const [id, result] of savedIds) {
    const detail = await request(`/api/monitors/${id}`);
    assert.equal(detail.live.source_last_observed_at, observedAt, detail.monitor.type);
    for (const [key, value] of Object.entries(result)) assert.deepEqual(detail.live[key === 'days_left' ? 'daysLeft' : key], value);
  }
  for (const type of ['redis','mqtt']) {
    const index = fixtures.findIndex(f => f.type === type), id = savedIds[index][0];
    const detail = await request(`/api/monitors/${id}`);
    await request(`/api/monitors/${id}`, 'PUT', { options_json: JSON.parse(detail.monitor.options_json) });
    const stored = await db.prepare('SELECT options_json FROM monitors WHERE id=?').bind(id).first();
    assert.equal(JSON.parse(stored.options_json).password, fixtures[index].options.password);
  }
  const before = (await db.prepare('SELECT * FROM agent_probe_jobs ORDER BY run_id').all()).results;
  const migration = migrationPlan().find(file => file.name === '0074_ssh_monitors.sql');
  for (let i = 0; i < 2; i++) await db.batch(migration.statements.map(sql => db.prepare(sql)));
  assert.deepEqual((await db.prepare('SELECT * FROM agent_probe_jobs ORDER BY run_id').all()).results, before);
  assert.deepEqual((await db.prepare('PRAGMA foreign_key_check').all()).results, []);
  console.log(`PASS Agent ${fixtures.length} capability routes, single/multi rejection, dispatch recheck, options, result persistence/readback, D1 repeat migration`);
} finally { await mf.dispose(); }
