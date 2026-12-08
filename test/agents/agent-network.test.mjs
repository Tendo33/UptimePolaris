// 验证已认证报告中的机器网络身份不受代理来源覆盖。
// Check that proxy metadata does not overwrite network identity in authenticated reports.

import assert from 'node:assert/strict';
import { build } from 'esbuild';

const bundle = await build({
  entryPoints: ['backends/worker/src/lib/agent/http-push.ts'], bundle: true, write: false, format: 'esm', platform: 'node',
  plugins: [{ name: 'fixture-db', setup(builder) {
    builder.onResolve({ filter: /\/db\/factory$/ }, () => ({ path: 'factory', namespace: 'fixture' }));
    builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents:
      'export const getDB = env => env.db; export const withDBScope = (env, fn) => fn(env);' }));
    builder.onResolve({ filter: /^cloudflare:sockets$/ }, () => ({ path: 'sockets', namespace: 'fixture-sockets' }));
    builder.onLoad({ filter: /.*/, namespace: 'fixture-sockets' }, () => ({ contents:
      'export function connect(){throw new Error("Unexpected Worker socket in Node fixture")}' }));
  } }],
});
const { handleAgentHttpPush } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);
const writes = [];
const monitor = { id: 'fixture', type: 'agent', active: 1 };
const env = { db: { type: 'd1', queryOne: async (sql, params) => {
  assert.equal(sql, 'SELECT * FROM agents WHERE token=?');
  assert.deepEqual(params, ['token']);
  return monitor;
},
  commit: async statements => { writes.push(...statements); return statements.map(() => 1); } } };
async function report(network) {
  const raw = new Request('https://fixture/api/public/agent/push/token', { headers: { 'cf-connecting-ip': '203.0.113.1' } });
  raw.cf = { country: 'US', city: 'Proxy City', asOrganization: 'Proxy ISP' };
  const frame = { method: 'basicReport', params: { kernel: 'fixture-kernel', mem_total: 1024, version: '0.1.0', transport: 'ws', report_interval_secs: 60, capabilities: [], name: 'fixture', os: 'Windows', arch: 'x86_64', cpu_model: 'fixture', cpu_cores: 2, ...network } };
  const response = await handleAgentHttpPush({ env, req: { raw, param: () => 'token', query: () => undefined, json: async () => frame },
    json: (value, status = 200) => Response.json(value, { status }) });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).ok, true);
  const params = writes.findLast(({ sql }) => sql.includes('INSERT INTO machine_live')).params;
  assert.equal(params.length, 17);
  assert.equal(params[16], monitor.id);
  return params;
}
const missing = await report({});
assert.deepEqual(missing.slice(6, 10), [null, null, null, null], 'proxy connection metadata cannot fill missing machine identity');
const native = await report({ publicIp: '192.0.2.1', region: 'Shanghai, CN', isp: 'Native ISP' });
assert.deepEqual(native.slice(6, 10), ['192.0.2.1', null, 'Native ISP', 'Shanghai, CN']);
console.log('PASS host network identity stays independent of proxy IP, country and ISP on authenticated reports');
