import type { Env } from '../../types';

type Config = Record<string, string>;
type Settings = Pick<Env, 'SMTP_ALLOWED_HOSTS' | 'ADMIN_TOKEN'>;
const encoder = new TextEncoder();
const encode = (value: Uint8Array) => btoa(String.fromCharCode(...value));
const decode = (value: string) => Uint8Array.from(atob(value), c => c.charCodeAt(0));

// Bare hosts authorize only common submission ports. Other ports require an exact pair.
export function smtpAllowed(env: Settings, host: string, port = '465'): boolean {
  if (!host || !/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535 || port === '25') return false;
  const standard = ['465', '587', '2465', '2525', '2587'].includes(port);
  const allowed = env.SMTP_ALLOWED_HOSTS?.trim().toLowerCase();
  if (!allowed) return standard;
  const name = host.toLowerCase();
  return allowed.split(',').some(h => h.trim() === name + ':' + port || (standard && h.trim() === name));
}

async function key(env: Settings) {
  if (!env.ADMIN_TOKEN) throw Error('smtp_key_unavailable');
  const input = await crypto.subtle.importKey('raw', encoder.encode(env.ADMIN_TOKEN), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({
    name: 'HKDF', hash: 'SHA-256',
    salt: encoder.encode('uptime-polaris-smtp-credentials-v1'), info: encoder.encode('smtp-password'),
  }, input, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

// Bind the credential to this channel and login, including the destination.
// 将凭据绑定到渠道、目标主机与登录名。
function context(id: string, config: Config) {
  const endpoint = config.port && config.port !== '465' ? config.host + ':' + config.port : config.host;
  const mode = config.encryption ?? 'auto';
  const target = mode === 'auto' ? endpoint : mode + '://' + endpoint;
  return encoder.encode(['smtp-v1', id, target, config.username].join('\0'));
}

export function publicMailConfig(config: Config) {
  const copy = { ...config };
  delete copy.password;
  delete copy.password_ciphertext;
  return copy;
}

export async function sealPassword(env: Settings, id: string, config: Config): Promise<Config> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: context(id, config) }, await key(env), encoder.encode(config.password),
  );
  return { ...publicMailConfig(config), password_ciphertext: 'v1.' + encode(iv) + '.' + encode(new Uint8Array(encrypted)) };
}

export async function openPassword(env: Settings, id: string, config: Config): Promise<string> {
  const parts = config.password_ciphertext?.split('.');
  if (parts?.length !== 3 || parts[0] !== 'v1' || parts[1].length !== 16 || parts[2].length > 1400) {
    throw Error('smtp_credential_unavailable');
  }
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: decode(parts[1]), additionalData: context(id, config) }, await key(env), decode(parts[2]),
  );
  return new TextDecoder().decode(plain);
}
