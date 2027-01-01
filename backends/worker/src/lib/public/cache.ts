import type { Env } from '../../types';
import { getDB } from '../db/factory';
import { databaseIdentity } from '../db/setup-control';

export const PUBLIC_CACHE_CONTROL = 'public, max-age=65, stale-while-revalidate=60';

const PAGE_ID = /^[a-zA-Z0-9_-]{1,64}$/;
const ID = /^[a-zA-Z0-9_-]{1,128}$/;
const VISIBILITY_CACHE_TTL_MS = 20_000;
interface VisibilityCacheEntry { at: number; revision: string }
let d1VisibilityCache = new WeakMap<D1Database, VisibilityCacheEntry>();
const postgresVisibilityCache = new Map<string, VisibilityCacheEntry>();

export function invalidateVisibilityRevisionCache(env?: Env): void {
  if (!env) {
    d1VisibilityCache = new WeakMap<D1Database, VisibilityCacheEntry>();
    postgresVisibilityCache.clear();
    return;
  }
  const target = databaseIdentity(env);
  if (typeof target === 'string') postgresVisibilityCache.delete(target);
  else d1VisibilityCache.delete(target);
}

/** 仅为允许缓存的匿名读取生成规范化键，其余请求返回 null。 / Generate normalized keys only for cacheable anonymous reads; return null for other requests. */
export function publicCacheKey(request: Request, revision?: string, base = ''): Request | null {
  if (request.method !== 'GET' || request.headers.has('authorization') || request.headers.has('cookie')) return null;

  const url = new URL(request.url);
  const params = [...url.searchParams.entries()];
  const values = new Map<string, string>();
  for (const [key, value] of params) {
    if (values.has(key)) return null;
    values.set(key, value);
  }

  const path = url.pathname;
  let canonical: URL | null = null;
  if ((path === '/api/public/status' || path === '/api/public/status.json') && values.size === 0) {
    canonical = new URL(path, url.origin);
  } else if (path === '/api/public/servers' && values.size === 0) {
    canonical = new URL(path, url.origin);
  } else if (path === '/api/public/config' || path === '/api/public/monitors') {
    if ([...values.keys()].every((key) => key === 'pageId')) {
      const pageId = values.get('pageId') ?? 'default';
      if (PAGE_ID.test(pageId)) {
        canonical = new URL(path, url.origin);
        canonical.searchParams.set('pageId', pageId);
      }
    }
  } else if (path === '/api/public/status/detail' && values.size === 1 && values.has('id')) {
    const id = values.get('id')!;
    if (ID.test(id)) {
      canonical = new URL(path, url.origin);
      canonical.searchParams.set('id', id);
    }
  } else {
    const monitor = path.match(/^\/api\/public\/monitors\/(\d+)$/);
    const agent = path.match(/^\/api\/public\/agent\/detail\/(\d+)$/);
    const server = path.match(/^\/api\/public\/servers\/([a-zA-Z0-9_-]{1,128})$/);
    if (server && values.size === 0) {
      canonical = new URL(`/api/public/servers/${server[1]}`, url.origin);
    } else if (monitor && values.size === 0) {
      const id = Number(monitor[1]);
      if (Number.isSafeInteger(id) && id > 0) canonical = new URL(`/api/public/monitors/${id}`, url.origin);
    } else if (agent && [...values.keys()].every((key) => key === 'minutes')) {
      const id = Number(agent[1]);
      const raw = values.get('minutes') ?? '60';
      if (Number.isSafeInteger(id) && id > 0 && /^\d{1,5}$/.test(raw)) {
        const minutes = Math.max(1, Math.min(1440, Number(raw)));
        canonical = new URL(`/api/public/agent/detail/${id}`, url.origin);
        canonical.searchParams.set('minutes', String(minutes));
      }
    }
  }

  if (!canonical) return null;
  // The router sees unmounted URLs; the shared edge cache must keep sites separate.
  // 内部路由不带前缀，共享边缘缓存仍须按挂载路径隔离站点。
  if (base) canonical.pathname = base + canonical.pathname;
  if (revision) canonical.searchParams.set('__visibility', revision);
  return new Request(canonical, { method: 'GET' });
}

export function publicCacheTags(target: Request | URL | string): string[] {
  const url = target instanceof URL ? target : new URL(typeof target === 'string' ? target : target.url, 'https://public-cache.invalid');
  const path = url.pathname;
  if (path === '/api/public/status' || path === '/api/public/status.json' || path === '/api/public/status/detail') return ['public-status'];
  if (path === '/api/public/config') return ['public-config'];
  if (path === '/api/public/monitors' || /^\/api\/public\/(?:monitors\/\d+|agent\/detail\/\d+)$/.test(path)) return ['public-monitors'];
  if (path === '/api/public/servers' || /^\/api\/public\/servers\/[^/]+$/.test(path)) return ['public-servers'];
  return [];
}

export function publicWritePurgeTags(path: string): string[] {
  if (path !== '/api/monitors/push-credentials' && (path === '/api/monitors' || path.startsWith('/api/monitors/'))) return ['public-status', 'public-monitors', 'public-config'];
  if (path === '/api/groups' || path.startsWith('/api/groups/') || path === '/api/tags' || path.startsWith('/api/tags/')) return ['public-status', 'public-monitors'];
  if (path === '/api/admin/settings' || path.startsWith('/api/admin/settings/')) return ['public-config', 'public-status', 'public-monitors'];
  if (path === '/api/admin/subscriptions' || path.startsWith('/api/admin/subscriptions/')) return ['public-config'];
  if (path.startsWith('/api/admin/agents/') || path.startsWith('/api/admin/agent-groups') || path.startsWith('/api/admin/agent-tags')) return ['public-servers', 'public-status', 'public-monitors', 'public-config'];
  if (path.startsWith('/api/admin/presentation') || path === '/api/themes' || path.startsWith('/api/themes/')) return ['public-config', 'public-status', 'public-monitors', 'public-servers'];
  return [];
}

export async function purgePublicCacheTags(ctx: { waitUntil?: ExecutionContext['waitUntil']; cache?: Pick<CacheContext, 'purge'> } | undefined, tags: string[]): Promise<void> {
  if (!tags.length || typeof ctx?.cache?.purge !== 'function') return;
  try {
    await ctx.cache.purge({ tags });
  } catch (error) {
    console.error(JSON.stringify({ event: 'public_cache_purge_failed', tags, err: String(error) }));
  }
}

export async function publicVisibilityRevision(env: Env): Promise<string> {
  const target = databaseIdentity(env), now = Date.now();
  const cached = typeof target === 'string' ? postgresVisibilityCache.get(target) : d1VisibilityCache.get(target);
  if (cached && now - cached.at < VISIBILITY_CACHE_TTL_MS) return cached.revision;
  const db = getDB(env);
  const row = await db.queryOne<{ json: string }>("SELECT json FROM live_state WHERE id='public-visibility'");
  const revision = row ? (JSON.parse(row.json) as { revision: string }).revision : 'initial';
  const entry = { at: now, revision };
  if (typeof target === 'string') postgresVisibilityCache.set(target, entry);
  else d1VisibilityCache.set(target, entry);
  return revision;
}

/** Visibility and its cache generation must commit together. / 可见性与缓存版本必须一起提交。 */
export function visibilityRevisionWrite(now: number, postgres: boolean, presentationRevision?: string): { sql: string; params: unknown[] } {
  return {
    sql: `INSERT INTO live_state(id,json,updated_at) ${presentationRevision
      ? `SELECT 'public-visibility',${postgres ? '$1,$2' : '?,?'} WHERE EXISTS (SELECT 1 FROM presentation_state WHERE id='main' AND revision=${postgres ? '$3' : '?'})`
      : `VALUES ('public-visibility',${postgres ? '$1,$2' : '?,?'})`} ON CONFLICT(id) DO UPDATE SET json=excluded.json, updated_at=excluded.updated_at`,
    params: [JSON.stringify({ revision: crypto.randomUUID() }), now, ...(presentationRevision ? [presentationRevision] : [])],
  };
}

export async function cachePublicResponse(
  cache: Cache,
  key: Request,
  response: Response,
): Promise<void> {
  if (response.status !== 200 || /(?:^|,)\s*no-store\b/i.test(response.headers.get('cache-control') ?? '')) return;
  const headers = new Headers(response.headers);
  headers.set('cache-control', PUBLIC_CACHE_CONTROL);
  if (!headers.has('cache-tag')) {
    const tags = publicCacheTags(key);
    if (tags.length) headers.set('cache-tag', tags.join(','));
  }
  await cache.put(key, new Response(response.clone().body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  }));
}

/**
 * 清除已知的汇总和默认列表键；其他 pageId 键由 TTL 或可见性版本隔离。
 * Evict known summary and default-list keys; other pageId keys rely on TTL or visibility revisions.
 */
export async function invalidatePublicCache(cache: Cache, site: string): Promise<void> {
  await Promise.all([
    cache.delete(new Request(site + '/api/public/status')),
    cache.delete(new Request(site + '/api/public/status.json')),
    cache.delete(new Request(site + '/api/public/config?pageId=default')),
    cache.delete(new Request(site + '/api/public/monitors?pageId=default')),
    cache.delete(new Request(site + '/api/public/servers')),
  ]);
}

/**
 * 按已知 UUID 或数字 ID 清除详情键；Agent 历史只清除默认的 60 分钟键。
 * Evict detail keys for known UUIDs or numeric IDs; only evict the default 60-minute Agent history key.
 */
export async function invalidateMonitorDetail(
  cache: Cache,
  site: string,
  ids: { uuid?: string | null; numId?: number | null },
): Promise<void> {
  const keys: Request[] = [];
  if (ids.numId && Number.isSafeInteger(ids.numId) && ids.numId > 0) {
    keys.push(new Request(site + `/api/public/monitors/${ids.numId}`));
    keys.push(new Request(site + `/api/public/agent/detail/${ids.numId}?minutes=60`));
  }
  if (ids.uuid) {
    keys.push(new Request(site + `/api/public/status/detail?id=${encodeURIComponent(ids.uuid)}`));
  }
  if (keys.length) await Promise.all(keys.map((key) => cache.delete(key)));
}
