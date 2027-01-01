import assert from 'node:assert/strict';
import postgres from 'postgres';
import { readFileSync, readdirSync } from 'node:fs';
import { api } from '../../backends/worker/src/api';
import { checkHostAlerts } from '../../backends/worker/src/lib/agent/host-monitor';
import { withDBScope } from '../../backends/worker/src/lib/db/factory';
import { latencySummaries, pollLatencyJobs, pruneLatency, scheduleLatencyJobs } from '../../backends/worker/src/lib/agent/latency';
import { submitAgentProbeResult, pruneAgentProbeJobs } from '../../backends/worker/src/lib/agent/probes';
import { dispatchRpc } from '../../backends/worker/src/lib/agent/report';
import type { Env, Agent } from '../../backends/worker/src/types';

const base = process.env.TEST_DATABASE_URL!;
assert.equal(new URL(base).hostname, '127.0.0.1');
const admin = postgres(base, { max: 1, onnotice() {} });
const name = `host_worker_${crypto.randomUUID().replaceAll('-', '')}`;
await admin.unsafe(`CREATE DATABASE ${name}`);
const url = new URL(base); url.pathname = `/${name}`;
const sql = postgres(url.toString(), { max: 1, onnotice() {} });
const kv = new Map<string, string>();
const env = { DATABASE_TYPE: 'postgres', DATABASE_URL: url.toString(), ADMIN_TOKEN: 'host-fixture',
  CONFIG: { async get(key: string, mode?: string) { const value = kv.get(key) ?? null; return mode === 'json' && value ? JSON.parse(value) : value; }, async put(key: string, value: string) { kv.set(key, value); }, async delete(key: string) { kv.delete(key); } }, UPTIME: { writeDataPoint() {} } } as unknown as Env;
const ctx = { waitUntil(promise: Promise<unknown>) { void promise.catch(() => {}); }, passThroughOnException() {} } as ExecutionContext;
async function request(path: string, method = 'GET', body?: unknown, status = 200, auth = true) {
  const response = await api.fetch(new Request('http://localhost' + path, { method, headers: { ...(auth ? { authorization: 'Bearer ' + env.ADMIN_TOKEN } : {}), 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), env, ctx);
  const result = await response.json() as any; assert.equal(response.status, status, JSON.stringify(result)); return result;
}
try {
  const epochMigration = '0055_agent_latency_endpoint.postgres.sql';
  const scopeMigration = '0057_latency_scope.postgres.sql';
  for (const file of readdirSync('database/schema/postgres').filter(file => file.endsWith('.postgres.sql') && file !== epochMigration && file !== scopeMigration).sort()) {
    await sql.unsafe(readFileSync(`database/schema/postgres/${file}`, 'utf8'));
    await sql`INSERT INTO schema_migrations(name,applied_at) VALUES(${file},1)`;
  }
  await sql.unsafe(readFileSync('database/schema/postgres/0042_host_monitor.postgres.sql', 'utf8'));
  await sql`INSERT INTO agents(id,name,token,created_at,updated_at) VALUES ('pre-epoch-agent','Legacy host','pre-epoch-token',1,1)`;
  await sql`INSERT INTO agent_latency_targets(id,name,protocol,host,port,created_at,updated_at) VALUES ('pre-epoch-target','Legacy edge','tcp','example.com',443,'2000-01-01','2000-01-01')`;
  await sql`INSERT INTO agent_latency_samples(id,target_id,agent_id,latency_ms,success,checked_at,target_version) VALUES ('pre-epoch-sample','pre-epoch-target','pre-epoch-agent',17,1,'2000-01-01','fixture-version')`;
  await sql.unsafe(readFileSync(`database/schema/postgres/${epochMigration}`, 'utf8'));
  await sql`INSERT INTO schema_migrations(name,applied_at) VALUES(${epochMigration},1)`;
  await sql.unsafe(readFileSync(`database/schema/postgres/${scopeMigration}`, 'utf8'));
  await sql`INSERT INTO schema_migrations(name,applied_at) VALUES(${scopeMigration},1)`;
  const [legacy] = await sql`SELECT t.group_ids,t.excluded_agent_ids,s.latency_ms,s.target_version,s.endpoint_epoch,t.endpoint_epoch AS target_epoch FROM agent_latency_samples s JOIN agent_latency_targets t ON t.id=s.target_id WHERE s.id='pre-epoch-sample'`;
  assert.deepEqual({ ...legacy }, { group_ids: '[]', excluded_agent_ids: '[]', latency_ms: 17, target_version: 'fixture-version', endpoint_epoch: '', target_epoch: '' });
  await sql`DELETE FROM agents WHERE id='pre-epoch-agent'`;
  await sql`DELETE FROM agent_latency_targets WHERE id='pre-epoch-target'`;
  const presentation = await request('/api/admin/presentation');
  await request('/api/admin/presentation', 'PUT', { config: { ...presentation.config, agentEnabled: true }, revision: presentation.revision });
  const { id, token } = await request('/api/admin/agents', 'POST', { name: 'Postgres host' }, 201);
  const now = Math.floor(Date.now() / 1000);
  await request(`/api/admin/agents/${id}`, 'PATCH', { billing_amount: 0, billing_cycle: 'free', billing_expires_at: new Date(now * 1000).toISOString(), billing_alert_days: 1, traffic_quota_bytes: 100, traffic_alert_percent: 80 });
  const agent = (await sql`SELECT * FROM agents WHERE id=${id}`)[0] as unknown as Agent;
  await withDBScope(env, async scoped => {
    await dispatchRpc(scoped, agent, { jsonrpc: '2.0', id: 1, method: 'basicReport', params: { name: 'Host', os: 'linux', arch: 'x86_64', kernel: '', cpu_model: '', cpu_cores: 1, mem_total: 100, version: '1.0.0', publicIp: '192.0.2.1', publicIpv6: '2001:db8::1', transport: 'http', report_interval_secs: 60, capabilities: ['probe_tcp','probe_icmp'] } });
    for (const [observed_at, totalUp, totalDown] of [[now-5,100,200],[now-4,150,280],[now-3,10,20],[now-3,999,999],[now-4,999,999]]) {
      await dispatchRpc(scoped, agent, { jsonrpc: '2.0', id: 1, method: 'report', params: { observed_at, summaries: [], interfaces: null, mounts: null, message: '', cpu: { usage: 5 }, ram: { total: 100, used: 10 }, swap: { total: 0, used: 0 }, load: { load1: 0, load5: 0, load15: 0 }, disk: { total: 100, used: 10 }, network: { up: 0, down: 0, totalUp, totalDown }, connections: { tcp: 0, udp: 0 }, uptime: 1, process: 1 } });
    }
  });
  const detail = await request(`/api/admin/agents/${id}/detail`);
  assert.equal(detail.agent.traffic_tx_bytes, 60); assert.equal(detail.agent.traffic_rx_bytes, 100); assert.equal(detail.agent.has_ipv6, true);
  const publicRow = await request(`/api/public/agents/${id}`, 'GET', undefined, 200, false);
  assert.doesNotMatch(JSON.stringify(publicRow), /billing_amount|192\.0\.2\.1|2001:db8::1/);
  const presetPath = '/api/admin/agent-latency-presets';
  await request(presetPath, 'GET', undefined, 401, false);
  await request(presetPath, 'PUT', { presets: [] }, 401, false);
  assert.deepEqual(await request(presetPath), { presets: [] });
  const preset = { name: 'Postgres template', protocol: 'tcp', host: 'example.com', port: 443 };
  const library = await request(presetPath, 'PUT', { presets: [preset, { ...preset, id: '' }] });
  assert.equal(library.presets.length, 2);
  assert.notEqual(library.presets[0].id, library.presets[1].id);
  assert.deepEqual(await request(presetPath), library);
  assert.deepEqual(JSON.parse(kv.get('agent_latency_presets')!), library.presets);
  assert.equal((await request(presetPath, 'PUT', { presets: [library.presets[0], library.presets[0]] }, 400)).error, 'duplicate_latency_preset_id');
  const updatedPreset = { ...library.presets[0], name: 'Updated Postgres template', protocol: 'icmp', port: null, is_public: false };
  assert.deepEqual(await request(presetPath, 'PUT', { presets: [updatedPreset] }), { presets: [updatedPreset] });
  assert.deepEqual(await request(presetPath), { presets: [updatedPreset] });
  assert.doesNotMatch(JSON.stringify(await request('/api/admin/settings')), /agent_latency_presets/);
  assert.equal((await request('/api/admin/settings', 'PUT', { agent_latency_presets: [] }, 400)).error, 'invalid_settings');
  assert.deepEqual((await request(`/api/public/agent/jobs/${token}`, 'GET', undefined, 200, false)).jobs, []);
  assert.equal(Number((await sql`SELECT COUNT(*) AS n FROM agent_latency_targets`)[0].n), 0);
  assert.equal(Number((await sql`SELECT COUNT(*) AS n FROM agent_probe_jobs`)[0].n), 0);
  const { target } = await request('/api/admin/agent-latency-targets', 'POST', { name: 'Postgres edge', protocol: 'tcp', host: 'example.com', port: 443, agent_ids: [id] }, 201);
  await withDBScope(env, async scoped => {
    await scheduleLatencyJobs(scoped, now);
    const [first, second] = await Promise.all([pollLatencyJobs(scoped, agent, now), pollLatencyJobs(scoped, agent, now)]);
    const jobs = [...first, ...second]; assert.equal(jobs.length, 1); const job = jobs[0];
    const input = { run_id: job.run_id, lease_token: job.lease_token, observed_at: now, status: 1, latency_ms: 20, status_code: 0, message: '', addons: {} };
    const replies = await Promise.all([submitAgentProbeResult(scoped, agent, input, now), submitAgentProbeResult(scoped, agent, input, now)]);
    assert.deepEqual(replies.sort(), ['accepted','duplicate']);
    await pruneAgentProbeJobs(scoped, now);
  });
  const series = await request(`/api/public/agents/${id}/latency?range=7d`, 'GET', undefined, 200, false);
  assert.equal(series.targets[0].p95_ms, 20); assert.equal(series.targets[0].points.length, 1);
  const group = await request('/api/admin/agent-groups', 'POST', { name: 'Scope', weight: 0 }, 201);
  const targetPath = `/api/admin/agent-latency-targets/${target.id}`;
  const visible = async () => (await request(`/api/public/agents/${id}/latency`, 'GET', undefined, 200, false)).targets.length;
  await request(targetPath, 'PUT', { agent_ids: [], group_ids: [group.id] });
  assert.equal(await visible(), 0);
  await request(`/api/admin/agents/${id}/taxonomy`, 'PUT', { group_id: group.id, tag_ids: [] });
  assert.equal(await visible(), 1);
  await request(targetPath, 'PUT', { excluded_agent_ids: [id] });
  assert.equal(await visible(), 0);
  await request(`/api/admin/agent-groups/${group.id}`, 'DELETE');
  const retired = await request(targetPath, 'PUT', { excluded_agent_ids: [] });
  assert.deepEqual(retired.target.group_ids, [group.id]);
  assert.equal(await visible(), 0);
  await request(targetPath, 'PUT', { agent_ids: [id], group_ids: [], excluded_agent_ids: [] });
  const probePath = `/api/admin/agents/${id}/probe`;
  const latencyPath = `/api/public/agents/${id}/latency?range=7d`;
  await request(probePath, 'POST', { enabled: false });
  const paused = await request(latencyPath, 'GET', undefined, 200, false);
  assert.equal(paused.latency_probes_paused, true);
  assert.deepEqual(paused.targets[0].points, series.targets[0].points);
  assert.deepEqual((await request(`/api/public/agent/jobs/${token}`, 'GET', undefined, 200, false)).jobs, []);
  await request(probePath, 'POST', { enabled: true });
  assert.equal((await request(latencyPath, 'GET', undefined, 200, false)).latency_probes_paused, undefined);
  await sql`INSERT INTO notifications(id,name,type,config_json,active,created_at,updated_at) VALUES ('notify','Notify','webhook','{}',1,${now},${now})`;
  await withDBScope(env, async scoped => { await Promise.all([checkHostAlerts(scoped,now),checkHostAlerts(scoped,now)]); await checkHostAlerts(scoped,now+1); });
  assert.equal(Number((await sql`SELECT COUNT(*) AS n FROM pending_notifications`)[0].n), 2);
  await sql`INSERT INTO agent_latency_samples(id,target_id,agent_id,latency_ms,success,checked_at) VALUES ('old',${target.id},${id},1,1,${new Date((now-8*86400)*1000).toISOString()})`;
  await withDBScope(env, async scoped => { await pruneLatency(scoped,now,7); });
  assert.equal(Number((await sql`SELECT COUNT(*) AS n FROM agent_latency_samples`)[0].n), 1);
  const { target: updated } = await request(`/api/admin/agent-latency-targets/${target.id}`, 'PUT', { port: 22 });
  assert.equal(Object.hasOwn(updated, 'endpoint_epoch'), false);
  const emptied = await request(`/api/public/agents/${id}/latency?range=7d`, 'GET', undefined, 200, false);
  assert.deepEqual(emptied.targets[0].points, []);
  const next = Math.floor(now / target.interval_seconds) * target.interval_seconds + target.interval_seconds;
  await withDBScope(env, async scoped => {
    await scheduleLatencyJobs(scoped, next);
    const [job] = await pollLatencyJobs(scoped, agent, next);
    assert.equal(job.target, 'example.com:22');
    const input = { run_id: job.run_id, lease_token: job.lease_token, observed_at: next, status: 1, latency_ms: 7, status_code: 0, message: '', addons: {} };
    assert.equal(await submitAgentProbeResult(scoped, agent, input, next), 'accepted');
  });
  // Read with the lease clock; public range requests correctly exclude future samples.
  const changed = await withDBScope(env, async scoped => (await latencySummaries(scoped, [{ id, group_id: null }], true, now - 3600, next)).get(id)![0]);
  assert.deepEqual(changed.points.map(point => point.latency_ms), [7]);
  assert.equal(changed.p95_ms, 7);
  assert.equal(Number((await sql`SELECT COUNT(DISTINCT endpoint_epoch) AS n FROM agent_latency_samples`)[0].n), 2);
  await request(`/api/admin/agent-latency-targets/${target.id}`, 'DELETE');
  assert.equal(Number((await sql`SELECT COUNT(*) AS n FROM agent_latency_samples`)[0].n), 0);
  assert.equal(Number((await sql`SELECT COUNT(*) AS n FROM agent_probe_jobs`)[0].n), 0);
  console.log('PASS Worker PostgreSQL host migration, API, traffic, leases, concurrency, alerts and retention');
} finally {
  await sql.end(); await admin.unsafe(`DROP DATABASE ${name} WITH (FORCE)`); await admin.end();
}
