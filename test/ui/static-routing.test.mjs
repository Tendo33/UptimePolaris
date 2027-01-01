import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
const require = createRequire(import.meta.url);
const esbuild = require('../../frontend/node_modules/esbuild');
const source = readFileSync('frontend/src/routes/NotFoundRoute.tsx', 'utf8');
const part = source.slice(source.indexOf('function SetupAwareNotFound'), source.indexOf('export function NotFoundRoute'));
const code = esbuild.transformSync(part + '\nreturn SetupAwareNotFound;', { loader: 'tsx', jsx: 'transform' }).code;
let state, refreshed = 0;
const scope = {
  React: { createElement: (type, props) => ({ type, props }) },
  useAuth: () => ({ ...state, refresh: () => { refreshed++; } }),
  useLocation: () => ({ pathname: '/unknown/deep', search: '?from=bookmark' }),
  RouteLoading: 'RouteLoading', RouteError: 'RouteError', Navigate: 'Navigate',
};
const render = Function(...Object.keys(scope), code)(...Object.values(scope));
state = { session: null, sessionError: false };
assert.equal(render().type, 'RouteLoading');
state = { session: { needsSetup: true }, sessionError: false };
assert.deepEqual(render(), { type: 'Navigate', props: { to: '/setup', replace: true, state: { from: '/unknown/deep?from=bookmark' } } });
state = { session: { needsSetup: false }, sessionError: false };
assert.deepEqual(render(), { type: 'RouteError', props: { code: 'notFound' } });
state = { session: null, sessionError: true };
const failed = render();
assert.equal(failed.type, 'RouteError');
assert.equal(failed.props.code, 'render');
failed.props.onRetry();
assert.equal(refreshed, 1);
console.log('PASS unknown-page setup gate, configured 404 and retryable session failure');

// Use the same client modules for a root site and a nested site on the same origin.
// 在同一域名下分别加载根路径和子路径站点的前端模块。
const frontend = createRequire(resolve('frontend/package.json'));
const { createElement: h } = frontend('react');
const { renderToStaticMarkup } = frontend('react-dom/server');
const { MemoryRouter, Link } = frontend('react-router');
const bundle = esbuild.buildSync({
  stdin: { resolveDir: resolve('frontend/src'), contents: `
    export { appPath } from './lib/base-path';
    export { requestJson } from './api/client';
    export { publicConfigKey, fetchPublicConfig } from './config/api';
    export { pushEndpointUrl } from './admin/monitors/options';
    export { resolveSiteIconUrl } from './lib/icon-proxy';
    export { buildBadgeSnippets, buildFeedUrls, buildPrometheusConfig } from './lib/status-operations';
  ` },
  bundle: true, write: false, format: 'cjs', tsconfig: 'frontend/tsconfig.json',
}).outputFiles[0].text;
const clients = Function('module', 'window', 'document', 'fetch', bundle + '\nreturn module.exports;');
const theme = Function('window', 'document', 'fetch', readFileSync('frontend/public/polaris-theme-sdk.js', 'utf8'));
for (const base of ['', '/ops/polaris']) {
  const origin = 'https://status.example:8443';
  const site = origin + base;
  const requests = [], redirects = [];
  const location = { origin, pathname: base + '/server/42', search: '?preview=agent', replace: url => redirects.push(url) };
  const window = { location };
  const document = { documentElement: { dataset: { polarisBase: base } } };
  const fetch = async url => {
    requests.push(new URL(url, origin).href);
    return url.endsWith('/api/overview') ? Response.json({ error: 'setup_required' }, { status: 503 }) : Response.json({});
  };
  const client = clients({}, window, document, fetch);
  const html = renderToStaticMarkup(h(MemoryRouter, { initialEntries: [location.pathname], basename: client.appPath('/') },
    h(Link, { to: '/' }, 'Home'), h(Link, { to: '/admin' }, 'Admin')));
  assert.ok(html.includes(`href="${base}/"`) && html.includes(`href="${base}/admin"`), html);
  await client.fetchPublicConfig(client.publicConfigKey('east'));
  assert.equal(requests.pop(), site + '/api/public/config?view=agent&pageId=east&preview=agent');
  await client.requestJson('/api/auth/session');
  assert.equal(requests.pop(), site + '/api/auth/session');
  await assert.rejects(client.requestJson('/api/overview'), /setup_required/);
  location.pathname = base + '/setup';
  await assert.rejects(client.requestJson('/api/overview'), /setup_required/);
  assert.deepEqual(redirects, [base + '/setup']);
  assert.equal(client.resolveSiteIconUrl({ icon: base + '/api/public/icon' }), base + '/api/public/icon?v=3');
  assert.equal(client.pushEndpointUrl('id'), site + '/api/public/push/id');
  assert.equal(client.buildFeedUrls(site).atom, site + '/api/public/feed.atom');
  assert.ok(client.buildBadgeSnippets(site, {}, 'Up', '/').markdown.includes(site + '/api/public/badge/'));
  assert.ok(client.buildPrometheusConfig(site, false).includes('metrics_path: ' + base + '/metrics'));
  location.pathname = base + '/servers';
  theme(window, { currentScript: { src: site + '/polaris-theme-sdk.js', dataset: { capabilities: 'public.servers' } } }, fetch);
  await window.polarisTheme.read('servers');
  assert.equal(requests.pop(), site + '/api/public/servers?view=agent');
}
console.log('PASS root and mounted navigation, API calls, redirects, icons, integration URLs and theme SDK');
