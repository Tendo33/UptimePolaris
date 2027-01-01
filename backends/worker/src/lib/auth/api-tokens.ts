import { Hono } from 'hono';
import { ADMIN_API_SCOPES, type AdminApiScope, type AdminApiToken, type AdminApiTokenInput } from '../../../../../shared/admin-api-tokens';
import type { Env } from '../../types';
import { getDB } from '../db/factory';
import { boundedRequestBody } from '../http/body-limit';
import { randomToken, safeEqual, sha256Hex } from './service';

declare module 'hono' {
  interface ContextVariableMap {
    apiScopes?: AdminApiScope[];
  }
}

// Match registered routes, not path prefixes. New endpoints require explicit opt-in.
// 按已注册的路由授权，不匹配路径前缀。新接口默认不开放。
const permissions = new Map<string, AdminApiScope>([
  ['GET /api/overview', 'read'],
  ['GET /api/monitors', 'read'],
  ['GET /api/admin/agents', 'read'],
  ['GET /api/admin/agent-latency-targets', 'read'],
  ['POST /api/monitors', 'monitors:write'],
  ['PUT /api/monitors/:id', 'monitors:write'],
  ['DELETE /api/monitors/:id', 'monitors:write'],
  ['POST /api/admin/agents/:id/rename', 'agents:write'],
  ['POST /api/admin/agents/:id/active', 'agents:write'],
  ['POST /api/admin/agents/:id/probe', 'agents:write'],
  ['DELETE /api/admin/agents/:id', 'agents:write'],
  ['POST /api/admin/agent-latency-targets', 'agents:write'],
  ['PUT /api/admin/agent-latency-targets/:id', 'agents:write'],
  ['DELETE /api/admin/agent-latency-targets/:id', 'agents:write'],
]);

function parseInput(input: AdminApiTokenInput, now: number): AdminApiTokenInput | null {
  if (typeof input.name !== 'string' || !Array.isArray(input.scopes) ||
      !Number.isInteger(input.expires_at) || input.expires_at <= now || input.expires_at > 253402300799) return null;
  const name = input.name.trim();
  const scopes = ADMIN_API_SCOPES.filter(scope => input.scopes.includes(scope));
  if (!name || [...name].length > 80 || /[\x00-\x1f\x7f]/.test(name) ||
      !scopes.includes('read') || scopes.length !== input.scopes.length) return null;
  return { name, scopes, expires_at: input.expires_at };
}

type TokenRow = Omit<AdminApiToken, 'scopes'> & { scopes: string };
const path = '/api/admin/auth/tokens';
export const apiTokenRoutes = new Hono<{ Bindings: Env }>();

apiTokenRoutes.get(path, async c => {
  const rows = await getDB(c.env).query<TokenRow>(
    'SELECT id,name,scopes,created_at,expires_at,last_used_at FROM admin_api_tokens ORDER BY created_at DESC,id');
  const tokens = rows.map(row => ({
    id: row.id, name: row.name, scopes: JSON.parse(row.scopes) as AdminApiScope[],
    created_at: Number(row.created_at), expires_at: Number(row.expires_at),
    last_used_at: row.last_used_at === null ? null : Number(row.last_used_at),
  }));
  return c.json({ tokens });
});

apiTokenRoutes.post(path, boundedRequestBody, async c => {
  const now = Math.floor(Date.now() / 1000);
  const input = await c.req.json<AdminApiTokenInput>().catch(() => null);
  const fields = input && parseInput(input, now);
  if (!fields) return c.json({ error: 'invalid_request' }, 400);
  const item: AdminApiToken = { ...fields, id: crypto.randomUUID(), created_at: now, last_used_at: null };
  const token = `upa_${item.id}.${randomToken()}`;
  const db = getDB(c.env);
  await db.execute(db.type === 'postgres'
    ? 'INSERT INTO admin_api_tokens(id,token_hash,name,scopes,created_at,expires_at) VALUES ($1,$2,$3,$4,$5,$6)'
    : 'INSERT INTO admin_api_tokens(id,token_hash,name,scopes,created_at,expires_at) VALUES (?,?,?,?,?,?)',
  [item.id, await sha256Hex(token), item.name, JSON.stringify(item.scopes), now, item.expires_at]);
  return c.json({ item, token }, 201);
});

apiTokenRoutes.delete(`${path}/:id`, async c => {
  const db = getDB(c.env);
  const result = await db.execute(db.type === 'postgres'
    ? 'DELETE FROM admin_api_tokens WHERE id=$1' : 'DELETE FROM admin_api_tokens WHERE id=?', [c.req.param('id')]);
  if (!result.rowsAffected) return c.json({ error: 'not_found' }, 404);
  return c.json({ ok: true });
});

export async function authorizeApiToken(env: Env, token: string, route: string): Promise<AdminApiScope[] | 401 | 403> {
  const id = /^upa_([a-f0-9-]{36})\.[\w-]{43}$/.exec(token)?.[1];
  if (!id) return 401;
  const db = getDB(env);
  const row = await db.queryOne<Pick<TokenRow, 'scopes' | 'expires_at' | 'last_used_at'> & { token_hash: string }>(db.type === 'postgres'
    ? 'SELECT token_hash,scopes,expires_at,last_used_at FROM admin_api_tokens WHERE id=$1'
    : 'SELECT token_hash,scopes,expires_at,last_used_at FROM admin_api_tokens WHERE id=?', [id]);
  const now = Math.floor(Date.now() / 1000);
  if (!row || Number(row.expires_at) <= now || !safeEqual(row.token_hash, await sha256Hex(token))) return 401;
  const required = permissions.get(route);
  const scopes: AdminApiScope[] = JSON.parse(row.scopes);
  if (!required || !scopes.includes(required)) return 403;
  // Throttle timestamp writes only; revocation and expiry are checked on every request.
  // 仅限制时间戳写入频率，每次请求都检查撤销和过期状态。
  if (Number(row.last_used_at) <= now - 60) {
    await db.execute(db.type === 'postgres'
      ? 'UPDATE admin_api_tokens SET last_used_at=$1 WHERE id=$2 AND (last_used_at IS NULL OR last_used_at<=$3)'
      : 'UPDATE admin_api_tokens SET last_used_at=? WHERE id=? AND (last_used_at IS NULL OR last_used_at<=?)', [now, id, now - 60]);
  }
  return scopes;
}

// Never return arbitrary monitor options, targets, diagnostic text or credentials to scripts.
// 脚本只能读取明确列出的字段，不返回探测配置、目标、诊断文本或凭据。
export function tokenMonitorView<T extends object>(row: T) {
  const fields = ['id', 'num_id', 'name', 'type', 'active', 'group_id', 'agent_id', 'interval_sec', 'timeout_ms', 'warn_days',
    'st', 'checked_at', 'v', 'daysLeft', 'uptime', 'has_history'];
  return Object.fromEntries(fields.filter(key => Object.hasOwn(row, key)).map(key => [key, row[key as keyof T]]));
}
