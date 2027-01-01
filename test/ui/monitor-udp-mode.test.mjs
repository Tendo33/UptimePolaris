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
const jsx = (type, props) => ({ ...props, type, children: [props.children].flat(Infinity) });
const components = new Proxy({}, { get: (_, key) => key });
const same = (a, b) => a && b && a.length === b.length && a.every((x, i) => Object.is(x, b[i]));

const serviceKinds = ["quic", "ntp", "stun", "socks5", "http_proxy", "ftp", "ftps", "sftp", "pop3", "amqp", "ldap", "memcached", "mongodb", "snmp"];
const streamKinds = ["socks5", "http_proxy", "ftp", "ftps", "sftp", "pop3", "amqp", "ldap", "memcached", "mongodb"];
const fullAgent = '77777777-7777-4777-8777-777777777777';
function fixture(runtime, services = false, monitor, workerNative = streamKinds, initialType = 'udp') {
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
    { ...agent, id: 'ssh', name: 'SSH Agent', capabilities: ['probe_tcp', 'probe_ssh', 'probe_dns'] },
  ];
  if (services) {
    for (const id of [fullAgent, '88888888-8888-4888-8888-888888888888']) {
      agents.push({ ...agent, id, name:id, capabilities:[...serviceKinds,'tls','smtp','tcp','postgres','icmp','mysql','grpc'].map(k=>'probe_'+k) });
    }
  }
  const errorMessage = error => String(error);
  const tested = [];
  const monitorsApi = { testMonitor: async payload => { tested.push(payload); return { status: 1 }; }, createMonitor: async payload => { submitted.push(payload); return { id: 'new-monitor' }; } };
  const modules = {
    react: hooks,
    'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'Fragment' },
    'use-intl': { useTranslations: () => key => key },
    clsx: (...classes) => classes.filter(Boolean).join(' '),
    swr: key => key === 'agent-probe-sources' ? { data: { agents } } : key === '/api/admin/outbound-proxies'
      ? { data: { default: 'edge', proxies: [{ name: 'edge', protocol: 'https' }, { name: 'branch', protocol: 'socks5' }] } } : {},
    '@/api/backend': { useBackendCapabilities: () => ({ data: { runtime, probeSource: runtime === 'go' ? 'server' : 'worker',
      monitoring: { outboundProxies: runtime === 'go', proxyHealth: runtime === 'go', types: [...serviceKinds, 'push','agent','smtp','postgres','icmp','mysql','grpc','udp', 'websocket', 'tcp', 'ssh', 'dns', 'tls', 'rdap', 'http'], nativeTypes: runtime === 'go' ? ['udp', 'websocket', 'tcp', 'ssh', 'http', 'tls', 'dns', 'rdap', ...serviceKinds, 'smtp','postgres','mysql','grpc'] : [...workerNative,'smtp','tcp', 'websocket', 'ssh', 'http', 'dns', 'rdap'] } } }) },
    '@/api/useApiErrorMessage': { useApiErrorMessage: () => errorMessage },
    '@/lib/useMotionList': { useMotionList: () => null },
    '../groups/api': { groupsApi: { listGroups: async () => ({ groups: [] }) }, tagsApi: { listTags: async () => ({ tags: [] }) } },
    '../useConsoleData': { useFleet: () => ({ data: null }) },
    './api': { monitorsApi },
  };
  modules['./MonitorAlertPolicySection'] = { MonitorAlertPolicySection: 'MonitorAlertPolicySection' };
  const module = { exports: {} };
  evaluate(id => modules[id] ?? components, module, module.exports);
  const { MonitorForm } = module.exports;
  const props = { initialType, monitor, onSaved() {} };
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
    if (node.type?.name === 'OutboundProxySelect') return find(node.type(node), type, label);
    if (node.type === type && (label === undefined || node.label === label || node.children.includes(label))) return node;
    for (const child of node.children) {
      const match = find(child, type, label);
      if (match) return match;
    }
  }
  const field = (type, label) => find(render(), type, label);
  const select = (label, value) => field('Select', label).onChange({ target: { value } });
  const input = (label, value) => field('Input', label).onValueChange(value);
  if (!monitor) {
    input('form.name', 'Listener');
    input(initialType === 'icmp' ? 'target.host' : 'target.addr', initialType === 'icmp' ? 'example.com' : 'example.com:443');
  }
  return { field, select, input, submitted, tested, agents, save: () => field('Button', 'action.save') };
}

test('DNS fields validate standalone and add-on targets and clear conflicting options', async () => {
  for (const addon of [false,true]) {
    const f = fixture('worker');
    f.select('form.type',addon ? 'tcp' : 'dns');
    f.input(addon ? 'target.addr' : 'target.host',addon ? 'api.example.com:443' : 'api.example.com');
    if (addon) f.field('Switch','form.checkDns').onValueChange(true);
    f.input('form.dnsExpected','192.0.2.10');
    f.select('form.dnsRecordType','AAAA');
    assert.equal(f.save().isDisabled,true);
    assert.equal(f.field('Button','action.test').isDisabled,true);
    f.select('form.dnsRecordType','A');
    f.input('form.dnsResolver','ns.test:53');
    assert.equal(f.save().isDisabled,true);
    f.input('form.dnsResolver','https://ns.test/query');
    await f.save().onPress();
    assert.deepEqual(JSON.parse(f.submitted[0].options_json).dns,{recordType:'A',resolver:'https://ns.test/query',expected:'192.0.2.10'});
  }
});

test('Worker DoH uses an explicit HTTPS resolver on a single native source', async () => {
  const f = fixture('worker');
  f.select('form.type','dns');
  f.input('target.host','api.example.com');
  assert.equal(f.field('Textarea','form.dnsSet'),undefined);
  f.select('form.dnsTransport','doh');
  assert.equal(f.save().isDisabled,true);
  f.input('form.dnsResolver','http://ns.test/query');
  assert.equal(f.save().isDisabled,true);
  f.input('form.dnsResolver','https://ns.test/custom');
  f.field('Switch','form.requireAD').onValueChange(true);
  await f.save().onPress();
  assert.deepEqual(JSON.parse(f.submitted[0].options_json).dns,{recordType:'A',transport:'doh',resolver:'https://ns.test/custom',requireAD:true});
  f.select('form.probeSource','ssh');
  assert.deepEqual(f.field('Select','form.probeSource').selectedKeys, ['worker']);
  assert.equal(f.save().isDisabled,false);
  f.select('form.dnsTransport','auto');
  f.select('form.probeSource','ssh');
  assert.equal(f.save().isDisabled,false);
  await f.save().onPress();
  assert.deepEqual(JSON.parse(f.submitted[1].options_json).dns,{recordType:'A',resolver:'https://ns.test/custom'});
  assert.equal(f.field('Select','form.dnsTransport'),undefined);
});

test('Independent expiry thresholds only follow enabled add-ons', async () => {
  const f = fixture('worker');
  f.select('form.type','tcp');
  f.input('target.addr','api.example.com:443');
  f.field('Switch','form.checkSsl').onValueChange(true);
  f.field('Switch','form.checkDomain').onValueChange(true);
  f.input('form.sslWarnDays','7');
  f.input('form.domainWarnDays','366');
  assert.equal(f.save().isDisabled,true);
  f.input('form.domainWarnDays','30');
  await f.save().onPress();
  const options = JSON.parse(f.submitted[0].options_json);
  assert.deepEqual([options.sslWarnDays,options.domainWarnDays],[7,30]);
  f.field('Switch','form.checkSsl').onValueChange(false);
  await f.save().onPress();
  assert.equal(JSON.parse(f.submitted[1].options_json).sslWarnDays,undefined);
  f.select('form.type','rdap');
  f.input('target.rdap','example.com');
  await f.save().onPress();
  assert.equal(f.submitted[2].interval_sec,86400);
  assert.equal(f.submitted[2].warn_days,30);
  assert.equal(f.submitted[2].check_domain,0);
});

test('Type changes keep compatible add-ons and alerts but drop wire data and headers', async () => {
  const f = fixture('go');
  f.input('form.udpSend', '0102');
  f.select('form.udpEncoding', 'hex');
  f.select('form.type', 'websocket');
  f.input('target.url', 'wss://api.example.com/');
  assert.equal(f.field('Input', 'form.tcpSend').value, '');
  f.field('Textarea', 'form.httpHeaders').onValueChange('X-Probe: socket');
  f.field('Switch', 'form.checkSsl').onValueChange(true);
  f.field('Switch', 'form.checkDomain').onValueChange(true);
  f.input('form.sslWarnDays', '5');
  f.input('form.domainWarnDays', '25');
  f.field('MonitorAlertPolicySection').onPatch({ alert_fail_threshold: 2 });
  f.select('form.type', 'tls');
  f.input('target.addr', 'api.example.com:443');
  await f.save().onPress();
  assert.equal(f.submitted[0].check_ssl, 0);
  assert.equal(f.submitted[0].check_domain, 1);
  assert.deepEqual(JSON.parse(f.submitted[0].options_json), {
    check_source: { type: 'server' }, alert_fail_threshold: 2, domainWarnDays: 25,
  });
  f.select('form.type', 'websocket');
  assert.equal(f.field('Textarea', 'form.httpHeaders').value, '');
});

test('Only native Go checks can select an outbound route, and a route never travels to an Agent', async () => {
  const label = 'form.outboundProxy';
  assert.equal(fixture('worker').field('Select', label), undefined);
  const f = fixture('go', true);
  const route = () => f.field('Select', label);
  assert.deepEqual(route().selectedKeys, ['_default']);
  assert.equal(route().items[0].label, 'form.outboundInherit · edge');
  f.select(label, 'branch');
  await f.field('Button', 'action.test').onPress();
  await f.save().onPress();
  assert.equal(JSON.parse(f.tested[0].options_json).outboundProxy, 'branch');
  assert.equal(JSON.parse(f.submitted[0].options_json).outboundProxy, 'branch');
  f.select('form.probeSource', 'legacy');
  assert.equal(route(), undefined);
  await f.save().onPress();
  assert.ok(!('outboundProxy' in JSON.parse(f.submitted[1].options_json)));
  f.select('form.probeSource', 'server');
  f.select('form.type', 'ntp');
  f.input('target.addr', 'clock.example.org');
  assert.deepEqual(route().selectedKeys, ['branch']);
  f.select(label, 'direct');
  await f.save().onPress();
  assert.equal(JSON.parse(f.submitted[2].options_json).outboundProxy, 'direct');
  f.select(label, '_default');
  await f.save().onPress();
  assert.ok(!('outboundProxy' in JSON.parse(f.submitted[3].options_json)));
  f.select('form.type', 'socks5');
  f.field('Switch', 'form.proxyHealth').onValueChange(true);
  assert.equal(route(), undefined);
});

test('Proxy HTTPS checks only submit a local client, never a forwarding URL', async () => {
  const f = fixture('go');
  f.select('form.type','http_proxy');
  f.field('Switch','form.middleware.enableTls').onValueChange(true);
  f.field('Switch','form.proxyHealth').onValueChange(true);
  assert.equal(f.field('Switch','form.middleware.enableTls'),undefined);
  f.input('target.addr','other.test:8080');
  assert.equal(f.save().isDisabled,true);
  f.input('target.addr','127.0.0.1:8080');
  assert.equal(f.save().isDisabled,false);
  await f.save().onPress();
  assert.deepEqual(JSON.parse(f.submitted[0].options_json),{proxyHealth:true,check_source:{type:'server'}});
  f.select('form.type','socks5');
  assert.equal(f.field('Switch','form.proxyHealth').isSelected,false);
});

test('Service types preserve alerts, never carry credentials to another type', async () => {
  const f = fixture('go');
  f.select('form.type','sftp');
  assert.deepEqual(f.field('Select','form.probeSource').selectedKeys, ['server']);
  assert.equal(f.save().isDisabled,true);
  f.input('form.middleware.username','monitor');
  f.input('form.middleware.password','fixture');
  f.input('form.sftpFingerprint','SHA256:'+'A'.repeat(43));
  await f.save().onPress();
  assert.equal(JSON.parse(f.submitted[0].options_json).username,'monitor');
  f.select('form.type','quic');
  f.input('form.alpn','h3');
  await f.save().onPress();
  assert.deepEqual(JSON.parse(f.submitted[1].options_json),{check_source:{type:'server'},alpn:'h3'});
  f.select('form.type','ntp');
  f.input('form.maxOffsetMs','-1');
  assert.equal(f.save().isDisabled,true);
  f.input('form.maxOffsetMs','200');
  await f.save().onPress();
  assert.equal(JSON.parse(f.submitted[2].options_json).maxOffsetMs,200);
});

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
  assert.deepEqual(source.items.map(({ key, disabled }) => [key, disabled]), [['worker', true], ['legacy', true], ['quic', false], ['ssh', true]]);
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

test('Worker saves SSH natively, rejects malformed fingerprints, and clears the pin when switching types', async () => {
  const f = fixture('worker');
  f.select('form.type', 'tcp');
  f.field('MonitorAlertPolicySection').onPatch({ alert_fail_threshold: 2 });
  f.select('form.type', 'ssh');
  f.input('target.ssh', 'ssh.example.com');
  assert.deepEqual(f.field('Select', 'form.probeSource').selectedKeys, ['worker']);
  assert.deepEqual(f.field('Select', 'form.probeSource').items.map(({ key, disabled }) => [key, disabled]), [
    ['worker', false], ['legacy', true], ['quic', true], ['ssh', false],
  ]);
  assert.equal(f.field('Button', 'action.test').isDisabled, false);
  f.input('form.sshFingerprint', 'SHA256:invalid');
  assert.equal(f.field('Input', 'form.sshFingerprint').isInvalid, true);
  assert.equal(f.field('Button', 'action.test').isDisabled, true);
  assert.equal(f.save().isDisabled, true);
  await f.save().onPress();
  assert.equal(f.submitted.length, 0);

  const fingerprint = 'SHA256:' + 'A'.repeat(43);
  f.input('form.sshFingerprint', fingerprint);
  assert.equal(f.save().isDisabled, false);
  await f.save().onPress();
  assert.equal(f.submitted[0].type, 'ssh');
  assert.equal(f.submitted[0].target, 'ssh.example.com');
  assert.deepEqual(JSON.parse(f.submitted[0].options_json), {
    check_source: { type: 'worker' }, alert_fail_threshold: 2, host_key_fingerprint: fingerprint,
  });

  f.select('form.probeSource', 'ssh');
  f.select('form.type', 'tcp');
  assert.equal(f.field('Input', 'form.sshFingerprint'), undefined);
  assert.deepEqual(f.field('Select', 'form.probeSource').selectedKeys, ['ssh']);
  f.input('target.addr', 'ssh.example.com:22');
  await f.save().onPress();
  assert.equal(f.submitted[1].type, 'tcp');
  const tcp = JSON.parse(f.submitted[1].options_json);
  assert.equal('host_key_fingerprint' in tcp, false);
  assert.deepEqual(tcp.check_source, { type: 'agent', agent_id: 'ssh' });
  assert.equal(tcp.alert_fail_threshold, 2);
});


test('Service latency warnings follow the source and can be cleared', async () => {
  const f = fixture('worker', true);
  f.select('form.type', 'ftp');
  f.input('target.addr', 'ftp.example.com');
  const threshold = 'form.middleware.maxLatencyMs';
  for (const value of ['0', '120001']) {
    f.input(threshold, value);
    assert.equal(f.save().isDisabled, true);
    assert.equal(f.field('Button', 'action.test').isDisabled, true);
  }
  f.input(threshold, '250');
  f.select('form.probeSource', fullAgent);
  await f.save().onPress();
  assert.equal(JSON.parse(f.submitted[0].options_json).maxLatencyMs, 250);
  f.input(threshold, '');
  await f.save().onPress();
  assert.ok(!('maxLatencyMs' in JSON.parse(f.submitted[1].options_json)));
});

test('New services offer real sources; datagrams and unavailable engines cannot use Worker', async () => {
  for (const runtime of ['worker','go']) {
    for (const type of serviceKinds) {
      const f = fixture(runtime,true);
      f.select('form.type',type);
      const source = f.field('Select','form.probeSource');
      assert.ok(source, type);
      const local = runtime === 'go' ? 'server' : 'worker';
      const allowed = runtime === 'go' || streamKinds.includes(type);
      assert.equal(source.items.find(option => option.key === local).disabled, !allowed, type);
      assert.deepEqual(source.selectedKeys, allowed ? [local] : [], type);
      if (!allowed) {
        assert.ok(source.disabledKeys.includes(local));
        assert.equal(source.placeholder, 'form.selectProbeAgent');
        assert.equal(f.save().isDisabled, true);
        f.select('form.probeSource', local);
        await f.save().onPress();
        assert.equal(f.submitted.length, 0);
      }
      assert.equal(source.items.find(option=>option.key===fullAgent).disabled,false,type);
      assert.equal(source.items.find(option=>option.key==='legacy').disabled,true,type);
      f.select('form.probeSource',fullAgent);
      if (!allowed) f.select('form.probeSource',local);
      assert.deepEqual(f.field('Select','form.probeSource').selectedKeys,[fullAgent]);
      assert.ok(f.field('p', 'form.agentPublicOnly'));
      if (type === 'sftp') {
        f.input('form.middleware.username', 'monitor');
        f.input('form.sftpFingerprint', 'SHA256:' + 'A'.repeat(43));
        f.input('form.middleware.password', 'fixture');
      }
      if (type === 'snmp') f.input('form.snmpCommunity', 'fixture');
      assert.equal(f.save().isDisabled, false, type);
      await f.save().onPress();
      assert.deepEqual(JSON.parse(f.submitted[0].options_json).check_source, { type: 'agent', agent_id: fullAgent });
    }
  }
});

test('Worker add links never default to an unavailable source, even after Agents report', async () => {
  for (const type of ['udp', 'icmp', 'tls', 'postgres', 'mysql', 'grpc', 'quic', 'ntp', 'stun', 'snmp']) {
    const f = fixture('worker', false, undefined, streamKinds, type);
    f.agents.length = 0;
    if (type === 'snmp') f.input('form.snmpCommunity', 'fixture');
    const source = () => f.field('Select', 'form.probeSource');
    assert.ok(f.field('Select', 'form.type').disabledKeys.includes(type), type);
    assert.equal(source().items[0].label, 'form.workerSource · form.sourceUnavailableBadge');
    assert.equal(source().isDisabled, true, type);
    assert.equal(source().placeholder, 'form.sourceUnavailableBadge');
    assert.deepEqual(source().selectedKeys, []);
    assert.equal(f.field('Button', 'action.test').isDisabled, true);
    assert.equal(f.save().isDisabled, true);
    f.select('form.probeSource', 'worker');
    await f.save().onPress();
    assert.equal(f.submitted.length, 0);
    const agent = { id: fullAgent, name: 'Node', online: true, installed: true, active: true, probe_enabled: true, capabilities: ['probe_' + type] };
    f.agents.push(agent);
    assert.equal(source().isDisabled, false, type);
    assert.deepEqual(source().selectedKeys, []);
    assert.equal(f.save().isDisabled, true);
    f.select('form.probeSource', fullAgent);
    assert.equal(f.save().isDisabled, false, type);
    agent.online = false;
    assert.equal(f.save().isDisabled, true);
    assert.ok(source().disabledKeys.includes('worker'));
    await f.save().onPress();
    assert.equal(f.submitted.length, 0);
    agent.online = true;
    await f.save().onPress();
    assert.deepEqual(JSON.parse(f.submitted[0].options_json).check_source, {type: 'agent', agent_id: fullAgent});
  }
});

test('Worker uses the intersection of published and implemented capabilities', () => {
  const stale = ['quic', 'ntp', 'stun', 'snmp', 'postgres', 'mysql', 'grpc', 'tls', 'icmp', 'udp'];
  const f = fixture('worker', false, undefined, stale);
  const types = f.field('Select', 'form.type');
  for (const type of ['ftp', 'quic', 'ntp', 'stun', 'snmp', 'postgres', 'mysql', 'grpc', 'tls', 'icmp']) {
    assert.ok(types.disabledKeys.includes(type), type);
  }
  assert.ok(!types.disabledKeys.includes('udp'));
  assert.ok(f.field('Select', 'form.probeSource').disabledKeys.includes('worker'));
  const withAgents = fixture('worker', true, undefined, stale);
  for (const type of ['ftp', 'quic', 'ntp', 'stun', 'snmp']) {
    withAgents.select('form.type', type);
    const sources = withAgents.field('Select', 'form.probeSource');
    assert.deepEqual(sources.selectedKeys, [], type);
    assert.ok(sources.disabledKeys.includes('worker'), type);
    withAgents.field('Segmented').onChange('multi');
    const multi = withAgents.field('MultiNodeProbeSection');
    assert.equal(multi.agentOnly, true);
    assert.deepEqual(multi.sources, []);
    assert.equal(withAgents.save().isDisabled, true);
    withAgents.field('Segmented').onChange('single');
  }
});

test('Worker port 25 and Agent-only protocols are unavailable locally in both modes', async () => {
  for (const type of ['tls','icmp','quic','ntp','stun','smtp','ftp','mysql','postgres','grpc']) {
    const f = fixture('worker',true);
    f.select('form.type',type);
    if (type === 'icmp') f.input('target.host', 'example.com');
    if (type==='smtp'||type==='ftp') f.input('target.addr','mail.test:025');
    assert.ok(f.field('Select', 'form.probeSource').disabledKeys.includes('worker'), type);
    f.select('form.probeSource',fullAgent);
    f.field('Segmented').onChange('multi');
    const section = f.field('MultiNodeProbeSection');
    assert.equal(section.agentOnly,true,type);
    assert.deepEqual(section.sources, [{type: 'agent', agent_id: fullAgent}], type);
    assert.equal(f.save().isDisabled, true);
    section.onChangeSources([...section.sources, {type: 'agent', agent_id: '88888888-8888-4888-8888-888888888888'}]);
    assert.equal(f.save().isDisabled, false, type);
  }
  const f = fixture('worker',true);
  f.select('form.type','ftp');
  f.input('target.addr','ftp.test');
  f.field('Segmented').onChange('multi');
  await f.save().onPress();
  assert.deepEqual(JSON.parse(f.submitted[0].options_json).check_sources,[{type:'worker'},{type:'agent',agent_id:fullAgent}]);
  f.select('form.type','ntp');
  assert.ok(f.field('MultiNodeProbeSection').sources.every(node => node.type==='agent'));
  assert.equal(f.save().isDisabled,true);
});

test('Changing the target to port 25 clears the unavailable local node in both modes', async () => {
  for (const multi of [false, true]) {
    const f = fixture('worker', true);
    f.select('form.type', 'ftp');
    if (multi) f.field('Segmented').onChange('multi');
    assert.equal(f.save().isDisabled, false);
    f.input('target.addr', 'ftp.example.com:25');
    if (multi) {
      const section = f.field('MultiNodeProbeSection');
      assert.deepEqual(section.sources, [{ type: 'agent', agent_id: fullAgent }]);
      assert.equal(section.agentOnly, true);
    } else {
      const source = f.field('Select', 'form.probeSource');
      assert.deepEqual(source.selectedKeys, []);
      assert.ok(source.disabledKeys.includes('worker'));
    }
    assert.equal(f.save().isDisabled, true);
    await f.save().onPress();
    assert.equal(f.submitted.length, 0);
  }
});

test('Saved SFTP credentials cannot be handed to a new Agent by switching sources', () => {
  for (const runtime of ['worker', 'go']) {
    const local = runtime === 'go' ? 'server' : 'worker';
    const f = fixture(runtime, true, {
      id: 'saved', type: 'sftp', name: 'Files', target: 'example.com:22', hasPassword: true,
      method: 'GET', expected_status: '200-299', interval_sec: 60, timeout_ms: 10000,
      active: 1, check_ssl: 0, check_domain: 0, check_dns: 0,
      options_json: JSON.stringify({ username: 'monitor', host_key_fingerprint: 'SHA256:' + 'A'.repeat(43), check_source: { type: local } }),
    });
    assert.equal(f.save().isDisabled, false);
    assert.equal(f.field('Button', 'action.test').isDisabled, true);
    f.select('form.probeSource', fullAgent);
    assert.equal(f.save().isDisabled, true);
    assert.equal(f.field('Input', 'form.middleware.password').description, 'form.reenterCredential');
    f.select('form.probeSource', local);
    assert.equal(f.save().isDisabled, false);
    f.field('Segmented').onChange('multi');
    assert.equal(f.save().isDisabled, true);
    f.input('form.middleware.password', 'replacement');
    assert.equal(f.save().isDisabled, false);
  }
});
