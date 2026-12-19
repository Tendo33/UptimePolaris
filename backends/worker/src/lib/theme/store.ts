import { Hono } from 'hono';
import { parseThemeStoreRegistryText, THEME_STORE_LIMITS, ThemeStoreValidationError, themeStoreCatalogItem, themeStoreUrl, validateThemeStoreSources, type ThemeStoreError, type ThemeStoreItem, type ThemeStoreSource } from '../../../../../shared/theme-store';
import { isGitHubMirrorTarget, normalizeGitHubMirror, rewriteGitHubUrl, unwrapGitHubMirrorUrl } from '../../../../../shared/github-mirror';
import type { Env } from '../../types';
import { deploymentEnv } from '../db/setup-control';
import { readSetting } from '../settings/store';
import { validateSubscriptionDestination } from '../subscriptions/egress';
import { listThemes } from './registry';
import { readBoundedResponse } from './install';

interface StoreIndex {
  key: string;
  expiresAt: number;
  items: Array<{ item: ThemeStoreItem; sourceUrl: string }>;
  errors: ThemeStoreError[];
}
interface StoreCache { index?: StoreIndex; revision: number }
const cache = new WeakMap<object, StoreCache>();
const configKey = 'theme_store_sources';

function cacheState(env: Env): StoreCache {
  const key = deploymentEnv(env).CONFIG ?? deploymentEnv(env);
  let state = cache.get(key);
  if (!state) { state = { revision: 0 }; cache.set(key, state); }
  return state;
}

async function loadSources(env: Env): Promise<ThemeStoreSource[]> {
  const sources = await deploymentEnv(env).CONFIG?.get<ThemeStoreSource[]>(configKey, 'json') ?? [];
  return validateThemeStoreSources({ sources });
}

async function readRegistry(source: string, mirror = '') {
  let url = themeStoreUrl(source);
  const signal = AbortSignal.timeout(30_000);
  try {
    for (let redirects = 0; ; redirects++) {
      signal.throwIfAborted();
      await validateSubscriptionDestination(new URL(url));
      const useMirror = !!mirror && isGitHubMirrorTarget(url);
      const fetchUrl = useMirror ? rewriteGitHubUrl(url, mirror) : url;
      if (useMirror) await validateSubscriptionDestination(new URL(fetchUrl));
      const response = await fetch(fetchUrl, { redirect: 'manual', signal, headers: { accept: 'application/json' } });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        await response.body?.cancel();
        const location = response.headers.get('location');
        if (!location || redirects >= 3) throw new Error('redirect limit');
        const resolved = new URL(location, fetchUrl).href;
        if (useMirror) {
          const unwrapped = unwrapGitHubMirrorUrl(resolved, mirror);
          if (!unwrapped) throw new Error('redirect blocked');
          url = themeStoreUrl(unwrapped.canonical);
        } else {
          url = themeStoreUrl(resolved);
        }
        continue;
      }
      if (response.status !== 200) { await response.body?.cancel(); throw new Error('fetch failed'); }
      if (Number(response.headers.get('content-length')) > THEME_STORE_LIMITS.registryBytes) {
        await response.body?.cancel();
        throw new ThemeStoreValidationError('theme_store_registry_too_large');
      }
      let raw: Uint8Array;
      try { raw = await readBoundedResponse(response, THEME_STORE_LIMITS.registryBytes); }
      catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'too_large') throw new ThemeStoreValidationError('theme_store_registry_too_large');
        throw error;
      }
      let text: string;
      try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw); }
      catch { throw new ThemeStoreValidationError('theme_store_registry_invalid'); }
      return parseThemeStoreRegistryText(text);
    }
  } catch (error) {
    if (error instanceof ThemeStoreValidationError) throw error;
    throw new ThemeStoreValidationError('theme_store_fetch_failed');
  }
}

async function catalog(env: Env, sources: ThemeStoreSource[], refresh: boolean): Promise<StoreIndex> {
  const mirror = normalizeGitHubMirror(await readSetting(env, 'site.githubMirror')) ?? '';
  const state = cacheState(env), revision = state.revision;
  const key = JSON.stringify({ sources, mirror }), existing = state.index;
  if (!refresh && existing?.key === key && existing.expiresAt > Date.now()) return existing;
  const index: StoreIndex = { key, expiresAt: 0, items: [], errors: [] };
  for (const source of sources) {
    if (!source.enabled) continue;
    try {
      const registry = await readRegistry(source.url, mirror);
      index.items.push(...registry.themes.map(item => ({ item, sourceUrl: source.url })));
    } catch (error) {
      index.errors.push({ url: source.url, error: error instanceof ThemeStoreValidationError ? error.code : 'theme_store_fetch_failed' });
    }
  }
  index.expiresAt = Date.now() + THEME_STORE_LIMITS.cacheMs;
  if (state.revision === revision) state.index = index;
  return index;
}

export const themeStoreRoutes = new Hono<{ Bindings: Env }>();
themeStoreRoutes.get('/api/themes/store/sources', async c => c.json({ sources: await loadSources(c.env) }));
themeStoreRoutes.put('/api/themes/store/sources', async c => {
  let sources;
  try { sources = validateThemeStoreSources(await c.req.json().catch(() => null)); }
  catch (error) { if (error instanceof ThemeStoreValidationError) return c.json({ error: error.code }, 400); throw error; }
  const namespace = deploymentEnv(c.env).CONFIG;
  if (!namespace) return c.json({ error: 'theme_store_unavailable' }, 503);
  await namespace.put(configKey, JSON.stringify(sources));
  const state = cacheState(c.env);
  state.revision++;
  delete state.index;
  return c.json({ sources });
});
themeStoreRoutes.get('/api/themes/store', async c => {
  const sources = await loadSources(c.env), index = await catalog(c.env, sources, c.req.query('refresh') === '1');
  const installed = new Map((await listThemes(c.env)).filter(row => !row.deleting).map(row => [row.short, row.version]));
  return c.json({ sources, items: index.items.map(({ item, sourceUrl }) => themeStoreCatalogItem(item, sourceUrl, installed.get(item.short) ?? null)), errors: index.errors });
});
