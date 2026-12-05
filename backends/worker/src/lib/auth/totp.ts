/**
 * RFC 6238 TOTP (HMAC-SHA1, 6 digits, 30s period), Base32, otpauth URI,
 * one-time recovery codes, and AES-256-GCM secret encryption using Web Crypto.
 * 基于 Web Crypto 的 RFC 6238 TOTP、Base32、otpauth URI、一次性恢复码与密钥加密。
 */

import {
  RECOVERY_CODE_COUNT,
  TOTP_DIGITS,
  TOTP_ISSUER,
  TOTP_PERIOD_SEC,
  TOTP_WINDOW,
} from '../../../../../shared/two-factor';
import { safeEqual, sha256Hex } from './service';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const TOTP_CRYPTO_DOMAIN = 'uptime-polaris-totp-secret-v1';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export class TwoFactorError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: number,
  ) {
    super(code);
    this.name = 'TwoFactorError';
  }
}

function toBase64(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) out += String.fromCharCode(byte);
  return btoa(out);
}

function fromBase64(value: string): Uint8Array<ArrayBuffer> {
  const bin = atob(value);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

export function base32Decode(input: string): Uint8Array<ArrayBuffer> | null {
  const cleaned = input.replace(/[\s-]+/g, '').toUpperCase().replace(/=+$/, '');
  if (!cleaned) return null;

  let bits = 0;
  let value = 0;
  const bytes: number[] = [];

  for (let i = 0; i < cleaned.length; i++) {
    const idx = BASE32_ALPHABET.indexOf(cleaned[i]);
    if (idx === -1) return null;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }

  const out = new Uint8Array(new ArrayBuffer(bytes.length));
  out.set(bytes);
  return out;
}

export function generateTotpSecret(byteLength = 20): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return base32Encode(bytes);
}

export function buildOtpauthUri(
  secret: string,
  accountName: string,
  issuer = TOTP_ISSUER,
): string {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(accountName)}`;
  const params = new URLSearchParams({
    secret,
    issuer,
    algorithm: 'SHA1',
    digits: String(TOTP_DIGITS),
    period: String(TOTP_PERIOD_SEC),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

export async function generateTotpCodeForStep(
  secret: string,
  step: number,
  digits = TOTP_DIGITS,
): Promise<string> {
  if (!Number.isInteger(step) || step < 0) throw new Error('invalid_totp_step');
  const keyBytes = base32Decode(secret);
  if (!keyBytes || keyBytes.length === 0) throw new Error('invalid_totp_secret');

  const counter = new ArrayBuffer(8);
  new DataView(counter).setBigUint64(0, BigInt(step), false);

  const key = await crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-1' },
    false,
    ['sign'],
  );
  const hmac = new Uint8Array(await crypto.subtle.sign('HMAC', key, counter));
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);

  const mod = 10 ** digits;
  return String(binary % mod).padStart(digits, '0');
}

export async function generateTotpCode(
  secret: string,
  nowSec = Math.floor(Date.now() / 1000),
  period = TOTP_PERIOD_SEC,
  digits = TOTP_DIGITS,
): Promise<string> {
  return generateTotpCodeForStep(secret, Math.floor(nowSec / period), digits);
}

export function normalizeTotpCode(input: string): string | null {
  const cleaned = input.replace(/\s+/g, '');
  return /^\d{6}$/.test(cleaned) ? cleaned : null;
}

export async function verifyTotpCode(
  secret: string,
  code: string,
  options?: { nowSec?: number; lastUsedStep?: number; window?: number; period?: number },
): Promise<{ ok: true; step: number } | { ok: false }> {
  const normalized = normalizeTotpCode(code);
  if (!normalized) return { ok: false };

  const nowSec = options?.nowSec ?? Math.floor(Date.now() / 1000);
  const period = options?.period ?? TOTP_PERIOD_SEC;
  const window = options?.window ?? TOTP_WINDOW;
  const lastUsedStep = options?.lastUsedStep ?? -1;
  const currentStep = Math.floor(nowSec / period);

  let matchedStep: number | null = null;
  for (let delta = -window; delta <= window; delta++) {
    const candidateStep = currentStep + delta;
    if (candidateStep < 0 || candidateStep <= lastUsedStep) continue;
    const expected = await generateTotpCodeForStep(secret, candidateStep);
    if (safeEqual(expected, normalized) && matchedStep === null) {
      matchedStep = candidateStep;
    }
  }

  return matchedStep === null ? { ok: false } : { ok: true, step: matchedStep };
}

export function generateRecoveryCodes(count = RECOVERY_CODE_COUNT): string[] {
  const codes: string[] = [];
  for (let i = 0; i < count; i++) {
    const bytes = new Uint8Array(8);
    crypto.getRandomValues(bytes);
    let raw = '';
    for (let j = 0; j < 8; j++) raw += RECOVERY_ALPHABET[bytes[j] & 31];
    codes.push(`${raw.slice(0, 4)}-${raw.slice(4, 8)}`);
  }
  return codes;
}

export function normalizeRecoveryCode(input: string): string | null {
  const cleaned = input.replace(/[\s-]+/g, '').toUpperCase();
  return /^[A-Z2-9]{8}$/.test(cleaned) ? cleaned : null;
}

export async function hashRecoveryCode(userId: string, code: string): Promise<string | null> {
  const normalized = normalizeRecoveryCode(code);
  if (!normalized) return null;
  return sha256Hex(`${userId}:${normalized}`);
}

export async function hashRecoveryCodes(userId: string, codes: string[]): Promise<string[]> {
  const hashes: string[] = [];
  for (const code of codes) {
    const hash = await hashRecoveryCode(userId, code);
    if (!hash) throw new Error('invalid_recovery_code');
    hashes.push(hash);
  }
  return hashes;
}

export function parseRecoveryHashes(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string' && /^[a-f0-9]{64}$/.test(item));
  } catch {
    return [];
  }
}

export async function consumeRecoveryCode(
  userId: string,
  code: string,
  storedHashes: string[],
): Promise<{ ok: true; remainingHashes: string[] } | { ok: false }> {
  const candidate = await hashRecoveryCode(userId, code);
  if (!candidate || storedHashes.length === 0) return { ok: false };

  let matchIndex = -1;
  for (let i = 0; i < storedHashes.length; i++) {
    if (safeEqual(storedHashes[i], candidate) && matchIndex === -1) {
      matchIndex = i;
    }
  }
  if (matchIndex === -1) return { ok: false };

  const remainingHashes = storedHashes.filter((_, idx) => idx !== matchIndex);
  return { ok: true, remainingHashes };
}

async function deriveTotpKey(material: string): Promise<CryptoKey> {
  if (!material) throw new TwoFactorError('two_factor_key_unavailable', 503);
  const input = await crypto.subtle.importKey('raw', encoder.encode(material), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: encoder.encode(TOTP_CRYPTO_DOMAIN),
      info: encoder.encode('totp-secret'),
    },
    input,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function encryptTotpSecret(secret: string, userId: string, material: string): Promise<string> {
  const key = await deriveTotpKey(material);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: encoder.encode(`${TOTP_CRYPTO_DOMAIN}:${userId}`) },
    key,
    encoder.encode(secret),
  );
  return `v1.${toBase64(iv)}.${toBase64(new Uint8Array(encrypted))}`;
}

export async function decryptTotpSecret(value: string, userId: string, material: string): Promise<string> {
  const key = await deriveTotpKey(material);
  try {
    const [version, nonce, encrypted, extra] = value.split('.');
    if (version !== 'v1' || !nonce || !encrypted || extra !== undefined) throw new Error();
    const plain = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: fromBase64(nonce),
        additionalData: encoder.encode(`${TOTP_CRYPTO_DOMAIN}:${userId}`),
      },
      key,
      fromBase64(encrypted),
    );
    return decoder.decode(plain);
  } catch {
    throw new TwoFactorError('two_factor_decryption_failed', 503);
  }
}
