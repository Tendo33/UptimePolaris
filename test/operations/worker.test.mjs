import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { LEDGER_DDL, migrationPlan } from '../../scripts/db/build-schema-bootstrap.mjs';

await build({entryPoints:['backends/worker/src/lib/auth/service.ts'],bundle:true,outfile:'artifacts/tmp/operations-auth-service.mjs',format:'esm',platform:'node',external:['postgres'],logLevel:'error'});
const fixture = JSON.parse(readFileSync('test/operations/fixtures.json','utf8'));
const bundle = await build({ stdin:{contents:`
import {api} from './backends/worker/src/api';
import worker from './backends/worker/src/index';
import {invalidateLive,invalidateConfig} from './backends/worker/src/lib/monitor/store';
export default {async fetch(req,env,ctx){
 const url=new URL(req.url);
 if(url.pathname==='/__reset'){invalidateLive();invalidateConfig();return Response.json({ok:true})}
 if(url.pathname.startsWith('/__entry/')){url.pathname=url.pathname.slice('/__entry'.length);return worker.fetch(new Request(url,req),env,ctx)}
 return api.fetch(req,env,ctx)
}};`,resolveDir:process.cwd(),loader:'ts'},bundle:true,write:false,format:'esm',platform:'neutral',target:'es2022',external:['cloudflare:sockets','cloudflare:workers'],logLevel:'error',plugins:[{name:'postgres-stub',setup(b){b.onResolve({filter:/^postgres$/},()=>({path:'postgres',namespace:'stub'}));b.onLoad({filter:/.*/,namespace:'stub'},()=>({contents:'export default function(){throw new Error("unused postgres")}' }));}}] });
const token = 'fixture-operations-admin';
const mf = new Miniflare({modules:true,script:bundle.outputFiles[0].text,compatibilityDate:'2025-01-01',compatibilityFlags:['nodejs_compat'],bindings:{ADMIN_TOKEN:token},d1Databases:{DB:'operations'},kvNamespaces:['CONFIG']});
try {
  const db = await mf.getD1Database('DB');
  await db.prepare(LEDGER_DDL).run();
  for (const file of migrationPlan()) { if(file.statements.length) await db.batch(file.statements.map(s => db.prepare(s))); await db.prepare('INSERT INTO d1_migrations(name) VALUES(?)').bind(file.name).run(); }
  const migration = migrationPlan().find(f => f.name === '0059_status_operations.sql');
  await db.batch(migration.statements.map(s => db.prepare(s)));
  const raw = async (path,method='GET',body,auth=token,headers={}) => mf.dispatchFetch('https://status.example'+path,{method,headers:{...(auth?{authorization:'Bearer '+auth}:{}),'content-type':'application/json',...headers},...(body===undefined?{}:{body:JSON.stringify(body)})});
  const request = async (path,method='GET',input,status=200,auth=token) => {
    const response=await raw(path,method,input,auth), text=await response.text();
    assert.equal(response.status,status,`${method} ${path}: ${text}`); return JSON.parse(text);
  };
  await request('/api/admin/incidents','GET',undefined,401,null);
  await request('/metrics','GET',undefined,404,null);
  const settings = await request('/api/admin/settings','PUT',{'metrics.enabled':true,'metrics.token':'metrics-read-token-123'});
  assert.equal(settings.values['metrics.token'],'');assert.equal(settings.values['metrics.tokenConfigured'],true);
  assert.ok(!JSON.stringify(await request('/api/admin/settings')).includes('metrics-read-token-123'));
  for(const auth of [null,'wrong'])await request('/metrics','GET',undefined,401,auth);
  let response=await raw('/metrics','GET',undefined,'metrics-read-token-123');assert.equal(response.status,200);assert.equal(response.headers.get('content-type'),'text/plain; version=0.0.4; charset=utf-8');assert.match(await response.text(),/# HELP polaris_monitor_status/);
  await request('/api/admin/incidents','POST',{title:'x',message:'x'},401,'metrics-read-token-123');
  const publicMonitor=await request('/api/monitors','POST',{name:'public <&>',type:'http',target:'https://example.com',is_public:true},201);
  const privateMonitor=await request('/api/monitors','POST',{name:'private-secret',type:'http',target:'https://example.com',is_public:false},201);
  const pending=await request('/api/monitors','POST',{name:'pending-secret',type:'push',is_public:true},201);
  const publicRow=await db.prepare('SELECT num_id FROM monitors WHERE id=?').bind(publicMonitor.id).first();
  const privateRow=await db.prepare('SELECT num_id FROM monitors WHERE id=?').bind(privateMonitor.id).first();
  const pendingRow=await db.prepare('SELECT num_id FROM monitors WHERE id=?').bind(pending.id).first();
  const badge='/api/public/badge/monitors/'+publicRow.num_id+'.svg';
  await request(badge,'GET',undefined,404,null);
  const now=Math.floor(Date.now()/1000);
  await db.prepare("INSERT INTO live_state(id,json,updated_at) VALUES('all',?,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json,updated_at=excluded.updated_at").bind(JSON.stringify({[publicMonitor.id]:{ts:now,st:1,v:12}}),now).run();
  await request('/__reset');
  for(const row of [privateRow,pendingRow])await request('/api/public/badge/monitors/'+row.num_id+'.svg','GET',undefined,404,null);
  for(const query of fixture.badgeQueries.filter(q => q.error))assert.equal((await request(badge+'?'+query.query,'GET',undefined,400,null)).error,query.error);
  response=await raw(badge+'?label=%3C%26%22%27%3E','GET',undefined,null);let text=await response.text();assert.equal(response.status,200,text);assert.equal(response.headers.get('content-type'),'image/svg+xml; charset=utf-8');assert.match(text,/&lt;&amp;&quot;&apos;&gt;/);assert.equal(response.headers.get('cache-control'),'public, max-age=0, must-revalidate');
  const badgeEtag=response.headers.get('etag');response=await raw(badge+'?label=%3C%26%22%27%3E','GET',undefined,null,{'if-none-match':badgeEtag});assert.equal(response.status,304);assert.equal(await response.text(),'');
  for(const row of fixture.validation.filter(v => v.mode==='create' && v.error))assert.equal((await request('/api/admin/incidents','POST',row.input,400)).error,row.error,row.name);
  const initial=(await request('/api/admin/incidents','POST',{title:'Outage <&>',message:'Investigating <script>',status:'resolved',is_public:true,monitor_ids:[publicMonitor.id,privateMonitor.id,pending.id]},201)).incident;
  assert.ok(initial.resolved_at);assert.equal(initial.updates.length,1);assert.equal(typeof initial.is_public,'boolean');assert.deepEqual(initial.monitor_ids,[publicMonitor.id,privateMonitor.id,pending.id]);
  const path='/api/admin/incidents/'+initial.id;
  await request('/api/admin/incidents','POST',{title:'private-incident',message:'private-secret'},201);
  response=await raw('/api/public/incidents','GET',undefined,null);text=await response.text();const before=response.headers.get('etag');let publicData=JSON.parse(text);assert.equal(publicData.incidents.length,1);assert.deepEqual(publicData.incidents[0].monitor_ids,[publicMonitor.id]);assert.deepEqual(publicData.incidents[0].monitors,[{id:publicMonitor.id,num_id:publicRow.num_id,name:'public <&>'}]);assert.ok(!text.includes('private-secret'));assert.ok(!text.includes(privateMonitor.id));assert.ok(!text.includes(pending.id));
  const updated=(await request(path+'/updates','POST',{status:'monitoring',message:'Watching & waiting'},201)).incident;assert.equal(updated.resolved_at,null);assert.equal(updated.status,'monitoring');assert.equal(updated.updates.length,2);
  response=await raw('/api/public/incidents','GET',undefined,null,{'if-none-match':before});assert.equal(response.status,200);assert.match(await response.text(),/Watching & waiting/);
  for(const row of fixture.validation.filter(v=>v.mode!=='create' && v.error))assert.equal((await request(path+(row.mode==='update'?'/updates':''),row.mode==='update'?'POST':'PATCH',row.input,400)).error,row.error,row.name);
  await request(path,'PATCH',{monitor_ids:['missing']},400);
  await request(path,'PATCH',{title:'Renamed',impact:'critical'});
  assert.equal((await request('/api/admin/incidents?status=monitoring&is_public=true')).incidents.length,1);
  for(const format of ['rss','atom']) {
    response=await raw('/api/public/feed.'+format,'GET',undefined,null);text=await response.text();assert.equal(response.status,200);assert.equal(response.headers.get('content-type'),`application/${format}+xml; charset=utf-8`);assert.ok(text.includes('Watching &amp; waiting'));assert.ok(text.includes('Investigating &lt;script&gt;'));assert.ok(!text.includes('private-secret'));
    const etag=response.headers.get('etag');response=await raw('/api/public/feed.'+format,'GET',undefined,null,{'if-none-match':etag});assert.equal(response.status,304);
  }
  await request(path,'PATCH',{is_public:false});
  for(const p of ['/api/public/incidents','/api/public/feed.rss','/api/public/feed.atom'])assert.ok(!(await (await raw(p,'GET',undefined,null)).text()).includes('Renamed'));
  await request(path,'DELETE');await request(path,'GET',undefined,404);await request(path,'DELETE',undefined,404);assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM incident_updates WHERE incident_id=?').bind(initial.id).first()).n,0);
  const atomic=(await request('/api/admin/incidents','POST',{title:'Atomic',message:'Initial'},201)).incident;
  await db.prepare("CREATE TRIGGER operations_reject_update BEFORE INSERT ON incident_updates BEGIN SELECT RAISE(ABORT,'fixture rollback'); END").run();
  await request('/api/admin/incidents/'+atomic.id+'/updates','POST',{status:'resolved',message:'Fail'},503);
  await db.prepare('DROP TRIGGER operations_reject_update').run();
  const unchanged=(await request('/api/admin/incidents/'+atomic.id)).incident;assert.equal(unchanged.status,'investigating');assert.equal(unchanged.resolved_at,null);assert.equal(unchanged.updates.length,1);
  await request('/api/admin/incidents/'+atomic.id,'DELETE');
  await request('/api/admin/settings','PUT',{'metrics.token':''});await request('/metrics','GET',undefined,401,'metrics-read-token-123');response=await raw('/metrics');assert.equal(response.status,200);
  const credential = 'operations' + '-session-secret';
  const {hashPassword}=await import('../../artifacts/tmp/operations-auth-service.mjs');
  const hashed=await hashPassword(credential);
  await db.prepare('INSERT INTO users(id,username,password_hash,created_at,updated_at) VALUES(?,?,?,?,?)').bind('operations-owner','operations-owner',hashed,now,now).run();
  await db.prepare('UPDATE auth_setup_state SET completed=1,claim_id=NULL WHERE id=1').run();
  const login=await raw('/api/auth/login','POST',{username:'operations-owner',password:credential},null);assert.equal(login.status,200,await login.clone().text());const cookie=login.headers.get('set-cookie').split(';')[0];
  response=await raw('/metrics','GET',undefined,null,{cookie});assert.equal(response.status,200);
  response=await raw('/__entry/metrics','GET',undefined,null,{cookie});assert.equal(response.status,200,await response.text());
  await request('/api/admin/settings','PUT',{'metrics.enabled':false});await request('/metrics','GET',undefined,404);
  console.log('PASS Worker/D1 operations API: auth, visibility, CRUD, timeline, cache, feeds, settings and entry point');
} finally {await mf.dispose();}
