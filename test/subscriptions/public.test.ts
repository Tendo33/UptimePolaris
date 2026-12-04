import assert from 'node:assert/strict';
import { Miniflare } from 'miniflare';
import { api } from '../../backends/worker/src/api';
import { bootstrapSchema } from '../../backends/worker/src/lib/db/bootstrap';
import { getDB, withDBScope } from '../../backends/worker/src/lib/db/factory';
import { loadPresentation, savePresentation } from '../../backends/worker/src/lib/presentation/store';
import { publicCacheKey, publicVisibilityRevision } from '../../backends/worker/src/lib/public/cache';
import { newSubscriptionItem } from '../../backends/worker/src/lib/subscriptions/runtime';
import { SubscriptionStore } from '../../backends/worker/src/lib/subscriptions/store';
import { writeSettings } from '../../backends/worker/src/lib/settings/store';
import type { Env } from '../../backends/worker/src/types';
import { mergeSubscriptionItem } from '../../shared/subscription-runtime';
import { subscriptionNotifications, subscriptionRuntime, type Subscription, type SubscriptionCategory, type SubscriptionSourceItem } from '../../shared/subscriptions';

const mf = new Miniflare({ modules: true, script: 'export default {fetch(){return new Response("ok")}}', compatibilityDate: '2025-01-01', d1Databases: ['DB'], kvNamespaces: ['CONFIG'] });
const originalCaches = Object.getOwnPropertyDescriptor(globalThis, 'caches');
const cached = new Map<string, Response>(), deleted: string[] = [];
Object.defineProperty(globalThis, 'caches', { configurable: true, value: { default: {
  async match(key: Request) { return cached.get(key.url)?.clone(); },
  async put(key: Request, response: Response) { cached.set(key.url, response.clone()); },
  async delete(key: Request) { deleted.push(key.url); return cached.delete(key.url); },
} } });
try {
  const env = { DB: await mf.getD1Database('DB'), CONFIG: await mf.getKVNamespace('CONFIG'), UPTIME: { writeDataPoint() {} }, DATABASE_TYPE: 'd1', PBKDF2_ITERATIONS: '5000', ADMIN_TOKEN: 'public-visibility-fixture-token', AUTOMATIC_NOTIFICATIONS_DISABLED: 'true' } as unknown as Env;
  await bootstrapSchema(env);
  await withDBScope(env, async env => {
    const request = async (method: string, path: string, body: unknown, admin: boolean, want: number) => {
      const tasks: Promise<unknown>[] = [];
      const response = await api.fetch(new Request(`https://fixture.test${path}`, { method, headers: { 'content-type': 'application/json', ...(admin ? { authorization: `Bearer ${env.ADMIN_TOKEN}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) }), env, { waitUntil(task: Promise<unknown>) { tasks.push(task); } } as ExecutionContext);
      const value = response.headers.get('content-type') === 'image/png' ? new Uint8Array(await response.arrayBuffer()) : await response.json() as any;
      await Promise.all(tasks);
      assert.equal(response.status, want, `${method} ${path}: ${JSON.stringify(value)}`);
      assert.equal(response.headers.get('cache-control'), 'private, no-store', path);
      if (want === 404) assert.equal(value.error, 'not_found');
      return value;
    };
    await request('POST', '/api/auth/setup', { credential: env.ADMIN_TOKEN, username: 'public-owner', password: 'public-visibility-fixture-password' }, false, 200);
    const presentation = await loadPresentation(env);
    await savePresentation(env, { ...presentation.config, aiEnabled: true, aiOnMonitorPage: true }, presentation.revision);
    await writeSettings(env, { 'site.syncMonitorIcons': true });
    const store = new SubscriptionStore(getDB(env)), stamp = Math.floor(Date.now() / 1000);
    const png = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
    for (const category of ['website', 'model'] as SubscriptionCategory[]) {
      for (const id of ['main', 'control', 'other-category']) {
        const kind = id === 'other-category' ? category === 'website' ? 'model' : 'website' : category;
        const subscription: Subscription = { id, name: id, category: kind, enabled: true, archivedAt: null, isPublic: true, autoSubscribe: false, revision: crypto.randomUUID(), syncRevision: 'v1', intervalSec: 60, staleAfterSec: 300, sourceUrl: null, sourcePageUrl: 'https://status.example.com/', runtime: subscriptionRuntime(), notifications: subscriptionNotifications(), configId: 'fixture', templateName: 'fixture', templateVersion: '1', origin: 'local', createdAt: stamp, updatedAt: stamp };
        const items = Array.from({ length: id === 'main' ? 5 : 1 }, (_, i) => {
          const itemId = `${id}-${String.fromCharCode(97 + i)}`;
          const source: SubscriptionSourceItem = { sourceItemId: itemId, name: itemId, mode: 'snapshot', group: null, url: null, modelId: null, provider: null, protocol: null, observation: { status: 'up', fetchedAt: stamp, observedAt: null, changedAt: null, latencyMs: null, reason: null }, recent: [], availability: null };
          return { ...mergeSubscriptionItem(newSubscriptionItem(source, subscription, i !== 3), source, 'v1', stamp), id: itemId, isPublic: i !== 2, sortOrder: i, muted: i === 1, removedAt: i === 4 ? stamp : null };
        });
        await store.create(subscription, [], items);
      }
      await store.putDocument('icon', 'main', { source: 'https://status.example.com/', bytes: Buffer.from(png).toString('base64'), contentType: 'image/png', checkedAt: stamp }, 'main');
      const path = '/api/admin/subscriptions/main';
      let row = (await request('GET', path, undefined, true, 200)).subscription as Subscription;
      const patch = async (changes: Record<string, unknown>) => {
        const revision = await publicVisibilityRevision(env);
        deleted.length = 0;
        row = (await request('PATCH', path, { ...changes, revision: row.revision }, true, 200)).subscription;
        assert.notEqual(await publicVisibilityRevision(env), revision, 'subscription writes rotate the public cache generation');
        assert.deepEqual(deleted.sort(), [
          'https://fixture.test/api/public/status',
          'https://fixture.test/api/public/status.json',
          'https://fixture.test/api/public/config?pageId=default',
          'https://fixture.test/api/public/monitors?pageId=default',
          'https://fixture.test/api/public/servers',
        ].sort());
      };
      const check = async (visible: boolean) => {
        const wantIds = visible ? ['control-a', 'main-a', 'main-b'] : ['control-a'];
        const variants = category === 'website' ? ['', 'preview=monitor'] : ['view=ai', 'preview=monitor', 'preview=ai'];
        for (const variant of variants) {
          const admin = variant.startsWith('preview=');
          const base = `/api/public/subscriptions/items?category=${category}&${variant}`;
          const ids: string[] = [];
          for (let offset = 0; offset <= wantIds.length; offset++) {
            const result = await request('GET', `${base}&limit=1&offset=${offset}`, undefined, admin, 200);
            assert.equal(result.total, wantIds.length);
            assert.equal(result.items.length, Math.min(1, wantIds.length - offset));
            assert.equal(result.nextOffset, offset + 1 < wantIds.length ? offset + 1 : null);
            ids.push(...result.items.map((item: { id: string }) => item.id));
          }
          assert.deepEqual(ids, wantIds);
          for (const id of ['main-a', 'main-b', 'main-c', 'main-d', 'main-e']) {
            const status = visible && ['main-a', 'main-b'].includes(id) ? 200 : 404;
            for (const tail of ['', '/history']) {
              const result = await request('GET', `/api/public/subscriptions/items/${id}${tail}?${variant}`, undefined, admin, status);
              if (status === 200) {
                if (tail) assert.equal(result.recent.length, 1);
                else assert.equal(result.item.id, id);
              }
            }
          }
          const icon = await request('GET', `/api/public/subscriptions/icons/main?${variant}`, undefined, admin, visible ? 200 : 404);
          if (visible) assert.deepEqual(icon, png);
        }
        assert.equal((await request('GET', path, undefined, true, 200)).subscription.enabled, row.enabled);
        const adminItems = await request('GET', `${path}/items`, undefined, true, 200);
        assert.equal(adminItems.total, 5); assert.equal(adminItems.items.length, 5);
        await request('GET', `${path}/items/main-a/history`, undefined, true, 200);
        assert.deepEqual(await request('GET', `${path}/icon`, undefined, true, 200), png);
        assert.ok([...cached.keys()].every(key => !new URL(key).pathname.startsWith('/api/public/subscriptions/')), 'subscription reads never enter the shared cache');
      };
      await check(true);
      const initialRevision = row.revision;
      const statusKey = publicCacheKey(new Request('https://fixture.test/api/public/status'), await publicVisibilityRevision(env))!;
      cached.set(statusKey.url, Response.json({ stale: true }));
      await patch({ enabled: false });
      await check(false);
      const summary = await request('GET', `/api/admin/subscriptions?category=${category}&health=paused`, undefined, true, 200);
      assert.equal(summary.total, 1); assert.equal(summary.summary.paused, 1); assert.equal(summary.items[0].id, 'main');
      const revision = await publicVisibilityRevision(env);
      deleted.length = 0;
      await request('PATCH', path, { revision: initialRevision, enabled: true }, true, 409);
      assert.equal(await publicVisibilityRevision(env), revision); assert.deepEqual(deleted, []);
      const response = await api.fetch(new Request('https://fixture.test/api/public/status'), env, { waitUntil() {} } as unknown as ExecutionContext);
      assert.equal(response.status, 200); assert.equal(response.headers.get('x-public-cache'), 'MISS');
      assert.equal((await response.json() as any).stale, undefined);
      await patch({ name: 'Edited while paused' });
      await check(false);
      await patch({ enabled: true });
      await check(true);
      for (const changes of [{ isPublic: false }, { isPublic: true }, { archived: true }, { archived: false }, { enabled: true }]) {
        await patch(changes);
        await check(row.enabled && row.isPublic && row.archivedAt === null);
      }
      await request('GET', `/api/public/subscriptions/items?category=${category}&preview=monitor`, undefined, false, 401);
      for (const tail of ['', '/history']) await request('GET', `/api/public/subscriptions/items/missing${tail}`, undefined, false, 404);
      for (const subscription of await store.list()) await store.remove(subscription);
      console.log(`PASS ${category} public subscriptions: pause/resume, counts, pagination, detail/history/icons, admin access, preview and cache invalidation`);
    }
  });
} finally {
  if (originalCaches) Object.defineProperty(globalThis, 'caches', originalCaches);
  else Reflect.deleteProperty(globalThis, 'caches');
  await mf.dispose();
}
