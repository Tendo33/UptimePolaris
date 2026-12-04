// 验证独立机器登记、显隐及监控删除后的数据保留。
// Check independent machine enrollment, visibility, and data retention after monitor deletion.

import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { applyD1Migrations } from '../helpers/apply-d1-migrations.mjs';

const bundle = await build({
  stdin: { resolveDir: process.cwd(), loader: 'ts', contents: `
    import { api } from './backends/worker/src/api';
    import { rollupAgentMetrics } from './backends/worker/src/lib/agent/rollup';
    export default { async fetch(request, env, ctx) {
      if (new URL(request.url).pathname === '/__rollup') {
        const result = await rollupAgentMetrics(env, Math.floor(Date.now()/1000));
        return Response.json({ entries: [...result.entries] });
      }
      return api.fetch(request, env, ctx);
    } };
  ` },
  bundle: true, write: false, format: 'esm', target: 'es2022', logLevel: 'error',
  plugins: [{ name: 'unneeded-transports', setup(builder) {
    builder.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: 'cloudflare:workers', external: true })); builder.onResolve({ filter: /^(postgres|cloudflare:sockets)$/ }, ({ path }) => ({ path, namespace: 'fixture' }));
    builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path }) => ({ contents: path === 'postgres'
      ? 'export default function postgres(){throw new Error("Unexpected Postgres connection")}'
      : 'export function connect(){throw new Error("Unexpected Worker TCP probe")}' }));
  } }],
});
const mf = new Miniflare({ modules: true, script: bundle.outputFiles[0].text,
  compatibilityDate: '2025-01-01', d1Databases: { DB: 'registry' }, bindings: { ADMIN_TOKEN: 'fixture', DATABASE_TYPE: 'd1' } });
const origin = 'http://localhost';
async function request(path, method = 'GET', body, admin = true) {
  const response = await mf.dispatchFetch(origin + path, { method,
    headers: { ...(admin ? { authorization: 'Bearer fixture' } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  let data; try { data = JSON.parse(text); } catch {}
  return { status: response.status, data, text, cache: response.headers.get('x-public-cache') };
}
async function success(path, method = 'GET', body, admin = true) {
  const response = await request(path, method, body, admin);
  assert.ok(response.status >= 200 && response.status < 300, JSON.stringify({ path, ...response }));
  return response.data;
}
try {
  const db = await mf.getD1Database('DB');
  await applyD1Migrations(db);
  const state = await success('/api/admin/presentation');
  state.config.agentEnabled = true;
  await success('/api/admin/presentation','PUT',{revision:state.revision,config:state.config});
  const machine = await success('/api/admin/agents','POST',{name:'Readiness host',probe_enabled:true,is_public:true});
  const host = await success('/api/monitors','POST',{name:'Readiness host monitor',type:'agent',agent_id:machine.id});
  const push = await success('/api/monitors','POST',{name:'Readiness push',type:'push'});
  const http = await success('/api/monitors','POST',{name:'Active monitor',type:'http',target:'https://active.example'});
  const rows = (await db.prepare('SELECT id,num_id FROM monitors').all()).results;
  const num = id=>rows.find(row=>row.id===id).num_id;
  const status=()=>success('/api/public/status','GET',undefined,false);
  const servers=()=>success('/api/public/servers?preview=agent');
  for(const monitor of [host,push]) {
    for(const path of ['/api/public/monitors/'+num(monitor.id),'/api/public/status/detail?id='+monitor.id,'/api/recent/'+monitor.id]) assert.equal((await request(path,'GET',undefined,false)).status,404,path);
  }
  assert.equal((await request('/api/public/agent/detail/'+num(host.id),'GET',undefined,false)).status,404);
  assert.deepEqual((await servers()).servers,[]);
  assert.equal((await request('/api/public/servers/'+machine.id+'?preview=agent')).status,404);
  assert.deepEqual((await status()).monitors.map(row=>row.id),[http.id]);
  await success('/api/public/monitors','GET',undefined,false);
  const admin=await success('/api/overview');
  for(const id of [host.id,push.id]) assert.equal(admin.monitors.find(row=>row.id===id).st,4);
  const now=Math.floor(Date.now()/1000);
  const frame={method:'report',params:{message:'',observed_at:now,cpu:{usage:5},ram:{total:100,used:20},swap:{total:0,used:0},load:{load1:0,load5:0,load15:0},disk:{total:100,used:10},network:{up:0,down:0,totalUp:0,totalDown:0},connections:{tcp:1,udp:1},uptime:1,process:1,interfaces:null,mounts:null,summaries:[]}};
  await success('/api/public/agent/push/'+machine.token,'POST',[frame],false);
  assert.equal((await servers()).servers.length,1);
  assert.equal((await request('/api/public/servers/'+machine.id+'?preview=agent')).status,200);
  assert.equal((await request('/api/public/agent/detail/'+num(host.id),'GET',undefined,false)).status,200);
  assert.equal((await status()).monitors.length,2);
  const invalid=await mf.dispatchFetch(origin+'/api/public/push/'+push.id,{method:'POST',headers:{authorization:'Bearer '+push.push_token,'content-type':'application/json'},body:JSON.stringify({status:99})});
  assert.equal(invalid.status,400);
  assert.equal((await status()).monitors.length,2);
  const first=await mf.dispatchFetch(origin+'/api/public/push/'+push.id,{method:'POST',headers:{authorization:'Bearer '+push.push_token,'content-type':'application/json'},body:JSON.stringify({status:1})});
  assert.equal(first.status,200);
  assert.equal((await status()).monitors.length,3);
  assert.equal((await request('/api/public/monitors/'+num(push.id),'GET',undefined,false)).status,200);
  assert.equal((await request('/api/admin/agents/'+machine.id+'/active','POST',{active:false,pause_monitors:'yes'})).status,400);
  const extra=await success('/api/monitors','POST',{name:'Second host monitor',type:'agent',agent_id:machine.id});
  const paused=await success('/api/monitors','POST',{name:'Already paused',type:'agent',agent_id:machine.id});
  await db.prepare('UPDATE monitors SET active=0 WHERE id=?').bind(paused.id).run();
  assert.equal((await success('/api/admin/agents/'+machine.id+'/detail')).active_host_monitor_count,2);
  const stopped=await success('/api/admin/agents/'+machine.id+'/active','POST',{active:false,pause_monitors:true});
  assert.equal(stopped.paused_monitors,2);
  assert.ok((await status()).monitors.every(row=>row.type!=='agent'));
  assert.equal((await request('/api/public/agent/detail/'+num(host.id),'GET',undefined,false)).status,404);
  assert.equal((await success('/api/admin/agents/'+machine.id+'/active','POST',{active:false,pause_monitors:true})).paused_monitors,0);
  await success('/api/admin/agents/'+machine.id+'/active','POST',{active:true});
  assert.equal((await db.prepare('SELECT active FROM monitors WHERE id=?').bind(extra.id).first()).active,0);
  await db.prepare('UPDATE monitors SET active=1 WHERE id=?').bind(extra.id).run();
  assert.equal((await success('/api/admin/agents/'+machine.id+'/active','POST',{active:false})).paused_monitors,0);
  assert.equal((await db.prepare('SELECT active FROM monitors WHERE id=?').bind(extra.id).first()).active,1);
  assert.equal((await request('/api/admin/agents/missing/active','POST',{active:false,pause_monitors:true})).status,404);
  console.log('PASS public readiness and Agent pause: first reports, heartbeats, cached lists/details, pending admin state and exact pause counts');
} finally { await mf.dispose(); }
