// 验证 SSH、QUIC VN、UDP 和 ICMP 的能力准入、任务分发与结果持久化。
// Check capability gates, job dispatch, and persistence for SSH, QUIC VN, UDP, and ICMP.

import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { applyD1Migrations } from '../helpers/apply-d1-migrations.mjs';
import { workerBundlePlugins } from '../helpers/bundle-worker.mjs';

const bundle=await build({stdin:{resolveDir:process.cwd(),loader:'ts',contents:`
import {api} from './backends/worker/src/api';
import {runTick} from './backends/worker/src/lib/jobs/tick';
let clock=1800000000;Date.now=()=>clock*1000;
export default {async fetch(request,env,ctx){const url=new URL(request.url);
 if(url.pathname==='/__tick'){clock=Number(url.searchParams.get('now'));await runTick(env,clock);return Response.json({ok:true});}
 return api.fetch(request,env,ctx);
}};`},bundle:true,write:false,format:'esm',target:'es2022',plugins:workerBundlePlugins(),logLevel:'error'});
const mf=new Miniflare({modules:true,script:bundle.outputFiles[0].text,compatibilityDate:'2025-01-01',compatibilityFlags:['nodejs_compat'],d1Databases:{DB:'native-network'},bindings:{ADMIN_TOKEN:'fixture'}});
async function request(path,body,admin=true,method=body===undefined?'GET':'POST'){
 const response=await mf.dispatchFetch('http://localhost'+path,{method,headers:{...(admin?{authorization:'Bearer fixture'}:{}),'content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});
 return {status:response.status,body:await response.json()};
}
const ok=async(...args)=>{const r=await request(...args);assert.ok(r.status<300,JSON.stringify(r));return r.body;};
try{
 const db=await mf.getD1Database('DB');await applyD1Migrations(db);
 const machine=await ok('/api/admin/agents',{name:'Native network node'});
 const now=1800000000;
 await db.prepare('INSERT INTO machine_live(agent_id,version,probe_capabilities,reported_at,report_interval_secs,updated_at) VALUES(?,?,?,?,60,?)')
  .bind(machine.id,'0.1.0',JSON.stringify(['probe_http','probe_tcp','probe_udp','probe_icmp']),now,now).run();
 const source={check_source:{type:'agent',agent_id:machine.id}};
 for(const type of ['udp','icmp']){
  const target=type==='udp'?'127.0.0.1:9000':'::1';
  for(const options_json of [{},{check_source:{type:'worker'}}]){
   const rejected=await request('/api/monitors',{name:'Rejected Worker source',type,target,options_json});
   assert.equal(rejected.status,400);assert.equal(rejected.body.error,'agent_source_required');
  }
 }
 await db.prepare('UPDATE machine_live SET reported_at=? WHERE agent_id=?').bind(now-1000,machine.id).run();
 assert.equal((await request('/api/monitors',{name:'Offline source',type:'udp',target:'127.0.0.1:9000',options_json:source})).body.error,'agent_offline');
 await db.prepare('UPDATE machine_live SET reported_at=? WHERE agent_id=?').bind(now,machine.id).run();
 const malformed=await request('/api/monitors',{name:'Bad hex',type:'udp',target:'127.0.0.1:9000',options_json:{...source,send:'abc',encoding:'hex'}});
 assert.equal(malformed.body.error,'udp_options_invalid');
 const udp=await ok('/api/monitors',{name:'UDP',type:'udp',target:'127.0.0.1:9000',options_json:{...source,send:'70696e67',expect:'706f6e67',encoding:'hex'}});
 const icmp=await ok('/api/monitors',{name:'ICMP',type:'icmp',target:'::1',options_json:source});
 await ok('/__tick?now='+now);
 const jobs=(await ok('/api/public/agent/jobs/'+machine.token,undefined,false)).jobs;
 assert.deepEqual(jobs.map(job=>job.type).sort(),['icmp','udp']);
 for(const job of jobs)await ok('/api/public/agent/results/'+machine.token,{run_id:job.run_id,lease_token:job.lease_token,observed_at:now,status:1,status_code:0,latency_ms:2.5,message:'',addons:{}},false);
 await ok('/__tick?now='+(now+60));
 const status=(await ok('/api/public/status',undefined,false)).monitors;
 assert.ok(status.every(m=>m.st===1&&m.source==='agent'));
 assert.equal(status.find(m=>m.id===icmp.id).target,'::1');
 const forcedWorker=await request('/api/monitors/'+udp.id,{options_json:{check_source:{type:'worker'}}},true,'PUT');
 assert.equal(forcedWorker.body.error,'agent_source_required');
 await db.prepare('UPDATE monitors SET options_json=? WHERE id=?').bind('{}',udp.id).run();
 await ok('/__tick?now='+(now+120));
 const persisted=JSON.parse((await db.prepare("SELECT json FROM live_state WHERE id='all'").first()).json);
 assert.equal(persisted[udp.id].source_available,false);
 console.log('PASS Agent-only UDP/ICMP: required online capable source, Worker rejection, hex validation, job dispatch, persisted readings and no Worker fallback');
 const at=now+180;
 const path='/api/public/agent/';
 const ordinaryCaps=['probe_http','probe_tcp','probe_udp','probe_icmp'];
 const quicCaps=[...ordinaryCaps,'probe_quic_vn'];
 const quicAgent=await ok('/api/admin/agents',{name:'QUIC probe node'});
 await db.prepare('INSERT INTO machine_live(agent_id,version,reported_at,report_interval_secs,updated_at) VALUES(?,?,?,60,?)')
  .bind(quicAgent.id,'0.1.0',at,at).run();
 const setCapabilities=(caps)=>db.prepare('UPDATE machine_live SET probe_capabilities=?, reported_at=? WHERE agent_id=?')
  .bind(JSON.stringify(caps),at,quicAgent.id).run();
 await setCapabilities(ordinaryCaps);
 const quicSource={check_source:{type:'agent',agent_id:quicAgent.id}};
 const vnOptions={...quicSource,quic_version_negotiation:true};
 const vnBody={name:'QUIC listener',type:'udp',target:'127.0.0.1:443',interval_sec:60,options_json:vnOptions};
 for(const options_json of [
  ...[null,'true',1].map(value=>({...quicSource,quic_version_negotiation:value})),
  ...['send','expect','encoding'].map(key=>({...vnOptions,[key]:''})),
 ]){
  const result=await request('/api/monitors',{...vnBody,options_json});
  assert.equal(result.status,400);assert.equal(result.body.error,'udp_options_invalid');
 }
 assert.equal((await request('/api/monitors',{...vnBody,type:'tcp'})).body.error,'options_json_invalid');
 assert.equal((await request('/api/monitors',{...vnBody,options_json:{quic_version_negotiation:true,check_source:{type:'worker'}}})).body.error,'agent_source_required');
 assert.equal((await request('/api/monitors',vnBody)).body.error,'agent_probe_capability_required');
 assert.equal((await request('/api/monitors/check',vnBody)).body.error,'agent_probe_capability_required');
 assert.equal((await request('/api/monitors/'+udp.id,{options_json:vnOptions},true,'PUT')).body.error,'agent_probe_capability_required');
 await setCapabilities(['probe_quic_vn']);
 assert.equal((await request('/api/monitors',vnBody)).body.error,'agent_probe_capability_required');
 await setCapabilities(quicCaps);
 const vn=await ok('/api/monitors',vnBody);
 await ok('/api/monitors/'+udp.id,{options_json:{...source,quic_version_negotiation:false,send:'ping'}},true,'PUT');
 const packet=await ok('/api/monitors',{...vnBody,name:'Custom packet',options_json:quicSource});
 await ok('/__tick?now='+at);
 const readJobs=async()=> (await ok(path+'jobs/'+quicAgent.token,undefined,false)).jobs;
 const queued=await db.prepare("SELECT state FROM agent_probe_jobs WHERE monitor_id=?").bind(vn.id).first();
 assert.equal(queued.state,'pending');
 await setCapabilities(ordinaryCaps);
 const withoutVN=await readJobs();
 assert.ok(withoutVN.some(job=>job.monitor_id===packet.id));
 assert.ok(!withoutVN.some(job=>job.monitor_id===vn.id));
 await setCapabilities(quicCaps);
 const vnJob=(await readJobs()).find(job=>job.monitor_id===vn.id);
 assert.equal(vnJob.type,'udp');
 assert.deepEqual(vnJob.options,{quic_version_negotiation:true});
 await ok(path+'results/'+quicAgent.token,{run_id:vnJob.run_id,lease_token:vnJob.lease_token,observed_at:at,status:1,status_code:0,latency_ms:8.5,message:'',addons:{}},false);
 await ok('/__tick?now='+(at+60));
 const vnStatus=(await ok('/api/public/status',undefined,false)).monitors.find(m=>m.id===vn.id);
 assert.equal(vnStatus.st,1);
 await setCapabilities([...quicCaps,'direct_monitor_probe_v1']);
 const configPath=path+'config/'+quicAgent.token;
 const target=(await ok(configPath,undefined,false)).monitor_targets.find(target=>target.monitor_id===vn.id);
 assert.equal(target.type,'udp');
 assert.deepEqual(target.options,{quic_version_negotiation:true});
 const sample={monitor_id:vn.id,source_version:target.source_version,scheduled_at:at+60,observed_at:at+60,status:1,status_code:0,latency_ms:6,message:''};
 await setCapabilities([...ordinaryCaps,'direct_monitor_probe_v1']);
 const reducedConfig=await ok(configPath,undefined,false);
 assert.ok(!reducedConfig.monitor_targets.some(target=>target.monitor_id===vn.id));
 assert.ok(reducedConfig.monitor_targets.some(target=>target.monitor_id===packet.id));
 const wrongCapabilities=await request(path+'probe-results/'+quicAgent.token,{samples:[sample]},false);
 assert.equal(wrongCapabilities.status,403);
 assert.equal(wrongCapabilities.body.error,'monitor_target_forbidden');
 await setCapabilities([...quicCaps,'direct_monitor_probe_v1']);
 assert.equal((await ok(path+'probe-results/'+quicAgent.token,{samples:[sample]},false)).accepted,1);
 await setCapabilities(ordinaryCaps);
 await ok('/__tick?now='+(at+120));
 const unavailable=JSON.parse((await db.prepare("SELECT json FROM live_state WHERE id='all'").first()).json);
 assert.equal(unavailable[vn.id].source_available,false);
 console.log('PASS QUIC VN: mode validation, Agent upgrade and downgrade, job leases, direct targets and results, and public availability');
 const sshAt = at + 180;
 const sshAgent = await ok('/api/admin/agents', { name: 'SSH probe node' });
 const sshCap = ['probe_ssh'];
 const setSshCapabilities = caps => db.prepare("INSERT INTO machine_live(agent_id,version,probe_capabilities,reported_at,report_interval_secs,updated_at) VALUES(?,?,?, ?,60,?) ON CONFLICT(agent_id) DO UPDATE SET probe_capabilities=excluded.probe_capabilities,reported_at=excluded.reported_at")
  .bind(sshAgent.id, '0.1.0', JSON.stringify(caps), sshAt, sshAt).run();
 const pin = 'SHA256:' + 'A'.repeat(43);
 const ssh = { name: 'SSH via Agent', type: 'ssh', target: 'ssh.internal', options_json: { check_source: { type: 'agent', agent_id: sshAgent.id }, host_key_fingerprint: pin } };
 await ok('/__tick?now=' + sshAt);
 await setSshCapabilities(['probe_tcp']);
 const rejectedSsh = await request('/api/monitors', ssh);
 assert.equal(rejectedSsh.status, 400);
 assert.equal(rejectedSsh.body.error, 'agent_probe_capability_required');
 await setSshCapabilities(sshCap);
 const savedSsh = await ok('/api/monitors', ssh);
 await ok('/__tick?now=' + (sshAt + 60));
 const jobsPath = path + 'jobs/' + sshAgent.token;
 await setSshCapabilities(['probe_tcp']);
 assert.deepEqual((await ok(jobsPath, undefined, false)).jobs, []);
 await setSshCapabilities(sshCap);
 const [sshJob] = (await ok(jobsPath, undefined, false)).jobs;
 assert.equal(sshJob.monitor_id, savedSsh.id);
 assert.equal(sshJob.type, 'ssh');
 assert.deepEqual(sshJob.options, { host_key_fingerprint: pin });
 const sampleAt = sshAt + 60;
 await ok(path + 'results/' + sshAgent.token, { run_id: sshJob.run_id, lease_token: sshJob.lease_token, observed_at: sampleAt, status: 1, status_code: 0, latency_ms: 3, message: '', addons: {} }, false);
 const sshConfig = path + 'config/' + sshAgent.token;
 await setSshCapabilities([...sshCap, 'direct_monitor_probe_v1']);
 const sshTarget = (await ok(sshConfig, undefined, false)).monitor_targets.find(target => target.monitor_id === savedSsh.id);
 assert.equal(sshTarget.target, 'ssh.internal');
 assert.equal(sshTarget.type, 'ssh');
 assert.deepEqual(sshTarget.options, { host_key_fingerprint: pin });
 await setSshCapabilities(['probe_tcp', 'direct_monitor_probe_v1']);
 assert.ok(!(await ok(sshConfig, undefined, false)).monitor_targets.some(target => target.monitor_id === savedSsh.id));
 console.log('PASS SSH: capability gating and preserved host fingerprint in leased and direct probes');
}finally{await mf.dispose();}
