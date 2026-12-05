import assert from 'node:assert/strict';
import { Hono } from 'hono';
import type { DBAdapter } from '../../backends/worker/src/lib/db/adapter';
import type { Agent, Env } from '../../backends/worker/src/types';
import { dispatchRpc } from '../../backends/worker/src/lib/agent/report';
import { handleAgentConfigurationExchange, handleGetAgentConfiguration, handleSaveAgentConfiguration } from '../../backends/worker/src/lib/agent/runtime-config';
import { writeSettings } from '../../backends/worker/src/lib/settings/store';
import { hostSQL } from '../../backends/worker/src/lib/agent/host-monitor';
import fixture from '../fixtures/agent-telemetry-config.json';
import reportFixture from '../fixtures/agent-report-idempotency.json';

export async function testAgentTelemetry(db: DBAdapter, env: Env): Promise<void> {
  const now = Math.floor(Date.now() / 1000), id = crypto.randomUUID(), token = crypto.randomUUID();
  const sql = (query: string) => hostSQL(db, query);
  await db.execute(sql('INSERT INTO agents(id,name,token,created_at,updated_at) VALUES(?,?,?,?,?)'), [id, 'Telemetry', token, now, now]);
  const agent = { id } as Agent;
  const push = async (method: string, params: unknown) => {
    const result = await dispatchRpc(env, agent, { jsonrpc: '2.0', id: 1, method, params });
    assert.equal(result.ack, true);
    return result;
  };
  const basic = { name: 'Telemetry', cpu_cores: 2, mem_total: 1024, version: '1.0.0', transport: 'http', report_interval_secs: 60, capabilities: [] as string[] };
  const metadata = { os: 'Linux', arch: 'x86_64', kernel: '6.1', cpu_model: 'Private CPU', virtualization: 'kvm' };
  const readMetadata = () => db.queryOne(sql('SELECT os,arch,kernel,cpu_model,virtualization FROM machine_live WHERE agent_id=?'), [id]);
  const clearedMetadata = Object.fromEntries(Object.keys(metadata).map(key => [key, null]));
  for (const patch of [{}, clearedMetadata]) {
    await push('basicReport', { ...basic, ...metadata });
    assert.deepEqual(await readMetadata(), metadata);
    await push('basicReport', { ...basic, ...patch });
    assert.deepEqual(await readMetadata(), clearedMetadata);
  }

  const app = new Hono<{ Bindings: Env }>()
    .get('/config/:id', handleGetAgentConfiguration)
    .put('/config/:id', handleSaveAgentConfiguration)
    .post('/exchange/:token', handleAgentConfigurationExchange);
  const request = async (path: string, method: string, data?: unknown, status = 200) => {
    const response = await app.request(`http://telemetry.test${path}`, { method, headers: { 'content-type': 'application/json' }, ...(data === undefined ? {} : { body: JSON.stringify(data) }) }, env);
    const result = await response.json() as any;
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  };
  const installation = { service_tier: null, config_path: '/config', executable_path: '/polaris-agent', auto_update_supported: true };
  const exchange = (config: unknown = fixture.core, revision: string | null = null, status = 200) => request(`/exchange/${token}`, 'POST', { config, revision, installation }, status);
  const full = { ...fixture.core, ...fixture.defaults };
  await writeSettings(env, { 'security.allowAgentCommands': true });
  await exchange();
  assert.deepEqual((await request(`/config/${id}`, 'GET')).current, full);
  for (const invalid of [{ ...full, collect_gpus: null }, { ...full, collect_containers: 1 }, { ...full, extra: true }]) {
    await exchange(invalid, null, 400);
    await request(`/config/${id}`, 'PUT', { config: invalid, expected_revision: null }, 400);
  }
  const partial = { ...fixture.core, collect_gpus: false, collect_containers: true };
  const desired = { ...full, ...partial };
  const saved = await request(`/config/${id}`, 'PUT', { config: partial, expected_revision: null });
  assert.deepEqual((await request(`/config/${id}`, 'GET')).desired, desired);
  for (const capabilities of [[], ['commands'], ['telemetry_config_v1']]) {
    await push('basicReport', { ...basic, capabilities });
    const delivery = (await exchange()).runtime_config;
    assert.equal(delivery.revision, saved.revision);
    assert.equal(Object.keys(delivery.config).length, capabilities.includes('telemetry_config_v1') ? 16 : 7);
    assert.deepEqual(delivery.config, capabilities.includes('telemetry_config_v1') ? desired : fixture.core);
    assert.equal((await exchange(delivery.config, saved.revision)).runtime_config, null);
  }
  for (const key of Object.keys(fixture.defaults)) {
    const changed = { ...desired, [key]: !desired[key as keyof typeof desired] };
    assert.equal((await exchange(changed, saved.revision)).runtime_config.revision, saved.revision);
  }
  assert.equal((await exchange(desired, saved.revision)).runtime_config, null);

  const populated = {
    gpus: [{ index: 0, name: 'GPU' }], sensors: [{ name: 'CPU', temp_c: 42 }],
    containers: [{ id: 'container', name: 'Private container', runtime: 'docker', state: 'running' }],
  };
  const readCollections = () => db.queryOne<Record<string, string | null>>(sql('SELECT gpus_json,sensors_json,containers_json FROM machine_live WHERE agent_id=?'), [id]);
  let observed = now - 100;
  const report = (extra: object, at = ++observed) => push('report', { ...reportFixture.report, observed_at: at, summaries: [], ...extra });
  const empty = { gpus: [], sensors: [], containers: [] };
  const clearedCollections = { gpus_json: null, sensors_json: null, containers_json: null };
  await report(empty);
  assert.deepEqual(await readCollections(), clearedCollections, 'empty initial report');
  await report(populated);
  const stored = (await readCollections())!;
  for (const key of Object.keys(populated)) assert.ok(stored[`${key}_json`]);
  for (const extra of [{}, { gpus: null, sensors: null, containers: null }]) {
    await report(extra);
    assert.deepEqual(await readCollections(), stored, 'omitted/null preserves collections');
  }
  assert.equal((await report(empty, observed - 10)).ignored, true);
  assert.deepEqual(await readCollections(), stored, 'stale report preserves collections');
  for (const key of Object.keys(populated)) {
    await report(populated);
    await report({ [key]: [] });
    assert.deepEqual(await readCollections(), { ...stored, [`${key}_json`]: null }, `${key} clears independently`);
  }
  await report(empty);
  assert.deepEqual(await readCollections(), clearedCollections);
  console.log(`PASS ${db.type}: telemetry configuration exchange, capability negotiation, metadata and collection clearing`);
}
