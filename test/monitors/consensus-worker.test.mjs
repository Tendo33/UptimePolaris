import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { applyD1Migrations } from '../helpers/apply-d1-migrations.mjs';
import { migrationPlan } from '../../scripts/db/build-schema-bootstrap.mjs';

const fixtures = JSON.parse(readFileSync('test/monitors/fixtures/monitor-consensus.json', 'utf8'));
const harness = `
import { api } from './backends/worker/src/api';
import { runTick } from './backends/worker/src/lib/jobs/tick';
import { invalidateConfig, invalidateLive } from './backends/worker/src/lib/monitor/store';
let clock = Date.now();
Date.now = () => clock;
export default { async fetch(request, env, ctx) {
  const url = new URL(request.url);
  if (url.pathname === '/__clock') { clock = Number(url.searchParams.get('now')) * 1000; invalidateConfig(); invalidateLive(); return Response.json({ok:true}); }
  if (url.pathname === '/__tick') { await runTick(env, clock / 1000); return Response.json({ok:true}); }
  return api.fetch(request, env, ctx);
} };
`;
const bundle = await build({ stdin: { contents: harness, resolveDir: process.cwd(), loader: 'ts' }, bundle: true,
  write: false, format: 'esm', platform: 'neutral', target: 'es2022', external: ['cloudflare:sockets', 'cloudflare:workers'], logLevel: 'error',
  plugins: [{ name: 'unused-postgres', setup(b) {
    b.onResolve({filter:/^postgres$/}, () => ({path:'postgres', namespace:'stub'}));
    b.onLoad({filter:/.*/,namespace:'stub'}, () => ({contents:'export default function postgres(){throw new Error("unused postgres")}'}));
  } }],
});
const mf = new Miniflare({ modules: true, script: bundle.outputFiles[0].text, compatibilityDate: '2025-01-01', compatibilityFlags: ['nodejs_compat'],
  bindings: { ADMIN_TOKEN: 'consensus-test-admin' }, d1Databases: { DB: 'consensus' }, outboundService: () => new Response('ok', {status:200}) });
try {
  const db = await mf.getD1Database('DB');
  await applyD1Migrations(db);
  const headers = { authorization: 'Bearer consensus-test-admin', 'content-type': 'application/json' };
  const request = async (path, method='GET', body, admin=true) => {
    const response = await mf.dispatchFetch(`http://localhost${path}`, {method,headers:admin?headers:{'content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});
    return {status:response.status,body:await response.json()};
  };
  const now = Math.floor(Date.now()/60000)*60;
  const clock = async at => {assert.equal((await request(`/__clock?now=${at}`)).status,200);};
  await clock(now);
  const agents=[];
  for (let i=0;i<2;i++) {
    const created=await request('/api/admin/agents','POST',{name:`internal-${i}.corp`});assert.equal(created.status,201);agents.push(created.body);
    await db.prepare('INSERT INTO machine_live(agent_id,updated_at,reported_at,report_interval_secs,probe_capabilities,region,public_ip) VALUES(?,?,?,60,?,?,?)')
      .bind(created.body.id,now,now,JSON.stringify(['probe_http','probe_tcp','probe_udp','probe_icmp']),'secret-host,US','10.0.0.1').run();
  }
  const sources=agents.map(a=>({type:'agent',agent_id:a.id}));
  const options={check_sources:sources,check_consensus:'majority',alert_fail_threshold:2,alert_recovery_threshold:2};
  for (const fixture of fixtures.validation.filter(f=>f.error && f.local==='worker' || f.error && f.local==='server' && !f.name.includes('local'))) {
    if (!['http','tcp','udp','icmp','push','agent'].includes(fixture.type)) continue;
    const result=await request('/api/monitors','POST',{name:'invalid',type:fixture.type,target:fixture.type==='udp'?'example.test:53':'example.test',options_json:fixture.options});
    assert.equal(result.status,400,fixture.name);assert.equal(result.body.error,fixture.error,fixture.name);
  }
  for (const [kind,target] of [['udp','example.test:53'],['icmp','example.test']]) {
    await db.prepare('UPDATE machine_live SET reported_at=? WHERE agent_id=?').bind(now-1000,agents[0].id).run();
    let result=await request('/api/monitors','POST',{name:'offline',type:kind,target,options_json:options});
    assert.equal(result.body.error,'agent_offline');
    await db.prepare('UPDATE machine_live SET reported_at=?,probe_capabilities=? WHERE agent_id=?').bind(now,'[]',agents[0].id).run();
    result=await request('/api/monitors','POST',{name:'unsupported',type:kind,target,options_json:options});
    assert.equal(result.body.error,'agent_probe_capability_required');
    await db.prepare('UPDATE machine_live SET probe_capabilities=? WHERE agent_id=?').bind(JSON.stringify(['probe_http','probe_tcp','probe_udp','probe_icmp']),agents[0].id).run();
  }
  const created=await request('/api/monitors','POST',{name:'Consensus',type:'http',target:'https://example.test',interval_sec:60,options_json:options});
  assert.equal(created.status,201,JSON.stringify(created));const id=created.body.id;
  const tick=async at=>{
    await clock(at);await db.prepare('UPDATE machine_live SET reported_at=?').bind(at).run();
    const result=await request('/__tick');assert.equal(result.status,200,JSON.stringify(result));
    const live=await db.prepare("SELECT json FROM live_state WHERE id='all'").first();return JSON.parse(live.json)[id];
  };
  const complete=async (slot,statuses)=>{
    await clock(slot+1);
    for(let i=0;i<statuses.length;i++) {
      const poll=await request(`/api/public/agent/jobs/${agents[i].token}`,'GET',undefined,false);assert.equal(poll.status,200);
      const job=poll.body.jobs.find(j=>j.monitor_id===id);assert.ok(job,JSON.stringify(poll));
      assert.equal(job.options.check_sources,undefined);assert.equal(job.options.check_consensus,undefined);
      const body={run_id:job.run_id,lease_token:job.lease_token,status:statuses[i],latency_ms:10+i*10,status_code:200,observed_at:slot+1,message:'target secret-host 10.0.0.1',addons:{}};
      assert.equal((await request(`/api/public/agent/results/${agents[i].token}`,'POST',body,false)).status,200);
      assert.equal((await request(`/api/public/agent/results/${agents[i].token}`,'POST',body,false)).body.duplicate,true);
    }
  };
  let entry=await tick(now);assert.equal(entry.st,4);assert.equal(entry.fails,0);
  assert.equal((await db.prepare('SELECT COUNT(*) n FROM agent_probe_jobs').first()).n,2);
  const migration=migrationPlan().find(f=>f.name==='0062_agent_probe_capabilities.sql');
  await db.batch(migration.statements.map(sql=>db.prepare(sql)));
  const indexMigration=migrationPlan().find(f=>f.name==='0065_d1_read_indexes.sql');
  await db.batch(indexMigration.statements.map(sql=>db.prepare(sql)));
  assert.equal((await db.prepare('SELECT COUNT(*) n FROM agent_probe_jobs').first()).n,2);
  for (const agent of agents) {
    const detail=await request(`/api/admin/agents/${agent.id}/detail`);assert.equal(detail.status,200);assert.equal(detail.body.probe_targets.length,1);
  }
  assert.equal((await request(`/api/monitors/${id}/check`,'POST')).body.error,'agent_source_not_probeable');
  await complete(now,[0,1]);entry=await tick(now+60);assert.equal(entry.st,2);assert.equal(entry.v,20);
  await complete(now+60,[0,0]);entry=await tick(now+120);assert.equal(entry.fails,1);
  await db.prepare('UPDATE cron_tick_lease SET completed_minute=-1').run();entry=await tick(now+121);assert.equal(entry.fails,1);
  await complete(now+120,[0,0]);entry=await tick(now+180);assert.equal(entry.st,0);assert.equal(entry.fails,2);assert.equal(entry.v,null);
  await complete(now+180,[1,1]);entry=await tick(now+240);assert.equal(entry.st,0);assert.equal(entry.successes,1);
  await complete(now+240,[1,1]);entry=await tick(now+300);assert.equal(entry.st,1);assert.equal(entry.v,15);
  await db.prepare('UPDATE agents SET options_json=?').bind(JSON.stringify({probe_enabled:false})).run();
  entry=await tick(now+360);assert.equal(entry.st,4);assert.equal(entry.fails,0);assert.match(entry.msg,/probe_disabled/);
  let detail=await request(`/api/monitors/${id}`);assert.equal(detail.status,200);assert.equal(detail.body.probe_nodes.length,2);
  assert.equal(detail.body.probe_nodes[0].reason,'probe_disabled');
  assert.equal(detail.body.probe_nodes[0].history.length,5);
  const num=detail.body.monitor.num_id;
  assert.equal((await request(`/api/public/status/detail?id=${id}`)).body.probe_nodes.length,2);
  detail=await request(`/api/public/monitors/${num}`);assert.equal(detail.status,200);assert.equal(detail.body.st,4);
  for (const secret of ['internal-','secret-host','10.0.0.1',agents[0].token,'lease_token','options_json']) assert.ok(!JSON.stringify(detail.body.probe_nodes).includes(secret),secret);
  assert.equal((await db.prepare('SELECT COUNT(*) n FROM pending_notifications').first()).n,0);
  await db.prepare('UPDATE agents SET options_json=?').bind('{}').run();
  await db.prepare('UPDATE agents SET active=0 WHERE id=?').bind(agents[0].id).run();
  detail=await request(`/api/monitors/${id}`);assert.equal(detail.body.probe_nodes[0].reason,'agent_disabled');
  await db.prepare('UPDATE agents SET active=1 WHERE id=?').bind(agents[0].id).run();
  await db.prepare('UPDATE machine_live SET reported_at=? WHERE agent_id=?').bind(now-1000,agents[0].id).run();
  detail=await request(`/api/monitors/${id}`);assert.equal(detail.body.probe_nodes[0].reason,'agent_offline');
  await db.prepare('UPDATE machine_live SET reported_at=?,probe_capabilities=? WHERE agent_id=?').bind(now+360,'[]',agents[0].id).run();
  detail=await request(`/api/monitors/${id}`);assert.equal(detail.body.probe_nodes[0].reason,'capability_missing');
  await db.prepare('UPDATE machine_live SET probe_capabilities=? WHERE agent_id=?').bind(JSON.stringify(['probe_http','probe_tcp','probe_udp','probe_icmp']),agents[0].id).run();
  assert.equal((await request(`/api/monitors/${id}`,'PUT',{name:'renamed'})).status,200);
  await db.prepare('UPDATE agents SET options_json=?').bind('{}').run();
  entry=await tick(now+420);assert.equal(entry.st,4);assert.match(entry.msg,/sample_expired/);
  await request(`/api/monitors/${id}`,'PUT',{target:'https://changed.test'});
  detail=await request(`/api/monitors/${id}`);assert.deepEqual(detail.body.probe_nodes[0].history,[]);
  await request(`/api/monitors/${id}`,'PUT',{is_public:false});
  assert.equal((await request(`/api/public/monitors/${num}`)).status,404);
  const local=await request('/api/monitors','POST',{name:'Local',type:'http',target:'https://local.test',options_json:{check_sources:[{type:'worker'},sources[0]],check_consensus:'all_down'}});
  assert.equal(local.status,201,JSON.stringify(local));
  await tick(now+480);await tick(now+540);
  detail=await request(`/api/monitors/${local.body.id}`);assert.equal(detail.body.live.st,1,JSON.stringify(detail));assert.equal(detail.body.probe_nodes[0].history.length,2);
  assert.equal((await request(`/api/monitors/${local.body.id}`,'DELETE')).status,200);
  assert.equal((await db.prepare('SELECT COUNT(*) n FROM monitor_probe_samples WHERE monitor_id=?').bind(local.body.id).first()).n,0);
  const udp=await request('/api/monitors','POST',{name:'UDP consensus',type:'udp',target:'example.test:53',options_json:{check_sources:sources,check_consensus:'any_down'}});
  assert.equal(udp.status,201,JSON.stringify(udp));
  await tick(now+600);
  for (const [i,agent] of agents.entries()) {
    const poll=await request(`/api/public/agent/jobs/${agent.token}`,'GET',undefined,false);
    const job=poll.body.jobs.find(job=>job.monitor_id===udp.body.id);assert.ok(job);
    assert.equal((await request(`/api/public/agent/results/${agent.token}`,'POST',{run_id:job.run_id,lease_token:job.lease_token,status:i,latency_ms:10,status_code:0,observed_at:now+600,message:'',addons:{}},false)).status,200);
  }
  await tick(now+660);
  detail=await request(`/api/monitors/${udp.body.id}`);assert.equal(detail.body.live.fails,1);
  assert.equal(detail.body.live.msg,'any_down: 1/2 nodes down');
  console.log('PASS Worker consensus: API validation, multi-node jobs, migration replay, consensus rounds, alert thresholds, stale/disabled nodes, privacy, local probe and deletion');
} finally { await mf.dispose(); }
