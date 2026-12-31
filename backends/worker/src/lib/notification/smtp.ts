type Config = Record<string, string>;
const domain = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const addresses = (s?: string) => s ? s.split(',').map(a => a.trim()) : [];

export function validMailConfig(c: Config): boolean {
  const port = c.port ?? '465';
  if (!/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535 || port === '25' ||
      !['auto', 'tls', 'starttls'].includes(c.encryption ?? 'auto')) return false;
  if (!c.host || !c.username || !c.password || !c.to || !c.from ||
      c.host.length > 253 || !domain.test(c.host) ||
      Object.values(c).some(v => typeof v !== 'string' || /[\x00-\x1f\x7f]/.test(v))) return false;
  if (!/[a-z]/i.test(c.host.split('.').at(-1)!) || /\.(?:localhost|local|internal|home|arpa|invalid|test|example)$/i.test(c.host)) return false;
  const bytes = (value = '') => new TextEncoder().encode(value).length;
  if (bytes(c.username) > 256 || bytes(c.password) > 1024 || bytes(c.subject) > 512 ||
      bytes(c.to) + bytes(c.cc) > 5500) return false;
  const recipients = [...addresses(c.to), ...addresses(c.cc)];
  return recipients.length <= 20 && [...recipients, c.from].every(a => {
    const [user, host, extra] = a.split('@');
    return !!host && extra === undefined && a.length <= 254 && user.length <= 64 &&
      /^[a-z0-9_+%-]+(?:\.[a-z0-9_+%-]+)*$/i.test(user) && domain.test(host);
  });
}

function base64(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let raw = '';
  for (let i = 0; i < bytes.length; i += 8192) raw += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(raw);
}

export function mailBody(c: Config, title: string, body: string): string {
  const subject = (c.subject || '{{title}}').replaceAll('{{title}}', () => title.slice(0, 720)).replace(/[\r\n]/g, ' ');
  const words = Array.from(subject).slice(0, 180).join('').match(/.{1,10}/gu) ?? [];
  return [
    'Date: ' + new Date().toUTCString().replace('GMT', '+0000'),
    'From: ' + c.from, 'To: ' + addresses(c.to).join(',\r\n '),
    ...(c.cc ? ['Cc: ' + addresses(c.cc).join(',\r\n ')] : []),
    'Subject: ' + words.map(w => '=?UTF-8?B?' + base64(w) + '?=').join('\r\n '),
    'MIME-Version: 1.0', 'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64', '', ...(base64(body).match(/.{1,76}/g) ?? []), '',
  ].join('\r\n');
}

// Limit each reply, including multi-line EHLO. Never return SMTP text to logs.
type Wire = Pick<Socket, 'readable' | 'writable'>;

function session(socket: Wire) {
  const input = socket.readable.getReader();
  const output = socket.writable.getWriter();
  let pending = '';
  const decoder = new TextDecoder();
  async function exchange(command: string | null, code: number) {
    if (command !== null) await output.write(new TextEncoder().encode(command + '\r\n'));
    const lines: string[] = [];
    let size = 0;
    while (true) {
      while (!pending.includes('\r\n')) {
        const {done, value} = await input.read();
        if (done || (size += value.length) > 16384) throw Error('smtp_reply');
        pending += decoder.decode(value);
      }
      const end = pending.indexOf('\r\n');
      const line = pending.slice(0, end);
      pending = pending.slice(end + 2);
      lines.push(line.slice(4));
      if (line.slice(0,3) !== String(code)) throw Error('smtp_rejected');
      if (line[3] === '-' && line.length >= 4) continue;
      if (line.length !== 3 && line[3] !== ' ') throw Error('smtp_reply');
      if (pending) throw Error('smtp_unexpected_reply');
      return lines;
    }
  }
  return { exchange, output, release() { input.releaseLock(); output.releaseLock(); } };
}

// Never send credentials on the initial plaintext stream. STARTTLS replaces both streams.
// 初始明文连接不发送凭据。升级后必须重新获取读写流并再次发送 EHLO。
export async function submit(socket: Wire, c: Config, title: string, body: string, upgrade?: () => Wire) {
  let wire = session(socket);
  try {
    await wire.exchange(null, 220);
    const hello = 'EHLO [127.0.0.1]';
    let caps = await wire.exchange(hello, 250);
    if (upgrade) {
      if (!caps.some(line => /^STARTTLS\s*$/i.test(line))) throw Error('smtp_tls_required');
      await wire.exchange('STARTTLS', 220);
      wire.release();
      wire = session(upgrade());
      caps = await wire.exchange(hello, 250);
    }
    const { exchange } = wire;
    const auth = caps.filter(line => /^AUTH[ =]/i.test(line))
      .flatMap(line => line.slice(5).toUpperCase().split(/\s+/));
    if (auth.includes('PLAIN')) {
      await exchange('AUTH PLAIN ' + base64('\0' + c.username + '\0' + c.password), 235);
    } else if (auth.includes('LOGIN')) {
      await exchange('AUTH LOGIN', 334);
      await exchange(base64(c.username), 334);
      await exchange(base64(c.password), 235);
    } else {
      throw Error('smtp_auth_unsupported');
    }
    await exchange('MAIL FROM:<' + c.from + '>', 250);
    for (const addr of [...addresses(c.to), ...addresses(c.cc)]) await exchange('RCPT TO:<' + addr + '>', 250);
    await exchange('DATA', 354);
    await exchange(mailBody(c,title,body) + '.', 250);
    await wire.output.write(new TextEncoder().encode('QUIT\r\n')).catch(() => {});
  } finally {
    wire.release();
  }
}

export function implicitTLS(c: Config): boolean {
  const mode = c.encryption ?? 'auto';
  const port = c.port ?? '465';
  return mode === 'tls' || (mode === 'auto' && (port === '465' || port === '2465'));
}

export async function deliverSMTP(c: Config, title: string, body: string, timeout: number) {
  if (!validMailConfig(c)) return {ok:false, error:'smtp_invalid'};
  const {connect} = await import('cloudflare:sockets');
  let socket: Socket | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const port = Number(c.port ?? '465');
    const implicit = implicitTLS(c);
    socket = connect({ hostname: c.host, port }, { secureTransport: implicit ? 'on' : 'starttls', allowHalfOpen: false });
    const initial = socket;
    const upgrade = () => {
      socket = initial.startTls();
      void socket.closed.catch(() => {});
      return socket;
    };
    void socket.closed.catch(() => {});
    await Promise.race([submit(socket, c, title, body, implicit ? undefined : upgrade), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(Error('smtp_timeout')), timeout);
    })]);
    return {ok:true};
  } catch {
    return {ok:false, error:'smtp_delivery_failed'};
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    void socket?.close().catch(() => {});
  }
}
