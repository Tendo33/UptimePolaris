// 验证 HTTP 与 WebSocket 暂缓未来报告而继续接收有效报告。
// Check that HTTP and WebSocket defer future reports while accepting current ones.

import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { applyD1Migrations } from '../helpers/apply-d1-migrations.mjs';

const built = await build({
  stdin: { contents: "import { api } from './backends/worker/src/api'; let clock = null; const realNow = Date.now; Date.now = () => clock ?? realNow(); export default { fetch: (req, env, ctx) => { const url = new URL(req.url); if (url.pathname === '/__clock') { clock = Number(url.searchParams.get('now')) * 1000; return Response.json({ ok: true }); } return api.fetch(req, env, ctx); } };", resolveDir: process.cwd(), loader: 'ts' },
  bundle: true, format: 'esm', write: false, target: 'es2022', logLevel: 'error',
  plugins: [{ name: 'stubs', setup(b) {
    b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: 'cloudflare:workers', external: true })); b.onResolve({ filter: /^(postgres|cloudflare:sockets)$/ }, args => ({ path: args.path, namespace: 'stub' }));
    b.onLoad({ filter: /.*/, namespace: 'stub' }, args => ({ contents: args.path === 'postgres' ? "export default function postgres() { throw Error('stub'); }" : "export const connect = () => { throw Error('stub'); };" }));
  } }],
});
const mf = new Miniflare({ modules: true, script: built.outputFiles[0].text, compatibilityDate: '2025-01-01', bindings: { ADMIN_TOKEN: 'test-admin-token', CF_ACCOUNT_ID: 'test', CF_API_TOKEN: 'test' }, d1Databases: { DB: 'agent-transport-fixture' } });
try {
  const db = await mf.getD1Database('DB');
  await applyD1Migrations(db);
  const now = Math.floor(Date.now() / 1000);
  await mf.dispatchFetch(`http://localhost/__clock?now=${now}`);
  const createAgent = async name => {
    const create = await mf.dispatchFetch('http://localhost/api/admin/agents', { method: 'POST', headers: { authorization: 'Bearer test-admin-token', 'content-type': 'application/json' }, body: JSON.stringify({ name }) });
    assert.equal(create.status, 201);
    return create.json();
  };
  const httpAgent = await createAgent('http-fixture');
  const wsAgent = await createAgent('ws-fixture');
  const snapshot = agent => db.prepare('SELECT reported_at,cpu_usage FROM machine_live WHERE agent_id=?').bind(agent.id).first();
  const push = async (token, frames) => {
    const response = await mf.dispatchFetch(`http://localhost/api/public/agent/push/${token}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(frames) });
    assert.equal(response.status, 200);
    return response.json();
  };
  const frame = (id, observed_at) => ({ jsonrpc: '2.0', id, method: 'report', params: { summaries: [], interfaces: null, mounts: null, message: '',
    observed_at, cpu: { usage: 5 }, ram: { total: 100, used: 10 }, swap: { total: 0, used: 0 },
    load: { load1: 0, load5: 0, load15: 0 }, disk: { total: 100, used: 10 },
    network: { up: 0, down: 0, totalUp: 0, totalDown: 0 }, connections: { tcp: 0, udp: 0 }, uptime: 1, process: 1,
  } });
  const future = frame(1, now + 365 * 86_400);
  const current = frame(2, now);
  const expired = frame(3, now - 90_000);
  const body = await push(httpAgent.token, [future, current, expired]);
  assert.deepEqual(body.acks, [{ id: 1, ack: true, ignored: false, deferred: true }, { id: 2, ack: true, ignored: false }, { id: 3, ack: true, ignored: true }]);
  assert.deepEqual([body.accepted, body.ignored, body.deferred], [1, 1, 1]);
  assert.deepEqual(await snapshot(httpAgent), { reported_at: now, cpu_usage: 5 });
  assert.equal(await snapshot(wsAgent), null);
  const upgrade = await mf.dispatchFetch(`http://localhost/api/public/agent/${wsAgent.token}`, { headers: { Upgrade: 'websocket' } });
  assert.equal(upgrade.status, 101);
  const ws = upgrade.webSocket;
  ws.accept();
  const acks = [];
  ws.addEventListener('message', event => acks.push(JSON.parse(String(event.data))));
  const send = async frames => {
    const start = acks.length;
    for (const item of frames) ws.send(JSON.stringify(item));
    for (let i = 0; i < 50 && acks.length < start + frames.length; i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(acks.length, start + frames.length);
    return acks.slice(start).map(({ id, result }) => ({ id, ...result }));
  };
  assert.deepEqual(await send([future, current, expired]), body.acks);
  assert.deepEqual(await snapshot(wsAgent), { reported_at: now, cpu_usage: 5 });
  assert.deepEqual(await send([current]), [{ id: 2, ack: true, ignored: true }]);
  const replay = await push(wsAgent.token, current);
  assert.deepEqual(replay.acks, [{ id: 2, ack: true, ignored: true }]);
  assert.deepEqual([replay.accepted, replay.ignored, replay.deferred], [0, 1, 0]);
  assert.deepEqual(await snapshot(wsAgent), { reported_at: now, cpu_usage: 5 });
  await mf.dispatchFetch(`http://localhost/__clock?now=${future.params.observed_at}`);
  assert.deepEqual((await push(httpAgent.token, future)).acks, [{ id: 1, ack: true, ignored: false }]);
  assert.deepEqual(await send([future]), [{ id: 1, ack: true, ignored: false }]);
  for (const agent of [httpAgent, wsAgent]) {
    assert.deepEqual(await snapshot(agent), { reported_at: future.params.observed_at, cpu_usage: 5 });
  }
  assert.deepEqual((await push(httpAgent.token, future)).acks, [{ id: 1, ack: true, ignored: true }]);
  assert.deepEqual(await send([future]), [{ id: 1, ack: true, ignored: true }]);
  ws.close();
  console.log('PASS HTTP and WebSocket defer future frames, accept current and retried reports, and ignore duplicates');
} finally {
  await mf.dispose();
}
