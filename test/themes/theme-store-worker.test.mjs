import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { workerBundlePlugins } from '../helpers/bundle-worker.mjs';
import { applyD1Migrations } from '../helpers/apply-d1-migrations.mjs';
import { makeStoredZip } from '../helpers/zip.mjs';

const fixture = JSON.parse(readFileSync('test/fixtures/theme-store.json', 'utf8'));
const capabilities = JSON.parse(readFileSync('test/fixtures/agent-capabilities.json', 'utf8'));
const official = 'https://raw.githubusercontent.com/XingLingQAQ/UptimePolaris-Themes/main/registry.json';
const custom = 'https://themes.polaris.dev/custom.json';
const failing = 'https://themes.polaris.dev/failing.json';
const disabled = 'https://themes.polaris.dev/disabled.json';
const token = 'theme-store-test-admin';
const entry = `
import { api } from './backends/worker/src/api';
let responses = {}, calls = [], clock = 1800000000000;
Date.now = () => clock;
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  calls.push({ url: url.href, redirect: init.redirect, deadline: !!init.signal });
  if (url.hostname === 'cloudflare-dns.com') {
    const name = url.searchParams.get('name');
    const data = name === 'private.polaris.dev' ? '10.0.0.1' : '93.184.216.34';
    return Response.json({ Status: 0, Answer: url.searchParams.get('type') === 'A' ? [{type:1,data}] : [] });
  }
  const row = responses[url.href];
  if (!row) throw new Error('unexpected external fetch');
  const body = row.base64 ? Uint8Array.from(atob(row.base64), c => c.charCodeAt(0)) : row.body ?? '';
  return new Response(body, { status: row.status ?? 200, headers: row.headers });
};
export default { async fetch(request, env, ctx) {
  const url = new URL(request.url);
  if (url.pathname === '/__fixture/config') {
    const body = await request.json();
    if (body.responses) responses = body.responses;
    if (body.clock !== undefined) clock = body.clock;
    if (body.reset) calls = [];
    return Response.json({ok:true});
  }
  if (url.pathname === '/__fixture/calls') return Response.json(calls);
  return api.fetch(request, env, ctx);
}};
`;
const bundled = await build({ stdin: { contents: entry, resolveDir: process.cwd(), loader: 'ts' }, bundle: true, write: false, format: 'esm', platform: 'neutral', target: 'es2022', plugins: workerBundlePlugins(), logLevel: 'error' });
const mf = new Miniflare({ modules: true, script: bundled.outputFiles[0].text, compatibilityDate: '2025-01-01', compatibilityFlags: ['nodejs_compat'], d1Databases: { DB: 'theme-store' }, kvNamespaces: { CONFIG: 'theme-store-config' }, r2Buckets: { THEMES: 'theme-store-assets' }, bindings: { ADMIN_TOKEN: token } });
const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
async function request(path, { method = 'GET', body, admin = true, status = 200, raw } = {}) {
  const response = await mf.dispatchFetch('https://polaris.test' + path, { method, headers: { ...(admin ? headers : { 'content-type': 'application/json' }), ...(raw ? { 'content-type': 'application/zip' } : {}) }, ...(raw ? { body: raw } : body === undefined ? {} : { body: JSON.stringify(body) }) });
  const value = await response.json();
  assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(value)}`);
  if (path.startsWith('/api/themes/')) {
    for (const [key, expected] of Object.entries({ 'cache-control': 'private, no-store', 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin' })) assert.equal(response.headers.get(key), expected, key);
  }
  return value;
}
const config = body => request('/__fixture/config', { method: 'POST', body });
const calls = async url => (await request('/__fixture/calls')).filter(row => row.url === url);
const save = sources => request('/api/themes/store/sources', { method: 'PUT', body: { sources } });
const catalog = refresh => request('/api/themes/store' + (refresh ? '?refresh=1' : ''));
const packageBytes = (id, version = '1.0.0') => makeStoredZip({
  'polaris-theme.json': JSON.stringify({ schema: 2, id, short: id, name: id, version, themes: [{ id: 'monitor', name: 'Monitor', target: 'monitor', entry: 'index.html', capabilities: [], options: [] }] }),
  'index.html': '<!doctype html><html><head></head><body>Fixture</body></html>',
});

try {
  const db = await mf.getD1Database('DB');
  await applyD1Migrations(db);
  for (const [method, path] of [['GET', '/api/themes/store'], ['GET', '/api/themes/store/sources'], ['PUT', '/api/themes/store/sources']]) {
    assert.equal((await request(path, { method, ...(method === 'PUT' ? { body: { sources: [] } } : {}), admin: false, status: 401 })).error, 'unauthorized');
  }
  assert.deepEqual(await request('/api/themes/store/sources'), { sources: [{ url: official, name: 'Uptime Polaris', enabled: true, builtin: true }] });
  const sources = [{ url: custom, name: 'Custom', enabled: true }, { url: failing, enabled: true }, { url: disabled, enabled: false }];
  const saved = await save(sources);
  assert.deepEqual(await request('/api/themes/store/sources'), saved);
  const namespace = await mf.getKVNamespace('CONFIG');
  assert.deepEqual(await namespace.get('theme_store_sources', 'json'), saved.sources);
  for (const body of [null, {}, { sources: [{ url: 'https://127.0.0.1/a', enabled: true }] }, { sources: [{ url: 'https://host.internal/a', enabled: true }] }, { sources: [{ ...sources[0], builtin: true }] }, { sources: [sources[0], sources[0]] }, { sources: Array.from({ length: 11 }, (_, i) => ({ url: `https://themes.polaris.dev/${i}`, enabled: true })) }]) {
    await request('/api/themes/store/sources', { method: 'PUT', body, status: 400 });
    assert.deepEqual(await request('/api/themes/store/sources'), saved);
    assert.deepEqual(await namespace.get('theme_store_sources', 'json'), saved.sources);
  }
  await request('/api/themes/install', { method: 'POST', raw: packageBytes('fixture') });
  const customRegistry = structuredClone(fixture.registry);
  customRegistry.themes[0].id = customRegistry.themes[0].short = 'custom';
  const responses = { [official]: { body: JSON.stringify(fixture.registry) }, [custom]: { body: JSON.stringify(customRegistry) }, [failing]: { status: 503 } };
  await config({ responses, reset: true });
  let result = await catalog();
  assert.equal(result.items.length, 2);
  assert.deepEqual(result.items[0], { ...fixture.registry.themes[0], sha256: fixture.registry.themes[0].sha256.toLowerCase(), installed: true, installedVersion: '1.0.0', updateAvailable: true, sourceUrl: official });
  assert.deepEqual(result.errors, [{ url: failing, error: 'theme_store_fetch_failed' }]);
  assert.deepEqual(result.sources, saved.sources);
  assert.deepEqual(result.items.map(({ installed, installedVersion, updateAvailable, sourceUrl }) => ({ installed, installedVersion, updateAvailable, sourceUrl })), [
    { installed: true, installedVersion: '1.0.0', updateAvailable: true, sourceUrl: official },
    { installed: false, installedVersion: null, updateAvailable: false, sourceUrl: custom },
  ]);
  assert.equal((await calls(disabled)).length, 0);
  assert.ok((await request('/__fixture/calls')).every(row => row.redirect === 'manual' && row.deadline));
  assert.equal((await calls(official)).length, 1);
  await request('/api/themes/install', { method: 'POST', raw: packageBytes('fixture', '2.0.0') });
  result = await catalog();
  assert.equal(result.items[0].installedVersion, '2.0.0');
  assert.equal(result.items[0].updateAvailable, false);
  assert.equal((await calls(official)).length, 1, 'installation state must not be cached');
  await config({ clock: 1800000000000 + 899999 });
  await catalog();
  assert.equal((await calls(official)).length, 1, 'cache lasts through 15 minutes minus 1ms');
  await config({ clock: 1800000000000 + 900000 });
  await catalog();
  assert.equal((await calls(official)).length, 2, 'cache expires at 15 minutes');
  await catalog(true);
  assert.equal((await calls(official)).length, 3, 'refresh=1 skips cache');
  await save([{ ...saved.sources[0], enabled: false }, ...sources]);
  result = await catalog();
  assert.equal(result.items.length, 1);
  assert.equal((await calls(official)).length, 3, 'disabled official source must not be fetched');
  assert.equal((await calls(custom)).length, 4, 'PUT invalidates cache immediately');
  await save([]);
  await catalog();
  assert.equal((await calls(official)).length, 4);
  console.log('PASS Worker sources: auth, headers, KV persistence, atomic validation, merging, installed state, 15-minute cache, refresh and official toggle');

  for (const [name, response, error] of [
    ['private redirect', { status: 302, headers: { location: 'https://127.0.0.1/private' } }, 'theme_store_url_invalid'],
    ['redirect loop', { status: 302, headers: { location: official } }, 'theme_store_fetch_failed'],
    ['oversize header', { body: '{}', headers: { 'content-length': String(1024 * 1024 + 1) } }, 'theme_store_registry_too_large'],
    ['oversize stream', { body: ' '.repeat(1024 * 1024 + 1) }, 'theme_store_registry_too_large'],
    ['invalid JSON', { body: '<html>error</html>' }, 'theme_store_registry_invalid'],
  ]) {
    await config({ responses: { ...responses, [official]: response }, reset: true });
    result = await catalog(true);
    assert.deepEqual(result.errors, [{ url: official, error }], name);
    assert.equal(result.items.length, 0);
    if (name === 'private redirect') assert.equal((await calls('https://127.0.0.1/private')).length, 0);
    if (name === 'redirect loop') assert.equal((await calls(official)).length, 4);
  }
  const privateUrl = 'https://private.polaris.dev/registry.json';
  await save([{ url: privateUrl, enabled: true }]);
  await config({ responses, reset: true });
  result = await catalog();
  assert.deepEqual(result.errors, [{ url: privateUrl, error: 'theme_store_fetch_failed' }]);
  assert.equal((await calls(privateUrl)).length, 0, 'private DNS must be blocked before fetch');
  const redirectTarget = 'https://themes.polaris.dev/redirected.json';
  await save([]);
  await config({ responses: { [official]: { status: 302, headers: { location: redirectTarget } }, [redirectTarget]: responses[official] } });
  assert.equal((await catalog()).items.length, 1);
  console.log('PASS Worker catalog fetch: bounded bodies, redirects, unsafe DNS and graceful source failures');

  const zip = packageBytes('integrity');
  const checksum = createHash('sha256').update(zip).digest('hex');
  const downloadUrl = 'https://themes.polaris.dev/integrity.zip';
  await config({ responses: { [downloadUrl]: { base64: Buffer.from(zip).toString('base64') } }, reset: true });
  const bucket = await mf.getR2Bucket('THEMES');
  const snapshot = async () => ({
    themes: (await db.prepare('SELECT * FROM themes ORDER BY short').all()).results,
    versions: (await db.prepare('SELECT * FROM theme_versions ORDER BY id,version').all()).results,
    objects: (await bucket.list()).objects.map(row => row.key),
  });
  const before = await snapshot();
  for (const sha256 of ['bad', 1, 'g'.repeat(64), 'a'.repeat(64) + '\n']) {
    assert.deepEqual(await request('/api/themes/install', { method: 'POST', body: { url: downloadUrl, sha256 }, status: 400 }), { error: 'theme_checksum_invalid' });
    assert.equal((await calls(downloadUrl)).length, 0, 'invalid checksum must reject before download');
  }
  assert.deepEqual(await request('/api/themes/install', { method: 'POST', body: { url: downloadUrl, sha256: '0'.repeat(64) }, status: 422 }), { error: 'theme_checksum_mismatch' });
  assert.deepEqual(await snapshot(), before, 'checksum failure must not write files or records');
  for (const sha256 of [checksum, checksum.toUpperCase(), null, '', undefined]) {
    const installed = await request('/api/themes/install', { method: 'POST', body: { url: downloadUrl, ...(sha256 === undefined ? {} : { sha256 }) } });
    assert.equal(installed.digest, checksum);
  }
  assert.equal((await request('/api/themes/install', { method: 'POST', raw: zip })).digest, checksum);
  console.log('PASS Worker install checksums: 400 before download, 422 without residual files/records, case-insensitive success and unchanged checksum-free/raw uploads');

  const agent = await request('/api/admin/agents', { method: 'POST', body: { name: 'Current capabilities' }, status: 201 });
  const basic = { name: 'fixture', os: 'windows', arch: 'x86_64', kernel: 'fixture', cpu_model: 'fixture', cpu_cores: 1, mem_total: 1024, version: '0.3.2', transport: 'ws', report_interval_secs: 1, capabilities };
  await request('/api/public/agent/push/' + agent.token, { method: 'POST', body: { method: 'basicReport', params: basic }, admin: false });
  const live = await db.prepare('SELECT probe_capabilities FROM machine_live WHERE agent_id=?').bind(agent.id).first();
  assert.deepEqual(JSON.parse(live.probe_capabilities), capabilities);
  const full = { ...basic, capabilities: Array.from({ length: 64 }, (_, i) => 'cap_' + i) };
  await request('/api/public/agent/push/' + agent.token, { method: 'POST', body: { method: 'basicReport', params: full }, admin: false });
  const overflow = { ...basic, capabilities: [...full.capabilities, 'overflow'] };
  await request('/api/public/agent/push/' + agent.token, { method: 'POST', body: { method: 'basicReport', params: overflow }, admin: false, status: 400 });
  console.log('PASS Worker accepts the current Agent announcement and enforces a 64-entry limit');
} finally { await mf.dispose(); }
