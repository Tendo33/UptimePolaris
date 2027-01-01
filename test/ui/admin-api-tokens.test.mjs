import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'esbuild';

const messages = JSON.parse(readFileSync('frontend/src/locales/admin/zh-CN.json', 'utf8')).apiTokens;
const translate = (key, params) => messages[key].replace('{name}', params?.name ?? '');
const React = { Fragment: 'Fragment', createElement: (type, props, ...children) => ({ type, props, children: children.flat(Infinity) }) };
const widgets = new Proxy({}, { get: (_, name) => name });
const text = node => typeof node === 'string' ? node : (node?.children ?? []).map(text).join('');
const find = (tree, type) => !tree?.children ? [] : [
  ...(tree.type === type ? [tree] : []), ...tree.children.flatMap(child => find(child, type)),
];

function load(file, modules) {
  const { code } = transformSync(readFileSync(file, 'utf8'), { loader: 'tsx', format: 'cjs', jsx: 'transform' });
  const module = { exports: {} };
  Function('module', 'require', 'React', code)(module, id => modules[id] ?? widgets, React);
  return module.exports;
}

test('API tokens: retry, validate, opt in to writes, show once, confirm revocation', async () => {
  const calls = [], slots = [], errors = [];
  let cursor = 0, mounted = false, tree;
  const hooks = {
    useState(initial) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = initial;
      return [slots[i], value => { slots[i] = typeof value === 'function' ? value(slots[i]) : value; }];
    },
    useEffect(effect) { if (!mounted) { mounted = true; effect(); } },
    useCallback(callback) { return callback; },
  };
  const requestJson = async (path, init) => {
    const method = init?.method ?? 'GET';
    const input = init?.body ? JSON.parse(init.body) : null;
    calls.push({ method, path, input });
    if (calls.length === 1) throw new Error('offline');
    if (method === 'POST') return { item: { ...input, id: 'id1', created_at: Math.floor(Date.now() / 1000), last_used_at: null }, token: 'one-time-value' };
    if (method === 'DELETE') return { ok: true };
    return { tokens: [] };
  };
  const { AdminApiTokensPanel } = load('frontend/src/admin/settings/AdminApiTokensPanel.tsx', {
    react: hooks, 'use-intl': { useTranslations: () => translate, useLocale: () => 'zh-CN' },
    '@/auth/api': load('frontend/src/auth/api.ts', { '../api/client': { requestJson } }),
    '@/api/useApiErrorMessage': { useApiErrorMessage: () => err => err.message },
    '@/components/ui/toast': { toast: { success() {}, error: err => errors.push(err) } },
  });
  const render = async () => {
    await new Promise(resolve => setImmediate(resolve));
    cursor = 0;
    tree = AdminApiTokensPanel();
  };
  const button = label => find(tree, 'Button').filter(node => text(node) === label).at(-1).props;
  const click = async label => { button(label).onPress(); await render(); };
  await render();
  await render();
  assert.match(text(tree), /offline/);
  await click('重试');
  await click('创建令牌');
  assert.ok(button('创建令牌').isDisabled);
  const [name, expiry] = find(tree, 'Input');
  name.props.onValueChange('  sync  ');
  expiry.props.onValueChange('2001-01-01T00:00');
  await render();
  assert.ok(button('创建令牌').isDisabled);
  const checkboxes = find(tree, 'Checkbox');
  assert.deepEqual(checkboxes.map(row => row.props.isSelected), [false, false]);
  checkboxes[1].props.onValueChange(true);
  expiry.props.onValueChange(expiry.props.value);
  await render();
  assert.equal(button('创建令牌').isDisabled, false);
  await click('创建令牌');
  const { input, path } = calls.at(-1);
  assert.equal(path, '/api/admin/auth/tokens');
  assert.equal(input.name, 'sync');
  assert.deepEqual(input.scopes, ['read', 'agents:write']);
  assert.ok(input.expires_at > Date.now() / 1000);
  assert.deepEqual(find(find(tree, 'ModalBody')[0], 'code').map(text), ['one-time-value']);
  assert.equal(find(tree, 'code').map(text).filter(value => value === 'one-time-value').length, 1);
  assert.equal(find(tree, 'Modal')[0].props.isDismissable, false);
  await click('已保存，关闭');
  assert.ok(!JSON.stringify(tree).includes('one-time-value'));
  assert.match(text(tree), /从未使用/);
  await click('撤销');
  assert.match(text(find(tree, 'ModalHeader')[0]), /sync · id1/);
  await click('取消');
  assert.equal(calls.length, 3);
  await click('撤销');
  await click('撤销');
  assert.deepEqual(calls.at(-1), { method: 'DELETE', path: '/api/admin/auth/tokens/id1', input: null });
  assert.match(text(tree), /尚未创建令牌/);
  assert.deepEqual(errors, []);
});
