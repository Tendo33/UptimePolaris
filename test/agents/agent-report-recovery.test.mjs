// 验证过期与混合报告按服务端时间处理。
// Check expired and mixed reports against the server clock.

import assert from 'node:assert/strict';
import { build } from 'esbuild';
import fixture from '../fixtures/agent-report-idempotency.json' with { type: 'json' };
import { DatabaseSync } from 'node:sqlite';
import { migrationPlan } from '../../scripts/db/build-schema-bootstrap.mjs';

const bundle = await build({
  entryPoints: ['backends/worker/src/lib/agent/report.ts'], bundle: true, platform: 'node', format: 'esm', write: false,
  plugins: [{ name: 'fixture-db', setup(builder) {
    builder.onResolve({ filter: /\/db\/factory$/ }, () => ({ path: 'factory', namespace: 'fixture' }));
    builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents:
      'export const getDB = env => env.db; export const withDBScope = (env, fn) => fn(env);' }));
    builder.onResolve({ filter: /^cloudflare:sockets$/ }, () => ({ path: 'sockets', namespace: 'fixture-sockets' }));
    builder.onLoad({ filter: /.*/, namespace: 'fixture-sockets' }, () => ({ contents:
      'export function connect(){throw new Error("Unexpected Worker socket in Node fixture")}' }));
  } }],
});
const { dispatchRpc, isSupportedFrame } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);
const originalNow = Date.now;
const now = 200_040;
Date.now = () => now * 1000;
try {
  const db = new DatabaseSync(':memory:');
  for (const file of migrationPlan()) {
    for (const sql of file.statements) db.exec(sql);
  }
  const statements = [];
  const points = [];
  const env = { UPTIME: { writeDataPoint: point => points.push(point) }, db: {
    type: 'd1',
    queryOne: async (sql, params) => db.prepare(sql).get(...params) ?? null,
    commit: async (writes) => {
      db.exec('BEGIN');
      try {
        const changes = writes.map(({sql, params}) => db.prepare(sql).run(...params).changes);
        db.exec('COMMIT');
        statements.push(...writes);
        return changes;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  } };
  const monitor = { id: 'fixture' };
  db.prepare('INSERT INTO agents (id,name,token,created_at,updated_at) VALUES (?,?,?,?,?)')
    .run(monitor.id, 'Fixture', 'fixture-token', now, now);
  const summary = (bucket_ts) => ({ ...fixture.summary, bucket_ts });
  const report = (observed_at, summaries, cpu = 5, totalUp = 0) => ({ method: 'report', params: {
    ...fixture.report, cpu: { usage: cpu }, network: { ...fixture.report.network, totalUp }, observed_at, summaries,
  } });
  for (const step of fixture.steps) {
    const frame = report(now + step.observed, step.buckets.map(offset => ({
      ...summary(now + offset), ...(step.name === 'equal-timestamp-conflict' ? { sample_count: 99 } : {}),
    })), step.cpu, step.totalUp);
    const ack = { ack: true, ignored: step.ignored, ...(step.deferred ? { deferred: true } : {}) };
    assert.deepEqual(await dispatchRpc(env, monitor, frame), ack, step.name);
    const snapshot = db.prepare('SELECT reported_at,cpu_usage FROM machine_live WHERE agent_id=?').get(monitor.id);
    assert.deepEqual({ ...snapshot }, { reported_at: now + step.latest, cpu_usage: step.latestCpu }, step.name);
    const rows = db.prepare('SELECT * FROM machine_history WHERE agent_id=? ORDER BY bucket_ts').all(monitor.id);
    const buckets = Map.groupBy(step.stored, offset => Math.floor((now + offset) / 300) * 300);
    assert.deepEqual(rows.map(row => row.bucket_ts), [...buckets.keys()], step.name);
    for (const row of rows) {
      assert.equal(row.quality, 'aggregate');
      const count = buckets.get(row.bucket_ts).length;
      const sums = ['sample_count', 'cpu_samples', 'mem_samples', 'duration_sec', 'network_duration_sec', 'net_up_bytes', 'net_down_bytes'];
      for (const [key, value] of Object.entries(fixture.summary)) assert.equal(row[key], sums.includes(key) ? value * count : value, key);
    }
    assert.equal(db.prepare('SELECT tx_bytes FROM agent_traffic_state WHERE agent_id=?').get(monitor.id).tx_bytes, step.latest === 0 ? 20 : 0);
    assert.equal(points.filter(point => point.blobs[2] === 'agent_summary').length, step.stored.length);
  }

  const validBucket = now - 60;
  const oldBucket = now - 90_000;
  const before = points.length;
  const fresh = report(now + 1, [summary(oldBucket), summary(validBucket)]);
  assert.deepEqual(await dispatchRpc(env, monitor, fresh), { ack: true, ignored: false });
  assert.equal(points.length - before, 1, 'only the new live report is published');
  assert.equal(isSupportedFrame(report(now + 301, [])), true);
  assert.equal(isSupportedFrame(report(now + 300, [])), true);
  assert.equal(isSupportedFrame({ method: 'unknown' }), false);
  const beforeBatch = points.length;
  const fullReport = report(now + 2, Array.from({ length: 32 }, (_, index) => summary(now - 600 - index * 60)));
  assert.deepEqual(await dispatchRpc(env, monitor, fullReport), { ack: true, ignored: false });
  assert.equal(points.length - beforeBatch, 33);
  assert.ok(points.slice(beforeBatch).every(point => point.doubles.length <= 20 && point.blobs.length <= 20));
  const basic = { method: 'basicReport', params: { kernel: 'fixture-kernel', mem_total: 1024, version: '0.1.0', transport: 'ws', report_interval_secs: 60, capabilities: [], name: 'fixture', os: 'Windows 11', arch: 'x86_64', cpu_model: 'fixture', cpu_cores: 2 } };
  await dispatchRpc(env, monitor, basic);
  const identity = () => ({ ...db.prepare('SELECT region,public_ip,public_ipv6 FROM machine_live WHERE agent_id=?').get(monitor.id) });
  assert.deepEqual(identity(), { region: null, public_ip: null, public_ipv6: null });
  await dispatchRpc(env, monitor, { ...basic, params: { ...basic.params, publicIp: '192.0.2.1', region: 'Shanghai, CN' } });
  assert.deepEqual(identity(), { region: 'Shanghai, CN', public_ip: '192.0.2.1', public_ipv6: null });
  // 当前必填字段必须完整；显式 null 明细仍是有效上报。
  // Require current wire fields while retaining explicit null detail collections.
  for (const [frame, keys] of [
    [basic, ['mem_total', 'version', 'transport', 'report_interval_secs', 'capabilities']],
    [report(now, []), ['observed_at', 'summaries', 'interfaces', 'mounts', 'message']],
  ]) {
    for (const key of keys) {
      const params = { ...frame.params };
      delete params[key];
      const before = statements.length;
      assert.equal(isSupportedFrame({ ...frame, params }), false, key);
      assert.deepEqual(await dispatchRpc(env, monitor, { ...frame, params }), { ack:false, ignored:false });
      assert.equal(statements.length, before);
    }
  }
  for (const patch of [{ summaries: {} }, { interfaces: {} }, { mounts: [1] }, { observed_at: 'now' }]) {
    const frame = report(now, []);
    assert.equal(isSupportedFrame({ ...frame, params: { ...frame.params, ...patch } }), false);
  }
  assert.equal(isSupportedFrame(report(now, [])), true);
} finally {
  Date.now = originalNow;
}
console.log('PASS shared Agent idempotency fixture, report limits, and wire validation (Worker/D1 SQL)');
