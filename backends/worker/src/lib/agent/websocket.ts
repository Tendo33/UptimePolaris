/** Authenticated agent socket; request ACKs follow their database writes. / 已认证的 Agent 套接字；请求 ACK 在数据库写入后发送。 */

import type { Context } from 'hono';
import type { Agent, Env } from '../../types';
import { withDBScope, withIndependentDBScope } from '../db/factory';
import { databaseIdentity } from '../db/setup-control';
import { findAgentByToken } from './registry';
import type { AgentRpcFrame } from './protocol';
import { dispatchRpc } from './report';
import { MAX_INGEST_BYTES } from '../http/binary';
import { LatencyRequestError } from './direct-latency';
import { MonitorProbeRequestError } from './direct-monitor-probes';

/** Agent WebSocket route; resolves a per-Agent credential before upgrading. / Agent WebSocket 路由；升级前验证各 Agent 的凭据。 */
export async function handleAgentWebSocket(
  c: Context<{ Bindings: Env }>,
): Promise<Response> {
  const upgrade = c.req.header('Upgrade');
  if (upgrade !== 'websocket') {
    return c.json(
      { error: 'expected websocket upgrade', code: 'upgrade_required' },
      426,
    );
  }

  const token = c.req.param('token') ?? '';

  const monitor = await withDBScope(c.env, (env) => findAgentByToken(env, token));
  if (!monitor) {
    return c.json({ error: 'invalid token' }, 401);
  }

  /** Accept the server end and return the client end in the upgrade response. / 接受服务端套接字，并在升级响应中返回客户端套接字。 */
  const pair = new WebSocketPair();
  const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
  server.accept();

  /** Attach listeners before returning the upgrade response; frames are processed in order. / 返回升级响应前注册监听器；按顺序处理帧。 */
  handleAgentConnection(c.env, server, monitor, c.executionCtx);

  return new Response(null, { status: 101, webSocket: client });
}

export function handleAgentConnection(
  env: Env,
  ws: WebSocket,
  monitor: Agent,
  executionCtx: Pick<ExecutionContext, 'waitUntil'>,
): void {
  let tail = Promise.resolve();
  let queued = 0;
  let queuedBytes = 0;
  let closed = false;
  // 串行持久化帧，保证同一连接的 ACK 与上报顺序一致。
  // Persist frames serially so ACKs follow report order on the same connection.
  ws.addEventListener('message', (event: MessageEvent) => {
    if (closed) return;
    const data: unknown = event.data;
    let bytes = 0;
    if (typeof data === 'string') {
      bytes = data.length;
      if (bytes <= MAX_INGEST_BYTES) bytes = new TextEncoder().encode(data).byteLength;
    } else if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) bytes = data.byteLength;
    else if (data instanceof Blob) bytes = data.size;
    if (bytes > MAX_INGEST_BYTES || queuedBytes + bytes > MAX_INGEST_BYTES) {
      closed = true;
      ws.close(1009, 'frame byte limit exceeded');
      return;
    }
    if (typeof data !== 'string') {
      closed = true;
      ws.close(1003, 'text frames required');
      return;
    }
    if (queued >= 32) {
      closed = true;
      ws.close(1013, 'frame queue full');
      return;
    }
    queued++;
    queuedBytes += bytes;
    const work = tail.then(async () => {
      if (closed) return;
      return dispatchFrameSafely(env, ws, monitor, event.data);
    });
    const tracked = work.catch(() => { closed = true; });
    executionCtx.waitUntil(tracked);
    tail = tracked.finally(() => { queued--; queuedBytes -= bytes; });
  });

  ws.addEventListener('close', (event: CloseEvent) => {
    closed = true;
    if (ws.readyState !== WebSocket.CLOSED) {
      const code = event.code === 1005 || event.code === 1006 ? 1000 : event.code;
      ws.close(code, event.reason.slice(0, 123));
    }
    console.log(JSON.stringify({ event: 'agent_disconnected', monitor: monitor.id }));
  });

  ws.addEventListener('error', (ev) => {
    console.error(
      JSON.stringify({ event: 'agent_socket_error', monitor: monitor.id, err: String(ev) }),
    );
  });
}

// ACK 必须晚于独立数据库作用域中的持久化；失败时关闭连接并让队列记录失败。
// ACK only after persistence in an independent DB scope; close and reject on failure.
async function dispatchFrameSafely(env: Env, ws: WebSocket, monitor: Agent, data: unknown): Promise<void> {
  let msg: AgentRpcFrame | undefined;
  try {
    msg = JSON.parse(String(data)) as AgentRpcFrame;
    const frame = msg;
    const result = await withIndependentDBScope(env, async (scopedEnv) => {
      if (databaseIdentity(scopedEnv) !== databaseIdentity(env)) throw new Error('database_changed');
      return dispatchRpc(scopedEnv, monitor, frame);
    });
    if (!result.ack) {
      ws.close(1008, 'frame rejected');
      return;
    }
    if (msg.id !== null && msg.id !== undefined) {
      ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
    }
  } catch (err) {
    if (err instanceof LatencyRequestError || err instanceof MonitorProbeRequestError) {
      if (msg?.id !== null && msg?.id !== undefined) ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: err.rpc() }));
      else ws.close(1008, 'frame rejected');
      return;
    }
    console.error(
      JSON.stringify({ event: 'agent_dispatch_error', monitor: monitor.id, err: String(err) }),
    );
    ws.close(1011, 'persistence failed');
    throw err;
  }
}
