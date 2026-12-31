import type { connect } from 'cloudflare:sockets';

const encoder = new TextEncoder();
export class ProtocolError extends Error {}

/** Keep surplus bytes between replies, never across a TLS upgrade. */
export class Channel {
  private pending = new Uint8Array(0);
  private total = 0;
  private stopped = false;
  constructor(private socket: ReturnType<typeof connect>) { void socket.closed.catch(() => {}); }
  async open() { await this.socket.opened; }
  async upgrade(serverName?: string) {
    if (this.stopped || this.pending.length) throw new ProtocolError('Unexpected data before TLS');
    this.socket = this.socket.startTls(serverName ? { expectedServerHostname: serverName } : {});
    void this.socket.closed.catch(() => {});
    await this.open();
  }
  async write(value: string | Uint8Array) {
    const writer = this.socket.writable.getWriter();
    try { await writer.write(typeof value === 'string' ? encoder.encode(value) : value); }
    finally { writer.releaseLock(); }
  }
  private async more() {
    const reader = this.socket.readable.getReader();
    try {
      const { done, value } = await reader.read();
      if (done || !value?.length) throw new ProtocolError('Connection closed before reply');
      this.total += value.length;
      if (this.total > 65536) throw new ProtocolError('Reply too large');
      const next = new Uint8Array(this.pending.length + value.length);
      next.set(this.pending); next.set(value, this.pending.length);
      this.pending = next;
    } finally { reader.releaseLock(); }
  }
  async line() {
    while (true) {
      const end = this.pending.indexOf(10);
      if (end > 4096 || (end < 0 && this.pending.length >= 4096)) throw new ProtocolError('Line too long');
      if (end >= 0) {
        if (!end || this.pending[end - 1] !== 13) throw new ProtocolError('Invalid line ending');
        const line = new TextDecoder().decode(this.pending.subarray(0, end - 1));
        this.pending = this.pending.subarray(end + 1);
        return line;
      }
      await this.more();
    }
  }
  async read(size: number) {
    if (size < 0 || size > 65536) throw new ProtocolError('Invalid reply size');
    while (this.pending.length < size) await this.more();
    const data = this.pending.subarray(0, size);
    this.pending = this.pending.subarray(size);
    return data;
  }
  async connack() {
    while (this.pending.length < 4) await this.more();
    if (![32, 2, 0, 0].every((v, i) => this.pending[i] === v)) throw new ProtocolError('MQTT connection rejected');
  }
  close() { this.stopped = true; void this.socket.close().catch(() => {}); }
}
