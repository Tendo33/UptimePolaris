import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { workerBundlePlugins } from '../helpers/bundle-worker.mjs';
import { migrationPlan } from '../../scripts/db/build-schema-bootstrap.mjs';

test('Worker SFTP checks the pinned identity before login and requires REALPATH', {timeout:120000}, async () => {
  const bundle = await build({
    stdin: {
      contents: "import { api } from './backends/worker/src/api'; export default { fetch(request, env, ctx) { return api.fetch(request, env, ctx); } };",
      resolveDir: process.cwd(), loader: 'ts',
    },
    bundle: true, write: false, format: 'esm', platform: 'neutral',
    external: ['cloudflare:sockets'], plugins: workerBundlePlugins({ realSockets: true }),
  });
  const mf = new Miniflare({modules:true,script:bundle.outputFiles[0].text,compatibilityDate:'2025-01-01',compatibilityFlags:['nodejs_compat'],
    bindings:{ADMIN_TOKEN:'sftp-fixture'},d1Databases:{DB:'sftp'},kvNamespaces:['CONFIG']});
  const server = spawn('go',['-C','backends/go','run','../../test/helpers/sftp-server.go'],{stdio:['pipe','pipe','inherit'],windowsHide:true});
  const finished = once(server,'exit');
  const lines = createInterface({input:server.stdout});
  const events = [];
  lines.on('line',line=>events.push(line));
  try {
    const first = await Promise.race([once(lines,'line'),finished.then(()=>{throw Error('SFTP fixture stopped');})]);
    const [target,pin] = first[0].split(' ');
    const db = await mf.getD1Database('DB');
    for (const file of migrationPlan()) if(file.statements.length) await db.batch(file.statements.map(s=>db.prepare(s)));
    const options = {username:'probe',password:'fixture',host_key_fingerprint:pin,check_source:{type:'worker'}};
    async function check(fields) {
      const result = await mf.dispatchFetch('https://fixture.test/api/monitors/check',{method:'POST',headers:{authorization:'Bearer sftp-fixture','content-type':'application/json'},
        body:JSON.stringify({name:'sftp',type:'sftp',target,options_json:{...options,...fields}})});
      const body = await result.json();
      assert.equal(result.status,200,JSON.stringify(body));
      return body;
    }
    const mismatch = await check({host_key_fingerprint:'SHA256:'+'A'.repeat(43)});
    assert.match(mismatch.message,/fingerprint mismatch/,JSON.stringify(mismatch));
    const denied = await check({password:'incorrect'});
    assert.equal(denied.status,0);
    const accepted = await check({});
    assert.equal(accepted.status,1,JSON.stringify(accepted));
    const slow = await check({ maxLatencyMs: 0.01 });
    assert.equal(slow.status, 2, JSON.stringify(slow));
    assert.deepEqual(events.slice(1), ['auth', 'auth', 'realpath', 'auth', 'realpath']);
  } finally {
    server.stdin.end();
    await mf.dispose();
    await finished;
  }
});
