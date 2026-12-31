import { ProtocolError, type Channel } from './channel';

function expect(ok: boolean, name: string): asserts ok {
  if (!ok) throw new ProtocolError('Invalid ' + name + ' reply');
}

async function ftpReply(c: Channel, code: string) {
  for (let i = 0; i < 100; i++) {
    const line = await c.line();
    if (line.startsWith(code + ' ')) return;
    expect(i > 0 || line.startsWith(code + '-'), 'FTP');
  }
  throw new ProtocolError('Too many FTP lines');
}

async function httpProxy(c: Channel, target: string) {
  await c.write('OPTIONS * HTTP/1.1\r\nHost: ' + target + '\r\nMax-Forwards: 0\r\nConnection: close\r\n\r\n');
  const code = /^HTTP\/1\.[01] (2\d\d|407)(?: |$)/.exec(await c.line())?.[1];
  expect(!!code, 'HTTP proxy');
  const required = code === '407' ? 'proxy-authenticate' : 'via';
  let found = false;
  for (;;) {
    const line = await c.line();
    if (!line) break;
    const colon = line.indexOf(':');
    expect(colon > 0, 'HTTP proxy');
    if (line.slice(0, colon).toLowerCase() === required && line.slice(colon + 1).trim()) found = true;
  }
  expect(found, 'HTTP proxy');
}

function view(data: Uint8Array) { return new DataView(data.buffer, data.byteOffset, data.byteLength); }

async function amqp(c: Channel) {
  await c.write(Uint8Array.of(65, 77, 81, 80, 0, 0, 9, 1));
  const header = view(await c.read(7));
  const n = header.getUint32(3);
  expect(header.getUint8(0) === 1 && header.getUint16(1) === 0 && n >= 18, 'AMQP');
  const frame = view(await c.read(n + 1));
  expect(frame.getUint32(0) === 0x000a000a && frame.getUint16(4) === 9 && frame.getUint8(n) === 0xce, 'AMQP');
  let pos = 6;
  for (let i = 0; i < 3; i++) {
    expect(pos + 4 <= n, 'AMQP');
    const length = frame.getUint32(pos);
    expect(i === 0 || length > 0, 'AMQP');
    pos += 4 + length;
  }
  expect(pos === n, 'AMQP');
}

async function ldap(c: Channel) {
  await c.write(Uint8Array.of(48, 12, 2, 1, 1, 96, 7, 2, 1, 3, 4, 0, 128, 0));
  const [tag, length] = await c.read(2);
  expect(tag === 48 && length !== 128 && length <= 130, 'LDAP');
  const size = length < 128 ? length : (await c.read(length - 128)).reduce((n, b) => n * 256 + b, 0);
  expect(size <= 8192, 'LDAP');
  let data = await c.read(size);
  function field(tag: number) {
    expect(data[0] === tag && data.length >= 2, 'LDAP');
    let n = data[1], offset = 2;
    if (n >= 128) {
      expect(n > 128 && n <= 130, 'LDAP');
      offset += n - 128;
      n = data.subarray(2, offset).reduce((a, b) => a * 256 + b, 0);
    }
    expect(offset + n <= data.length, 'LDAP');
    const result = data.subarray(offset, offset + n);
    data = data.subarray(offset + n);
    return result;
  }
  const id = field(2);
  expect(id.length === 1 && id[0] === 1, 'LDAP');
  data = field(0x61);
  const code = field(10);
  expect(code.length === 1 && code[0] === 0, 'LDAP bind');
  field(4); field(4);
}

// Only accept a top-level numeric ok in the correlated OP_MSG hello reply.
function helloOK(doc: Uint8Array) {
  const d = view(doc), end = doc.length - 1;
  expect(d.getUint32(0, true) === doc.length && doc[end] === 0, 'MongoDB');
  let pos = 4, found = false;
  while (pos < end) {
    const type = doc[pos++], nul = doc.indexOf(0, pos);
    expect(nul >= pos && nul < end, 'MongoDB');
    const ok = nul === pos + 2 && doc[pos] === 111 && doc[pos + 1] === 107;
    pos = nul + 1;
    if (ok) {
      expect(!found && ((type === 1 && d.getFloat64(pos, true) === 1) || (type === 16 && d.getInt32(pos, true) === 1)), 'MongoDB hello');
      found = true;
    }
    switch (type) {
      case 1: case 9: case 17: case 18: pos += 8; break;
      case 2: case 5: {
        const n = d.getUint32(pos, true);
        pos += 4 + n + (type === 5 ? 1 : 0);
        if (type === 2) expect(n > 0 && doc[pos - 1] === 0, 'MongoDB');
        break;
      }
      case 3: case 4: {
        const n = d.getUint32(pos, true);
        expect(n >= 5 && doc[pos + n - 1] === 0, 'MongoDB');
        pos += n; break;
      }
      case 7: pos += 12; break;
      case 8: pos++; break;
      case 10: break;
      case 16: pos += 4; break;
      default: throw new ProtocolError('Unexpected MongoDB field');
    }
  }
  expect(found && pos === end, 'MongoDB');
}

async function mongo(c: Channel) {
  const doc = new TextEncoder().encode('\x1f\0\0\0\x10hello\0\x01\0\0\0\x02$db\0\x06\0\0\0admin\0\0');
  const request = new Uint8Array(21 + doc.length);
  const id = crypto.getRandomValues(new Uint32Array(1))[0];
  view(request).setUint32(0, request.length, true);
  view(request).setUint32(4, id, true);
  view(request).setUint32(12, 2013, true);
  request.set(doc, 21);
  await c.write(request);
  const header = view(await c.read(21));
  const length = header.getUint32(0, true);
  expect(length >= 26 && header.getUint32(8, true) === id && header.getUint32(12, true) === 2013 &&
    header.getUint32(16, true) === 0 && header.getUint8(20) === 0, 'MongoDB');
  helloOK(await c.read(length - 21));
}

export async function checkStream(c: Channel, type: string, target: string) {
  switch (type) {
    case 'ftp': case 'ftps':
      await ftpReply(c, '220');
      await c.write('QUIT\r\n');
      return ftpReply(c, '221');
    case 'pop3':
      expect(/^\+OK(?: |$)/.test(await c.line()), 'POP3');
      await c.write('QUIT\r\n');
      expect(/^\+OK(?: |$)/.test(await c.line()), 'POP3');
      return;
    case 'memcached':
      await c.write('version\r\n');
      expect(/^VERSION \S+$/.test(await c.line()), 'Memcached');
      return;
    case 'socks5': {
      await c.write(Uint8Array.of(5, 2, 0, 2));
      const [version, method] = await c.read(2);
      expect(version === 5 && (method === 0 || method === 2), 'SOCKS5');
      return;
    }
    case 'http_proxy': return httpProxy(c, target);
    case 'amqp': return amqp(c);
    case 'ldap': return ldap(c);
    case 'mongodb': return mongo(c);
    default: throw new ProtocolError('monitor_type_unsupported');
  }
}
