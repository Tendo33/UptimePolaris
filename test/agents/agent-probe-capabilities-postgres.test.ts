import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { withDBScope } from '../../backends/worker/src/lib/db/factory';
import type { DBAdapter } from '../../backends/worker/src/lib/db/adapter';
import type { Agent, Env, Monitor } from '../../backends/worker/src/types';
import { scheduleAgentProbeJobs, pollAgentProbeJobs, submitAgentProbeResult, latestAgentProbeObservation } from '../../backends/worker/src/lib/agent/probes';

export async function testPostgresProbeCapabilities(db: DBAdapter, url: string) {
  const fixtures = JSON.parse(readFileSync('test/fixtures/agent-probe-capabilities.json', 'utf8'));
  const agentId = crypto.randomUUID();
  const now = Math.floor(Date.now()/1000);
  await db.execute('INSERT INTO agents(id,name,token,created_at,updated_at) VALUES($1,$2,$3,$4,$4)', [agentId, 'Probes', crypto.randomUUID(), now]);
  await db.execute('INSERT INTO machine_live(agent_id,updated_at,reported_at,report_interval_secs,probe_capabilities) VALUES($1,$2,$2,60,$3)', [agentId,now,JSON.stringify(fixtures.map((f: {type:string})=>`probe_${f.type}`))]);
  try {
    await withDBScope({DATABASE_TYPE:'postgres', DATABASE_URL:url} as Env, async env => {
      const agent = (await db.queryOne<Agent>('SELECT * FROM agents WHERE id=$1',[agentId]))!;
      for (const fixture of fixtures) {
        const id = crypto.randomUUID();
        const options = JSON.stringify({...fixture.options,check_source:{type:'agent',agent_id:agentId}});
        await db.execute('INSERT INTO monitors(id,name,type,target,options_json,interval_sec,timeout_ms,warn_days,agent_id,created_at,updated_at) VALUES($1,$2,$2,$3,$4,60,10000,30,$5,$6,$6)',[id,fixture.type,fixture.target,options,agentId,now]);
        try {
          const monitor = (await db.queryOne<Monitor>('SELECT * FROM monitors WHERE id=$1',[id]))!;
          await scheduleAgentProbeJobs(env,[monitor],now);
          const [job] = await pollAgentProbeJobs(env,agent,now);
          assert.ok(job,fixture.type); assert.deepEqual(job.options,fixture.options);
          if (fixture.type==='tls') assert.equal(job.warn_days,30);
          const input = {run_id:job.run_id,lease_token:job.lease_token,observed_at:now,status:1,status_code:200,latency_ms:25,message:'ok',addons:{},...fixture.result};
          assert.equal(await submitAgentProbeResult(env,agent,input,now),'accepted');
          assert.equal(await submitAgentProbeResult(env,agent,input,now),'duplicate');
          const read = await latestAgentProbeObservation(env,monitor,0,now);
          assert.ok(read);
          for (const [key,value] of Object.entries(fixture.result)) assert.deepEqual(read[key==='days_left'?'daysLeft':key as keyof typeof read],value);
        } finally {
          await db.execute('DELETE FROM agent_probe_jobs WHERE monitor_id=$1',[id]);
          await db.execute('DELETE FROM monitors WHERE id=$1',[id]);
        }
      }
    });
  } finally { await db.execute('DELETE FROM agents WHERE id=$1',[agentId]); }
  console.log(`PASS PostgreSQL ${fixtures.length} Agent probe types, options, results and readback`);
}
