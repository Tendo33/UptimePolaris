import type { Env } from '../../types';
import { PUBLIC_CACHE_CONTROL, publicVisibilityRevision } from './cache';
import { buildPublicStatusPayload } from './status';

export const PUBLIC_STATUS_SNAPSHOT_KEY = 'public/status.json';

export async function writePublicStatusSnapshot(env: Env, now?: number): Promise<
  { written: true } | { written: false; reason: 'no_r2_binding' | 'write_failed' }
> {
  if (!env.THEMES) return { written: false, reason: 'no_r2_binding' };
  try {
    const nowSec = Math.floor(now ?? Date.now() / 1000);
    const visibilityRevision = await publicVisibilityRevision(env);
    const payload = await buildPublicStatusPayload(env, new Request('https://status-snapshot.invalid/api/public/status'));
    const body = JSON.stringify({ ...payload, now: nowSec, generated_at: nowSec, visibility_revision: visibilityRevision });
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body));
    const etag = `"${Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')}"`;
    await env.THEMES.put(PUBLIC_STATUS_SNAPSHOT_KEY, body, {
      httpMetadata: {
        contentType: 'application/json; charset=utf-8',
        cacheControl: PUBLIC_CACHE_CONTROL,
      },
      customMetadata: { visibilityRevision, generatedAt: String(nowSec), etag },
    });
    return { written: true };
  } catch (error) {
    console.error(JSON.stringify({ event: 'r2_status_snapshot_write_failed', key: PUBLIC_STATUS_SNAPSHOT_KEY, err: String(error) }));
    return { written: false, reason: 'write_failed' };
  }
}

export async function readPublicStatusSnapshot(
  env: Env,
  options: { expectedVisibilityRevision?: string; ifNoneMatch?: string | null } = {},
): Promise<Response | null> {
  if (!env.THEMES) return null;
  try {
    const object = await env.THEMES.get(PUBLIC_STATUS_SNAPSHOT_KEY);
    if (!object || options.expectedVisibilityRevision !== undefined && object.customMetadata?.visibilityRevision !== options.expectedVisibilityRevision) return null;
    const etag = object.customMetadata?.etag ?? object.httpEtag;
    const headers = new Headers({
      'content-type': 'application/json; charset=utf-8',
      'cache-control': PUBLIC_CACHE_CONTROL,
      'cache-tag': 'public-status',
      etag,
      'x-status-snapshot': 'R2',
    });
    const matches = options.ifNoneMatch?.split(',').some(value => {
      const tag = value.trim();
      return tag === '*' || tag.replace(/^W\//, '') === etag;
    });
    return new Response(matches ? null : object.body, { status: matches ? 304 : 200, headers });
  } catch (error) {
    console.error(JSON.stringify({ event: 'r2_status_snapshot_read_failed', key: PUBLIC_STATUS_SNAPSHOT_KEY, err: String(error) }));
    return null;
  }
}
