import { bytes, concat, field, Fields, packet, SshError, TransportReader } from './wire';

import { checkSftp, type SftpCredentials } from './sftp';

const identification = bytes('SSH-2.0-UptimePolaris');
const MSG_KEXINIT = 20;
const MSG_KEX_ECDH_INIT = 30;
const MSG_KEX_ECDH_REPLY = 31;
const algorithms = [
  ['curve25519-sha256'],
  ['ssh-ed25519'],
  ['aes128-ctr', 'aes256-ctr'], ['aes128-ctr', 'aes256-ctr'],
  ['hmac-sha2-256', 'hmac-sha2-512'], ['hmac-sha2-256', 'hmac-sha2-512'],
  ['none'], ['none'],
];
const categories = ['key exchange', 'host key', 'cipher', 'cipher', 'MAC', 'MAC', 'compression', 'compression'];

const sftpAlgorithms = algorithms.map((list, i) => i === 2 || i === 3 ? ['aes128-gcm@openssh.com'] : list);

function clientProposal(suites: string[][]) {
  return concat(
    Uint8Array.of(MSG_KEXINIT), crypto.getRandomValues(new Uint8Array(16)),
    ...suites.map(list => field(list.join(','))),
    field(''), field(''), new Uint8Array(5), // Languages, no guessed packet, reserved.
  );
}

/** Return true if RFC 4253 requires ignoring the peer's incorrectly guessed packet. */
function negotiate(body: Uint8Array, suites: string[][]) {
  const data = new Fields(body.subarray(17));
  const proposals = Array.from({ length: 8 }, () => data.name().split(','));
  data.string(); // Client-to-server languages.
  data.string(); // Server-to-client languages.
  const follows = data.take(1)[0] !== 0;
  if (data.take(4).some(Boolean)) throw new SshError('Invalid SSH reserved field');
  data.end();

  const chosen = suites.map((ours, i) => {
    const theirs = proposals[i];
    if (theirs.some(name => !name || name.length > 64)) throw new SshError('Malformed SSH algorithm list');
    const match = ours.find(name => theirs.includes(name));
    if (!match) throw new SshError('No common SSH ' + categories[i]);
    return match;
  });
  return follows && (proposals[0][0] !== chosen[0] || proposals[1][0] !== chosen[1]);
}

interface Transcript {
  serverId: Uint8Array;
  clientInit: Uint8Array;
  serverInit: Uint8Array;
  clientPoint: Uint8Array;
}

async function verify(reply: Uint8Array, privateKey: CryptoKey, transcript: Transcript, pin?: string) {
  const message = new Fields(reply.subarray(1));
  const hostKeyBlob = message.string();
  const serverPoint = message.string();
  const signature = new Fields(message.string());
  message.end();

  const key = new Fields(hostKeyBlob);
  if (key.name() !== 'ssh-ed25519') throw new SshError('Unsupported SSH server host key');
  const rawKey = key.string();
  key.end();
  if (signature.name() !== 'ssh-ed25519') throw new SshError('Unsupported SSH host signature');
  const sig = signature.string();
  signature.end();
  if (serverPoint.length !== 32 || rawKey.length !== 32 || sig.length !== 64) {
    throw new SshError('Malformed SSH key exchange reply');
  }

  const peer = await crypto.subtle.importKey('raw', serverPoint.slice(), 'X25519', false, []);
  const agreement = { name: 'X25519', public: peer };
  const shared = new Uint8Array(await crypto.subtle.deriveBits(agreement, privateKey, 256));
  // RFC 8731 interprets the encoded shared secret as a network-order integer.
  const start = shared.findIndex(byte => byte !== 0);
  if (start < 0) throw new SshError('Invalid SSH shared secret');
  const magnitude = shared.subarray(start);
  const mpint = magnitude[0] & 128 ? concat(Uint8Array.of(0), magnitude) : magnitude;

  const { serverId, clientInit, serverInit, clientPoint } = transcript;
  const hash = await crypto.subtle.digest('SHA-256', concat(
    ...[identification, serverId, clientInit, serverInit, hostKeyBlob, clientPoint, serverPoint, mpint].map(field),
  ));
  const verificationKey = await crypto.subtle.importKey('raw', rawKey.slice(), 'Ed25519', false, ['verify']);
  if (!await crypto.subtle.verify('Ed25519', verificationKey, sig.slice(), hash)) {
    throw new SshError('Invalid SSH host signature');
  }
  if (pin !== undefined) {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', hostKeyBlob.slice()));
    const fingerprint = 'SHA256:' + btoa(String.fromCharCode(...digest)).replace(/=+$/, '');
    if (fingerprint !== pin) throw new SshError('SSH host key fingerprint mismatch');
  }
  return { mpint, hash: new Uint8Array(hash) };
}

/** SSH stops before NEWKEYS. Only a pinned SFTP check may authenticate. */
export async function sshHandshake(socket: Pick<Socket, 'readable' | 'writable'>, pin?: string, sftp?: SftpCredentials) {
  const reader = socket.readable.getReader();
  const writer = socket.writable.getWriter();
  try {
    const input = new TransportReader(reader);
    await writer.write(concat(identification, bytes('\r\n')));
    const serverId = await input.identification();
    const suites = sftp ? sftpAlgorithms : algorithms;
    const clientInit = clientProposal(suites);
    await writer.write(packet(clientInit));
    const serverInit = await input.message(MSG_KEXINIT);
    if (negotiate(serverInit, suites)) {
      const guessed = await input.packet();
      if (guessed[0] === 1) throw new SshError('SSH server disconnected');
    }
    const pair = await crypto.subtle.generateKey('X25519', false, ['deriveBits']) as CryptoKeyPair;
    const clientPoint = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey) as ArrayBuffer);
    await writer.write(packet(concat(Uint8Array.of(MSG_KEX_ECDH_INIT), field(clientPoint))));
    const { mpint, hash } = await verify(await input.message(MSG_KEX_ECDH_REPLY), pair.privateKey, { serverId, clientInit, serverInit, clientPoint }, pin);
    if (sftp) {
      if (!pin) throw new SshError('SFTP requires a host key fingerprint');
      await writer.write(packet(Uint8Array.of(21)));
      if ((await input.message(21)).length !== 1) throw new SshError('Invalid SSH NEWKEYS');
      await checkSftp(input, writer, mpint, hash, sftp);
    }
  } finally {
    reader.releaseLock();
    writer.releaseLock();
  }
}
