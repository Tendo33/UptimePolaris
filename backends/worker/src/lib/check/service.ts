import { connect } from 'cloudflare:sockets';
import type { MiddlewareOptions } from '../../../../../shared/middleware';
import { DOWN, parseOptions, UP, WARN, type Monitor } from '../../types';
import { ExternalBudgetExceeded, type ExternalRequestBudget } from '../http/request-budget';
import { parseHostPort } from './tcp';
import type { CheckResult } from './types';
import { Channel, ProtocolError } from './channel';
import { checkStream } from './stream';

const encoder = new TextEncoder();

async function redis(channel: Channel, opts: MiddlewareOptions) {
  const command = async (parts: string[], expected: string) => {
    const args = parts.map(s => '$' + encoder.encode(s).length + '\r\n' + s + '\r\n');
    await channel.write('*' + args.length + '\r\n' + args.join(''));
    if (await channel.line() !== expected) throw new ProtocolError('Redis ' + parts[0] + ' rejected');
  };
  if (opts.password) await command(['AUTH', ...(opts.username ? [opts.username] : []), opts.password], '+OK');
  await command(['PING'], '+PONG');
}

async function mqtt(channel: Channel, opts: MiddlewareOptions) {
  const flags = 2 | (opts.username ? 128 : 0) | (opts.password ? 64 : 0);
  const body = [0, 4, 77, 81, 84, 84, 4, flags, 0, 10];
  for (const value of [opts.clientId || 'polaris' + crypto.randomUUID().slice(0, 8), opts.username, opts.password]) {
    if (!value) continue;
    const bytes = encoder.encode(value);
    body.push(bytes.length >> 8, bytes.length & 255, ...bytes);
  }
  const packet = [16];
  for (let n = body.length; n; n >>>= 7) packet.push((n & 127) | (n > 127 ? 128 : 0));
  await channel.write(new Uint8Array([...packet, ...body]));
  await channel.connack();
  await channel.write(new Uint8Array([224, 0]));
}

async function smtp(channel: Channel, opts: MiddlewareOptions) {
  async function reply(code: string) {
    const lines = [];
    for (let i = 0; i < 100; i++) {
      const line = await channel.line();
      if (line.slice(0, 3) !== code || (line.length > 3 && ![' ', '-'].includes(line[3]))) throw new ProtocolError('Unexpected SMTP reply');
      lines.push(line.slice(4).trim().toUpperCase());
      if (line[3] !== '-') return lines;
    }
    throw new ProtocolError('Too many SMTP lines');
  }
  const hello = async () => { await channel.write('EHLO polaris.invalid\r\n'); return reply('250'); };
  await reply('220');
  const capabilities = await hello();
  if (opts.starttls) {
    if (!capabilities.includes('STARTTLS')) throw new ProtocolError('SMTP STARTTLS unavailable');
    await channel.write('STARTTLS\r\n');
    await reply('220');
    await channel.upgrade(opts.serverName);
    await hello();
  }
  await channel.write('QUIT\r\n');
}

async function imap(channel: Channel, opts: MiddlewareOptions) {
  if (!/^\* OK(?: |$)/i.test(await channel.line())) throw new ProtocolError('Invalid IMAP greeting');
  async function command(tag: string, name: string) {
    await channel.write(tag + ' ' + name + '\r\n');
    for (let i = 0; i < 100; i++) {
      const [prefix, code] = (await channel.line()).split(' ');
      if (prefix === tag && code?.toUpperCase() === 'OK') return;
      if (prefix !== '*' || !code || code.toUpperCase() === 'BYE') break;
    }
    throw new ProtocolError('IMAP ' + name + ' rejected');
  }
  if (opts.starttls) { await command('A000', 'STARTTLS'); await channel.upgrade(opts.serverName); }
  await command('A001', 'NOOP');
  await channel.write('A002 LOGOUT\r\n');
}

export async function checkService(m: Monitor, budget?: ExternalRequestBudget): Promise<CheckResult> {
  const start = Date.now();
  let channel: Channel | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const opts = parseOptions<MiddlewareOptions>(m.options_json);
    const { host, port } = parseHostPort(m.target);
    budget?.reserve();
    const tls = opts.tls || m.type === 'ftps';
    const connection = new Channel(connect({ hostname: host, port }, { secureTransport: tls || opts.starttls ? 'starttls' : 'off', allowHalfOpen: false }));
    channel = connection;
    const run = async () => {
      await connection.open();
      if (tls) await connection.upgrade(opts.serverName);
      switch (m.type) {
        case 'smtp': return smtp(connection, opts);
        case 'imap': return imap(connection, opts);
        case 'redis': return redis(connection, opts);
        case 'mqtt': return mqtt(connection, opts);
        default: return checkStream(connection, m.type, m.target);
      }
    };
    await Promise.race([run(), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ProtocolError('Service check timed out')), m.timeout_ms);
    })]);
    const latencyMs = Date.now() - start;
    const slow = opts.maxLatencyMs !== undefined && latencyMs > opts.maxLatencyMs;
    return { status: slow ? WARN : UP, latencyMs, statusCode: 0, message: slow ? 'Response exceeded latency threshold' : '' };
  } catch (e) {
    if (e instanceof ExternalBudgetExceeded) throw e;
    return { status: DOWN, latencyMs: Date.now() - start, statusCode: 0, message: e instanceof ProtocolError ? e.message : 'Service connection failed' };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    channel?.close();
  }
}
