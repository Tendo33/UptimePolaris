import { createHash, diffieHellman, generateKeyPairSync, createPublicKey, sign } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const banner = Buffer.from('SSH-2.0-PolarisFixture');
const host = generateKeyPairSync('ed25519');
const raw = key => Buffer.from(key.export({ format: 'jwk' }).x, 'base64url');
const concatenate = (...values) => Buffer.concat(values.map(value => Buffer.from(value)));
function field(value) {
  const data = Buffer.from(value);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(data.length);
  return concatenate(size, data);
}
const hostBlob = concatenate(field('ssh-ed25519'), field(raw(host.publicKey)));
export const pin = 'SHA256:' + createHash('sha256').update(hostBlob).digest('base64').replace(/=$/, '');
export const wrongPin = 'SHA256:' + 'A'.repeat(43);

function proposal(mode) {
  const names = [mode === 'unsupported' ? 'ecdh-sha2-nistp256' : 'curve25519-sha256', 'ssh-ed25519',
    'aes128-ctr', 'aes128-ctr', 'hmac-sha2-256', 'hmac-sha2-256', 'none', 'none', '', ''];
  return concatenate([20], Buffer.alloc(16), ...names.map(field), Buffer.alloc(5));
}

function packet(body) {
  const pad = ((-body.length - 9) & 7) + 4;
  const header = Buffer.alloc(5);
  header.writeUInt32BE(body.length + pad + 1);
  header[4] = pad;
  return concatenate(header, body, Buffer.alloc(pad));
}

export function serveSsh(mode, socket, closed) {
  const init = proposal(mode);
  let pending = Buffer.alloc(0);
  let clientId, clientInit;
  const messages = [];
  const errors = [];
  socket.once('error', error => { if (error.code !== 'ECONNRESET') errors.push(error); });
  socket.once('close', () => closed({ messages, errors }));
  socket.on('data', data => {
    try {
      pending = concatenate(pending, data);
      if (!clientId) {
        const end = pending.indexOf(10);
        if (end < 0) return;
        clientId = pending.subarray(0, end - 1);
        pending = pending.subarray(end + 1);
      }
      while (pending.length >= 5) {
        const end = pending.readUInt32BE(0) + 4;
        if (pending.length < end) break;
        const body = pending.subarray(5, end - pending[4]);
        pending = pending.subarray(end);
        messages.push(body[0]);
        if (body[0] === 20) clientInit = body;
        if (body[0] !== 30) continue;
        const clientPublic = body.subarray(5);
        const server = generateKeyPairSync('x25519');
        const clientKey = createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: clientPublic.toString('base64url') }, format: 'jwk' });
        const shared = diffieHellman({ privateKey: server.privateKey, publicKey: clientKey });
        let magnitude = shared.subarray(shared.findIndex(byte => byte !== 0));
        if (magnitude[0] & 128) magnitude = concatenate([0], magnitude);
        const serverPublic = raw(server.publicKey);
        const transcript = [clientId, banner, clientInit, init, hostBlob, clientPublic, serverPublic, magnitude];
        const exchange = createHash('sha256').update(concatenate(...transcript.map(field))).digest();
        const signature = sign(null, exchange, host.privateKey);
        if (mode === 'invalid signature') signature[0] ^= 1;
        const reply = packet(concatenate([31], field(hostBlob), field(serverPublic), field(concatenate(field('ssh-ed25519'), field(signature)))));
        socket.write(reply.subarray(0, 2));
        void delay(10).then(() => {
          if (!socket.destroyed) socket.write(concatenate(reply.subarray(2), packet([21])));
        });
      }
    } catch (error) {
      errors.push(error);
      socket.destroy();
    }
  });
  if (mode === 'silent') return;
  if (mode === 'banner only') {
    socket.end(concatenate(banner, '\r\n'));
    return;
  }
  if (mode === 'stalled exchange') {
    socket.write(concatenate(banner, '\r\n'));
    return;
  }
  const kex = mode === 'invalid length' ? Buffer.from([255, 255, 255, 255, 4]) : packet(init);
  socket.write(concatenate('Fixture notice\r\n', banner.subarray(0, 4)));
  void delay(10).then(() => {
    if (!socket.destroyed) socket.write(concatenate(banner.subarray(4), '\r\n', kex));
  });
}
