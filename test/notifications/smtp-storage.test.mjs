import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { applyD1Migrations } from '../helpers/apply-d1-migrations.mjs';
import { workerBundlePlugins } from '../helpers/bundle-worker.mjs';

// A local SMTP relay verifies the saved login without any network access.
// 使用本地模拟的 SMTP 服务验证保存的登录信息，不访问网络。
function connect(address, options) {
  if (address.hostname !== 'smtp.example.org' || address.port !== 465 || options.secureTransport !== 'on') throw Error('destination');
  let controller;
  const reply = line => controller.enqueue(new TextEncoder().encode(line + '\r\n'));
  const readable = new ReadableStream({ start(c) { controller = c; reply('220 ready'); } });
  const writable = new WritableStream({ write(chunk) {
    const line = new TextDecoder().decode(chunk);
    if (line.startsWith('EHLO ')) reply('250 AUTH PLAIN');
    else if (line.startsWith('AUTH ')) reply(line.trim() === 'AUTH PLAIN ' + btoa('\0fixture\0fixture-secret') ? '235 ok' : '535 denied');
    else if (line.startsWith('DATA')) reply('354 ready');
    else if (!line.startsWith('QUIT')) reply('250 ok');
  } });
  return { readable, writable, closed: Promise.resolve(), async close() { controller.close(); } };
}

const relay = {
  name: 'smtp-fixture',
  setup(b) {
    b.onResolve({ filter: /^cloudflare:sockets$/ }, () => ({ path: 'relay', namespace: 'smtp' }));
    b.onLoad({ filter: /.*/, namespace: 'smtp' }, () => ({ contents: 'export ' + connect.toString() }));
  },
};

test('SMTP credentials stay out of API responses and cannot move to another login', async () => {
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), contents: `
      import { notifyRoutes } from './backends/worker/src/lib/notification/routes';
      export default notifyRoutes;
    ` },
    bundle: true, write: false, format: 'esm', plugins: [relay, ...workerBundlePlugins()],
  });
  const mf = new Miniflare({
    modules: true, script: bundle.outputFiles[0].text, compatibilityDate: '2025-01-01',
    compatibilityFlags: ['nodejs_compat'], d1Databases: ['DB'],
    bindings: { ADMIN_TOKEN: 'fixture-admin-token' },
  });
  try {
    const db = await mf.getD1Database('DB');
    await applyD1Migrations(db);
    const call = async (method, path, input, status) => {
      const response = await mf.dispatchFetch('https://fixture.test/api/notifications' + path, {
        method, body: JSON.stringify(input), headers: { 'content-type': 'application/json' },
      });
      const data = await response.json();
      assert.equal(response.status, status, data.error);
      assert.doesNotMatch(JSON.stringify(data), /fixture-secret|password_ciphertext|"password"/);
      return data;
    };
    const config = { host: 'smtp.example.org', username: 'fixture', from: 'from@example.org', to: 'to@example.org' };
    const input = { type: 'smtp', name: 'SMTP', config: { ...config, password: 'fixture-secret' } };
    await call('POST', '', { ...input, outbound_proxy: 'edge' }, 400);
    const missing = await call('POST', '', { ...input, config }, 400);
    assert.equal(missing.error, 'smtp_password_required');
    for (const invalid of [{ bcc: 'extra@example.org' }, { password_ciphertext: 'ignored' }, { port: 25 }, { port: 65536 }, { encryption: false }, { cc: 123 }]) {
      await call('POST', '', { ...input, config: { ...input.config, ...invalid } }, 400);
    }
    const { id } = await call('POST', '', input, 201);
    const read = async () => JSON.parse((await db.prepare('SELECT config_json FROM notifications WHERE id=?').bind(id).first()).config_json);
    const saved = await read();
    assert.ok(saved.password_ciphertext.startsWith('v1.'));
    assert.doesNotMatch(JSON.stringify(saved), /fixture-secret/);
    const { channels } = await call('GET', '', undefined, 200);
    assert.equal(channels[0].password_set, true);
    assert.deepEqual(channels[0].config, config);
    await call('PUT', '/' + id, { config: { ...config, subject: 'Edited', password: '' } }, 200);
    await call('PUT', '/' + id, { active: 0 }, 200);
    const result = await call('POST', '/' + id + '/test', {}, 200);
    assert.equal(result.ok, true, result.error);
    const edited = await read();
    assert.notEqual(edited.password_ciphertext, saved.password_ciphertext);
    for (const changes of [{ encryption: 'tls' }, { port: '1465', password: 'new' }, { port: '587' }, { host: 'other.example.org' }, { username: 'other' }, { host: 'mail.internal', password: 'new' }]) {
      await call('PUT', '/' + id, { config: { ...config, ...changes } }, 400);
    }
    await call('PUT', '/' + id, { type: 'webhook' }, 400);
    assert.deepEqual(await read(), edited);
    await call('PUT', '/' + id, { config: { ...config, port: 587, encryption: 'starttls', password: 'new' } }, 200);
    assert.equal((await read()).port, '587');
    await call('PUT', '/' + id, { config: { ...config, username: 'other', password: 'new' } }, 200);
    // Losing access to the key must not prevent an emergency pause.
    await call('PUT', '/' + id, { active: 1 }, 200);
    const broken = { ...await read(), password_ciphertext: 'unreadable' };
    await db.prepare('UPDATE notifications SET config_json = ? WHERE id = ?').bind(JSON.stringify(broken), id).run();
    await call('PUT', '/' + id, { active: 0 }, 200);
    await call('PUT', '/' + id, { active: 1 }, 400);
    assert.equal((await call('GET', '', undefined, 200)).channels[0].active, 0);
    assert.deepEqual(await read(), broken);
  } finally { await mf.dispose(); }
});
