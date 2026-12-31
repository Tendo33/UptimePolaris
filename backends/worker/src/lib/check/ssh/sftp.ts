import { bytes, concat, field, Fields, SshError, type TransportReader, u32 } from './wire';

export interface SftpCredentials { username: string; password: string }

// RFC 4253 key expansion for the first exchange. AES-128-GCM needs one hash per key or IV.
async function direction(k: Uint8Array, h: Uint8Array, outgoing: boolean) {
  const derive = (letter: string) => crypto.subtle.digest('SHA-256', concat(field(k), h, bytes(letter), h));
  const iv = new Uint8Array(await derive(outgoing ? 'A' : 'B'), 0, 12);
  const key = await crypto.subtle.importKey('raw', (await derive(outgoing ? 'C' : 'D')).slice(0, 16), 'AES-GCM', false, [outgoing ? 'encrypt' : 'decrypt']);
  const counter = new DataView(iv.buffer);
  return async (header: Uint8Array<ArrayBuffer>, body: Uint8Array<ArrayBuffer>) => {
    const params = { name: 'AES-GCM', iv, additionalData: header };
    const result = outgoing ? await crypto.subtle.encrypt(params, key, body) : await crypto.subtle.decrypt(params, key, body);
    counter.setBigUint64(4, counter.getBigUint64(4) + 1n);
    return new Uint8Array(result);
  };
}

/** The caller has verified the pinned host signature. No shell or file operations. */
export async function checkSftp(input: TransportReader, writer: WritableStreamDefaultWriter<Uint8Array>, k: Uint8Array, h: Uint8Array, auth: SftpCredentials) {
  const encrypt = await direction(k, h, true);
  const decrypt = await direction(k, h, false);
  async function send(type: number, ...args: Uint8Array[]) {
    const payload = concat(Uint8Array.of(type), ...args);
    const pad = 4 + (16 - (payload.length + 5) % 16) % 16;
    const body = concat(Uint8Array.of(pad), payload, crypto.getRandomValues(new Uint8Array(pad)));
    const header = u32(body.length);
    await writer.write(concat(header, await encrypt(header, body)));
  }
  let left = 48;
  async function receive(type: number) {
    while (left-- > 0) {
      const header = await input.read(4);
      const size = new DataView(header.buffer).getUint32(0);
      if (!size || size > 35000 || size % 16) throw new SshError('Invalid SSH record');
      const body = await decrypt(header, await input.read(size + 16));
      const pad = body[0];
      if (pad < 4 || pad + 2 > size) throw new SshError('Invalid SSH padding');
      const code = body[1];
      if (code === type) return new Fields(body.subarray(2, size - pad));
      if (code === 51) throw new SshError('SFTP authentication rejected');
      if (code === 80) {
        const request = new Fields(body.subarray(2, size - pad));
        request.name();
        if (request.take(1)[0]) await send(82);
      } else if (![2, 4, 53, 93].includes(code)) throw new SshError('Unexpected SSH channel reply');
    }
    throw new SshError('Too many SSH channel messages');
  }
  await send(5, field('ssh-userauth'));
  const service = await receive(6);
  if (service.name() !== 'ssh-userauth') throw new SshError('SSH user authentication unavailable');
  service.end();
  await send(50, field(auth.username), field('ssh-connection'), field('password'), Uint8Array.of(0), field(auth.password));
  (await receive(52)).end();
  await send(90, field('session'), u32(0), u32(131072), u32(32768));
  const open = await receive(91);
  if (open.uint32() !== 0) throw new SshError('Unexpected SSH channel');
  const peer = open.take(4);
  open.take(8);
  open.end();
  await send(98, peer, field('subsystem'), Uint8Array.of(1), field('sftp'));
  const accepted = await receive(99);
  if (accepted.uint32() !== 0) throw new SshError('Invalid SFTP subsystem channel');
  accepted.end();
  async function exchange(request: Uint8Array) {
    await send(94, peer, field(field(request)));
    let data = new Uint8Array();
    for (;;) {
      const chunk = await receive(94);
      if (chunk.uint32() !== 0) throw new SshError('Invalid SFTP channel');
      data = concat(data, chunk.string());
      chunk.end();
      if (data.length < 4) continue;
      const n = new DataView(data.buffer).getUint32(0);
      if (n > 65536 || data.length > n + 4) throw new SshError('Invalid SFTP response size');
      if (data.length === n + 4) return new Fields(data.subarray(4));
    }
  }
  const version = await exchange(concat(Uint8Array.of(1), u32(3)));
  if (version.take(1)[0] !== 2 || version.uint32() !== 3) throw new SshError('SFTP v3 unavailable');
  const result = await exchange(concat(Uint8Array.of(16), u32(1), field('.')));
  if (result.take(1)[0] !== 104 || result.uint32() !== 1 || result.uint32() !== 1 || !result.string().length) {
    throw new SshError('SFTP REALPATH failed');
  }
  result.string(); // Long name.
  result.uint32(); // Attribute flags. Do not retain the path or metadata.
}
