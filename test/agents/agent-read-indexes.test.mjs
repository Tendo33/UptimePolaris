import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { applyD1Migrations } from '../helpers/apply-d1-migrations.mjs';
import { workerBundlePlugins } from '../helpers/bundle-worker.mjs';

const bundle = await build({
  stdin: { resolveDir: process.cwd(), loader: 'ts', contents: `
    export { pollAgentProbeJobs, latestAgentProbeObservation, pruneAgentProbeJobs } from './backends/worker/src/lib/agent/probes';
    export { pollLatencyJobs, scheduleLatencyJobs, latencySummaries, pruneLatency, invalidateLatencyTargetsCache } from './backends/worker/src/lib/agent/latency';
    export { commandsSQL } from './backends/worker/src/lib/db/sql/commands';
  ` },
  bundle: true, write: false, format: 'esm', platform: 'node', logLevel: 'error',
  plugins: [{ name: 'fixture-adapter', setup(builder) {
    builder.onResolve({ filter: /\/db\/factory$/ }, () => ({ path: 'factory', namespace: 'fixture' }));
    builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents:
      'export const getDB = env => env.adapter; export const withDBScope = (env, fn) => fn(env);' }));
  } }, ...workerBundlePlugins()],
});
const runtime = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);
const now = 1_800_000_000;
const agent = { id: 'read-agent', active: 1, options_json: '{}' };
const monitor = { id: 'read-monitor', type: 'tcp', interval_sec: 60,
  options_json: JSON.stringify({ check_source: { type: 'agent', agent_id: agent.id } }) };
const mf = new Miniflare({ modules: true, script: 'export default {fetch(){return new Response("ok")}}',
  compatibilityDate: '2025-01-01', d1Databases: { DB: 'agent-read-indexes' } });

try {
  const db = await mf.getD1Database('DB');
  await applyD1Migrations(db);
  const calls = [];
  const adapter = {
    type: 'd1',
    async query(sql, params = []) {
      const response = await db.prepare(sql).bind(...params).all().catch(error => {
        throw new Error(`D1 query (${params.length} bindings): ${sql.slice(0, 150)}: ${error.message}`);
      });
      calls.push({ sql, params, rowsRead: response.meta.rows_read });
      return response.results;
    },
    async queryBatch(statements) {
      const responses = await db.batch(statements.map(({ sql, params }) => db.prepare(sql).bind(...params)));
      responses.forEach((response, i) => calls.push({ ...statements[i], batch: statements, rowsRead: response.meta.rows_read }));
      return responses.map(response => response.results);
    },
    async queryOne(sql, params = []) { return (await this.query(sql, params))[0] ?? null; },
    async execute(sql, params = []) {
      calls.push({ sql, params });
      return { rowsAffected: (await db.prepare(sql).bind(...params).run()).meta.changes };
    },
    async commit(statements) {
      calls.push(...statements);
      return (await db.batch(statements.map(({ sql, params = [] }) => db.prepare(sql).bind(...params)))).map(r => r.meta.changes);
    },
  };
  const env = { adapter };
  await runtime.pollAgentProbeJobs(env, agent, now);
  await runtime.pollLatencyJobs(env, agent, now);
  await runtime.latestAgentProbeObservation(env, monitor, now - 60, now);
  await runtime.pruneAgentProbeJobs(env, now);

  async function plan(name, query, index, allowTieSort = false) {
    assert.ok(query, `missing runtime SQL: ${name}`);
    const details = (await db.prepare(`EXPLAIN QUERY PLAN ${query.sql}`).bind(...(query.params ?? [])).all()).results.map(r => r.detail).join('\n');
    assert.match(details, new RegExp(`SEARCH .+ USING (?:COVERING )?INDEX ${index}\\b`), `${name}: ${details}`);
    assert.doesNotMatch(details, /SCAN (?:agent_probe_jobs|agent_commands|agent_latency_samples|machine_history|agent_host_alerts)\b/, name);
    assert.doesNotMatch(details, allowTieSort ? /USE TEMP B-TREE FOR ORDER BY/ : /USE TEMP B-TREE/, name);
    console.log(`PLAN ${name}: ${details}`);
    return details;
  }
  await plan('monitor poll', calls.find(q => q.sql.startsWith('SELECT run_id, monitor_id')), 'idx_agent_probe_jobs_active');
  await plan('command poll', { sql: runtime.commandsSQL.d1.pollable, params: [agent.id, 3, 3600, now, now, 4] }, 'idx_agent_commands_active');
  await plan('latest observation', calls.find(q => q.sql.startsWith('SELECT run_id, observed_at')), 'idx_agent_probe_jobs_observed');
  await plan('expired jobs', calls.find(q => q.sql.startsWith("DELETE FROM agent_probe_jobs WHERE state='expired'")), 'idx_agent_probe_jobs_expired');
  await plan('completed jobs', calls.find(q => q.sql.startsWith("DELETE FROM agent_probe_jobs WHERE state='completed'")), 'idx_agent_probe_jobs_completed');
  await plan('orphan jobs', calls.find(q => q.sql.startsWith('DELETE FROM agent_probe_jobs WHERE latency_target_id')), 'idx_agent_probe_jobs_latency');
  await plan('host alert retention', { sql: 'DELETE FROM agent_host_alerts WHERE created_at<?', params: [now] }, 'idx_agent_host_alerts_created');
  await plan('machine history retention', { sql: 'DELETE FROM machine_history WHERE bucket_ts<?', params: [now] }, 'idx_machine_history_bucket');

  for (const [name, query, index] of [
    ['active monitors', { sql: 'SELECT * FROM monitors WHERE active = 1 ORDER BY created_at' }, 'idx_monitors_active_created'],
    ['active agents', { sql: 'SELECT * FROM agents WHERE active = 1' }, 'idx_agents_active'],
    ['terminal commands', { sql: runtime.commandsSQL.d1.pruneOld, params: [now - 86400] }, 'idx_agent_commands_terminal'],
  ]) {
    const details = await plan(name, query, index);
    assert.doesNotMatch(details, /\bSCAN\b/, name);
  }
  assert.equal(await db.prepare("SELECT name FROM sqlite_schema WHERE type = 'index' AND name = 'idx_agent_probe_jobs_latest'").first(), null);
  assert.equal(await db.prepare("SELECT name FROM sqlite_schema WHERE type = 'index' AND name = 'idx_agent_probe_jobs_poll'").first(), null);
  await plan('consensus agent samples', {
    sql: "SELECT scheduled_at,observed_at,status,latency_ms,addons_json FROM agent_probe_jobs WHERE monitor_id=? AND agent_id=? AND source_version=? AND observed_at>=? AND state='completed' ORDER BY observed_at DESC LIMIT 120",
    params: [monitor.id, agent.id, 'fixture', now - 86400],
  }, 'idx_agent_probe_jobs_observed');
  await plan('consensus worker samples', {
    sql: 'SELECT scheduled_at,observed_at,status,latency_ms FROM monitor_probe_samples WHERE monitor_id=? AND node_id=? AND source_version=? AND scheduled_at>=? ORDER BY scheduled_at DESC LIMIT 120',
    params: [monitor.id, 'worker', 'fixture', now - 86400],
  }, 'sqlite_autoindex_monitor_probe_samples_1');
  await plan('monitor_probe_samples prune', {
    sql: 'DELETE FROM monitor_probe_samples WHERE monitor_id=? AND scheduled_at<?',
    params: [monitor.id, now - 86400],
  }, 'idx_monitor_probe_samples_monitor_sched');
  await plan('agent_probe_jobs expire', calls.find(q => q.sql.startsWith("UPDATE agent_probe_jobs SET state='expired'")), 'idx_agent_probe_jobs_(?:active|deadline)');

  await db.prepare('INSERT INTO agents(id,name,token,created_at,updated_at) VALUES(?,?,?,?,?)').bind(agent.id, 'Read agent', 'read-token', now, now).run();
  await db.prepare('INSERT INTO monitors(id,name,type,target,created_at,updated_at) VALUES(?,?,?,?,?,?)').bind(monitor.id, 'Read monitor', 'tcp', 'example.com:443', now, now).run();
  await db.prepare('INSERT INTO monitors(id,name,type,target,active,created_at,updated_at) VALUES(?,?,?,?,0,?,?)').bind('paused-monitor', 'Paused', 'tcp', 'example.com:443', now, now).run();
  const stamp = new Date(now * 1000).toISOString();
  await db.prepare('INSERT INTO agent_latency_targets(id,name,protocol,host,port,created_at,updated_at) VALUES(?,?,?,?,?,?,?)')
    .bind('read-target', 'Read target', 'tcp', 'example.com', 443, stamp, stamp).run();
  runtime.invalidateLatencyTargetsCache(env);
  const jobs = [
    ['expired-old', 'expired', now - 3601, 60, null, null, monitor.id, null],
    ['expired-boundary', 'expired', now - 3600, 60, null, null, monitor.id, null],
    ['pending-old', 'pending', now - 151, 60, null, null, monitor.id, null],
    ['pending-boundary', 'pending', now - 150, 60, null, null, monitor.id, null],
    ['leased-old', 'leased', now - 152, 60, null, null, monitor.id, null],
    ['long-interval', 'leased', now - 300, 3600, null, null, monitor.id, null],
    ['consumed-old', 'completed', now - 21610, 60, now - 21601, now, monitor.id, null],
    ['unconsumed-old', 'completed', now - 21611, 60, now - 21601, null, monitor.id, null],
    ['completed-boundary', 'completed', now - 21612, 60, now - 21600, now, monitor.id, null],
    ['completed-null', 'completed', now - 21613, 60, null, null, monitor.id, null],
    ['orphan', 'pending', now, 60, null, null, 'missing-monitor', null],
    ['paused', 'completed', now, 60, now, now, 'paused-monitor', null],
    ['latency', 'completed', now, 60, now, now, 'latency:read-target', 'read-target'],
  ];
  await db.batch(jobs.map(([id, state, scheduled, interval, completed, consumed, monitorId, target]) => db.prepare(`INSERT INTO agent_probe_jobs
    (run_id,monitor_id,agent_id,target,probe_type,method,options_json,expected_status,timeout_ms,interval_sec,scheduled_at,source_version,state,completed_at,consumed_at,latency_target_id)
    VALUES(?,?,?,'example.com:443','tcp','GET','{}','200-299',3000,?,?,'fixture',?,?,?,?)`)
    .bind(id, monitorId, agent.id, interval, scheduled, state, completed, consumed, target)));
  await runtime.pruneAgentProbeJobs(env, now);
  await plan('overdue jobs', calls.find(q => q.sql.startsWith('DELETE FROM agent_probe_jobs WHERE agent_id=')), 'idx_agent_probe_jobs_active');
  await plan('daily monitor samples', calls.find(q => q.sql.startsWith('DELETE FROM monitor_probe_samples')), 'idx_monitor_probe_samples_monitor_sched');
  assert.deepEqual((await db.prepare('SELECT run_id FROM agent_probe_jobs ORDER BY run_id').all()).results.map(r => r.run_id),
    ['completed-boundary', 'completed-null', 'expired-boundary', 'latency', 'long-interval', 'pending-boundary']);
  console.log('PASS indexed reads and cleanup boundaries, consumed results, long intervals, orphan monitors and latency jobs');

  const oldStamp = new Date((now - 60 * 86400) * 1000).toISOString();
  await db.prepare(`WITH RECURSIVE samples(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM samples WHERE n<2000)
    INSERT INTO agent_latency_samples(id,target_id,agent_id,latency_ms,success,checked_at)
    SELECT printf('sample-%04d',n),'read-target',?,n,CASE WHEN n%5=0 THEN 0 ELSE 1 END,? FROM samples`)
    .bind(agent.id, oldStamp).run();
  await db.prepare('INSERT INTO agent_latency_samples(id,target_id,agent_id,latency_ms,success,checked_at) VALUES(?,?,?,?,1,?)')
    .bind('future', 'read-target', agent.id, 9999, new Date((now + 1) * 1000).toISOString()).run();
  const beforeSummary = calls.length;
  const summaries = await runtime.latencySummaries(env, [agent.id], true, undefined, now);
  const summary = summaries.get(agent.id)[0];
  assert.deepEqual(summary.points.map(point => point.latency_ms), Array.from({ length: 20 }, (_, i) => 1981 + i));
  assert.equal(summary.latest_ms, null);
  assert.equal(summary.loss_percent, 20);
  assert.equal(Object.hasOwn(summary, 'avg_ms'), false);
  assert.equal(summary.baseline_sample_count, 0, 'older samples remain visible without affecting the 7-day baseline');
  const sampleQueries = calls.slice(beforeSummary).filter(q => q.sql.includes('LIMIT 20'));
  assert.equal(sampleQueries.length, 1);
  for (const query of sampleQueries) await plan('latest 20 samples', query, 'idx_agent_latency_samples_endpoint');
  const rowsRead = sampleQueries.reduce((total, query) => total + query.rowsRead, 0);
  assert.ok(rowsRead <= 60, `latest 20 read ${rowsRead} rows from a 2000-row series`);
  const baseline = calls.slice(beforeSummary).find(q => q.sql.includes('AS p10_ms'));
  assert.ok(baseline);
  const baselineRead = (await db.prepare(`EXPLAIN QUERY PLAN ${baseline.sql}`).bind(...baseline.params).all()).results.map(r => r.detail).join('\n');
  assert.match(baselineRead, /SEARCH agent_latency_samples USING COVERING INDEX idx_agent_latency_samples_endpoint .*endpoint_epoch=\?.*checked_at[>?=]+.*checked_at[<?=]+/);
  const ranged = await runtime.latencySummaries(env, [agent.id], true, now - 61 * 86400, now);
  assert.equal(ranged.get(agent.id)[0].points.length, 2000);
  assert.equal(ranged.get(agent.id)[0].avg_ms, 1000);
  await runtime.pruneLatency(env, now, 30);
  await plan('latency retention series', calls.find(q => q.sql.startsWith('SELECT DISTINCT target_id')), 'idx_agent_latency_samples_series');
  await plan('latency retention delete', calls.find(q => q.sql.startsWith('DELETE FROM agent_latency_samples')), 'idx_agent_latency_samples_series');
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM agent_latency_samples').first()).n, 1);
  for (const name of ['idx_agent_latency_samples_retention', 'idx_monitor_probe_samples_time', 'idx_agent_probe_jobs_deadline']) {
    assert.equal(await db.prepare("SELECT name FROM sqlite_schema WHERE type='index' AND name=?").bind(name).first(), null);
  }
  const pollNow = now + 60;
  await db.prepare('INSERT INTO machine_live(agent_id,updated_at,reported_at,probe_capabilities) VALUES(?,?,?,?)')
    .bind(agent.id, pollNow, pollNow, '["probe_tcp"]').run();
  const beforePoll = calls.length;
  assert.deepEqual(await runtime.pollLatencyJobs(env, agent, pollNow), []);
  assert.ok(!calls.slice(beforePoll).some(q => /INSERT INTO agent_probe_jobs/.test(q.sql)), 'poll never schedules jobs');
  await runtime.scheduleLatencyJobs(env, pollNow);
  assert.equal((await runtime.pollLatencyJobs(env, agent, pollNow)).length, 1, 'explicit scheduling makes latency jobs pollable');
  console.log(`PASS quiet-agent history, timestamp ties, future exclusion and range semantics; latest 20 read ${rowsRead} rows`);
  await plan('latency poll', calls.find(q => q.sql.startsWith('SELECT * FROM agent_probe_jobs')), 'idx_agent_probe_jobs_active', true);
  await db.prepare(`WITH RECURSIVE targets(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM targets WHERE n<31)
    INSERT INTO agent_latency_targets(id,name,protocol,host,port,created_at,updated_at)
    SELECT 'chunk-' || n,'Chunk ' || n,'tcp','example.com',22,?,? FROM targets`).bind(oldStamp, oldStamp).run();
  const beforeChunks = calls.length;
  assert.equal((await runtime.latencySummaries(env, [agent.id], true, undefined, now)).get(agent.id).length, 32);
  const chunks = calls.slice(beforeChunks).filter(q => q.sql.includes('LIMIT 20'));
  assert.equal(chunks.length, 32);
  assert.equal(new Set(chunks.map(q => q.batch)).size, 2);
  assert.ok(chunks.every(q => q.params.length === 4 && q.rowsRead <= 20));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await mf.dispose();
}
