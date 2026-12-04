import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { makeStoredZip } from '../helpers/zip.mjs';

const contractBundle = await build({
  stdin: { contents: "export * from './backends/worker/src/lib/theme/manifest'; export * from './shared/theme-layout';", resolveDir: process.cwd(), sourcefile: 'theme-layout-contract.ts' },
  bundle: true, format: 'esm', platform: 'neutral', target: 'es2022', write: false, logLevel: 'error',
});
const contract = await import('data:text/javascript;base64,' + Buffer.from(contractBundle.outputFiles[0].text).toString('base64'));

const baseBlock = { type: 'hero_block', label: 'Hero', views: ['list'], collapsible: false, removable: false };
const layout = {
  allowCustomBlocks: true,
  blocks: [baseBlock],
  defaults: { list: ['hero_block'] },
  presets: [{ id: 'compact', label: 'Compact', list: ['hero_block'] }],
};
const manifest = {
  schema: 2, id: 'layout-theme', short: 'layout-theme', name: 'Layout theme', version: '1.0.0',
  themes: [{ id: 'monitor', name: 'Monitor', target: 'monitor', entry: 'index.html', capabilities: ['public.config'], options: [], layout }],
};
assert.equal(contract.parseManifest(manifest).ok, true);
assert.deepEqual(contract.parseManifest(manifest).manifest.themes[0].layout, layout);

const invalidManifests = [
  ['unknown layout field', { ...layout, extra: true }],
  ['unknown block field', { ...layout, blocks: [{ ...baseBlock, extra: true }] }],
  ['duplicate block type', { ...layout, blocks: [baseBlock, { ...baseBlock, label: 'Second' }] }],
  ['custom collision', { ...layout, blocks: [{ ...baseBlock, type: 'divider' }] }],
  ['undeclared default', { ...layout, defaults: { list: ['missing_block'] } }],
  ['wrong view reference', { ...layout, defaults: { detail: ['hero_block'] } }],
  ['too many blocks', { ...layout, blocks: Array.from({ length: 33 }, (_, index) => ({ ...baseBlock, type: 'block_' + String(index).padStart(2, '0') })) }],
  ['too many presets', { ...layout, presets: Array.from({ length: 13 }, (_, index) => ({ id: 'preset_' + index, label: 'Preset', list: ['hero_block'] })) }],
  ['invalid custom props', { ...layout, defaults: { list: ['hero_block', { type: 'custom_notice', props: { content: '' } }] } }],
];
for (const [name, invalidLayout] of invalidManifests) {
  assert.equal(contract.parseManifest({ ...manifest, themes: [{ ...manifest.themes[0], layout: invalidLayout }] }).ok, false, name);
}

const workerSource = `
import { api } from './backends/worker/src/api';
import { handlePageRequest } from './backends/worker/src/lib/theme/page-handler';
import { installPackage } from './backends/worker/src/lib/theme/install';
export default { async fetch(request, env, ctx) {
  const url = new URL(request.url);
  if (url.pathname === '/fixture/install') return Response.json(await installPackage(env, new Uint8Array(await request.arrayBuffer())));
  const page = await handlePageRequest(request, env);
  return page ?? api.fetch(request, env, ctx);
} };`;
const workerBundle = await build({
  stdin: { contents: workerSource, resolveDir: process.cwd(), sourcefile: 'theme-layout-worker.ts' },
  bundle: true, format: 'esm', platform: 'neutral', target: 'es2022', write: false, logLevel: 'error', external: ['cloudflare:sockets', 'cloudflare:workers'],
  plugins: [{ name: 'stub-postgres', setup(build) {
    build.onResolve({ filter: /^postgres$/ }, () => ({ path: 'postgres-stub', namespace: 'pgstub' }));
    build.onLoad({ filter: /.*/, namespace: 'pgstub' }, () => ({ contents: "export default function postgres() { throw new Error('postgres stub reached'); }" }));
  } }],
});
const mf = new Miniflare({
  modules: true, script: workerBundle.outputFiles[0].text, compatibilityDate: '2025-01-01', compatibilityFlags: ['nodejs_compat'],
  d1Databases: { DB: 'theme-layout-test' }, r2Buckets: { THEMES: 'theme-layout-bucket' }, bindings: { ADMIN_TOKEN: 'theme-layout-admin' },
});
const db = await mf.getD1Database('DB');
await db.exec(`
CREATE TABLE themes (short TEXT PRIMARY KEY,id TEXT UNIQUE,name TEXT,version TEXT,description TEXT,author TEXT,source_url TEXT,manifest_json TEXT,installed_at INTEGER,updated_at INTEGER, deleting INTEGER NOT NULL DEFAULT 0);
CREATE TABLE theme_versions (id TEXT,version TEXT,digest TEXT,prefix TEXT,manifest_json TEXT,installed_at INTEGER,PRIMARY KEY(id,version,digest));
CREATE TABLE presentation_state (id TEXT PRIMARY KEY,config_json TEXT,revision TEXT,updated_at INTEGER);
CREATE TABLE theme_operations (id TEXT PRIMARY KEY,token TEXT NOT NULL,expires_at INTEGER NOT NULL);
CREATE TABLE live_state (id TEXT PRIMARY KEY, json TEXT, updated_at INTEGER);
CREATE TABLE runtime_settings (id TEXT PRIMARY KEY CHECK (id='main'), json TEXT NOT NULL, revision TEXT NOT NULL);
INSERT INTO runtime_settings(id,json,revision) VALUES('main','{}','initial');
`);
const request = (path, init = {}) => mf.dispatchFetch('http://localhost' + path, init);
const admin = { authorization: 'Bearer theme-layout-admin', 'content-type': 'application/json' };
const zipFor = (value) => makeStoredZip({ 'polaris-theme.json': JSON.stringify(value), 'index.html': '<!doctype html><html><head></head><body>theme</body></html>' });
try {
  const installed = await (await request('/fixture/install', { method: 'POST', body: zipFor(manifest) })).json();
  assert.equal(installed.ok, true, JSON.stringify(installed));

  const listed = await (await request('/api/themes', { headers: admin })).json();
  assert.deepEqual(listed.themes[0].versions[0].themes[0].layout, layout);
  const preview = await (await request('/api/themes/layout-theme/preview?version=' + encodeURIComponent(installed.versionKey) + '&theme=monitor', { headers: admin })).json();
  assert.deepEqual(preview.definition.layout, layout);

  const state = await (await request('/api/admin/presentation', { headers: admin })).json();
  const selected = { short: 'layout-theme', version: installed.versionKey, theme: 'monitor' };
  state.config.pages.monitor.theme = selected;
  state.config.pages.monitor.themeOptions = {
    pageLayout: { version: 1, preset: 'compact', list: { blocks: [{ id: 'hero', type: 'hero_block', visible: true }, { id: 'notice', type: 'custom_notice', visible: true, props: { content: 'hello', tone: 'info' } }] } },
  };
  const savedResponse = await request('/api/admin/presentation', { method: 'PUT', headers: admin, body: JSON.stringify({ config: state.config, revision: state.revision }) });
  assert.equal(savedResponse.status, 200, await savedResponse.text());
  const shell = await (await request('/')).text();
  assert.match(shell, /window\.polarisTheme = Object\.freeze\(\{\.\.\.window\.polarisTheme, options:/);
  assert.match(shell, /"pageLayout"/);

  const invalidState = await (await request('/api/admin/presentation', { headers: admin })).json();
  invalidState.config.pages.monitor.themeOptions.pageLayout.list.blocks[0].visible = false;
  const rejected = await request('/api/admin/presentation', { method: 'PUT', headers: admin, body: JSON.stringify({ config: invalidState.config, revision: invalidState.revision }) });
  assert.equal(rejected.status, 409);

  const noLayout = { ...manifest, id: 'plain-theme', short: 'plain-theme', themes: [{ ...manifest.themes[0], layout: undefined }] };
  const plain = await (await request('/fixture/install', { method: 'POST', body: zipFor(noLayout) })).json();
  assert.equal(plain.ok, true, JSON.stringify(plain));
  const plainState = await (await request('/api/admin/presentation', { headers: admin })).json();
  plainState.config.pages.monitor.theme = { short: 'plain-theme', version: plain.versionKey, theme: 'monitor' };
  plainState.config.pages.monitor.themeOptions = { pageLayout: { version: 1, list: { blocks: [{ id: 'hero', type: 'hero_block', visible: true }] } } };
  const plainRejected = await request('/api/admin/presentation', { method: 'PUT', headers: admin, body: JSON.stringify({ config: plainState.config, revision: plainState.revision }) });
  assert.equal(plainRejected.status, 409);
  console.log('PASS Worker theme layout manifest, presentation validation, API passthrough and runtime injection');
} finally {
  await mf.dispose();
}
