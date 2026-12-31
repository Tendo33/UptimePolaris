import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { migrationPlan } from '../../scripts/db/build-schema-bootstrap.mjs';
import { workerBundlePlugins } from '../helpers/bundle-worker.mjs';

const bundle = await build({ stdin: { contents: "import { api } from './backends/worker/src/api'; import { invalidateLive, invalidateConfig } from './backends/worker/src/lib/monitor/store'; export default { fetch(request, env, ctx) { if(new URL(request.url).pathname === '/__reset') { invalidateLive(); invalidateConfig(); return Response.json({ok:true}); } return api.fetch(request, env, ctx); } };", resolveDir: process.cwd(), loader: 'ts' }, bundle: true, write: false, format: 'esm', platform: 'neutral', plugins: workerBundlePlugins() });
const mf = new Miniflare({ modules: true, script: bundle.outputFiles[0].text,
  compatibilityDate: '2025-01-01', compatibilityFlags: ['nodejs_compat'], bindings: { ADMIN_TOKEN: 'middleware-fixture' }, d1Databases: { DB: 'middleware' }, kvNamespaces: ['CONFIG'] });
const types = ['redis', 'postgres', 'mysql', 'grpc', 'smtp', 'imap', 'mqtt'];
try {
  const db = await mf.getD1Database('DB');
  const plan = migrationPlan();
  for (const file of plan.filter(file => file.name < '0060_middleware.sql')) if (file.statements.length) await db.batch(file.statements.map(sql => db.prepare(sql)));
  await db.prepare("INSERT INTO monitors(id,num_id,name,type,target,created_at,updated_at) VALUES('preserved',1,'Preserved','http','https://example.com',1,1)").run();
  await db.prepare("INSERT INTO agent_uptime_daily VALUES('preserved','2026-01-01',3,2,1,1)").run();
  await db.prepare("INSERT INTO monitor_probe_samples VALUES('preserved','worker',1,'version',1,1,12)").run();
  const migration = plan.find(file => file.name === '0060_middleware.sql');
  for (let run = 0; run < 2; run++) {
    await db.batch(migration.statements.map(sql => db.prepare(sql)));
    assert.equal((await db.prepare('SELECT total FROM agent_uptime_daily').first()).total, 3);
    assert.equal((await db.prepare('SELECT latency_ms FROM monitor_probe_samples').first()).latency_ms, 12);
    assert.equal((await db.prepare('PRAGMA foreign_key_check').all()).results.length, 0);
  }
  for (const [index, type] of types.entries()) await db.prepare("INSERT INTO monitors(id,num_id,name,type,target,options_json,created_at,updated_at) VALUES(?,?,?,?,?,?,1,1)").bind(`preserved-${type}`, index + 2, 'Preserved', type, 'example.com:1234', '{"fixture":true}').run();
  await db.batch(migration.statements.map(sql => db.prepare(sql)));
  for (const type of types) assert.equal((await db.prepare('SELECT options_json FROM monitors WHERE id=?').bind(`preserved-${type}`).first()).options_json, '{"fixture":true}');
  await db.prepare("DELETE FROM monitors WHERE id LIKE 'preserved-%'").run();
  for (const file of plan.filter(file => file.name > '0060_middleware.sql')) if (file.statements.length) await db.batch(file.statements.map(sql => db.prepare(sql)));
  const request = async (path, method = 'GET', body, expected = 200) => {
    const response = await mf.dispatchFetch(`http://localhost${path}`, { method, headers: { authorization: 'Bearer middleware-fixture', 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const data = await response.json(); assert.equal(response.status, expected, `${method} ${path}: ${JSON.stringify(data)}`); return data;
  };
  const caps = await request('/api/capabilities');
  assert.ok(['dns', 'tls', 'websocket', ...types].every(type => caps.monitoring.types.includes(type)));
  assert.deepEqual(caps.monitoring.nativeTypes, ['http', 'http_chain', 'tcp', 'ssh', 'rdap', 'dns', 'websocket', 'redis', 'smtp', 'imap', 'mqtt', 'socks5', 'http_proxy', 'ftp', 'ftps', 'sftp', 'pop3', 'amqp', 'ldap', 'memcached', 'mongodb']);
  const secret = 'orchid/probe+value';
  const agent = { type: 'agent', agent_id: '77777777-7777-4777-8777-777777777777' };
  const worker = { type: 'worker' };
  for (const path of ['/api/monitors', '/api/monitors/check']) {
    for (const type of ['udp', 'icmp', 'tls', 'postgres', 'mysql', 'grpc', 'quic', 'ntp', 'stun', 'snmp']) {
      const options = type === 'snmp' ? { password: secret } : {};
      for (const choice of [{}, { check_source: worker }, { check_sources: [worker, agent], check_consensus: 'majority' }]) {
        const target = ['udp', 'tls'].includes(type) ? 'example.com:443' : 'example.com';
        const input = { name: type, type, target, options_json: { ...options, ...choice } };
        const expected = ['udp', 'icmp', 'tls'].includes(type) ? 'agent_source_required' : 'monitor_type_unsupported';
        assert.equal((await request(path, 'POST', input, 400)).error, expected, type);
      }
    }
    for (const type of ['tcp', 'ssh', 'smtp', 'ftp']) {
      for (const choice of [{ check_source: worker }, { check_sources: [worker, agent], check_consensus: 'majority' }]) {
        const input = { name: type, type, target: '[2001:db8::1]:025', options_json: choice };
        assert.equal((await request(path, 'POST', input, 400)).error, 'middleware_source_unsupported');
      }
    }
  }
  const ipv6 = await request('/api/monitors', 'POST', { name: 'IPv6', type: 'ssh', target: '[2001:db8::25]' }, 201);
  assert.equal((await request('/api/monitors/' + ipv6.id, 'PUT', { target: 'example.com:25' }, 400)).error, 'middleware_source_unsupported');
  await request('/api/monitors/' + ipv6.id, 'DELETE');
  for (const options_json of ['not json', 'null', '[]', 'true']) {
    for (const path of ['/api/monitors', '/api/monitors/check']) {
      assert.equal((await request(path, 'POST', { name: 'Invalid options', type: 'redis', target: 'example.com:6379', options_json }, 400)).error, 'options_json_invalid');
    }
  }
  for (const [index, type] of types.entries()) {
    assert.ok(caps.monitoring.types.includes(type)); const native = caps.monitoring.nativeTypes.includes(type);
    const input = { name: 'Middleware', type, target: 'example.com', options_json: { password: secret } };
    if (!native) for (const path of ['/api/monitors', '/api/monitors/check']) assert.equal((await request(path, 'POST', input, 400)).error, 'monitor_type_unsupported');
    if (!native) assert.equal((await request('/api/monitors/preserved', 'PUT', input, 400)).error, 'monitor_type_unsupported');
    const id = `middleware-${type}`;
    await db.prepare('INSERT INTO monitors(id,num_id,name,type,target,options_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)').bind(id, index + 2, 'Middleware', type, 'example.com:1234', JSON.stringify(input.options_json), 1, 1).run();
    if (!native) assert.equal((await request(`/api/monitors/${id}`, 'PUT', { name: 'Renamed' }, 400)).error, 'monitor_type_unsupported');
    if (!native) assert.equal((await request(`/api/monitors/${id}/check`, 'POST', undefined, 400)).error, 'monitor_type_unsupported');
    const detail = await request(`/api/monitors/${id}`);
    assert.equal(detail.monitor.hasPassword, true); assert.ok(!JSON.stringify(detail).includes(secret));
  }
  for (const path of ['/api/monitors', '/api/overview', '/api/public/monitors', '/api/public/status']) {
    const data = await request(path); assert.ok(!JSON.stringify(data).includes(secret), path);
  }
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM monitors WHERE type IN ('redis','postgres','mysql','grpc','smtp','imap','mqtt')").first()).n, 7);
  assert.equal((await db.prepare("SELECT options_json FROM monitors WHERE id='middleware-redis'").first()).options_json, JSON.stringify({ password: secret }));
  for (const index of ['idx_monitors_num_id', 'idx_monitors_push_token', 'idx_monitors_push_token_unique', 'idx_monitors_agent_id', 'idx_monitors_public_active']) {
    assert.ok(await db.prepare("SELECT name FROM sqlite_schema WHERE type='index' AND name=?").bind(index).first());
  }
  await request('/api/admin/settings', 'PUT', { 'metrics.enabled': true });
  const now = Math.floor(Date.now() / 1000);
  const live = Object.fromEntries(types.map(type => [`middleware-${type}`, { st: 0, ts: now, v: 1, msg: secret }]));
  await db.prepare("INSERT INTO live_state(id,json,updated_at) VALUES('all',?,1) ON CONFLICT(id) DO UPDATE SET json=excluded.json").bind(JSON.stringify(live)).run();
  await request('/__reset');
  for (const path of ['/api/public/status', '/api/public/monitors', '/api/public/monitors/2']) {
    assert.ok(!JSON.stringify(await request(path)).includes(secret), path);
  }
  for (const path of ['/api/public/badge/monitors/2.svg', '/metrics']) {
    const response = await mf.dispatchFetch(`http://localhost${path}`, { headers: { authorization: 'Bearer middleware-fixture' } });
    assert.equal(response.status, 200, path); assert.ok(!(await response.text()).includes(secret), path);
  }
  await db.prepare("DELETE FROM monitors WHERE id='preserved'").run();
  assert.equal((await db.prepare('SELECT * FROM monitor_probe_samples').all()).results.length, 0);
  assert.equal((await db.prepare('SELECT * FROM agent_uptime_daily').all()).results.length, 0);
  console.log('PASS middleware Worker capabilities, rejection, redaction, schema preservation and repeat migration');
} finally { await mf.dispose(); }
