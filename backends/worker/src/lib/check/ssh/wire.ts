// RFC 4251/4253 transport framing before NEWKEYS.
export class SshError extends Error {}
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const MAX_ID_LINE = 255;
const MAX_ID_BYTES = 8192;
const MAX_PACKET_BYTES = 35000;
const MAX_PACKETS = 12;

export const bytes = (text: string) => encoder.encode(text);

export function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function u32(value: number) {
  const data = new Uint8Array(4);
  new DataView(data.buffer).setUint32(0, value);
  return data;
}

export function field(value: Uint8Array | string) {
  const data = typeof value === 'string' ? bytes(value) : value;
  return concat(u32(data.length), data);
}

export function packet(body: Uint8Array) {
  const paddingLength = 4 + (8 - (9 + body.length) % 8) % 8;
  const padding = crypto.getRandomValues(new Uint8Array(paddingLength));
  return concat(u32(1 + body.length + padding.length), Uint8Array.of(padding.length), body, padding);
}

export class Fields {
  private offset = 0;

  constructor(private readonly body: Uint8Array) {}

  take(size: number) {
    if (size > this.body.length - this.offset) throw new SshError('Malformed SSH message');
    const start = this.offset;
    this.offset += size;
    return this.body.subarray(start, this.offset);
  }

  uint32() {
    const value = this.take(4);
    return new DataView(value.buffer, value.byteOffset, 4).getUint32(0);
  }

  string() {
    return this.take(this.uint32());
  }

  name() {
    const name = this.string();
    if (!name.length || name.some(byte => byte < 33 || byte > 126)) throw new SshError('Malformed SSH name');
    return decoder.decode(name);
  }

  end() {
    if (this.offset !== this.body.length) throw new SshError('Trailing SSH message data');
  }
}

/** Retains coalesced bytes and bounds work on incomplete or malformed peers. */
export class TransportReader {
  private chunk: Uint8Array = new Uint8Array();
  private offset = 0;
  private packets = 0;

  constructor(private readonly reader: ReadableStreamDefaultReader<Uint8Array>) {}

  private async refill() {
    const { value, done } = await this.reader.read();
    if (done || !value?.length) throw new SshError('SSH handshake ended early');
    this.chunk = value;
    this.offset = 0;
  }

  async read(size: number) {
    const out = new Uint8Array(size);
    for (let written = 0; written < size;) {
      if (this.offset === this.chunk.length) await this.refill();
      const count = Math.min(size - written, this.chunk.length - this.offset);
      out.set(this.chunk.subarray(this.offset, this.offset + count), written);
      written += count;
      this.offset += count;
    }
    return out;
  }

  async identification() {
    const line = new Uint8Array(MAX_ID_LINE);
    let used = 0;
    for (let scanned = 0; scanned < MAX_ID_BYTES; scanned++) {
      if (this.offset === this.chunk.length) await this.refill();
      const byte = this.chunk[this.offset++];
      if (byte === 0 || used === MAX_ID_LINE) throw new SshError('Invalid SSH identification');
      line[used++] = byte;
      if (byte !== 10) continue;
      const end = used - (line[used - 2] === 13 ? 2 : 1);
      const id = line.slice(0, end);
      used = 0;
      const text = decoder.decode(id);
      if (!text.startsWith('SSH-')) continue;
      if (!/^SSH-2\.0-[!-~]+(?: [^\r\n]*)?$/.test(text)) throw new SshError('Expected SSH-2.0');
      return id;
    }
    throw new SshError('SSH identification too long');
  }

  async packet() {
    if (++this.packets > MAX_PACKETS) throw new SshError('Too many SSH handshake packets');
    const header = await this.read(5);
    const length = new DataView(header.buffer).getUint32(0);
    const padding = header[4];
    if (length < 12 || length + 4 > MAX_PACKET_BYTES || (length + 4) % 8 || padding < 4 || length <= padding + 1) {
      throw new SshError('Invalid SSH packet length or padding');
    }
    return (await this.read(length - 1)).subarray(0, length - 1 - padding);
  }

  async message(wanted: number) {
    for (;;) {
      const body = await this.packet();
      if (body[0] === wanted) return body;
      if (body[0] === 1) throw new SshError('SSH server disconnected');
      if (body[0] !== 2 && body[0] !== 4) throw new SshError('Unexpected SSH handshake message');
    }
  }
}
