// 验证 Worker 端 2FA（RFC 6238 TOTP、加密存储、登录挑战、防重放、恢复码消耗、重新生成与禁用）。
// Check Worker 2FA (RFC 6238 TOTP, encrypted secret, login challenge, anti-replay, recovery codes, disable).

import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { applyD1Migrations } from '../helpers/apply-d1-migrations.mjs';

const watchdog = setTimeout(() => {
  console.error('FAIL two-factor test timed out');
  process.exit(2);
}, 60_000);

const HARNESS = `
import { api } from './backends/worker/src/api.ts';
import { hashPassword } from './backends/worker/src/lib/auth/service.ts';
import {
  base32Decode,
  base32Encode,
  buildOtpauthUri,
  consumeRecoveryCode,
  decryptTotpSecret,
  encryptTotpSecret,
  generateRecoveryCodes,
  generateTotpCodeForStep,
  hashRecoveryCodes,
  verifyTotpCode,
} from './backends/worker/src/lib/auth/totp.ts';

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (url.pathname === '/__test/unit') {
      const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
      const vectors = [
        [59, '287082'],
        [1111111109, '081804'],
        [1111111111, '050471'],
        [1234567890, '005924'],
        [2000000000, '279037'],
      ];
      const vectorResults = [];
      for (const [ts, want] of vectors) {
        const got = await generateTotpCodeForStep(secret, Math.floor(ts / 30));
        vectorResults.push({ ts, want, got, ok: got === want });
      }
      const roundtrip = base32Encode(base32Decode(secret));
      const baseNow = 1700000010;
      const baseStep = Math.floor(baseNow / 30);
      const prevCode = await generateTotpCodeForStep(secret, baseStep - 1);
      const currCode = await generateTotpCodeForStep(secret, baseStep);
      const nextCode = await generateTotpCodeForStep(secret, baseStep + 1);
      const prevOk = await verifyTotpCode(secret, prevCode, { nowSec: baseNow, lastUsedStep: -1 });
      const prevReplay = await verifyTotpCode(secret, prevCode, { nowSec: baseNow, lastUsedStep: baseStep - 1 });
      const currOk = await verifyTotpCode(secret, currCode, { nowSec: baseNow, lastUsedStep: baseStep - 1 });
      const nextOk = await verifyTotpCode(secret, nextCode, { nowSec: baseNow, lastUsedStep: baseStep });

      const enc = await encryptTotpSecret(secret, 'user-1', env.ADMIN_TOKEN);
      const dec = await decryptTotpSecret(enc, 'user-1', env.ADMIN_TOKEN);
      let aadRejected = false;
      try { await decryptTotpSecret(enc, 'user-2', env.ADMIN_TOKEN); } catch { aadRejected = true; }

      const codes = generateRecoveryCodes(8);
      const hashes = await hashRecoveryCodes('user-1', codes);
      const consumed = await consumeRecoveryCode('user-1', codes[0].toLowerCase().replace('-', ''), hashes);
      const replayed = consumed.ok ? await consumeRecoveryCode('user-1', codes[0], consumed.remainingHashes) : { ok: true };

      return Response.json({
        allVectorsOk: vectorResults.every((v) => v.ok),
        base32Roundtrip: roundtrip === secret,
        prevOk: prevOk.ok && prevOk.step === baseStep - 1,
        prevReplayRejected: !prevReplay.ok,
        currOk: currOk.ok && currOk.step === baseStep,
        nextOk: nextOk.ok && nextOk.step === baseStep + 1,
        encNotPlain: !enc.includes(secret),
        decOk: dec === secret,
        aadRejected,
        uriOk: buildOtpauthUri(secret, 'alice').startsWith('otpauth://totp/Uptime%20Polaris:alice?'),
        recoveryCount: codes.length,
        recoveryConsumed: consumed.ok && consumed.remainingHashes.length === 7,
        recoveryReplayRejected: !replayed.ok,
      });
    }

    if (url.pathname === '/__test/seed') {
      const id = 'admin-2fa-user';
      const now = Math.floor(Date.now() / 1000);
      await env.DB.prepare(
        'INSERT INTO users (id, username, password_hash, created_at, updated_at, failed_count, locked_until) VALUES (?, ?, ?, ?, ?, 0, 0)',
      ).bind(id, 'admin', await hashPassword('AdminPassword123!'), now, now).run();
      await env.DB.prepare('UPDATE auth_setup_state SET completed = 1, claim_id = NULL WHERE id = 1').run();
      return Response.json({ ok: true, id });
    }

    if (url.pathname === '/__test/code') {
      const secret = url.searchParams.get('secret');
      const delta = Number(url.searchParams.get('delta') ?? '0');
      const step = Math.floor(Date.now() / 1000 / 30) + delta;
      return Response.json({ code: await generateTotpCodeForStep(secret, step), step });
    }

    if (url.pathname === '/__test/raw-totp') {
      const row = await env.DB.prepare('SELECT * FROM user_totp WHERE user_id = ?').bind('admin-2fa-user').first();
      return Response.json({ row });
    }

    return api.fetch(req, env, ctx);
  },
};
`;

const built = await build({
  stdin: { contents: HARNESS, resolveDir: process.cwd(), loader: 'ts' },
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'neutral',
  mainFields: ['module', 'main'],
  conditions: ['workerd', 'worker', 'browser'],
  external: ['cloudflare:sockets', 'cloudflare:workers', 'node:*'],
});

const mf = new Miniflare({
  modules: true,
  compatibilityFlags: ['nodejs_compat'],
  script: built.outputFiles[0].text,
  d1Databases: { DB: 'test-2fa-db' },
  bindings: { ADMIN_TOKEN: 'test-admin-token-for-2fa-encryption' },
});

try {
  const db = await mf.getD1Database('DB');
  await applyD1Migrations(db);

  // 1. Unit tests
  const unitRes = await mf.dispatchFetch('http://polaris.test/__test/unit');
  const unit = await unitRes.json();
  for (const [k, v] of Object.entries(unit)) {
    assert.equal(v, k === 'recoveryCount' ? 8 : true, `unit.${k} failed: ${JSON.stringify(unit)}`);
  }

  // 2. Seed admin user
  await mf.dispatchFetch('http://polaris.test/__test/seed');

  const call = async (method, path, body, cookie) => {
    const headers = { origin: 'http://polaris.test' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (cookie) headers.cookie = cookie;
    const res = await mf.dispatchFetch(`http://polaris.test${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, headers: res.headers, json: await res.json() };
  };

  // Normal login before 2FA
  const login1 = await call('POST', '/api/auth/login', { username: 'admin', password: 'AdminPassword123!' });
  assert.equal(login1.status, 200);
  assert.notEqual(login1.json.requiresTwoFactor, true);
  const cookie = login1.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie?.startsWith('polaris_session='));

  // Status before enable
  const st0 = await call('GET', '/api/admin/auth/2fa/status', undefined, cookie);
  assert.equal(st0.status, 200);
  assert.deepEqual(st0.json, { enabled: false, remainingRecoveryCodes: 0, enabledAt: null });

  // Setup
  const setup = await call('POST', '/api/admin/auth/2fa/setup', undefined, cookie);
  assert.equal(setup.status, 200);
  assert.ok(setup.json.secret.length >= 32);
  assert.ok(setup.json.otpauthUri.startsWith('otpauth://totp/'));
  const secret = setup.json.secret;

  // Stored secret is encrypted
  const raw = await (await mf.dispatchFetch('http://polaris.test/__test/raw-totp')).json();
  assert.ok(raw.row.secret_ciphertext.startsWith('v1.'));
  assert.equal(raw.row.secret_ciphertext.includes(secret), false);

  // Enable with bad code -> 400
  const badEnable = await call('POST', '/api/admin/auth/2fa/enable', { code: '000000' }, cookie);
  assert.equal(badEnable.status, 400);

  // Enable with step-1 code
  const codeM1 = (await (await mf.dispatchFetch(`http://polaris.test/__test/code?secret=${secret}&delta=-1`)).json()).code;
  const enabled = await call('POST', '/api/admin/auth/2fa/enable', { code: codeM1 }, cookie);
  assert.equal(enabled.status, 200);
  assert.equal(enabled.json.enabled, true);
  assert.equal(enabled.json.recoveryCodes.length, 8);
  const [rc1, rc2] = enabled.json.recoveryCodes;

  // Duplicate setup -> 409
  const dupSetup = await call('POST', '/api/admin/auth/2fa/setup', undefined, cookie);
  assert.equal(dupSetup.status, 409);

  // Login now requires 2FA and does NOT set session cookie
  const login2 = await call('POST', '/api/auth/login', { username: 'admin', password: 'AdminPassword123!' });
  assert.equal(login2.status, 200);
  assert.equal(login2.json.requiresTwoFactor, true);
  assert.ok(login2.json.challengeToken);
  assert.equal(login2.headers.get('set-cookie'), null);

  // Replaying step-1 code fails
  const replay = await call('POST', '/api/auth/2fa/verify', {
    challengeToken: login2.json.challengeToken,
    code: codeM1,
  });
  assert.equal(replay.status, 401);

  // Verifying with current step succeeds and sets cookie
  const code0 = (await (await mf.dispatchFetch(`http://polaris.test/__test/code?secret=${secret}&delta=0`)).json()).code;
  const verified = await call('POST', '/api/auth/2fa/verify', {
    challengeToken: login2.json.challengeToken,
    code: code0,
  });
  assert.equal(verified.status, 200);
  assert.equal(verified.json.user.username, 'admin');
  assert.ok(verified.headers.get('set-cookie')?.includes('polaris_session='));

  // Login + recovery code consumes it
  const login3 = await call('POST', '/api/auth/login', { username: 'admin', password: 'AdminPassword123!' });
  const rcVerify = await call('POST', '/api/auth/2fa/verify', {
    challengeToken: login3.json.challengeToken,
    code: rc1,
  });
  assert.equal(rcVerify.status, 200);

  const st1 = await call('GET', '/api/admin/auth/2fa/status', undefined, cookie);
  assert.equal(st1.json.remainingRecoveryCodes, 7);

  // Reusing consumed recovery code fails
  const login4 = await call('POST', '/api/auth/login', { username: 'admin', password: 'AdminPassword123!' });
  const rcReplay = await call('POST', '/api/auth/2fa/verify', {
    challengeToken: login4.json.challengeToken,
    code: rc1,
  });
  assert.equal(rcReplay.status, 401);

  // Regenerate recovery codes with currentPassword + step+1 TOTP
  const codeP1 = (await (await mf.dispatchFetch(`http://polaris.test/__test/code?secret=${secret}&delta=1`)).json()).code;
  const regen = await call('POST', '/api/admin/auth/2fa/recovery-codes/regenerate', {
    currentPassword: 'AdminPassword123!',
    code: codeP1,
  }, cookie);
  assert.equal(regen.status, 200);
  assert.equal(regen.json.recoveryCodes.length, 8);
  const newRc1 = regen.json.recoveryCodes[0];

  // Old recovery code rejected on disable; new recovery code disables 2FA
  const badDisable = await call('POST', '/api/admin/auth/2fa/disable', {
    currentPassword: 'AdminPassword123!',
    code: rc2,
  }, cookie);
  assert.equal(badDisable.status, 400);

  const disabled = await call('POST', '/api/admin/auth/2fa/disable', {
    currentPassword: 'AdminPassword123!',
    code: newRc1,
  }, cookie);
  assert.equal(disabled.status, 200);
  assert.equal(disabled.json.enabled, false);

  // Direct login restored
  const login5 = await call('POST', '/api/auth/login', { username: 'admin', password: 'AdminPassword123!' });
  assert.equal(login5.status, 200);
  assert.notEqual(login5.json.requiresTwoFactor, true);
  assert.ok(login5.headers.get('set-cookie')?.includes('polaris_session='));

  console.log('PASS worker two-factor auth unit and end-to-end tests');
} finally {
  clearTimeout(watchdog);
  await mf.dispose();
}
