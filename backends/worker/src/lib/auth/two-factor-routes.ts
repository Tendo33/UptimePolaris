/**
 * Two-factor authentication management endpoints (/api/admin/auth/2fa/*)
 * and shared DB helpers for Worker login & admin flows.
 * 双因素认证管理接口与 Worker 端数据库辅助函数。
 */

import type { Context } from 'hono';
import { Hono } from 'hono';
import {
  RECOVERY_CODE_COUNT,
  TOTP_DIGITS,
  TOTP_ISSUER,
  TOTP_PERIOD_SEC,
  TWO_FACTOR_CHALLENGE_TTL_SEC,
} from '../../../../../shared/two-factor';
import type { Env } from '../../types';
import { getDB } from '../db/factory';
import { authSQL } from '../db/sql/auth';
import { boundedRequestBody } from '../http/body-limit';
import { currentUser } from './routes';
import {
  findUser,
  pbkdf2Iterations,
  randomToken,
  sha256Hex,
  verifyPassword,
  type User,
} from './service';
import {
  buildOtpauthUri,
  consumeRecoveryCode,
  decryptTotpSecret,
  encryptTotpSecret,
  generateRecoveryCodes,
  generateTotpSecret,
  hashRecoveryCodes,
  normalizeTotpCode,
  parseRecoveryHashes,
  TwoFactorError,
  verifyTotpCode,
} from './totp';

export interface UserTotpRow {
  user_id: string;
  enabled: number;
  secret_ciphertext: string;
  recovery_codes_json: string;
  last_used_step: number;
  enabled_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface TwoFactorChallengeRow {
  token_hash: string;
  user_id: string;
  created_at: number;
  expires_at: number;
  attempts: number;
}

export async function findUserById(env: Env, userId: string): Promise<User | null> {
  const db = getDB(env);
  return db.queryOne<User>(authSQL[db.type].findUserById, [userId]);
}

export async function getUserTotp(env: Env, userId: string): Promise<UserTotpRow | null> {
  const db = getDB(env);
  return db.queryOne<UserTotpRow>(authSQL[db.type].getUserTotp, [userId]);
}

export async function createTwoFactorChallenge(
  env: Env,
  userId: string,
  now = Math.floor(Date.now() / 1000),
): Promise<{ challengeToken: string; expiresAt: number }> {
  const challengeToken = randomToken();
  const tokenHash = await sha256Hex(challengeToken);
  const expiresAt = now + TWO_FACTOR_CHALLENGE_TTL_SEC;
  const db = getDB(env);
  await db.execute(authSQL[db.type].pruneExpiredTwoFactorChallenges, [now]);
  await db.execute(authSQL[db.type].insertTwoFactorChallenge, [tokenHash, userId, now, expiresAt]);
  return { challengeToken, expiresAt };
}

function isObjectBody(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function handleTwoFactorError(c: Context<{ Bindings: Env }>, error: unknown) {
  if (error instanceof TwoFactorError) {
    return c.json({ error: error.code }, error.status as 400 | 401 | 403 | 409 | 429 | 503);
  }
  throw error;
}

async function requireLocalAdmin(c: Context<{ Bindings: Env }>) {
  const { user } = await currentUser(c);
  if (!user) return { error: c.json({ error: 'unauthorized' }, 401) };
  if (user.authProvider !== 'local') return { error: c.json({ error: 'external_account_managed' }, 403) };
  return { user };
}

export const twoFactorAdminRoutes = new Hono<{ Bindings: Env }>();

twoFactorAdminRoutes.use('/api/admin/auth/2fa/*', boundedRequestBody);

twoFactorAdminRoutes.get('/api/admin/auth/2fa/status', async (c) => {
  const auth = await requireLocalAdmin(c);
  if ('error' in auth) return auth.error;

  const row = await getUserTotp(c.env, auth.user.id);
  const enabled = Boolean(row && row.enabled === 1);
  return c.json({
    enabled,
    remainingRecoveryCodes: enabled && row ? parseRecoveryHashes(row.recovery_codes_json).length : 0,
    enabledAt: enabled && row ? row.enabled_at ?? null : null,
  });
});

twoFactorAdminRoutes.post('/api/admin/auth/2fa/setup', async (c) => {
  const auth = await requireLocalAdmin(c);
  if ('error' in auth) return auth.error;

  try {
    const existing = await getUserTotp(c.env, auth.user.id);
    if (existing && existing.enabled === 1) {
      return c.json({ error: 'two_factor_already_enabled' }, 409);
    }

    const secret = generateTotpSecret();
    const ciphertext = await encryptTotpSecret(secret, auth.user.id, c.env.ADMIN_TOKEN ?? '');
    const now = Math.floor(Date.now() / 1000);
    const db = getDB(c.env);
    const result = await db.execute(authSQL[db.type].upsertPendingTotp, [auth.user.id, ciphertext, now, now]);
    if (result.rowsAffected !== 1) {
      return c.json({ error: 'two_factor_already_enabled' }, 409);
    }

    return c.json({
      secret,
      otpauthUri: buildOtpauthUri(secret, auth.user.username, TOTP_ISSUER),
      issuer: TOTP_ISSUER,
      accountName: auth.user.username,
      period: TOTP_PERIOD_SEC,
      digits: TOTP_DIGITS,
    });
  } catch (error) {
    return handleTwoFactorError(c, error);
  }
});

twoFactorAdminRoutes.post('/api/admin/auth/2fa/enable', async (c) => {
  const auth = await requireLocalAdmin(c);
  if ('error' in auth) return auth.error;

  let body: unknown;
  try {
    body = await c.req.json<unknown>();
  } catch {
    return c.json({ error: 'invalid_request' }, 400);
  }
  if (!isObjectBody(body) || typeof body.code !== 'string') {
    return c.json({ error: 'invalid_request' }, 400);
  }

  try {
    const row = await getUserTotp(c.env, auth.user.id);
    if (!row) return c.json({ error: 'two_factor_setup_required' }, 400);
    if (row.enabled === 1) return c.json({ error: 'two_factor_already_enabled' }, 409);

    const secret = await decryptTotpSecret(row.secret_ciphertext, auth.user.id, c.env.ADMIN_TOKEN ?? '');
    const verified = await verifyTotpCode(secret, body.code);
    if (!verified.ok) return c.json({ error: 'invalid_two_factor_code' }, 400);

    const recoveryCodes = generateRecoveryCodes(RECOVERY_CODE_COUNT);
    const hashes = await hashRecoveryCodes(auth.user.id, recoveryCodes);
    const now = Math.floor(Date.now() / 1000);
    const db = getDB(c.env);
    const updated = await db.execute(authSQL[db.type].enableUserTotp, [
      JSON.stringify(hashes),
      verified.step,
      now,
      now,
      auth.user.id,
    ]);
    if (updated.rowsAffected !== 1) {
      return c.json({ error: 'two_factor_already_enabled' }, 409);
    }

    return c.json({
      ok: true,
      enabled: true,
      recoveryCodes,
      remainingRecoveryCodes: recoveryCodes.length,
    });
  } catch (error) {
    return handleTwoFactorError(c, error);
  }
});

twoFactorAdminRoutes.post('/api/admin/auth/2fa/disable', async (c) => {
  const auth = await requireLocalAdmin(c);
  if ('error' in auth) return auth.error;

  let body: unknown;
  try {
    body = await c.req.json<unknown>();
  } catch {
    return c.json({ error: 'invalid_request' }, 400);
  }
  if (!isObjectBody(body) || typeof body.currentPassword !== 'string' || typeof body.code !== 'string') {
    return c.json({ error: 'invalid_request' }, 400);
  }

  const stored = await findUser(c.env, auth.user.username);
  if (!stored) return c.json({ error: 'unauthorized' }, 401);
  const pw = await verifyPassword(body.currentPassword, stored.password_hash, pbkdf2Iterations(c.env));
  if (!pw.ok) return c.json({ error: 'invalid_credentials' }, 401);

  try {
    const row = await getUserTotp(c.env, auth.user.id);
    if (!row || row.enabled !== 1) return c.json({ error: 'two_factor_not_enabled' }, 400);

    let verified = false;
    if (normalizeTotpCode(body.code)) {
      const secret = await decryptTotpSecret(row.secret_ciphertext, auth.user.id, c.env.ADMIN_TOKEN ?? '');
      const check = await verifyTotpCode(secret, body.code, { lastUsedStep: row.last_used_step });
      verified = check.ok;
    } else {
      const check = await consumeRecoveryCode(auth.user.id, body.code, parseRecoveryHashes(row.recovery_codes_json));
      verified = check.ok;
    }
    if (!verified) return c.json({ error: 'invalid_two_factor_code' }, 400);

    const db = getDB(c.env);
    await db.execute(authSQL[db.type].deleteUserTotp, [auth.user.id]);
    await db.execute(authSQL[db.type].deleteTwoFactorChallengesForUser, [auth.user.id]);
    return c.json({ ok: true, enabled: false });
  } catch (error) {
    return handleTwoFactorError(c, error);
  }
});

twoFactorAdminRoutes.post('/api/admin/auth/2fa/recovery-codes/regenerate', async (c) => {
  const auth = await requireLocalAdmin(c);
  if ('error' in auth) return auth.error;

  let body: unknown;
  try {
    body = await c.req.json<unknown>();
  } catch {
    return c.json({ error: 'invalid_request' }, 400);
  }
  if (!isObjectBody(body) || typeof body.currentPassword !== 'string' || typeof body.code !== 'string') {
    return c.json({ error: 'invalid_request' }, 400);
  }

  const stored = await findUser(c.env, auth.user.username);
  if (!stored) return c.json({ error: 'unauthorized' }, 401);
  const pw = await verifyPassword(body.currentPassword, stored.password_hash, pbkdf2Iterations(c.env));
  if (!pw.ok) return c.json({ error: 'invalid_credentials' }, 401);

  try {
    const row = await getUserTotp(c.env, auth.user.id);
    if (!row || row.enabled !== 1) return c.json({ error: 'two_factor_not_enabled' }, 400);

    const secret = await decryptTotpSecret(row.secret_ciphertext, auth.user.id, c.env.ADMIN_TOKEN ?? '');
    const check = await verifyTotpCode(secret, body.code, { lastUsedStep: row.last_used_step });
    if (!check.ok) return c.json({ error: 'invalid_two_factor_code' }, 400);

    const recoveryCodes = generateRecoveryCodes(RECOVERY_CODE_COUNT);
    const hashes = await hashRecoveryCodes(auth.user.id, recoveryCodes);
    const now = Math.floor(Date.now() / 1000);
    const db = getDB(c.env);
    const updated = await db.execute(authSQL[db.type].updateRecoveryCodesWithStep, [
      JSON.stringify(hashes),
      check.step,
      now,
      auth.user.id,
      check.step,
    ]);
    if (updated.rowsAffected !== 1) {
      return c.json({ error: 'invalid_two_factor_code' }, 400);
    }

    return c.json({
      ok: true,
      recoveryCodes,
      remainingRecoveryCodes: recoveryCodes.length,
    });
  } catch (error) {
    return handleTwoFactorError(c, error);
  }
});
