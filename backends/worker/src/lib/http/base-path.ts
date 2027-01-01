import { normalizeBasePath } from '../../../../../shared/base-path';
import type { Env } from '../../types';

export function basePath(env: Env): string {
  return (env.POLARIS_BASE_PATH ?? '').replace(/\/$/, '');
}

// Only the external entry point removes the mount, before both routing and authorization.
// 只在外部入口去掉挂载前缀，让路由和鉴权看到相同的路径。
export function unmount(request: Request, env: Env): Request | Response {
  const base = normalizeBasePath(env.POLARIS_BASE_PATH);
  if (base === '') return request;
  if (base === null) {
    return Response.json({ error: 'invalid_base_path' }, { status: 500 });
  }
  const url = new URL(request.url);
  if (url.pathname === base) return new Response(null, { status: 308, headers: { location: base + '/' + url.search } });
  if (!url.pathname.startsWith(base + '/') || url.pathname.includes('//')) return new Response('Not found', { status: 404 });
  url.pathname = url.pathname.slice(base.length);
  return new Request(url, request);
}

export async function fetchAsset(request: Request, env: Env): Promise<Response> {
  if (!env.ASSETS) return new Response('not found', { status: 404 });
  const base = basePath(env);
  if (!base) return env.ASSETS.fetch(request);
  const response = await env.ASSETS.fetch(request);
  const location = response.headers.get('location');
  if (location && response.status >= 300 && response.status < 400) {
    const target = new URL(location, request.url);
    if (target.origin !== new URL(request.url).origin) return response;
    const headers = new Headers(response.headers);
    headers.set('location', base + target.pathname + target.search + target.hash);
    return new Response(response.body, { status: response.status, headers });
  }
  if (!response.headers.get('content-type')?.startsWith('text/html')) return response;
  const headers = new Headers(response.headers);
  for (const key of ['content-length', 'content-encoding', 'etag']) headers.delete(key);
  const html = request.method === 'HEAD' ? null : (await response.text())
    .replace('data-polaris-base=""', `data-polaris-base="${base}"`)
    .replace(/(src|href)="\/(?=assets\/|api\/public\/icon)/g, `$1="${base}/`);
  return new Response(html, { status: response.status, headers });
}
