import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { applyD1Migrations } from '../helpers/apply-d1-migrations.mjs';
import { workerBundlePlugins } from '../helpers/bundle-worker.mjs';

const fixture = JSON.parse(readFileSync('test/fixtures/host-monitor.json', 'utf8'));
const compiled = await build({ entryPoints: ['shared/host-monitor.ts'], bundle: true, write: false, format: 'esm' });
const shared = await import(`data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text).toString('base64')}`);
for (const input of fixture.invalid_patches) assert.throws(() => shared.validateHostPatch(input), undefined, JSON.stringify(input));
for (const input of fixture.valid_patches) assert.deepEqual(shared.validateHostPatch(input), input);
for (const value of [NaN, Infinity, -Infinity]) assert.throws(() => shared.validateHostPatch({ billing_amount: value }));
for (const item of fixture.dual_stack) assert.deepEqual(shared.dualStack(item.input), item.expected);
for (const item of fixture.cycles) {
  const cycle = shared.trafficCycle(Date.parse(item.now) / 1000, item.day);
  assert.equal(new Date(cycle.start * 1000).toISOString(), item.start);
  assert.equal(new Date(cycle.end * 1000).toISOString(), item.end);
}
const targetInput = { name: 'Global edge', protocol: 'tcp', host: 'example.com', port: 443 };
for (const input of fixture.invalid_targets) assert.throws(() => shared.validateLatencyTarget({ ...targetInput, ...input }), undefined, JSON.stringify(input));
assert.equal(shared.validateLatencyTarget({ ...targetInput, protocol: 'icmp', port: null }).port, null);
const presetBase = fixture.preset_base;
const invalidPresetRequests = [
  ...fixture.invalid_preset_requests,
  ...fixture.invalid_presets.map(({ patch, error }) => ({ input: { presets: [{ ...presetBase, ...patch }] }, error })),
];
for (const { input, error } of invalidPresetRequests) {
  assert.throws(() => shared.validateAgentLatencyPresets(input), { code: error }, JSON.stringify(input));
}
for (const field of ['port', 'interval_seconds', 'timeout_ms']) {
  for (const value of [NaN, Infinity, -Infinity]) assert.throws(() => shared.validateAgentLatencyPresets({ presets: [{ ...presetBase, [field]: value }] }));
}
const expectedPreset = { ...presetBase, name: presetBase.name.trim(), interval_seconds: 60, timeout_ms: 3000, expected_ms: null, is_public: true };
assert.deepEqual(shared.validateAgentLatencyPresets({ presets: [presetBase] }), [expectedPreset]);
assert.deepEqual(shared.validateAgentLatencyPresets({ presets: [] }), []);
let nextPresetId = 0;
assert.deepEqual(shared.validateAgentLatencyPresets({ presets: [{ ...presetBase, id: '' }, presetBase] }, () => nextPresetId++ ? 'generated' : presetBase.id).map(p => p.id), ['generated', presetBase.id]);
const validPresets = [
  { ...presetBase, id: '', name: '界'.repeat(80), host: '2001:db8::1', protocol: 'icmp', port: null, interval_seconds: 15, timeout_ms: 500, is_public: false },
  { ...presetBase, id: 'x'.repeat(128), host: '192.0.2.1', port: 65535, interval_seconds: 3600, timeout_ms: 15000 },
  { ...presetBase, id: 'tcp-v6', host: '2001:db8::1', port: 1 },
];
const validatedPresets = shared.validateAgentLatencyPresets({ presets: validPresets });
assert.equal(validatedPresets[0].name.length, 80);
assert.equal(validatedPresets[0].is_public, false);
assert.equal(validatedPresets[0].port, null);
const stamp = Date.parse('2024-02-27T12:00:00Z') / 1000;
let state = shared.advanceTraffic(null, stamp, 100, 200, 28);
state = shared.advanceTraffic(state, stamp + 1, 150, 280, 28);
state = shared.advanceTraffic(state, stamp + 2, 10, 20, 28);
assert.equal(state.tx_bytes, 60); assert.equal(state.rx_bytes, 100);
assert.equal(shared.advanceTraffic(state, stamp + 2, 999, 999, 28), state);
assert.equal(shared.advanceTraffic(state, stamp - 1, 999, 999, 28), state);
for (const [mode, used] of [['both', 160], ['tx', 60], ['rx', 100]]) {
  const view = shared.trafficView({ ...shared.HOST_DEFAULTS, traffic_reset_day: 28, traffic_quota_mode: mode, traffic_quota_bytes: 100 }, state, stamp + 2);
  assert.equal(view.traffic_used_bytes, used); assert.equal(view.traffic_used_percent, used);
}
state = shared.advanceTraffic(state, Date.parse('2024-02-28T00:00:00Z') / 1000, 30, 40, 28);
assert.equal(state.tx_bytes, 20); assert.equal(state.rx_bytes, 20);
assert.equal(shared.billingDue({ ...shared.HOST_DEFAULTS, billing_expires_at: '2024-02-28', billing_alert_days: 1 }, stamp), true);
assert.equal(shared.billingDue({ ...shared.HOST_DEFAULTS, billing_expires_at: '2024-02-28', billing_alert_days: 1, billing_auto_renew: true }, stamp), false);
assert.equal(shared.latencySummary([{ checked_at: 'a', latency_ms: 10, success: true }, { checked_at: 'b', latency_ms: null, success: false }]).loss_percent, 50);
assert.equal(shared.latencySummary([]).avg_ms, null);

const bundle = await build({ stdin: { resolveDir: process.cwd(), loader: 'ts', contents: `
import { api } from './backends/worker/src/api';
import { checkHostAlerts } from './backends/worker/src/lib/agent/host-monitor';
import { pruneLatency, scheduleLatencyJobs } from './backends/worker/src/lib/agent/latency';
import { pruneAgentProbeJobs } from './backends/worker/src/lib/agent/probes';
import { bootstrapSchema } from './backends/worker/src/lib/db/bootstrap';
import { scheduleAgentProbeJobs } from './backends/worker/src/lib/agent/probes';
export default { async fetch(request,env,ctx) {
 const url=new URL(request.url);
 if(url.pathname==='/__alerts'){await checkHostAlerts(env,Number(url.searchParams.get('now')));return Response.json({ok:true});}
 if(url.pathname==='/__prune'){const now=Number(url.searchParams.get('now'));await pruneAgentProbeJobs(env,now);await pruneLatency(env,now,7);return Response.json({ok:true});}
 if(url.pathname==='/__bootstrap')return Response.json(await bootstrapSchema(env));
 if(url.pathname==='/__latency-jobs'){await scheduleLatencyJobs(env,Number(url.searchParams.get('now') ?? Math.floor(Date.now()/1000)));return Response.json({ok:true});}
 if(url.pathname==='/__monitor-jobs'){const {getDB}=await import('./backends/worker/src/lib/db/factory');const rows=await getDB(env).query('SELECT * FROM monitors');await scheduleAgentProbeJobs(env,rows,Math.floor(Date.now()/1000));return Response.json({ok:true});}
 return api.fetch(request,env,ctx);
}};` }, bundle: true, write: false, format: 'esm', target: 'es2022', logLevel: 'error', plugins: workerBundlePlugins() });
const mf = new Miniflare({ modules: true, script: bundle.outputFiles[0].text, compatibilityDate: '2025-01-01', compatibilityFlags: ['nodejs_compat'],
  d1Databases: { DB: 'host-monitor' }, kvNamespaces: { CONFIG: 'host-monitor' }, analyticsEngineDatasets: { UPTIME: { dataset: 'host-monitor' } },
  bindings: { ADMIN_TOKEN: 'host-monitor-fixture', DATABASE_TYPE: 'd1' } });
async function request(path, method = 'GET', body, auth = true) {
  const response = await mf.dispatchFetch(`http://localhost${path}`, { method, headers: { ...(auth ? { authorization: 'Bearer host-monitor-fixture' } : {}), 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, headers: response.headers, body: await response.json() };
}
async function ok(path, method = 'GET', body, auth = true) {
  const result = await request(path, method, body, auth); assert.ok(result.status >= 200 && result.status < 300, `${path}: ${JSON.stringify(result)}`); return result.body;
}
try {
  const db = await mf.getD1Database('DB'); await applyD1Migrations(db);
  await db.batch([
    db.prepare('ALTER TABLE agent_latency_targets DROP COLUMN excluded_agent_ids'),
    db.prepare('ALTER TABLE agent_latency_targets DROP COLUMN group_ids'),
    db.prepare("DELETE FROM d1_migrations WHERE name='0077_latency_scope.sql'"),
    db.prepare(`INSERT INTO agent_latency_targets(id,name,protocol,host,port,agent_ids,created_at,updated_at)
      VALUES ('before-scope','Old target','tcp','example.com',443,'["existing-agent"]','2026-01-01','2026-01-01')`),
  ]);
  assert.deepEqual((await ok('/__bootstrap')).applied, ['0077_latency_scope.sql']);
  const upgraded = await db.prepare("SELECT agent_ids,group_ids,excluded_agent_ids FROM agent_latency_targets WHERE id='before-scope'").first();
  assert.deepEqual(upgraded, { agent_ids: '["existing-agent"]', group_ids: '[]', excluded_agent_ids: '[]' });
  await db.prepare("DELETE FROM agent_latency_targets WHERE id='before-scope'").run();
  assert.deepEqual((await ok('/__bootstrap')).applied, []);
  const presentation = await ok('/api/admin/presentation');
  await ok('/api/admin/presentation', 'PUT', { config: { ...presentation.config, agentEnabled: true, domains: [] }, revision: presentation.revision });
  const agent = await ok('/api/admin/agents', 'POST', { name: 'Host fixture' });
  const other = await ok('/api/admin/agents', 'POST', { name: 'Other fixture' });
  const id = agent.id, now = Math.floor(Date.now() / 1000);
  const push = (method, params) => ok(`/api/public/agent/push/${agent.token}`, 'POST', { method, params }, false);
  await push('basicReport', { name: 'Host', os: 'linux', arch: 'x86_64', kernel: 'test', cpu_model: 'CPU', cpu_cores: 1, mem_total: 100,
    version: '1.0.0', publicIp: '192.0.2.10', publicIpv6: '2001:db8::10', transport: 'http', report_interval_secs: 60, capabilities: ['probe_tcp', 'probe_icmp'] });
  const presetPath = '/api/admin/agent-latency-presets';
  const presetRequest = async (method, input, status = 200, auth = true) => {
    const result = await request(presetPath, method, input, auth);
    assert.equal(result.status, status, JSON.stringify(result.body));
    assert.equal(result.headers.get('cache-control'), 'private, no-store');
    return result.body;
  };
  await presetRequest('GET', undefined, 401, false);
  await presetRequest('PUT', { presets: [] }, 401, false);
  assert.deepEqual(await presetRequest('GET'), { presets: [] });
  const { id: omittedId, ...missingIdPreset } = presetBase;
  const saved = await presetRequest('PUT', { presets: [missingIdPreset, { ...presetBase, id: '' }, presetBase] });
  assert.equal(saved.presets.length, 3);
  assert.equal(new Set(saved.presets.map(p => p.id)).size, 3);
  for (const preset of saved.presets) {
    assert.match(preset.id, /^[a-zA-Z0-9_-]{1,128}$/);
    assert.deepEqual({ ...preset, id: presetBase.id }, expectedPreset);
  }
  assert.equal(saved.presets[2].id, omittedId);
  assert.deepEqual(await presetRequest('GET'), saved);
  const config = await mf.getKVNamespace('CONFIG');
  assert.deepEqual(await config.get('agent_latency_presets', 'json'), saved.presets);
  for (const { input, error } of invalidPresetRequests) assert.deepEqual(await presetRequest('PUT', input, 400), { error });
  const malformed = await mf.dispatchFetch(`http://localhost${presetPath}`, { method: 'PUT', headers: { authorization: 'Bearer host-monitor-fixture', 'content-type': 'application/json' }, body: '{' });
  assert.equal(malformed.status, 400);
  assert.deepEqual(await malformed.json(), { error: 'invalid_request' });
  assert.deepEqual(await presetRequest('GET'), saved);
  const replacement = { ...saved.presets[0], name: 'Updated template', protocol: 'icmp', port: null, is_public: false };
  const updated = await presetRequest('PUT', { presets: [replacement] });
  assert.deepEqual(updated, { presets: [replacement] });
  assert.deepEqual(await presetRequest('GET'), updated);
  assert.doesNotMatch(JSON.stringify(await ok('/api/admin/settings')), /agent_latency_presets/);
  const rejectedSetting = await request('/api/admin/settings', 'PUT', { agent_latency_presets: [] });
  assert.equal(rejectedSetting.status, 400);
  assert.deepEqual(rejectedSetting.body, { error: 'invalid_settings', failures: [{ key: 'agent_latency_presets', error: 'unknown_key' }] });
  await ok('/api/admin/settings', 'PUT', { 'site.title': 'Preset fixture' });
  assert.deepEqual(await presetRequest('GET'), updated);
  const fullLibrary = await presetRequest('PUT', { presets: Array.from({ length: 50 }, () => missingIdPreset) });
  assert.equal(fullLibrary.presets.length, 50);
  assert.equal(new Set(fullLibrary.presets.map(p => p.id)).size, 50);
  assert.deepEqual(await presetRequest('PUT', { presets: [] }), { presets: [] });
  assert.deepEqual(await presetRequest('GET'), { presets: [] });
  await presetRequest('PUT', { presets: validPresets });
  assert.deepEqual((await ok(`/api/public/agent/jobs/${agent.token}`, 'GET', undefined, false)).jobs, []);
  for (const table of ['agent_latency_targets', 'agent_probe_jobs']) assert.equal((await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first()).n, 0);
  const report = (at, tx, rx) => ({ observed_at: at, summaries: [], interfaces: null, mounts: null, message: '', cpu: { usage: 5 }, ram: { total: 100, used: 10 }, swap: { total: 0, used: 0 },
    load: { load1: 0, load5: 0, load15: 0 }, disk: { total: 100, used: 10 }, network: { up: 0, down: 0, totalUp: tx, totalDown: rx }, connections: { tcp: 0, udp: 0 }, uptime: 1, process: 1 });
  await push('report', report(now - 5, 100, 200)); await push('report', report(now - 4, 150, 280)); await push('report', report(now - 3, 10, 20));
  await Promise.all([push('report', report(now - 3, 999, 999)), push('report', report(now - 4, 500, 500))]);
  const admin = () => ok(`/api/admin/agents/${id}/detail`);
  let row = (await admin()).agent; assert.equal(row.traffic_tx_bytes, 60); assert.equal(row.traffic_rx_bytes, 100); assert.equal(row.has_ipv4, true); assert.equal(row.has_ipv6, true);
  assert.equal(row.billing_currency, 'USD'); assert.equal(row.traffic_used_percent, null);
  for (const patch of fixture.invalid_patches) assert.equal((await request(`/api/admin/agents/${id}`, 'PATCH', patch)).status, 400, JSON.stringify(patch));
  const expires = new Date((now + 86400) * 1000).toISOString();
  await ok(`/api/admin/agents/${id}`, 'PUT', { billing_amount: 12.5, billing_currency: 'EUR', billing_cycle: 'annual', billing_expires_at: expires, billing_alert_days: 3, traffic_quota_bytes: 100, traffic_alert_percent: 80 });
  for (const path of ['/api/public/agents', `/api/public/agents/${id}`, `/api/public/servers/${id}?view=agent`, '/api/public/servers?view=agent']) {
    const publicData = await ok(path, 'GET', undefined, false); const text = JSON.stringify(publicData);
    assert.doesNotMatch(text, /192\.0\.2\.10|2001:db8::10|billing_amount|billing_currency|billing_expires_at/); assert.match(text, /"has_ipv4":true/);
  }
  for (const mode of ['both','tx','rx']) { await ok(`/api/admin/agents/${id}`, 'PATCH', { traffic_quota_mode: mode }); assert.equal((await admin()).agent.traffic_used_bytes, { both: 160, tx: 60, rx: 100 }[mode]); }
  await ok(`/api/admin/agents/${id}`, 'PATCH', { billing_public: true }); assert.equal((await ok(`/api/public/agents/${id}`, 'GET', undefined, false)).agent.billing_amount, 12.5);
  assert.equal((await request('/api/admin/agent-latency-targets', 'GET', undefined, false)).status, 401);
  for (const patch of fixture.invalid_targets) assert.equal((await request('/api/admin/agent-latency-targets', 'POST', { ...targetInput, ...patch })).status, 400, JSON.stringify(patch));
  const targetsPath = '/api/admin/agent-latency-targets';
  for (const bad of [{ group_ids: ['missing'] }, { excluded_agent_ids: ['missing'] }]) {
    assert.equal((await request(targetsPath, 'POST', { ...targetInput, ...bad })).status, 404);
  }
  const group = await ok('/api/admin/agent-groups', 'POST', { name: 'Scope', weight: 0 });
  const move = group_id => ok(`/api/admin/agents/${id}/taxonomy`, 'PUT', { group_id, tag_ids: [] });
  const scoped = (await ok(targetsPath, 'POST', { ...targetInput, group_ids: [group.id, group.id] })).target;
  assert.deepEqual(scoped.group_ids, [group.id]);
  const visible = async () => (await ok(`/api/public/agents/${id}`, 'GET', undefined, false)).agent.latency_summaries.length;
  assert.equal(await visible(), 0);
  await move(group.id);
  assert.equal(await visible(), 1);
  await ok(`${targetsPath}/${scoped.id}`, 'PUT', { excluded_agent_ids: [id], agent_ids: [id] });
  assert.equal(await visible(), 0, 'exclusions override individual and group membership');
  await ok(`${targetsPath}/${scoped.id}`, 'PUT', { excluded_agent_ids: [], agent_ids: [] });
  assert.equal(await visible(), 1);
  await ok('/__latency-jobs');
  const scopedJob = (await ok(`/api/public/agent/jobs/${agent.token}`, 'GET', undefined, false)).jobs[0];
  assert.equal(scopedJob.monitor_id, `latency:${scoped.id}`);
  await move(null);
  assert.equal(await visible(), 0);
  assert.equal((await request(`/api/public/agent/results/${agent.token}`, 'POST', {
    run_id: scopedJob.run_id, lease_token: scopedJob.lease_token, observed_at: now, status: 1, latency_ms: 12, status_code: 0, message: '', addons: {},
  }, false)).status, 409);
  await move(group.id);
  await ok(`/api/admin/agent-groups/${group.id}`, 'DELETE');
  assert.equal(await visible(), 0);
  const retired = (await ok(`${targetsPath}/${scoped.id}`, 'PUT', { enabled: false })).target;
  assert.equal(retired.enabled, false);
  assert.deepEqual(retired.group_ids, [group.id]);
  await ok(`${targetsPath}/${scoped.id}`, 'PUT', { enabled: true, group_ids: [group.id] });
  assert.equal(await visible(), 0, 'retiring the only group must not make a target global');
  assert.equal((await request(`${targetsPath}/${scoped.id}`, 'PUT', { group_ids: [group.id, 'missing'] })).status, 404);
  await ok(`${targetsPath}/${scoped.id}`, 'DELETE');
  const target = (await ok('/api/admin/agent-latency-targets', 'POST', { ...targetInput, agent_ids: [id], interval_seconds: 15 })).target;
  const privateTarget = (await ok('/api/admin/agent-latency-targets', 'POST', { name: 'Private edge', protocol: 'icmp', host: '2001:db8::1', port: null, is_public: false })).target;
  assert.equal((await request('/api/admin/agent-latency-targets', 'POST', { ...targetInput, agent_ids: ['missing'] })).status, 404);
  const poll = () => ok(`/api/public/agent/jobs/${agent.token}`, 'GET', undefined, false);
  await ok('/__latency-jobs');
  const polls = await Promise.all([poll(), poll()]); const jobs = polls.flatMap(p => p.jobs);
  assert.equal(new Set(jobs.map(j => j.run_id)).size, jobs.length); assert.equal(jobs.length, 2);
  const job = jobs.find(j => j.monitor_id === `latency:${target.id}`); assert.ok(job); assert.equal(job.type, 'tcp'); assert.equal(job.target, 'example.com:443');
  const result = { run_id: job.run_id, lease_token: job.lease_token, observed_at: now, status: 1, latency_ms: 12, status_code: 0, message: '', addons: {} };
  assert.equal((await request(`/api/public/agent/results/${other.token}`, 'POST', result, false)).status, 404);
  const results = await Promise.all([ok(`/api/public/agent/results/${agent.token}`, 'POST', result, false), ok(`/api/public/agent/results/${agent.token}`, 'POST', result, false)]);
  assert.equal(results.filter(r => r.duplicate).length, 1);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM agent_latency_samples WHERE target_id=?').bind(target.id).first()).n, 1);
  const pointTime = new Date((now - 1) * 1000).toISOString();
  await db.prepare('INSERT INTO agent_latency_samples(id,target_id,agent_id,latency_ms,success,error,checked_at) VALUES (?,?,?,NULL,0,?,?)').bind('failure',target.id,id,'private error',pointTime).run();
  let publicRow = (await ok(`/api/public/agents/${id}`, 'GET', undefined, false)).agent;
  assert.equal(publicRow.latency_summaries.length, 1); assert.equal(publicRow.latency_summaries[0].latest_ms, 12); assert.equal(publicRow.latency_summaries[0].loss_percent, 50);
  const series = await ok(`/api/public/agents/${id}/latency?range=24h`, 'GET', undefined, false);
  assert.equal(series.targets[0].avg_ms, 12); assert.equal(series.targets[0].p95_ms, 12); assert.equal(series.targets[0].points.length, 2); assert.doesNotMatch(JSON.stringify(series), /private error|Private edge|example.com/);
  for (const range of ['1h','6h','24h','7d']) assert.equal((await request(`/api/public/agents/${id}/latency?range=${range}`, 'GET', undefined, false)).status, 200);
  assert.deepEqual((await request(`/api/public/agents/${id}/latency?range=bad`, 'GET', undefined, false)).body, { error: 'invalid_latency_range' });
  assert.equal((await request(`/api/public/agents/${id}/latency?range=`, 'GET', undefined, false)).status, 400);
  const privateJob = jobs.find(j => j.monitor_id === `latency:${privateTarget.id}`);
  await db.prepare('UPDATE agent_probe_jobs SET lease_until=? WHERE run_id=?').bind(now - 1, privateJob.run_id).run();
  const reclaimed = (await poll()).jobs.find(j => j.run_id === privateJob.run_id);
  assert.ok(reclaimed); assert.notEqual(reclaimed.lease_token, privateJob.lease_token);
  assert.equal((await request(`/api/public/agent/results/${agent.token}`, 'POST', { ...result, run_id: privateJob.run_id, lease_token: privateJob.lease_token }, false)).status, 409);
  await ok(`/api/admin/agent-latency-targets/${privateTarget.id}`, 'PUT', { enabled: false });
  assert.equal((await request(`/api/public/agent/results/${agent.token}`, 'POST', { ...result, run_id: privateJob.run_id, lease_token: privateJob.lease_token }, false)).status, 409);
  await ok('/__prune?now=' + now); assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM agent_probe_jobs WHERE run_id=?').bind(job.run_id).first()).n, 1);
  await db.prepare('INSERT INTO agent_latency_samples(id,target_id,agent_id,latency_ms,success,checked_at) VALUES (?,?,?,?,1,?)').bind('expired',target.id,id,1,new Date((now-8*86400)*1000).toISOString()).run();
  await ok('/__prune?now=' + now); assert.equal(await db.prepare("SELECT id FROM agent_latency_samples WHERE id='expired'").first(), null);
  const inserts = Array.from({ length: 25 }, (_, index) => db.prepare('INSERT INTO agent_latency_samples(id,target_id,agent_id,latency_ms,success,checked_at) VALUES (?,?,?,?,1,?)').bind(`point-${index}`,target.id,id,index,new Date((now - 30 + index) * 1000).toISOString()));
  await db.batch(inserts);
  publicRow = (await ok(`/api/public/agents/${id}`, 'GET', undefined, false)).agent; assert.equal(publicRow.latency_summaries[0].points.length, 20);
  assert.equal((await ok(`/api/public/agents/${id}/latency?range=1h`, 'GET', undefined, false)).targets[0].points.length, 27);
  const probePath = `/api/admin/agents/${id}/probe`;
  const latencyPath = `/api/public/agents/${id}/latency?range=1h`;
  await ok(probePath, 'POST', { enabled: false });
  const pausedAgent = (await ok(`/api/public/agents/${id}`, 'GET', undefined, false)).agent;
  assert.equal(pausedAgent.latency_probes_paused, true);
  assert.equal((await ok('/api/public/servers?view=agent', 'GET', undefined, false)).servers.find(row => row.id === id).latency_probes_paused, true);
  assert.equal(pausedAgent.latency_summaries[0].points.length, 20, 'pausing keeps historical samples');
  assert.equal(Object.hasOwn(pausedAgent, 'probe_enabled'), false);
  assert.equal((await ok(latencyPath, 'GET', undefined, false)).latency_probes_paused, true);
  assert.deepEqual((await poll()).jobs, []);
  await ok(probePath, 'POST', { enabled: true });
  assert.equal((await ok(latencyPath, 'GET', undefined, false)).latency_probes_paused, undefined);
  const editPath = `/api/admin/agent-latency-targets/${target.id}`;
  const listed = (await ok('/api/public/servers?view=agent', 'GET', undefined, false)).servers;
  assert.equal(listed.find(row => row.id === id).latency_probes_paused, undefined);
  await ok(editPath, 'PUT', { is_public: false });
  await ok(probePath, 'POST', { enabled: false });
  const privateOnly = (await ok(latencyPath, 'GET', undefined, false));
  assert.deepEqual(privateOnly.targets, []);
  assert.equal(privateOnly.latency_probes_paused, undefined, 'private targets must not be disclosed');
  assert.equal((await ok(`/api/public/agents/${id}`, 'GET', undefined, false)).agent.latency_probes_paused, undefined);
  await ok(probePath, 'POST', { enabled: true });
  await ok(editPath, 'PUT', { is_public: true });
  await ok(editPath, 'PUT', { port: 22 });
  assert.deepEqual((await ok(`/api/public/agents/${id}`, 'GET', undefined, false)).agent.latency_summaries[0].points, []);
  await ok('/__latency-jobs?now=' + (now - 60));
  const newJob = (await poll()).jobs.find(item => item.monitor_id === `latency:${target.id}`);
  assert.equal(newJob.target, 'example.com:22');
  await ok(`/api/public/agent/results/${agent.token}`, 'POST', { ...result, run_id: newJob.run_id, lease_token: newJob.lease_token, latency_ms: 7 }, false);
  const changed = (await ok(`/api/public/agents/${id}/latency?range=1h`, 'GET', undefined, false)).targets[0];
  assert.deepEqual(changed.points.map(point => point.latency_ms), [7]);
  assert.equal(changed.loss_percent, 0);
  assert.equal(changed.avg_ms, 7);
  assert.equal(changed.baseline_sample_count, 1);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM agent_latency_samples WHERE target_id=?').bind(target.id).first()).n, 28);
  await db.prepare("INSERT INTO notifications(id,name,type,config_json,active,created_at,updated_at) VALUES ('host-notify','Host','webhook','{}',1,?,?)").bind(now,now).run();
  await Promise.all([ok('/__alerts?now=' + now), ok('/__alerts?now=' + now)]);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM agent_host_alerts WHERE agent_id=?').bind(id).first()).n, 2);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM pending_notifications').first()).n, 2);
  await ok('/__alerts?now=' + (now + 10)); assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM pending_notifications').first()).n, 2);
  await ok('/__alerts?now=' + (now + 86400)); assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM pending_notifications').first()).n, 3);
  await ok(`/api/admin/agents/${id}`, 'PATCH', { billing_auto_renew: true }); await ok('/__alerts?now=' + (now + 2 * 86400));
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM pending_notifications').first()).n, 3);
  const monitor = await ok('/api/monitors', 'POST', { name: 'Existing TCP monitor', type: 'tcp', target: 'example.com:443', interval_sec: 60, options_json: { check_source: { type: 'agent', agent_id: id } } });
  await ok('/__monitor-jobs');
  const capabilityTarget = (await ok('/api/admin/agent-latency-targets', 'POST', { ...targetInput, protocol: 'icmp', port: null })).target;
  await ok('/__latency-jobs');
  const mixed = (await poll()).jobs;
  assert.ok(mixed.some(j => j.monitor_id === monitor.id));
  const capabilityJob = mixed.find(j => j.monitor_id === `latency:${capabilityTarget.id}`); assert.ok(capabilityJob);
  await db.prepare('UPDATE agent_probe_jobs SET lease_until=? WHERE run_id=?').bind(now-1, capabilityJob.run_id).run();
  await db.prepare('UPDATE machine_live SET probe_capabilities=? WHERE agent_id=?').bind('["probe_tcp"]',id).run();
  assert.ok(!(await poll()).jobs.some(j => j.run_id === capabilityJob.run_id));
  assert.equal((await db.prepare('SELECT state FROM agent_probe_jobs WHERE run_id=?').bind(capabilityJob.run_id).first()).state, 'expired');
  for (let index=0;index<5;index++) await ok('/api/admin/agent-latency-targets', 'POST', { ...targetInput, name: `Capacity ${index}`, agent_ids: [id] });
  await ok('/__latency-jobs');
  const capped = (await poll()).jobs;
  assert.equal(capped.length, 4, 'the unchanged Agent accepts only four jobs per poll');
  await ok(`/api/admin/agent-latency-targets/${target.id}`, 'DELETE'); assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM agent_latency_samples WHERE target_id=?').bind(target.id).first()).n, 0);
  console.log('PASS host shared contract, D1 API, privacy, traffic, leases, concurrency, summaries and durable alerts');
} finally { await mf.dispose(); }
