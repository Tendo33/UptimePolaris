import { DOWN, parseOptions, UP, type Monitor } from '../../types';
import { ExternalBudgetExceeded, type ExternalRequestBudget } from '../http/request-budget';
import type { CheckResult } from './types';

/** A single deadline covers the upgrade and the optional first-message assertion. */
export async function checkWebSocket(m: Monitor, budget?: ExternalRequestBudget): Promise<CheckResult> {
  const start = Date.now();
  const signal = AbortSignal.timeout(m.timeout_ms);
  let socket: WebSocket | null = null;
  let statusCode = 0;
  let message = 'WebSocket upgrade failed';
  try {
    const options = parseOptions<{ headers?: Record<string, string>; send?: string; expect?: string }>(m.options_json);
    const headers = new Headers(options.headers);
    headers.set('Upgrade', 'websocket');
    budget?.reserve();
    const response = await fetch(m.target.replace(/^ws/i, 'http'), { headers, signal, redirect: 'manual' });
    statusCode = response.status;
    socket = response.webSocket;
    if (!socket || statusCode !== 101) {
      await response.body?.cancel();
      return { status: DOWN, statusCode, latencyMs: Date.now() - start, message };
    }
    socket.accept();
    message = 'WebSocket closed before reply';
    if (options.send) socket.send(options.send);
    if (options.expect) {
      const ws = socket;
      const reply = await new Promise<string>((resolve, reject) => {
        const failed = () => reject(new Error());
        ws.addEventListener('message', event => {
          const data = event.data;
          resolve(typeof data === 'string' ? data : new TextDecoder().decode(data));
        }, { once: true });
        ws.addEventListener('error', failed, { once: true });
        ws.addEventListener('close', failed, { once: true });
        signal.addEventListener('abort', failed, { once: true });
        if (signal.aborted) failed();
      });
      if (!reply.includes(options.expect)) return { status: DOWN, statusCode, latencyMs: Date.now() - start, message: 'WebSocket response mismatch' };
    }
    return { status: UP, statusCode, latencyMs: Date.now() - start, message: '' };
  } catch (error) {
    if (error instanceof ExternalBudgetExceeded) throw error;
    return { status: DOWN, statusCode, latencyMs: Date.now() - start, message: signal.aborted ? 'WebSocket timed out' : message };
  } finally {
    if (socket?.readyState === WebSocket.OPEN) socket.close(1000);
  }
}
