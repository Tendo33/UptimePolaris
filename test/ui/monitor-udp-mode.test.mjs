import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';

const bundle = await build({
  entryPoints: ['frontend/src/admin/monitors/MonitorForm.tsx'],
  bundle: true,
  write: false,
  format: 'cjs',
  jsx: 'automatic',
  external: ['@/*', '@heroui/react', 'react', 'react/jsx-runtime', 'use-intl', 'swr', 'lucide-react', 'clsx',
    '../groups/api', '../useConsoleData', '../notifications/NotificationPolicyControl', './api',
    './MonitorAlertPolicySection', './HttpChainEditor', './MiddlewareOptionsSection', './MultiNodeProbeSection',
    './MonitorCheckFeedback', './PushReportDetails'],
});
const evaluate = Function('require', 'module', 'exports', bundle.outputFiles[0].text);
const jsx = (type, props) => ({ type, ...props, children: [props.children].flat(Infinity) });
const components = new Proxy({}, { get: (_, key) => key });
const same = (a, b) => a && b && a.length === b.length && a.every((x, i) => Object.is(x, b[i]));

function fixture(runtime) {
  const slots = [], submitted = [];
  let cursor = 0, effects = [], dirty = false;
  const hooks = {
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial;
      return [slots[index], update => {
        const next = typeof update === 'function' ? update(slots[index]) : update;
        if (!Object.is(slots[index], next)) { slots[index] = next; dirty = true; }
      }];
    },
    useRef(value) { return slots[cursor++] ??= { current: value }; },
    useId() { return 'udp-mode-fixture'; },
    useMemo(calc, deps) {
      const index = cursor++;
      if (!same(slots[index]?.deps, deps)) slots[index] = { deps, value: calc() };
      return slots[index].value;
    },
    useEffect(run, deps) {
      const index = cursor++;
      if (same(slots[index]?.deps, deps)) return;
      effects.push(() => {
        slots[index]?.cleanup?.();
        slots[index] = { deps, cleanup: run() };
      });
    },
  };
  const agent = { active: true, probe_enabled: true, installed: true, online: true };
  const agents = [
    { ...agent, id: 'legacy', name: 'Old Agent', capabilities: ['probe_udp'] },
    { ...agent, id: 'quic', name: 'QUIC Agent', capabilities: ['probe_udp', 'probe_quic_vn'] },
  ];
  const errorMessage = error => String(error);
  const monitorsApi = { createMonitor: async payload => { submitted.push(payload); return { id: 'new-monitor' }; } };
  const modules = {
    react: hooks,
    'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'Fragment' },
    'use-intl': { useTranslations: () => key => key },
    clsx: (...classes) => classes.filter(Boolean).join(' '),
    swr: key => key === 'agent-probe-sources' ? { data: { agents } } : {},
    '@/api/backend': { useBackendCapabilities: () => ({ data: { runtime, probeSource: runtime === 'go' ? 'server' : 'worker',
      monitoring: { types: ['udp', 'tcp'], nativeTypes: runtime === 'go' ? ['udp', 'tcp'] : ['tcp'] } } }) },
    '@/api/useApiErrorMessage': { useApiErrorMessage: () => errorMessage },
    '@/lib/useMotionList': { useMotionList: () => null },
    '../groups/api': { groupsApi: { listGroups: async () => ({ groups: [] }) }, tagsApi: { listTags: async () => ({ tags: [] }) } },
    '../useConsoleData': { useFleet: () => ({ data: null }) },
    './api': { monitorsApi },
  };
  const module = { exports: {} };
  evaluate(id => modules[id] ?? components, module, module.exports);
  const { MonitorForm } = module.exports;
  const props = { initialType: 'udp', onSaved() {} };
  function render() {
    for (let pass = 0; pass < 15; pass++) {
      cursor = 0; effects = []; dirty = false;
      const tree = MonitorForm(props);
      effects.forEach(run => run());
      if (!dirty) return tree;
    }
    throw Error('MonitorForm did not settle');
  }
  function find(node, type, label) {
    if (!node || typeof node !== 'object') return undefined;
    if (node.type === type && (node.label === label || node.children.includes(label))) return node;
    for (const child of node.children) {
      const match = find(child, type, label);
      if (match) return match;
    }
  }
  const field = (type, label) => find(render(), type, label);
  const select = (label, value) => field('Select', label).onChange({ target: { value } });
  const input = (label, value) => field('Input', label).onValueChange(value);
  input('form.name', 'Listener');
  input('target.addr', '127.0.0.1:443');
  return { field, select, input, submitted, save: () => field('Button', 'action.save') };
}

test('Worker VN mode hides packet fields and requires a VN-capable Agent', async () => {
  const f = fixture('worker');
  assert.deepEqual(f.field('Select', 'form.udpMode').selectedKeys, ['packet']);
  assert.equal(f.field('Input', 'form.udpSend').value, 'ping');
  f.select('form.probeSource', 'legacy');
  assert.equal(f.save().isDisabled, false);
  f.input('form.udpSend', '0102');
  f.input('form.udpExpect', '0304');
  f.select('form.udpEncoding', 'hex');
  f.select('form.udpMode', 'quic-vn');
  assert.equal(f.field('Input', 'form.udpSend'), undefined);
  assert.equal(f.field('Input', 'form.udpExpect'), undefined);
  assert.equal(f.field('Select', 'form.udpEncoding'), undefined);
  const source = f.field('Select', 'form.probeSource');
  assert.equal(source.description, 'form.agentUpgrade');
  assert.deepEqual(source.items.map(({ key, disabled }) => [key, disabled]), [['legacy', true], ['quic', false]]);
  assert.equal(f.save().isDisabled, true);
  await f.save().onPress();
  assert.equal(f.submitted.length, 0);
  f.select('form.udpMode', 'packet');
  assert.equal(f.field('Input', 'form.udpSend').value, '0102');
  assert.equal(f.field('Input', 'form.udpExpect').value, '0304');
  assert.deepEqual(f.field('Select', 'form.udpEncoding').selectedKeys, ['hex']);
  f.select('form.udpMode', 'quic-vn');
  f.select('form.probeSource', 'quic');
  assert.equal(f.save().isDisabled, false);
  await f.save().onPress();
  assert.deepEqual(JSON.parse(f.submitted[0].options_json), {
    quic_version_negotiation: true,
    check_source: { type: 'agent', agent_id: 'quic' },
  });
});

test('Go can save VN using the server and removes the flag when changing monitor type', async () => {
  const f = fixture('go');
  f.select('form.udpMode', 'quic-vn');
  assert.deepEqual(f.field('Select', 'form.probeSource').selectedKeys, ['server']);
  assert.equal(f.field('Button', 'action.test').isDisabled, false);
  await f.save().onPress();
  assert.deepEqual(JSON.parse(f.submitted[0].options_json), {
    quic_version_negotiation: true,
    check_source: { type: 'server' },
  });
  f.select('form.type', 'tcp');
  assert.equal(f.field('Select', 'form.udpMode'), undefined);
  await f.save().onPress();
  assert.equal(f.submitted[1].type, 'tcp');
  assert.equal('quic_version_negotiation' in JSON.parse(f.submitted[1].options_json), false);
});
