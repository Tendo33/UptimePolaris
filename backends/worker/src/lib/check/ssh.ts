import { connect } from 'cloudflare:sockets';
import { isSshFingerprint, sshTarget, type SshOptions } from '../../../../../shared/ssh';
import { DOWN, UP, WARN, type Monitor } from '../../types';
import { ExternalBudgetExceeded, type ExternalRequestBudget } from '../http/request-budget';
import { sshHandshake } from './ssh/handshake';
import { SshError } from './ssh/wire';
import type { CheckResult } from './types';

export async function checkSsh(monitor: Monitor, budget?: ExternalRequestBudget): Promise<CheckResult> {
  const start = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let socket: ReturnType<typeof connect> | undefined;
  try {
    const target = sshTarget(monitor.target);
    let options: SshOptions & { maxLatencyMs?: number; username?: string; password?: string };
    try {
      options = JSON.parse(monitor.options_json);
    } catch {
      throw new SshError('Invalid SSH configuration');
    }
    if (!target || !options || typeof options !== 'object' || Array.isArray(options) ||
        (options.host_key_fingerprint !== undefined && !isSshFingerprint(options.host_key_fingerprint))) {
      throw new SshError('Invalid SSH configuration');
    }

    const credentials = monitor.type === 'sftp' && options.host_key_fingerprint && options.username && options.password
      ? { username: options.username, password: options.password } : undefined;
    if (monitor.type === 'sftp' && !credentials) throw new SshError('Incomplete SFTP configuration');
    budget?.reserve();
    const connection = connect({ hostname: target.host, port: target.port });
    socket = connection;
    void connection.closed.catch(() => {});
    const handshake = connection.opened.then(() => sshHandshake(connection, options.host_key_fingerprint, credentials));
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new SshError('SSH handshake timed out')), monitor.timeout_ms);
    });
    await Promise.race([handshake, deadline]);
    const latencyMs = Date.now() - start;
    const slow = credentials && options.maxLatencyMs !== undefined && latencyMs > options.maxLatencyMs;
    return { status: slow ? WARN : UP, statusCode: 0, latencyMs, message: slow ? 'Response exceeded latency threshold' : '' };
  } catch (error) {
    if (error instanceof ExternalBudgetExceeded) throw error;
    return {
      status: DOWN, statusCode: 0, latencyMs: Date.now() - start,
      message: error instanceof SshError ? error.message : 'SSH connection or key exchange failed',
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (socket) void socket.close().catch(() => {});
  }
}
