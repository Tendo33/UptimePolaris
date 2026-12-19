import assert from 'node:assert/strict';
import { Miniflare } from 'miniflare';
import { Hono } from 'hono';
import { bootstrapSchema } from '../../backends/worker/src/lib/db/bootstrap';
import { getDB, withDBScope } from '../../backends/worker/src/lib/db/factory';
import { authRoutes } from '../../backends/worker/src/lib/auth/routes';
import { agentTransportRoutes } from '../../backends/worker/src/lib/agent/transport-routes';
import { handleAgentConnection } from '../../backends/worker/src/lib/agent/websocket';
import { MAX_INGEST_BYTES, readBoundedBody, BodyTooLarge } from '../../backends/worker/src/lib/http/binary';
import { boundedRequestBody } from '../../backends/worker/src/lib/http/body-limit';
import { MAX_NOTIFY_RESPONSE_BYTES, sendToChannel } from '../../backends/worker/src/lib/notification/send';
import type { NotificationChannel } from '../../backends/worker/src/lib/notification/channels';
import type { Agent, Env } from '../../backends/worker/src/types';
import { testPhase1Database } from './phase1-database';

const mf = new Miniflare({ modules: true, script: 'export default {fetch(){return new Response("ok")}}', compatibilityDate: '2025-01-01', d1Databases: ['DB'], kvNamespaces: ['CONFIG'] });
try {
  const env = { DB: await mf.getD1Database('DB'), CONFIG: await mf.getKVNamespace('CONFIG'), ADMIN_TOKEN: 'phase1-fixture', UPTIME: { writeDataPoint() {} } } as unknown as Env;
  await bootstrapSchema(env);
  await withDBScope(env, scoped => testPhase1Database(getDB(scoped), scoped));
} finally { await mf.dispose(); }

function source(chunk: Uint8Array, count = Infinity) {
  let pulls = 0, cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) { if (pulls++ < count) controller.enqueue(chunk); else controller.close(); },
    cancel() { cancelled = true; },
  });
  return { body, pulls: () => pulls, cancelled: () => cancelled };
}

for (const [app, path] of [
  [authRoutes, '/api/auth/login'], [agentTransportRoutes, '/api/public/agent/push/token'],
  [agentTransportRoutes, '/api/public/agent/results/token'], [agentTransportRoutes, '/api/public/agent/commands/token/result'],
] as const) {
  for (const headers of [{}, { 'content-length': '1' }, { 'content-length': String(MAX_INGEST_BYTES + 1) }]) {
    const stream = source(new Uint8Array(65536));
    const request = new Request(`https://fixture.test${path}`, { method: 'POST', headers, body: stream.body, duplex: 'half' } as RequestInit);
    const response = await app.fetch(request, {} as Env);
    assert.equal(response.status, 413, path);
    assert.equal(stream.cancelled(), true);
    assert.ok(stream.pulls() <= MAX_INGEST_BYTES / 65536 + 2);
  }
}
const echo = new Hono().use('*', boundedRequestBody).post('/', async c => c.json(await c.req.json()));
const exact = JSON.stringify('x'.repeat(MAX_INGEST_BYTES - 2));
assert.equal((await echo.request('https://fixture.test/', { method: 'POST', body: exact })).status, 200);
const limited = source(new TextEncoder().encode('中文'.repeat(1024)), 400);
await assert.rejects(readBoundedBody(limited.body, 1024), BodyTooLarge);
assert.equal(limited.cancelled(), true);
console.log('PASS HTTP: exact 2 MiB, chunked and false Content-Length byte limits, cancellation');

class Socket {
  listeners = new Map<string, (event: any) => void>();
  code?: number;
  addEventListener(name: string, listener: (event: any) => void) { this.listeners.set(name, listener); }
  close(code: number) { this.code = code; }
  send() { throw new Error('oversize frames must never be dispatched or ACKed'); }
  message(data: unknown) { this.listeners.get('message')!({ data }); }
}
for (const frames of [ ['x'.repeat(MAX_INGEST_BYTES + 1)], ['中'.repeat(MAX_INGEST_BYTES / 3 + 1)], ['a'.repeat(1048577), 'b'.repeat(1048576)], [new ArrayBuffer(MAX_INGEST_BYTES + 1)] ]) {
  const socket = new Socket(), pending: Promise<unknown>[] = [];
  handleAgentConnection({} as Env, socket as unknown as WebSocket, { id: 'fixture' } as Agent, { waitUntil(work) { pending.push(work); } });
  for (const frame of frames) socket.message(frame);
  assert.equal(socket.code, 1009);
  await Promise.all(pending);
}
console.log('PASS WS: single-frame UTF-8 bytes and queued total close with 1009');

const originalFetch = globalThis.fetch;
const event = { monitorName: 'test', monitorTarget: 'https://fixture.test', monitorType: 'http' as const, status: 0 as const, message: 'test', at: 1 };
try {
  for (const type of ['telegram', 'feishu', 'serverchan', 'qqbot', 'slack', 'webhook', 'apprise', 'discord']) {
    const config = {
      bot_token: 'fixture',
      chat_id: 'one',
      webhook_url: 'https://notify.test',
      url: 'https://notify.test',
      urls: 'mailto:fixture@test.test',
      sendkey: ['sctp', '12', 'tfixture'].join(''),
      app_id: '102030405',
      client_secret: 'qq-fixture-secret',
      target_type: 'group',
      target_id: 'GROUP_OPENID_1',
    };
    const channel = { type, config } as NotificationChannel;
    const successWithoutBody = ['slack', 'webhook', 'apprise', 'discord'].includes(type);
    const stream = source(new Uint8Array(8192).fill(120));
    globalThis.fetch = async (url) => {
      if (type === 'qqbot' && String(url).includes('getAppAccessToken')) {
        return Response.json({ access_token: 'qq-phase1-token', expires_in: '7200' });
      }
      return new Response(stream.body, { status: successWithoutBody ? 200 : 500 });
    };
    const response = await sendToChannel(channel, event);
    assert.equal(response.ok, successWithoutBody);
    assert.equal(stream.cancelled(), true, type);
    assert.ok(stream.pulls() <= (type === 'qqbot' ? MAX_NOTIFY_RESPONSE_BYTES / 8192 + 2 : 1), 'status-only responses must not be drained');
    const oversized = source(new Uint8Array(8192).fill(120));
    globalThis.fetch = async (url) => {
      if (type === 'qqbot' && String(url).includes('getAppAccessToken')) {
        return Response.json({ access_token: 'qq-phase1-token', expires_in: '7200' });
      }
      return new Response(oversized.body, { status: successWithoutBody ? 400 : 200 });
    };
    const failure = await sendToChannel(channel, event);
    assert.equal(failure.ok, false);
    assert.match(failure.error!, /exceeds/);
    assert.equal(oversized.cancelled(), true, type);
    assert.ok(oversized.pulls() <= MAX_NOTIFY_RESPONSE_BYTES / 8192 + 2);
  }
} finally { globalThis.fetch = originalFetch; }
console.log('PASS notify: all eight providers bound error/JSON bodies and release status-only bodies');
