import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { makeStoredZip } from './helpers/zip.mjs';

const config = JSON.parse(readFileSync('wrangler.jsonc', 'utf8'));
mkdirSync('artifacts/tmp', { recursive: true });
const directory = mkdtempSync(resolve('artifacts/tmp/static-assets-'));
const assets = {
  'index.html': '<!doctype html><html data-polaris-base=""><title>SPA shell</title><link href="/api/public/icon?v=3"><link href="/assets/app.css"><script src="/assets/app.js"></script><div id="root"></div>',
  '404.html': '<!doctype html><title>Not found</title><div data-http-status="404"></div>',
  '500.html': '<!doctype html><title>Page error</title><div data-http-status="500"></div>',
  '503.html': '<!doctype html><html data-polaris-base=""><title>Page error</title><div data-http-status="503"></div>',
  'assets/app.js': 'window.assetLoaded = true;',
  'assets/app.css': 'body { color: black; }',
  'assets/font.woff2': 'fixture-font',
  'assets/image.png': 'fixture-image',
  'polaris-theme-sdk.js': 'window.themeSDK = true;',
  'favicon.ico': 'fixture-icon',
  'api/shadow.html': '<title>Must not shadow the API</title>',
  'agent/private.bin': 'must not be served directly',
};
for (const [file, body] of Object.entries(assets)) {
  const path = join(directory, file);
  mkdirSync(resolve(path, '..'), { recursive: true });
  writeFileSync(path, body);
}
const bundle = await build({
  stdin: {
    resolveDir: process.cwd(),
    contents: `import worker from './backends/worker/src/index';
export { PublicApi } from './backends/worker/src/index';
import { pageErrorResponse } from './backends/worker/src/lib/http/page-errors';
export default { async fetch(request, env, ctx) {
  const path = new URL(request.url).pathname;
  const status = Number(path.split('/').at(-1));
  let response;
  if (/^\\/(?:admin|api)\\/error\\//.test(path)) {
    response = await pageErrorResponse(request, env, Response.json({error:'internal_error'}, {status, headers:{'cache-control':'private, no-store'}}));
  } else {
    response = await worker.fetch(request, env, ctx);
  }
  if (response.webSocket) return response;
  const headers = new Headers(response.headers);
  headers.set('x-worker-invoked', '1');
  return new Response(response.body, {status:response.status, headers});
}};`,
  },
  bundle: true, write: false, format: 'esm', platform: 'neutral', target: 'es2022',
  external: ['cloudflare:sockets', 'cloudflare:workers'], logLevel: 'error',
  plugins: [{ name: 'no-postgres', setup(builder) {
    builder.onResolve({ filter: /^postgres$/ }, () => ({ path: 'postgres', namespace: 'fixture' }));
    builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: 'export default function() { throw new Error("Unexpected database connection"); }' }));
  } }],
});
const options = {
  modules: true, script: bundle.outputFiles[0].text,
  compatibilityDate: config.compatibility_date, compatibilityFlags: config.compatibility_flags,
  kvNamespaces: { CONFIG: 'static-assets-config' },
  assets: {
    directory, binding: 'ASSETS',
    routerConfig: { has_user_worker: true, static_routing: { user_worker: config.assets.run_worker_first } },
    assetConfig: {
      html_handling: config.assets.html_handling,
      not_found_handling: config.assets.not_found_handling,
      has_static_routing: true,
    },
  },
};
const mf = new Miniflare(options);
const request = (path, init) => mf.dispatchFetch('http://localhost' + path, { redirect: 'manual', ...init });
try {
  for (const file of ['assets/app.js', 'assets/app.css', 'assets/font.woff2', 'assets/image.png', 'polaris-theme-sdk.js', 'favicon.ico']) {
    const response = await request('/' + file);
    assert.equal(response.status, 200, file);
    assert.equal(response.headers.get('x-worker-invoked'), null, file);
    assert.equal(await response.text(), assets[file]);
  }
  for (const path of ['/unknown-page', '/unknown/nested', '/index.html', '/404', '/500', '/503']) {
    const response = await request(path, { headers: { accept: 'text/html', 'sec-fetch-mode': 'navigate' } });
    assert.equal(response.headers.get('x-worker-invoked'), null, path);
    assert.ok([200, 307].includes(response.status), path + ': ' + response.status);
    if (response.status === 200) assert.match(await response.text(), /SPA shell|data-http-status/);
  }
  for (const path of ['/', '/admin', '/admin/settings', '/login', '/login/', '/setup', '/setup/', '/monitor/one', '/status/main', '/server/one', '/theme/a/b/c/d/e/app.js', '/polaris-maintenance.js', '/agent/private.bin', '/api', '/api/shadow', '/api/public/maintenance', '/__scheduled']) {
    const response = await request(path, { headers: { accept: 'text/html', 'sec-fetch-mode': 'navigate' } });
    assert.equal(response.headers.get('x-worker-invoked'), '1', path);
    if (['/', '/admin', '/login', '/monitor/one'].includes(path)) {
      assert.equal(response.status, 302, path);
      assert.equal(response.headers.get('location'), '/setup', path);
    }
    if (path.startsWith('/api') && path !== '/api/public/icon') {
      assert.match(response.headers.get('content-type'), /application\/json/, path);
    }
    if (path === '/setup' || path === '/setup/') assert.match(await response.text(), /SPA shell/);
  }
  for (const status of [404, 500, 502, 503, 504]) {
    const response = await request('/admin/error/' + status, { headers: { accept: 'text/html' } });
    assert.equal(response.status, status);
    assert.match(response.headers.get('content-type'), /text\/html/);
    assert.match(response.headers.get('cache-control'), /no-store/);
    assert.match(await response.text(), new RegExp('data-http-status="' + (status === 404 ? 404 : status === 500 ? 500 : 503) + '"'));
    const head = await request('/admin/error/' + status, { method: 'HEAD', headers: { accept: 'text/html' } });
    assert.equal(head.status, status);
    assert.equal(await head.text(), '');
    const api = await request('/api/error/' + status, { headers: { accept: 'text/html' } });
    assert.equal(api.status, status);
    assert.deepEqual(await api.json(), { error: 'internal_error' });
  }
  const namespace = await mf.getKVNamespace('CONFIG');
  await namespace.put('database', JSON.stringify({ invalid: true }));
  const unavailable = await request('/', { headers: { accept: 'text/html' } });
  assert.equal(unavailable.status, 503);
  assert.match(await unavailable.text(), /data-http-status="503"/);
  const unavailableApi = await request('/api/auth/session', { headers: { accept: 'text/html' } });
  assert.equal(unavailableApi.status, 503);
  assert.deepEqual(await unavailableApi.json(), { error: 'database_configuration_failed' });
  const availableAsset = await request('/assets/app.js');
  assert.equal(availableAsset.status, 200);
  assert.equal(availableAsset.headers.get('x-worker-invoked'), null);
  const json = await request('/admin/error/503', { headers: { accept: 'application/json' } });
  assert.deepEqual(await json.json(), { error: 'internal_error' });
  const post = await request('/admin/error/503', { method: 'POST', headers: { accept: 'text/html' } });
  assert.deepEqual(await post.json(), { error: 'internal_error' });
  console.log('PASS asset bypass, SPA fallback, setup redirects, dynamic routing, static error HTML and API boundaries');
} finally {
  await mf.dispose();
}

// Exercise the same Worker-first routing used by prefixed deployments, with a fresh D1.
// 使用子路径部署的 Worker 优先路由和空 D1，验证从初始化到退出的完整流程。
const base = '/ops/polaris';
const mounted = new Miniflare({
  ...options,
  kvNamespaces: { CONFIG: 'mounted-config' },
  d1Databases: { DB: 'mounted-db' },
  r2Buckets: { THEMES: 'mounted-themes' },
  analyticsEngineDatasets: { UPTIME: { dataset: 'mounted' } },
  bindings: { POLARIS_BASE_PATH: base + '/', ADMIN_TOKEN: 'mounted-test', PBKDF2_ITERATIONS: '5000' },
  assets: {
    ...options.assets,
    routerConfig: { has_user_worker: true, invoke_user_worker_ahead_of_assets: true },
    assetConfig: { ...options.assets.assetConfig, has_static_routing: false },
  },
});
const origin = 'http://localhost';
const visit = (path, init) => mounted.dispatchFetch(origin + path, { redirect: 'manual', ...init });
const navigate = { headers: { accept: 'text/html', 'sec-fetch-mode': 'navigate' } };
const checkShell = async path => {
  const response = await visit(base + path, navigate);
  assert.equal(response.status, 200, path);
  assert.equal(response.headers.get('x-worker-invoked'), '1');
  assert.equal(response.headers.has('etag'), false);
  const html = await response.text();
  for (const part of [`data-polaris-base="${base}"`, `href="${base}/api/public/icon?v=3"`, `href="${base}/assets/app.css"`, `src="${base}/assets/app.js"`]) {
    assert.ok(html.includes(part), `${path} missing ${part}`);
  }
};
try {
  for (const path of ['/', '/api/auth/session', '/assets/app.js', base + '-other/admin', base + '//api/overview']) {
    assert.equal((await visit(path, navigate)).status, 404, path);
  }
  const redirect = await visit(base + '?page=1', navigate);
  assert.equal(redirect.status, 308);
  assert.equal(redirect.headers.get('location'), base + '/?page=1');
  const first = await visit(base + '/admin/settings', navigate);
  assert.equal(first.status, 302);
  assert.equal(first.headers.get('location'), base + '/setup');
  assert.equal((await visit(base + '/api/overview')).status, 503);
  await checkShell('/setup');
  for (const file of ['assets/app.js', 'assets/app.css', 'assets/font.woff2']) {
    const response = await visit(base + '/' + file);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), assets[file]);
  }
  const icon = await visit(base + '/api/public/icon?v=3');
  assert.match(icon.headers.get('content-type'), /image\/svg/);
  let cookie = '';
  const write = (path, body, method = 'POST') => visit(base + path, {
    method, headers: { origin, 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body),
  });
  const account = { username: 'mounted-owner', password: 'local-mount-fixture' };
  const setup = await write('/api/auth/setup', { ...account, credential: 'mounted-test' });
  assert.equal(setup.status, 200, await setup.text());
  const session = response => {
    const header = response.headers.get('set-cookie');
    assert.ok(header?.includes('Path=' + base + '/;'), 'cookie must use mount path');
    return header.split(';')[0];
  };
  cookie = session(setup);
  const sharedHost = { cookie: cookie + '; polaris_session=root-site-cookie' };
  assert.equal((await visit(base + '/api/overview', { headers: sharedHost })).status, 200,
    'a root site cookie must not mask the mounted session');
  const configResponse = await visit(base + '/api/public/config');
  assert.equal(configResponse.status, 200);
  assert.match(configResponse.headers.get('cache-tag'), /public-config/);
  const publicConfig = await configResponse.json();
  assert.equal(publicConfig.siteMeta.icon, base + '/api/public/icon');
  assert.equal(publicConfig.config.icon, base + '/api/public/icon');
  assert.equal((await visit(base + '/api/public/config')).headers.get('x-public-cache'), 'HIT');
  for (const path of ['/', '/admin/settings', '/login', '/monitor/1', '/servers', '/unknown/nested']) await checkShell(path);
  assert.equal((await visit(base + '/api/overview', { headers: { cookie } })).status, 200);
  assert.equal((await visit(base + '/api/overview')).status, 401);
  assert.equal((await visit(base + '/agent/private.bin')).status, 404);
  const create = await write('/api/admin/agents', { name: 'Mounted agent' });
  assert.equal(create.status, 201);
  const agent = await create.json();
  const upgrade = await visit(base + '/api/public/agent/' + agent.token, { headers: { upgrade: 'websocket' } });
  assert.equal(upgrade.status, 101);
  upgrade.webSocket.accept();
  upgrade.webSocket.close(1000);

  const installed = await visit(base + '/api/themes/install', {
    method: 'POST', headers: { origin, cookie, 'content-type': 'application/zip' },
    body: makeStoredZip({
      'polaris-theme.json': JSON.stringify({
        schema: 2, id: 'mounted-theme', short: 'mounted', name: 'Mounted theme', version: '1.0.0',
        themes: [{ id: 'monitor', name: 'Monitor', target: 'monitor', entry: 'index.html', capabilities: ['public.config'], options: [] }],
      }),
      'index.html': '<html><head></head><body><script src="/assets/app.js"></script></body></html>',
      'assets/app.js': 'window.image="/assets/icon.png"',
      'assets/icon.png': 'theme icon',
    }),
  });
  const info = await installed.json();
  assert.equal(installed.status, 200, JSON.stringify(info));
  const themeRoot = base + '/theme/' + info.prefix.split('/').map(encodeURIComponent).join('/') + '/';
  const presentation = await (await visit(base + '/api/admin/presentation', { headers: { cookie } })).json();
  presentation.config.pages.monitor.theme = { short: info.short, version: info.versionKey, theme: 'monitor' };
  const apply = await write('/api/admin/presentation', { config: presentation.config, revision: presentation.revision }, 'PUT');
  assert.equal(apply.status, 200, await apply.text());
  const themed = await (await visit(base + '/', navigate)).text();
  for (const part of [`<base href="${themeRoot}">`, `src="${base}/polaris-theme-sdk.js"`, `src="${base}/polaris-maintenance.js"`, 'src="assets/app.js"']) {
    assert.ok(themed.includes(part), `theme missing ${part}`);
  }
  assert.equal(await (await visit(themeRoot + 'assets/app.js')).text(), `window.image="${themeRoot}assets/icon.png"`);
  assert.equal(await (await visit(themeRoot + 'assets/icon.png')).text(), 'theme icon');
  await checkShell('/admin');
  assert.equal((await (await visit(base + '/api/public/config')).json()).theme.short, 'mounted');

  const maintenance = await write('/api/admin/settings', { 'maintenance.enabled': true }, 'PUT');
  assert.equal(maintenance.status, 200, await maintenance.text());
  const detail = await visit(base + '/monitor/2', navigate);
  assert.equal(detail.headers.get('location'), base + '/');
  const home = await (await visit(base + '/', navigate)).text();
  assert.ok(home.includes(`href="${base}/login"`) && home.includes(`src="${base}/polaris-maintenance.js"`));
  const logout = await write('/api/auth/logout', {});
  assert.equal(logout.status, 200);
  session(logout);
  assert.equal((await visit(base + '/api/overview', { headers: { cookie } })).status, 401);
  cookie = '';
  const login = await write('/api/auth/login', account);
  assert.equal(login.status, 200);
  cookie = session(login);
  assert.equal((await visit(base + '/api/overview', { headers: { cookie } })).status, 200);
  const namespace = await mounted.getKVNamespace('CONFIG');
  await namespace.put('database', JSON.stringify({ invalid: true }));
  const unavailable = await visit(base + '/admin', navigate);
  assert.equal(unavailable.status, 503);
  assert.ok((await unavailable.text()).includes(`data-polaris-base="${base}"`));
  console.log('PASS mounted Worker, D1 setup, assets, sessions, Agent WebSocket, R2 themes, maintenance and error pages');
} finally {
  await mounted.dispose();
}
