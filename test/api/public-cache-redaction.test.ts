// 验证公开数据脱敏、UTC 时间戳与缓存失效请求。
// Check public redaction, UTC timestamps, and cache invalidation requests.

import { toIsoTimestamp } from '../../backends/worker/src/lib/public/payload';
import { PUBLIC_CACHE_CONTROL, cachePublicResponse, invalidateMonitorDetail, invalidatePublicCache, publicCacheKey, publicCacheTags } from '../../backends/worker/src/lib/public/cache';
import { PUBLIC_STATUS_SNAPSHOT_KEY, readPublicStatusSnapshot, writePublicStatusSnapshot } from '../../backends/worker/src/lib/public/r2-snapshot';
import { publicRoutes } from '../../backends/worker/src/lib/public/routes';
import { publicAgentLive, publicMessage, publicTarget } from '../../backends/worker/src/lib/public/redaction';
import { publicProbeAvailable } from '../../backends/worker/src/lib/public/probe-source';
import type { Env, MonitorType } from '../../backends/worker/src/types';

const equal = (label: string, actual: unknown, expected: unknown) => {
  if (actual !== expected) throw new Error(`${label}: ${String(actual)} !== ${String(expected)}`);
};
const truthy = (label: string, value: unknown) => {
  if (!value) throw new Error(label);
};

const key = (url: string, headers?: HeadersInit, method = 'GET') =>
  publicCacheKey(new Request(`https://status.example${url}`, { headers, method }));

equal('status GET has a cache key', key('/api/public/status')?.url, 'https://status.example/api/public/status');
equal('status snapshot GET has a cache key', key('/api/public/status.json')?.url, 'https://status.example/api/public/status.json');
equal('status snapshot has its purge tag', JSON.stringify(publicCacheTags('/api/public/status.json')), JSON.stringify(['public-status']));
equal('snapshot queries bypass edge caching', key('/api/public/status.json?debug=1'), null);
equal('server list GET has a cache key', key('/api/public/servers')?.url, 'https://status.example/api/public/servers');
equal('server detail GET has a cache key', key('/api/public/servers/agent-1')?.url, 'https://status.example/api/public/servers/agent-1');
equal('auth header skips cache', key('/api/public/status', { authorization: 'Bearer secret' }), null);
equal('cookie skips cache', key('/api/public/status', { cookie: 'session=secret' }), null);
equal('writes skip cache', key('/api/public/status', undefined, 'POST'), null);
equal('arbitrary query skips cache', key('/api/public/status?debug=1'), null);
equal('duplicate query skips cache', key('/api/public/monitors?pageId=a&pageId=b'), null);
equal('page query is canonical', key('/api/public/monitors?pageId=default')?.url, key('/api/public/monitors')?.url);
equal('fresh theme config bypasses cached built-in config', key('/api/public/config?fresh=1'), null);
equal('fresh page config bypasses cached page variants', key('/api/public/config?pageId=default&fresh=1'), null);
equal('agent range is clamped and canonical', key('/api/public/agent/detail/4?minutes=9999')?.url, 'https://status.example/api/public/agent/detail/4?minutes=1440');

const responseCache = new Map<string, Response>();
const fakeCache = {
  put: async (request: Request, response: Response) => { responseCache.set(request.url, response); },
} as unknown as Cache;
const cacheKey = key('/api/public/status')!;
await cachePublicResponse(fakeCache, cacheKey, Response.json({ ok: true }));
equal('successful response cached', responseCache.size, 1);
equal('cache TTL is bounded', responseCache.get(cacheKey.url)?.headers.get('cache-control'), 'public, max-age=65, stale-while-revalidate=60');
equal('status cache has its purge tag', responseCache.get(cacheKey.url)?.headers.get('cache-tag'), 'public-status');
await cachePublicResponse(fakeCache, cacheKey, Response.json({ error: 'internal_error' }, { status: 500 }));
equal('errors are not cached', responseCache.size, 1);
await cachePublicResponse(fakeCache, cacheKey, new Response('private', { headers: { 'cache-control': 'private, no-store' } }));
equal('no-store responses are not cached', responseCache.size, 1);

const target = 'https://person:password@health.example/check/path?token=signed#fragment';
equal('public target removes URL credentials and query', publicTarget(target, 'http' as MonitorType), 'https://health.example/check/path');
equal('public message is replaced with a generic HTTP label', publicMessage('http', 0, `probe failed at ${target}`), 'HTTP check failed');
equal('keyword content is not included in public text', publicMessage('http', 0, 'keyword "private-expected-value" not found'), 'HTTP check failed');
equal('JSON actual and expected values are not included in public text', publicMessage('http', 0, 'json "token" is "private-actual" expected "private-expected"'), 'HTTP check failed');
equal('TCP server banners are not included in public text', publicMessage('tcp', 0, 'expect "service" not found in "private-server-banner"'), 'TCP check failed');
equal('private UP agent message does not change public status copy', publicMessage('agent', 1, 'private agent message'), '');
equal('WARN detail does not imply the primary check failed', publicMessage('http', 2, 'certificate expiring soon'), 'Monitor warning');
equal('invalid HTTP target is not echoed', publicTarget('not a URL with secret', 'http' as MonitorType), 'Invalid URL');
truthy('non-HTTP target remains readable', publicTarget('health.example:443', 'tcp' as MonitorType));

/*
  Every type is redacted, not just http.

  A non-http monitor can hold a leftover URL - flipping an http row to
  push/agent used to leave one behind - so `publicTarget` cannot trust the type
  to mean "not a URL". The same `origin + pathname` reduction applies, and the
  type is only used for what an unparseable value means.

  所有类型都要脱敏，而非仅 http。非 HTTP 监控可能残留 URL：过去将 HTTP 记录改为
  push/agent 时可能留下旧 URL，因此 `publicTarget` 不能凭类型认定它不是 URL。
  所有类型都保留相同的 `origin + pathname`，类型只用于判断无法解析的值如何处理。
*/
equal('a tcp host:port target is kept, not treated as invalid', publicTarget('health.example:443', 'tcp' as MonitorType), 'health.example:443');
equal('a push row with a leftover URL loses userinfo', publicTarget('https://user:pass@health.example/health?token=SECRET123', 'push' as MonitorType), 'https://health.example/health');
equal('an agent row with a leftover URL loses the query', publicTarget('https://health.example/health?token=SECRET123', 'agent' as MonitorType), 'https://health.example/health');
equal('a tcp target with userinfo is reduced too', publicTarget('user:pass@db.example:5432?ssl=true', 'tcp' as MonitorType), 'db.example:5432');
equal('an empty push target stays empty', publicTarget('', 'push' as MonitorType), '');
equal('an empty agent target stays empty', publicTarget('', 'agent' as MonitorType), '');
equal('an empty http target is still invalid, as before', publicTarget('', 'http' as MonitorType), 'Invalid URL');
equal('an unparseable non-http target is not echoed', publicTarget('not a URL with secret', 'push' as MonitorType), 'Invalid URL');
equal('a bare hostname stays a bare hostname', publicTarget('example.com', 'tcp' as MonitorType), 'example.com');
equal('a path on a tcp target is preserved', publicTarget('health.example:443/deep/path?x=1', 'tcp' as MonitorType), 'health.example:443/deep/path');
const agentLive = publicAgentLive({ cpu_usage: 12, message: 'private agent message', probe_capabilities: 'private', agent_token: 'secret' });
equal('public agent metrics retain CPU', agentLive.cpu_usage, 12);
equal('private agent message is omitted', 'message' in agentLive, false);
equal('private agent fields are omitted', 'probe_capabilities' in agentLive || 'agent_token' in agentLive, false);
const worker = { interval_sec: 60, timeout_ms: 10000 };
equal('never-observed Worker is unknown', publicProbeAvailable(undefined, worker, 2000), false);
equal('fresh Worker reading remains available through its grace', publicProbeAvailable({ ts: 1000 }, worker, 1120), true);
equal('stale Worker reading becomes unknown after interval grace', publicProbeAvailable({ ts: 1000 }, worker, 1121), false);
equal('infrastructure-skipped Worker reading remains unknown', publicProbeAvailable({ ts: 1000, source_available: false }, worker, 1010), false);
const sixHourMonitor = { interval_sec: 21600, timeout_ms: 10000 };
equal('six-hour interval is still fresh after two hours', publicProbeAvailable({ ts: 1000 }, sixHourMonitor, 8200), true);
equal('six-hour interval becomes unknown after its grace', publicProbeAvailable({ ts: 1000 }, sixHourMonitor, 22661), false);
equal('timeout extension is bounded without shortening cadence', publicProbeAvailable({ ts: 1000 }, { interval_sec: 3000, timeout_ms: 10000000 }, 7000), true);
equal('daily interval stays fresh before its due time', publicProbeAvailable({ ts: 1000 }, { interval_sec: 86400, timeout_ms: 10000 }, 80000), true);

/* 时间戳解析后须还原原始 UTC 时刻。
 * Parsing the timestamp must recover the original UTC instant. */
const beatsAt = (epochSec: number) => Date.parse(toIsoTimestamp(epochSec));
equal('the timestamp is ISO-8601 with an explicit UTC marker', /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(toIsoTimestamp(1760882400)), true);
equal('and parses back to the exact epoch millisecond', beatsAt(1760882400), 1760882400000);
equal('a non-UTC visitor gets the true instant, not a shifted one', beatsAt(0), 0);
equal('a leap day round-trips', beatsAt(Date.UTC(2024, 1, 29, 12, 34, 56, 789) / 1000), Date.UTC(2024, 1, 29, 12, 34, 56, 789));
equal('a fractional second is preserved', beatsAt(1760882400.5), 1760882400500);
/* 记录请求删除的键；其他页面变体还依赖 TTL 或可见性版本。
 * Record requested cache deletions; other page variants also rely on TTL or visibility revisions. */
{
  const deleted: string[] = [];
  const fakeCache = {
    delete: async (request: Request) => { deleted.push(request.url); return false; },
  } as unknown as Cache;

  deleted.length = 0;
  await invalidatePublicCache(fakeCache, 'https://status.example');
  truthy('invalidation drops the aggregate status row', deleted.includes('https://status.example/api/public/status'));
  truthy('invalidation drops the static status row', deleted.includes('https://status.example/api/public/status.json'));
  truthy('invalidation drops the default monitor feed', deleted.includes('https://status.example/api/public/monitors?pageId=default'));
  truthy('invalidation drops the default config', deleted.includes('https://status.example/api/public/config?pageId=default'));
  truthy('invalidation drops the public machine feed', deleted.includes('https://status.example/api/public/servers'));
  equal('invalidation asks for no duplicate keys', new Set(deleted).size, deleted.length);

  // The detail reads are keyed by ids only the route knows. Both id spellings
  // must be evicted, because the two endpoints disagree on which one they take.
  // 详情读取以只有路由知道的 ID 为键；两个端点使用的 ID 不同，因此两种写法都必须清除。
  deleted.length = 0;
  await invalidateMonitorDetail(fakeCache, 'https://status.example', { uuid: 'mon-1', numId: 7 });
  truthy('a monitor edit drops its numeric detail', deleted.includes('https://status.example/api/public/monitors/7'));
  truthy('a monitor edit drops its agent detail', deleted.includes('https://status.example/api/public/agent/detail/7?minutes=60'));
  truthy('a monitor edit drops its UUID status detail', deleted.includes('https://status.example/api/public/status/detail?id=mon-1'));
  equal('a monitor edit asks for no duplicate keys', new Set(deleted).size, deleted.length);

  // No ids means nothing to evict - it must not fall through to a bare path
  // that would delete an unrelated key.
  // 没有 ID 就没有可清除的键，不能回退到不带 ID 的路径而删除无关键。
  deleted.length = 0;
  await invalidateMonitorDetail(fakeCache, 'https://status.example', {});
  equal('no ids evicts nothing', deleted.length, 0);

  const site = 'https://status.example/ops/polaris';
  await invalidatePublicCache(fakeCache, site);
  await invalidateMonitorDetail(fakeCache, site, { uuid: 'mon-1', numId: 7 });
  equal('mounted invalidation covers all known keys', deleted.length, 8);
  truthy('mounted invalidation leaves other sites alone', deleted.every(url => url.startsWith(site + '/api/')));
  const config = new Request('https://status.example/api/public/config');
  const mounted = publicCacheKey(config, undefined, '/ops/polaris')!;
  truthy('mounted cache reads and evictions agree', deleted.includes(mounted.url));
  equal('mounted read keeps its visibility revision', publicCacheKey(config, 'v1', '/ops/polaris')?.url, site + '/api/public/config?pageId=default&__visibility=v1');
}

{
  let d1Queries = 0;
  let rejectD1 = false;
  const db = {
    prepare(sql: string) {
      d1Queries++;
      if (rejectD1) throw new Error('R2 snapshot hit must not read D1');
      const statement = {
        bind: () => statement,
        all: async () => {
          let results: unknown[];
          if (sql.includes("id='public-visibility'")) results = [{ json: JSON.stringify({ revision: 'visibility-1' }) }];
          else if (sql.includes('FROM live_state')) results = [{ json: '{}' }];
          else if (/FROM (presentation_state|monitors|monitor_groups|agents)\b/.test(sql)) results = [];
          else throw new Error(`Unexpected snapshot query: ${sql}`);
          return { success: true, results, meta: { rows_read: results.length, rows_written: 0, duration: 0 } };
        },
      };
      return statement;
    },
  } as unknown as D1Database;
  const env = { DB: db, ADMIN_TOKEN: 'snapshot-fixture' } as Env;
  equal('unbound snapshot writer has a clean fallback', (await writePublicStatusSnapshot(env)).written, false);
  equal('unbound snapshot writer explains the fallback', JSON.stringify(await writePublicStatusSnapshot(env)), JSON.stringify({ written: false, reason: 'no_r2_binding' }));
  equal('unbound snapshot reader falls back', await readPublicStatusSnapshot(env), null);
  equal('unbound snapshot helpers do not query D1', d1Queries, 0);
  const fallback = await publicRoutes.request('https://status.example/api/public/status.json', undefined, env);
  equal('unbound snapshot route serves live JSON', fallback.status, 200);
  equal('live fallback identifies its source', fallback.headers.get('x-status-snapshot'), 'LIVE');
  equal('live fallback uses the public TTL', fallback.headers.get('cache-control'), PUBLIC_CACHE_CONTROL);
  const fallbackPayload = await fallback.json() as { now: number; monitors: unknown[] };
  truthy('live fallback keeps the status shape', typeof fallbackPayload.now === 'number' && Array.isArray(fallbackPayload.monitors));

  let stored: { key: string; body: string; options: R2PutOptions } | undefined;
  const bucket = {
    put: async (key: string, body: string, options: R2PutOptions) => { stored = { key, body, options }; },
    get: async (key: string) => {
      equal('snapshot reader uses the public object key', key, PUBLIC_STATUS_SNAPSHOT_KEY);
      if (!stored) return null;
      return { body: new Response(stored.body).body, customMetadata: stored.options.customMetadata, httpEtag: '"r2-object-etag"' };
    },
  } as unknown as R2Bucket;
  const r2Env = { ...env, THEMES: bucket };
  equal('absent R2 object falls back', await readPublicStatusSnapshot(r2Env), null);
  const now = 1760882400;
  equal('bound snapshot is written', (await writePublicStatusSnapshot(r2Env, now)).written, true);
  truthy('R2 put was called', stored);
  const snapshot = stored!;
  equal('snapshot object key is stable', snapshot.key, 'public/status.json');
  const httpMetadata = snapshot.options.httpMetadata as R2HTTPMetadata;
  equal('snapshot JSON has a charset', httpMetadata.contentType, 'application/json; charset=utf-8');
  equal('snapshot metadata has the public TTL', httpMetadata.cacheControl, PUBLIC_CACHE_CONTROL);
  equal('snapshot records visibility revision', snapshot.options.customMetadata?.visibilityRevision, 'visibility-1');
  equal('snapshot records generation time', snapshot.options.customMetadata?.generatedAt, String(now));
  const payload = JSON.parse(snapshot.body);
  equal('snapshot contains now', payload.now, now);
  equal('snapshot contains generated_at', payload.generated_at, now);
  equal('snapshot contains visibility_revision', payload.visibility_revision, 'visibility-1');
  truthy('snapshot contains the public monitor array', Array.isArray(payload.monitors));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(snapshot.body));
  const expectedEtag = `"${Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')}"`;
  equal('snapshot etag hashes the exact JSON body', snapshot.options.customMetadata?.etag, expectedEtag);
  await writePublicStatusSnapshot(r2Env, now);
  equal('identical content has a deterministic etag', stored!.options.customMetadata?.etag, expectedEtag);

  const beforeRead = d1Queries;
  rejectD1 = true;
  const hit = await readPublicStatusSnapshot(r2Env, { expectedVisibilityRevision: 'visibility-1' });
  equal('R2 snapshot hit returns 200', hit?.status, 200);
  equal('R2 response identifies its source', hit?.headers.get('x-status-snapshot'), 'R2');
  equal('R2 response keeps JSON content type', hit?.headers.get('content-type'), 'application/json; charset=utf-8');
  equal('R2 response has the public TTL', hit?.headers.get('cache-control'), PUBLIC_CACHE_CONTROL);
  equal('R2 response has the purge tag', hit?.headers.get('cache-tag'), 'public-status');
  equal('R2 response has the content etag', hit?.headers.get('etag'), expectedEtag);
  equal('R2 returns the stored JSON without rebuilding', await hit?.text(), snapshot.body);
  const notModified = await readPublicStatusSnapshot(r2Env, { ifNoneMatch: expectedEtag });
  equal('matching If-None-Match returns 304', notModified?.status, 304);
  equal('304 response has no body', await notModified?.text(), '');
  equal('304 response retains the etag', notModified?.headers.get('etag'), expectedEtag);
  equal('304 response retains the TTL', notModified?.headers.get('cache-control'), PUBLIC_CACHE_CONTROL);
  equal('weak etag validators match', (await readPublicStatusSnapshot(r2Env, { ifNoneMatch: `"other", W/${expectedEtag}` }))?.status, 304);
  equal('stale visibility revisions miss', await readPublicStatusSnapshot(r2Env, { expectedVisibilityRevision: 'visibility-2', ifNoneMatch: expectedEtag }), null);
  const routed = await publicRoutes.request('https://status.example/api/public/status.json', undefined, r2Env);
  equal('snapshot route returns the R2 hit', routed.headers.get('x-status-snapshot'), 'R2');
  equal('snapshot reads and route hits use zero D1 queries', d1Queries, beforeRead);

  rejectD1 = false;
  const errors: string[] = [];
  const originalError = console.error;
  console.error = (message: unknown) => { errors.push(String(message)); };
  try {
    const failingEnv = { ...env, THEMES: {
      put: async () => { throw new Error('fixture R2 write failed'); },
      get: async () => { throw new Error('fixture R2 read failed'); },
    } as unknown as R2Bucket };
    equal('R2 write errors do not escape', JSON.stringify(await writePublicStatusSnapshot(failingEnv, now)), JSON.stringify({ written: false, reason: 'write_failed' }));
    equal('R2 read errors fall back', await readPublicStatusSnapshot(failingEnv), null);
    truthy('R2 write errors are structured', errors.some(line => JSON.parse(line).event === 'r2_status_snapshot_write_failed'));
    truthy('R2 read errors are structured', errors.some(line => JSON.parse(line).event === 'r2_status_snapshot_read_failed'));
  } finally {
    console.error = originalError;
  }
}

console.log('public cache, redaction, and R2 status snapshots: passed');
