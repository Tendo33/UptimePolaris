/* 验证监控输入、状态与读数展示，以及图标选择和缓存版本。
 * Check monitor input, status and reading presentation, icon selection, and cache versions. */
import { validateAgentOptions, validateTarget, hostOfTarget } from '../../frontend/src/admin/monitors/validation';
import {
  ALERT_REPEAT_CUSTOM,
  buildParentMonitorCandidates,
  formatRepeatDurationParts,
  hasCustomAlertPolicy,
  parseCustomRepeatInput,
  parseThresholdInput,
  patchMonitorAlertOptions,
  pickMonitorAlertOptions,
  repeatPresetForSeconds,
} from '../../frontend/src/admin/monitors/alert-policy';
import { apiErrorMessageKey, ApiError } from '../../frontend/src/api/errors';
import { groupScheduledMaintenance } from '../../frontend/src/components/status-page/maintenance-schedule';
import {
  buildBadgePath,
  buildBadgeSnippets,
  buildFeedUrls,
  buildPrometheusConfig,
  generateMetricsToken,
  splitPublicIncidents,
  validateBadgeLabel,
  validateIncidentCreateDraft,
  validateIncidentPatchDraft,
  validateIncidentUpdateDraft,
  validateMetricsToken,
} from '../../frontend/src/lib/status-operations';
import {
  HTTP_CHAIN_MAX_STEPS,
  HTTP_CHAIN_MIN_STEPS,
  addStepDraft,
  availableVariablesBeforeStep,
  createDefaultHttpChainDraft,
  moveStepDraft,
  parseHttpChainDraft,
  parseHttpChainSummary,
  removeStepDraft,
  serializeHttpChainOptions,
} from '../../frontend/src/admin/monitors/http-chain';
import {
  createDefaultMiddlewareDraft,
  middlewareTargetPlaceholder,
  parseMiddlewareDraft,
  parseMiddlewareSummary,
  serializeMiddlewareOptions,
} from '../../frontend/src/admin/monitors/middleware';
import {
  normalizeMultiProbeForType,
  parseMultiProbeOptions,
  stripMultiProbeOptions,
  switchToMultiProbe,
  switchToSingleProbe,
  toggleMultiProbeNode,
  updateMultiProbeOptions,
  validateMultiProbeSelection,
} from '../../frontend/src/admin/monitors/multi-probe';
import { readingLabel, toneForStatus } from '../../frontend/src/admin/monitors/presentation';
import { getMonitorStatusKey, selectSystemStatus } from '../../frontend/src/lib/monitor-status.ts';
import { filterMonitorByStatus } from '../../frontend/src/components/status-page/monitor-filters.ts';
import { STATUS_RAIL, beatStatus } from '../../frontend/src/components/status-page/status.ts';
import { ICON_PATH, ICON_VERSION, resolveSiteIconUrl } from '../../frontend/src/lib/icon-proxy.ts';
import { BRAND_ICON_PATH, BRAND_ICON_VERSION } from '../../backends/worker/src/lib/brand.ts';

let pass = 0;
let fail = 0;

function eq(label, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : fail++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}`);
  if (!ok) console.log(`        got:  ${JSON.stringify(got)}\n        want: ${JSON.stringify(want)}`);
}

const counts = (total, down, pending, unknown) => ({ total, down, pending, unknown });
eq('WARN-only systems stay yellow', selectSystemStatus(counts(1, 0, 1, 0)), 'warning');
eq('all confirmed down is red', selectSystemStatus(counts(2, 2, 0, 0)), 'error');
eq('mixed confirmed down remains yellow', selectSystemStatus(counts(2, 1, 0, 1)), 'warning');
eq('all unknown stays grey', selectSystemStatus(counts(2, 0, 0, 2)), 'unknown');
eq('mixed UP and unknown is uncertain', selectSystemStatus(counts(2, 0, 0, 1)), 'warning');
eq('unknown does not create an outage', selectSystemStatus(counts(2, 0, 0, 1)), 'warning');
eq('empty agent alert options are valid', validateAgentOptions('{}'), true);
eq('invalid agent recovery hysteresis is rejected in the form', validateAgentOptions(JSON.stringify({ alerts: { cpu: { enabled: true, threshold: 90, duration_sec: 60, recovery_pct: 100 } } })), false);

console.log('\nvalidateTarget - http');

eq('empty is required', validateTarget('http', ''), 'required');
eq('whitespace only is required', validateTarget('http', '   '), 'required');
eq('full url is fine', validateTarget('http', 'https://example.com/health'), null);
eq('bare host is fine (scheme is assumed)', validateTarget('http', 'example.com'), null);
eq('port is allowed', validateTarget('http', 'example.com:8443'), null);
/* 空格和编码后的空格都必须作为无效主机输入拒绝。
 * Reject host input containing spaces or encoded spaces. */
eq('garbage is bad_url', validateTarget('http', 'not a valid url at all'), 'bad_url');
eq('percent-encoded host is bad_url', validateTarget('http', 'not%20a%20valid%20url'), 'bad_url');
eq('spaces inside a host are bad_url', validateTarget('http', 'exa mple.com'), 'bad_url');
eq('a bare word with no dot is still a host', validateTarget('http', 'localhost'), null);

console.log('\nvalidateTarget - tcp');

eq('empty is required', validateTarget('tcp', ''), 'required');
eq('host:port is fine', validateTarget('tcp', 'db.example.com:5432'), null);
eq('tcp:// prefix is stripped', validateTarget('tcp', 'tcp://db.example.com:5432'), null);
eq('ipv4:port is fine', validateTarget('tcp', '1.1.1.1:53'), null);
eq('bracketed ipv6 is fine', validateTarget('tcp', '[::1]:5432'), null);
eq('missing port is need_host_port', validateTarget('tcp', 'db.example.com'), 'need_host_port');
eq('port 0 is bad_port', validateTarget('tcp', 'db.example.com:0'), 'bad_port');
eq('port 70000 is bad_port', validateTarget('tcp', 'db.example.com:70000'), 'bad_port');
eq('non-numeric port is need_host_port', validateTarget('tcp', 'db.example.com:abc'), 'need_host_port');
eq('tls prefix matches its type', validateTarget('tls', 'tls://status.example.com:443'), null);
eq('udp rejects a tcp prefix', validateTarget('udp', 'tcp://status.example.com:53'), 'need_host_port');
eq('websocket URL is accepted', validateTarget('websocket', 'wss://status.example.com/socket'), null);
eq('websocket fragments are rejected', validateTarget('websocket', 'wss://status.example.com/socket#fragment'), 'bad_url');

console.log('\nhostOfTarget - the add-on host');

eq('http url yields its host', hostOfTarget('http', 'https://www.cloudflare.com/health'), 'www.cloudflare.com');
eq('http bare host yields that host', hostOfTarget('http', 'example.com'), 'example.com');
eq('http with port drops the port', hostOfTarget('http', 'example.com:8443'), 'example.com');
eq('tcp yields the host without port', hostOfTarget('tcp', 'db.example.com:5432'), 'db.example.com');
eq('tcp ipv4 yields the address', hostOfTarget('tcp', '1.1.1.1:53'), '1.1.1.1');
eq('tcp bracketed ipv6 unwraps', hostOfTarget('tcp', '[::1]:5432'), '::1');
eq('tls prefix yields its host', hostOfTarget('tls', 'tls://status.example.com:443'), 'status.example.com');
eq('udp prefix yields its host', hostOfTarget('udp', 'udp://dns.example.com:53'), 'dns.example.com');
eq('websocket URL yields its host', hostOfTarget('websocket', 'wss://status.example.com/socket'), 'status.example.com');
eq('websocket IPv6 unwraps', hostOfTarget('websocket', 'wss://[::1]:8443/socket'), '::1');

/**
 * The regression. `new URL('https://' + 'not a valid url at all')` succeeds and
 * reports the percent-encoded string as the hostname, so the form offered to
 * check a host called `not%20a%20valid%20url%20at%20all`.
 * 回归场景：new URL 将无效目标的整串百分号编码后作为主机名，导致表单提示检查该字符串。
 */
eq('garbage yields null, not a percent-encoded string', hostOfTarget('http', 'not a valid url at all'), null);
eq('unparseable yields null', hostOfTarget('http', 'http://'), null);
eq('empty yields null', hostOfTarget('http', ''), null);
eq('tcp without port yields null', hostOfTarget('tcp', 'db.example.com'), null);
eq('underscore host is rejected', hostOfTarget('tcp', 'my_db.internal:5432'), null);
eq('tcp with a space in the host yields null', hostOfTarget('tcp', 'my host:5432'), null);
eq('localhost is a host', hostOfTarget('http', 'http://localhost:3000/health'), 'localhost');

// A path is not part of the host, and must not leak into the hint.
// 路径不是主机名的一部分，不得出现在提示中。
eq('path is not part of the host', hostOfTarget('http', 'https://example.com/a/b?c=1'), 'example.com');

console.log('\nreadingLabel - the Reading column is latency, always');

eq('up shows ms', readingLabel(709, 1), '709ms');
eq('warn shows ms', readingLabel(250, 2), '250ms');
// A latency is meaningful on failure: it is how long the check waited.
// 失败时的延迟仍有意义，表示检查等待了多久。
eq('down shows the timeout duration', readingLabel(10000, 0), '10000ms');
eq('never checked shows nothing', readingLabel(0, null), null);
eq('rounds to integer ms', readingLabel(128.6, 1), '129ms');

/**
 * The regression that motivated splitting the field. `v` used to be overloaded
 * - days for the old ssl/domain types - so an RDAP timeout of ~10.8 s rendered
 * as "10812d". Now that days live on the add-on readings, a value this large can
 * only ever be a latency, and it is formatted as one.
 * 导致字段拆分的回归：v 曾兼用于旧 SSL/域名类型的天数，使约 10.8 秒的 RDAP 超时显示为 10812d。
 * 天数移至附加检查读数后，如此大的值只表示延迟，应按延迟格式显示。
 */
eq('a failed expiry check reports ms, never days', readingLabel(10812, 0), '10812ms');

console.log('\ntoneForStatus');

eq('up is up', toneForStatus(1), 'up');
eq('warn is warn', toneForStatus(2), 'warn');
eq('down is down', toneForStatus(0), 'down');
eq('pending is pending', toneForStatus(4), 'pending');
// A monitor with no reading has not failed; colouring it red would report an
// outage for every freshly created monitor.
// 尚无读数的监控并未失败；标红会将每个新建监控误报为故障。
eq('never checked is idle, not down', toneForStatus(null), 'idle');

console.log('\ngetMonitorStatusKey - warn is not pending');

eq('warn reads as warn', getMonitorStatusKey(2), 'warn');
eq('pending reads as pending', getMonitorStatusKey(4), 'pending');
eq('up reads as up', getMonitorStatusKey(1), 'up');
eq('down reads as down', getMonitorStatusKey(0), 'down');
eq('missing heartbeat is unknown', getMonitorStatusKey(undefined), 'unknown');
eq('unavailable source is unknown', getMonitorStatusKey(2, false), 'unknown');
eq('unsupported status is unknown', getMonitorStatusKey(3), 'unknown');

const monitorFixture = { id: 1, sourceAvailable: true };
const heartbeat = (status, ping = 20) => ({ status, ping, time: '2026-01-01T00:00:00Z', msg: '' });
for (const [status, expected] of [[0, 'down'], [1, 'up'], [2, 'warn'], [4, 'pending']]) {
  const data = { 1: [heartbeat(status)] };
  eq(`${expected} matches its filter`, filterMonitorByStatus(monitorFixture, expected, data), true);
  eq(`${expected} does not match other filters`, filterMonitorByStatus(monitorFixture, expected === 'warn' ? 'pending' : 'warn', data), false);
}
eq('unavailable source does not match a heartbeat filter', filterMonitorByStatus({ ...monitorFixture, sourceAvailable: false }, 'warn', { 1: [heartbeat(2)] }), false);
eq('no heartbeat does not match a heartbeat filter', filterMonitorByStatus(monitorFixture, 'up', {}), false);
eq('warning rail color', STATUS_RAIL[beatStatus(heartbeat(2))], 'bg-warning');
eq('pending rail color', STATUS_RAIL[beatStatus(heartbeat(4))], 'bg-warning');

// selectSystemStatus counts a warn as attention without calling it an outage.
// selectSystemStatus 将 warn 计为需要关注，但不视为故障。
eq('a warn keeps the page yellow', selectSystemStatus({ total: 1, down: 0, warn: 1, pending: 0, unknown: 0, abnormal: 1 }), 'warning');

console.log('\nresolveSiteIconUrl - the configured icon wins');

eq('frontend and backend use the same icon endpoint', ICON_PATH, BRAND_ICON_PATH);
eq('frontend and backend use the same icon cache version', ICON_VERSION, BRAND_ICON_VERSION);

/*
  `site.icon` is a runtime setting, and the header used to ignore it: the mark
  was always the generated one, so changing the setting changed nothing
  visible. `iconCandidates` was a field with no consumer at all.
  site.icon 是运行时设置；页头过去忽略它，始终显示生成的标志，修改设置也没有可见效果。
  iconCandidates 字段则完全没有使用方。
*/
eq('the generated mark is the fallback', resolveSiteIconUrl(undefined), `${ICON_PATH}?v=${ICON_VERSION}`);
eq('an empty configured icon falls back', resolveSiteIconUrl({ icon: '' }), `${ICON_PATH}?v=${ICON_VERSION}`);
eq('whitespace is not an icon', resolveSiteIconUrl({ icon: '   ' }), `${ICON_PATH}?v=${ICON_VERSION}`);
eq('a configured https icon is used as given', resolveSiteIconUrl({ icon: 'https://cdn.example/mark.svg' }), 'https://cdn.example/mark.svg');
eq('a configured root path is used as given', resolveSiteIconUrl({ icon: '/assets/mark.png' }), '/assets/mark.png');
eq(
  'the generated endpoint keeps its version, so a new mark is not cached away',
  resolveSiteIconUrl({ icon: '/api/public/icon' }),
  `${ICON_PATH}?v=${ICON_VERSION}`,
);
eq(
  'a stale version in the setting is replaced, not trusted',
  resolveSiteIconUrl({ icon: '/api/public/icon?v=1' }),
  `${ICON_PATH}?v=${ICON_VERSION}`,
);
eq(
  'the header form keeps the page id and the tight crop',
  resolveSiteIconUrl({ icon: '/api/public/icon' }, 'page-a', { tight: true }),
  `${ICON_PATH}?v=${ICON_VERSION}&pageId=page-a&tight=1`,
);
eq(
  'iconCandidates is consulted when icon is absent',
  resolveSiteIconUrl({ icon: null, iconCandidates: ['https://cdn.example/second.svg'] }),
  'https://cdn.example/second.svg',
);
eq(
  'a blank candidate is skipped, not rendered as an empty src',
  resolveSiteIconUrl({ icon: '', iconCandidates: ['', 'https://cdn.example/third.svg'] }),
  'https://cdn.example/third.svg',
);

console.log('\nmonitor alert policy - serialization, cycle filtering, and error mapping');

eq(
  'patchMonitorAlertOptions preserves unrelated keys and omits cleared/zero alert fields',
  JSON.parse(
    patchMonitorAlertOptions(
      JSON.stringify({ headers: { 'X-Test': '1' }, alert_fail_threshold: 3, alert_parent_monitor_id: 'm1', alert_repeat_interval_sec: 900 }),
      { alert_fail_threshold: 4, alert_recovery_threshold: 2, alert_repeat_interval_sec: 0, alert_parent_monitor_id: undefined },
    ),
  ),
  { headers: { 'X-Test': '1' }, alert_fail_threshold: 4, alert_recovery_threshold: 2 },
);

eq(
  'pickMonitorAlertOptions extracts defined alert keys cleanly',
  pickMonitorAlertOptions({ headers: {}, alert_fail_threshold: 2, alert_recovery_threshold: 3, alert_repeat_interval_sec: 3600, alert_parent_monitor_id: 'p1' }),
  { alert_fail_threshold: 2, alert_recovery_threshold: 3, alert_repeat_interval_sec: 3600, alert_parent_monitor_id: 'p1' },
);

eq('threshold input allows blank for default', parseThresholdInput(''), { value: undefined, valid: true });
eq('threshold input accepts 1..10', parseThresholdInput('10'), { value: 10, valid: true });
eq('threshold input rejects 0 and 11', [parseThresholdInput('0').valid, parseThresholdInput('11').valid], [false, false]);
eq('custom repeat input validates 1..604800', [parseCustomRepeatInput('60').value, parseCustomRepeatInput('0').valid, parseCustomRepeatInput('604801').valid], [60, false, false]);
eq('repeatPresetForSeconds maps presets and custom values', [repeatPresetForSeconds(undefined), repeatPresetForSeconds(0), repeatPresetForSeconds(3600), repeatPresetForSeconds(7200)], ['0', '0', '3600', ALERT_REPEAT_CUSTOM]);
eq('formatRepeatDurationParts picks cleanest unit', [formatRepeatDurationParts(86400), formatRepeatDurationParts(7200), formatRepeatDurationParts(900), formatRepeatDurationParts(90)], [{ unit: 'days', n: 1 }, { unit: 'hours', n: 2 }, { unit: 'minutes', n: 15 }, { unit: 'seconds', n: 90 }]);
eq('hasCustomAlertPolicy detects defaults vs custom settings', [hasCustomAlertPolicy({}), hasCustomAlertPolicy({ alert_repeat_interval_sec: 0 }), hasCustomAlertPolicy({ alert_parent_monitor_id: 'p1' })], [false, false, true]);

const chain = [
  { id: 'root', name: 'A Root', options_json: '{}' },
  { id: 'mid', name: 'B Mid', options_json: JSON.stringify({ alert_parent_monitor_id: 'root' }) },
  { id: 'leaf', name: 'C Leaf', options_json: JSON.stringify({ alert_parent_monitor_id: 'mid' }) },
  { id: 'other', name: 'D Other', options_json: '{}' },
];
eq(
  'buildParentMonitorCandidates excludes self and cycle-forming descendants',
  buildParentMonitorCandidates(chain, 'mid').map((m) => m.id),
  ['root', 'other'],
);
eq(
  'buildParentMonitorCandidates allows all monitors when creating a new monitor',
  buildParentMonitorCandidates(chain, undefined).map((m) => m.id),
  ['root', 'mid', 'leaf', 'other'],
);
eq(
  'validateAgentOptions accepts per-monitor alert policy fields',
  validateAgentOptions(JSON.stringify({ notificationEnabled: true, notificationChannelIds: [], alert_fail_threshold: 2, alert_recovery_threshold: 2, alert_repeat_interval_sec: 900, alert_parent_monitor_id: 'root' })),
  true,
);
eq(
  'validateAgentOptions rejects out-of-range alert policy fields',
  validateAgentOptions(JSON.stringify({ alert_fail_threshold: 11 })),
  false,
);

for (const code of [
  'alert_fail_threshold_invalid',
  'alert_recovery_threshold_invalid',
  'alert_repeat_interval_sec_invalid',
  'alert_parent_monitor_id_invalid',
  'alert_parent_monitor_not_found',
  'alert_parent_monitor_cycle',
]) {
  eq(`apiErrorMessageKey maps ${code}`, apiErrorMessageKey(new ApiError(code, 400)), `admin.error.${code}`);
}

console.log('\nmulti-node consensus probe - serialization, validation, and error mapping');

const AGENT_A = '11111111-1111-4111-8111-111111111111';
const AGENT_B = '22222222-2222-4222-8222-222222222222';
const AGENT_C = '33333333-3333-4333-8333-333333333333';

const switchedToMulti = switchToMultiProbe(
  JSON.stringify({ check_source: { type: 'server' }, headers: { 'X-Probe': '1' } }),
  [{ type: 'server' }, { type: 'agent', agent_id: AGENT_A }],
  'majority',
);
eq('switchToMultiProbe removes check_source and preserves unrelated options', JSON.parse(switchedToMulti), {
  headers: { 'X-Probe': '1' },
  check_sources: [{ type: 'server' }, { type: 'agent', agent_id: AGENT_A }],
  check_consensus: 'majority',
});

eq('parseMultiProbeOptions detects multi mode and dedupes sources', parseMultiProbeOptions(switchedToMulti), {
  mode: 'multi',
  sources: [{ type: 'server' }, { type: 'agent', agent_id: AGENT_A }],
  consensus: 'majority',
});

const switchedBackSingle = switchToSingleProbe(switchedToMulti, { type: 'server' });
eq('switchToSingleProbe strips check_sources and check_consensus', JSON.parse(switchedBackSingle), {
  headers: { 'X-Probe': '1' },
  check_source: { type: 'server' },
});

const toggledAdd = toggleMultiProbeNode([{ type: 'server' }, { type: 'agent', agent_id: AGENT_A }], { type: 'agent', agent_id: AGENT_B });
eq('toggleMultiProbeNode appends new node', toggledAdd.length, 3);
const toggledRemove = toggleMultiProbeNode(toggledAdd, { type: 'agent', agent_id: AGENT_A });
eq('toggleMultiProbeNode removes existing node', toggledRemove, [{ type: 'server' }, { type: 'agent', agent_id: AGENT_B }]);

const updatedStrategy = updateMultiProbeOptions(switchedToMulti, { check_consensus: 'all_down' });
eq('updateMultiProbeOptions updates consensus cleanly', JSON.parse(updatedStrategy).check_consensus, 'all_down');

const normalizedUdp = normalizeMultiProbeForType(switchedToMulti, 'udp');
eq('normalizeMultiProbeForType drops local server node for udp', JSON.parse(normalizedUdp).check_sources, [{ type: 'agent', agent_id: AGENT_A }]);
const normalizedDns = normalizeMultiProbeForType(switchedToMulti, 'dns');
eq('normalizeMultiProbeForType keeps multi-probe options for standalone dns', parseMultiProbeOptions(normalizedDns).mode, 'multi');
const workerTls = normalizeMultiProbeForType(switchedToMulti.replace('"server"', '"worker"'), 'tls', 'worker');
eq('Worker cannot run TLS as a local consensus node', JSON.parse(workerTls).check_sources, [{ type: 'agent', agent_id: AGENT_A }]);
const normalizedPush = normalizeMultiProbeForType(switchedToMulti, 'push');
eq('normalizeMultiProbeForType strips multi-probe options for passive types', parseMultiProbeOptions(normalizedPush).mode, 'single');
eq('stripMultiProbeOptions removes multi-probe fields', JSON.parse(stripMultiProbeOptions(switchedToMulti)), { headers: { 'X-Probe': '1' } });

eq('validateMultiProbeSelection accepts valid http multi-node config', validateMultiProbeSelection('http', switchedToMulti, 'server'), null);
eq('validateMultiProbeSelection accepts valid http_chain and redis multi-node config', [
  validateMultiProbeSelection('http_chain', switchedToMulti, 'server'),
  validateMultiProbeSelection('redis', switchedToMulti, 'server'),
  validateMultiProbeSelection('dns', switchedToMulti, 'server'),
], [null, null, null]);
eq('validateMultiProbeSelection rejects <2 nodes', validateMultiProbeSelection('http', JSON.stringify({ check_sources: [{ type: 'server' }], check_consensus: 'majority' }), 'server'), 'check_sources_count_invalid');
eq('validateMultiProbeSelection rejects local server node on udp', validateMultiProbeSelection('udp', switchedToMulti, 'server'), 'agent_source_required');
eq('validateMultiProbeSelection accepts agent-only udp multi-node config', validateMultiProbeSelection('udp', JSON.stringify({ check_sources: [{ type: 'agent', agent_id: AGENT_A }, { type: 'agent', agent_id: AGENT_C }], check_consensus: 'any_down' }), 'server'), null);

for (const [code, key] of [
  ['check_sources_required', 'admin.error.check_sources_required'],
  ['check_source_conflict', 'admin.error.check_source_conflict'],
  ['check_sources_type_unsupported', 'admin.error.check_sources_type_unsupported'],
  ['check_sources_invalid', 'admin.error.check_sources_invalid'],
  ['check_sources_count_invalid', 'admin.error.check_sources_count_invalid'],
  ['check_sources_duplicate', 'admin.error.check_sources_duplicate'],
  ['check_consensus_invalid', 'admin.error.check_consensus_invalid'],
  ['agent_source_required', 'admin.form.agentOnlySourceHint'],
  ['agent_probe_disabled', 'error.sourceUnavailable'],
  ['agent_probe_capability_required', 'admin.form.agentUpgrade'],
  ['agent_offline', 'admin.agents.commandOffline'],
]) {
  eq(`apiErrorMessageKey maps ${code}`, apiErrorMessageKey(new ApiError(code, 400)), key);
}

console.log('\nhttp_chain - serialization, variable references, step helpers, and error mapping');

eq('validateTarget skips top-level target for http_chain', validateTarget('http_chain', ''), null);
eq('hostOfTarget returns null for http_chain', hostOfTarget('http_chain', 'https://example.com/login'), null);

const defaultChain = createDefaultHttpChainDraft();
eq('default http_chain draft starts with 2 steps', defaultChain.steps.length, HTTP_CHAIN_MIN_STEPS);
eq('removeStepDraft enforces minimum of 2 steps', removeStepDraft(defaultChain.steps, 0).length, HTTP_CHAIN_MIN_STEPS);

let grownSteps = defaultChain.steps;
for (let i = 0; i < 10; i++) grownSteps = addStepDraft(grownSteps);
eq('addStepDraft enforces maximum of 5 steps', grownSteps.length, HTTP_CHAIN_MAX_STEPS);

const parsedPadded = parseHttpChainDraft(JSON.stringify({ steps: [{ method: 'POST', url: 'https://api.example.com/login' }] }));
eq('parseHttpChainDraft pads 1-step input to 2 steps', parsedPadded.steps.length, 2);

const validDraft = parseHttpChainDraft(
  JSON.stringify({
    steps: [
      {
        name: 'Sign in',
        method: 'POST',
        url: 'https://api.example.com/login',
        headers: { 'Content-Type': 'application/json' },
        body: '{"user":"demo"}',
        expected_status: '200',
        extract: [{ name: 'token', source: 'json', path: 'data.token', secret: true }],
      },
      {
        name: 'Profile',
        method: 'GET',
        url: 'https://api.example.com/me',
        headers: { Authorization: 'Bearer {{token}}' },
        expected_status: '200-299',
        keyword: 'ok',
      },
    ],
    stepTimeoutMs: 5000,
    maxLatencyMs: 12000,
  }),
);
validDraft.steps[1].body = 'ignored-on-get';

eq('availableVariablesBeforeStep is empty on step 0', availableVariablesBeforeStep(validDraft.steps, 0), []);
eq('availableVariablesBeforeStep exposes prior extracted variables on step 1', availableVariablesBeforeStep(validDraft.steps, 1), [
  { name: 'token', secret: true, stepIndex: 0 },
]);

const reordered = moveStepDraft(validDraft.steps, 0, 1);
eq('moveStepDraft swaps step order cleanly', reordered.map((s) => s.name), ['Profile', 'Sign in']);

const serializedValid = serializeHttpChainOptions(
  validDraft,
  JSON.stringify({
    notificationEnabled: true,
    notificationChannelIds: ['ch-1'],
    alert_fail_threshold: 2,
    check_sources: [{ type: 'server' }, { type: 'agent', agent_id: AGENT_A }],
    check_consensus: 'majority',
    check_source: { type: 'agent', agent_id: AGENT_A },
  }),
  'server',
);
eq('serializeHttpChainOptions validates a complete chain cleanly', serializedValid.error, null);
eq('serializeHttpChainOptions sets firstUrl from step 0', serializedValid.firstUrl, 'https://api.example.com/login');
eq(
  'serializeHttpChainOptions preserves notifications, alert policy, and multi-node sources while stripping GET body',
  serializedValid.options,
  {
    alert_fail_threshold: 2,
    notificationEnabled: true,
    notificationChannelIds: ['ch-1'],
    check_sources: [{ type: 'server' }, { type: 'agent', agent_id: AGENT_A }],
    check_consensus: 'majority',
    steps: [
      {
        method: 'POST',
        url: 'https://api.example.com/login',
        name: 'Sign in',
        headers: { 'Content-Type': 'application/json' },
        body: '{"user":"demo"}',
        expected_status: '200',
        extract: [{ name: 'token', source: 'json', path: 'data.token', secret: true }],
      },
      {
        method: 'GET',
        url: 'https://api.example.com/me',
        name: 'Profile',
        headers: { Authorization: 'Bearer {{token}}' },
        expected_status: '200-299',
        keyword: 'ok',
      },
    ],
    stepTimeoutMs: 5000,
    maxLatencyMs: 12000,
  },
);

const undefinedVarDraft = parseHttpChainDraft(JSON.stringify(serializedValid.options));
undefinedVarDraft.steps = moveStepDraft(undefinedVarDraft.steps, 0, 1);
eq(
  'serializeHttpChainOptions rejects referencing a variable before it is extracted',
  serializeHttpChainOptions(undefinedVarDraft, '{}', 'server').error,
  'http_chain_variable_undefined',
);

const dupVarDraft = parseHttpChainDraft(JSON.stringify(serializedValid.options));
dupVarDraft.steps[1].extract.push({ id: 'dup', name: 'token', source: 'header', path: 'x-token', secret: false });
eq(
  'serializeHttpChainOptions rejects duplicate extracted variable names',
  serializeHttpChainOptions(dupVarDraft, '{}', 'server').error,
  'http_chain_variable_duplicate',
);

const dupHeaderDraft = parseHttpChainDraft(JSON.stringify(serializedValid.options));
dupHeaderDraft.steps[1].headers.push({ id: 'h2', name: 'authorization', value: 'Bearer other' });
eq(
  'serializeHttpChainOptions rejects case-insensitive duplicate headers',
  serializeHttpChainOptions(dupHeaderDraft, '{}', 'server').error,
  'http_chain_headers_invalid',
);

const summary = parseHttpChainSummary(JSON.stringify(serializedValid.options));
eq('parseHttpChainSummary returns non-sensitive step summary without headers or body', summary, {
  steps: [
    { index: 0, name: 'Sign in', method: 'POST', url: 'https://api.example.com/login', extractCount: 1 },
    { index: 1, name: 'Profile', method: 'GET', url: 'https://api.example.com/me', extractCount: 0 },
  ],
  stepTimeoutMs: 5000,
  maxLatencyMs: 12000,
});

const HTTP_CHAIN_ERROR_CODES = [
  'http_chain_options_invalid',
  'http_chain_steps_invalid',
  'http_chain_step_invalid',
  'http_chain_name_invalid',
  'http_chain_method_invalid',
  'http_chain_url_invalid',
  'http_chain_headers_invalid',
  'http_chain_body_invalid',
  'http_chain_expected_status_invalid',
  'http_chain_keyword_invalid',
  'http_chain_template_invalid',
  'http_chain_variable_invalid',
  'http_chain_variable_undefined',
  'http_chain_variable_duplicate',
  'http_chain_extract_invalid',
  'http_chain_extract_path_invalid',
  'http_chain_step_timeout_invalid',
  'http_chain_max_latency_invalid',
  'http_chain_target_invalid',
  'http_chain_transport_invalid',
  'http_chain_source_unsupported',
  'http_chain_addons_unsupported',
];
eq('all 22 http_chain error codes are verified', HTTP_CHAIN_ERROR_CODES.length, 22);
for (const code of HTTP_CHAIN_ERROR_CODES) {
  eq(`apiErrorMessageKey maps ${code}`, apiErrorMessageKey(new ApiError(code, 400)), `admin.error.${code}`);
}

console.log('\nstatus operations - badges, metrics, incidents & error mappings');

eq('global default badge path omits default query params', buildBadgePath({}), '/api/public/badge/status.svg');
eq(
  'monitor badge path encodes metric, style and label',
  buildBadgePath({ monitorNumId: 42, metric: 'uptime', style: 'flat-square', label: 'API Gateway' }),
  '/api/public/badge/monitors/42.svg?metric=uptime&style=flat-square&label=API+Gateway',
);
eq('badge label validation accepts empty and <=80 chars', [validateBadgeLabel(''), validateBadgeLabel('Status')], ['ok', 'ok']);
eq('badge label validation rejects >80 chars and whitespace-only', [validateBadgeLabel('a'.repeat(81)), validateBadgeLabel('   ')], ['invalid', 'invalid']);

const snippets = buildBadgeSnippets(
  'https://status.example.com/',
  { monitorNumId: 7, metric: 'uptime', style: 'flat', label: 'Core [API]' },
  'Core [API]',
  '/monitor/7',
);
eq('badge snippets build absolute svg url', snippets.svgUrl, 'https://status.example.com/api/public/badge/monitors/7.svg?metric=uptime&label=Core+%5BAPI%5D');
eq(
  'badge snippets escape markdown alt text and wrap link',
  snippets.markdown,
  '[![Core \\[API\\]](https://status.example.com/api/public/badge/monitors/7.svg?metric=uptime&label=Core+%5BAPI%5D)](https://status.example.com/monitor/7)',
);
eq(
  'badge snippets build html anchor with img',
  snippets.html,
  '<a href="https://status.example.com/monitor/7"><img src="https://status.example.com/api/public/badge/monitors/7.svg?metric=uptime&amp;label=Core+%5BAPI%5D" alt="Core [API]" /></a>',
);
eq('feed urls point to public rss and atom endpoints', buildFeedUrls('https://status.example.com/'), {
  rss: 'https://status.example.com/api/public/feed.rss',
  atom: 'https://status.example.com/api/public/feed.atom',
});

eq('metrics token validation distinguishes empty, short, invalid and valid', [
  validateMetricsToken(''),
  validateMetricsToken('short-token'),
  validateMetricsToken('valid-token-with space-1234'),
  validateMetricsToken('a'.repeat(257)),
  validateMetricsToken('polaris_metrics_token_0123456789'),
], ['empty', 'too_short', 'invalid_chars', 'too_long', 'ok']);
const generatedToken = generateMetricsToken(32);
eq('generateMetricsToken produces valid 32-char token', [generatedToken.length, validateMetricsToken(generatedToken)], [32, 'ok']);
eq(
  'buildPrometheusConfig includes bearer auth when token configured',
  buildPrometheusConfig('https://status.example.com', true).includes('credentials: <YOUR_METRICS_TOKEN>'),
  true,
);
eq(
  'buildPrometheusConfig omits authorization block when no token',
  buildPrometheusConfig('https://status.example.com', false).includes('authorization:'),
  false,
);

eq(
  'validateIncidentCreateDraft rejects empty title',
  validateIncidentCreateDraft({ title: '   ', status: 'investigating', impact: 'minor', isPublic: true, monitorIds: [], message: 'Looking into it' }).error,
  'invalid_incident_title',
);
eq(
  'validateIncidentCreateDraft rejects empty message',
  validateIncidentCreateDraft({ title: 'API Outage', status: 'investigating', impact: 'major', isPublic: true, monitorIds: [], message: '  ' }).error,
  'invalid_incident_message',
);
eq(
  'validateIncidentCreateDraft trims and deduplicates monitors',
  validateIncidentCreateDraft({
    title: '  API Outage  ',
    status: 'investigating',
    impact: 'critical',
    isPublic: true,
    monitorIds: ['m1', 'm2', 'm1'],
    message: '  Investigating errors  ',
  }),
  {
    error: null,
    payload: {
      title: 'API Outage',
      status: 'investigating',
      impact: 'critical',
      is_public: true,
      monitor_ids: ['m1', 'm2'],
      message: 'Investigating errors',
    },
  },
);
eq(
  'validateIncidentPatchDraft returns metadata-only payload',
  validateIncidentPatchDraft({ title: 'Updated Title', impact: 'none', isPublic: false, monitorIds: ['m1'] }),
  {
    error: null,
    payload: { title: 'Updated Title', impact: 'none', is_public: false, monitor_ids: ['m1'] },
  },
);
eq(
  'validateIncidentUpdateDraft validates stage and message',
  validateIncidentUpdateDraft({ status: 'resolved', message: 'All systems recovered.' }),
  { error: null, payload: { status: 'resolved', message: 'All systems recovered.' } },
);

const splitResult = splitPublicIncidents([
  { id: 'r1', title: 'Old resolved', status: 'resolved', impact: 'minor', is_public: true, monitor_ids: [], monitors: [], created_at: 10, updated_at: 20, resolved_at: 20, updates: [] },
  { id: 'a1', title: 'Active 1', status: 'investigating', impact: 'major', is_public: true, monitor_ids: [], monitors: [], created_at: 30, updated_at: 35, resolved_at: null, updates: [] },
  { id: 'r2', title: 'Newer resolved', status: 'resolved', impact: 'none', is_public: true, monitor_ids: [], monitors: [], created_at: 40, updated_at: 50, resolved_at: 50, updates: [] },
  { id: 'a2', title: 'Active 2', status: 'monitoring', impact: 'minor', is_public: true, monitor_ids: [], monitors: [], created_at: 25, updated_at: 60, resolved_at: null, updates: [] },
]);
eq('splitPublicIncidents partitions and sorts active/resolved descending', {
  active: splitResult.active.map((i) => i.id),
  resolved: splitResult.resolved.map((i) => i.id),
}, { active: ['a2', 'a1'], resolved: ['r2', 'r1'] });

const STATUS_OPS_ERROR_CODES = [
  'invalid_badge_metric',
  'invalid_badge_style',
  'invalid_badge_label',
  'invalid_incident_title',
  'invalid_incident_status',
  'invalid_incident_impact',
  'invalid_incident_visibility',
  'invalid_incident_monitors',
  'invalid_incident_message',
];
eq('all 9 status operations error codes are verified', STATUS_OPS_ERROR_CODES.length, 9);
for (const code of STATUS_OPS_ERROR_CODES) {
  eq(`apiErrorMessageKey maps ${code}`, apiErrorMessageKey(new ApiError(code, 400)), `admin.error.${code}`);
}

console.log('\nmiddleware protocols - target, options, password contract & 18 error codes');

eq('middleware target accepts bare host and host:port and ipv6', [
  validateTarget('redis', 'redis.internal'),
  validateTarget('redis', 'redis.internal:6380'),
  validateTarget('postgres', '[::1]:5432'),
  validateTarget('mqtt', 'broker.local:70000'),
  validateTarget('grpc', 'bad host'),
], [null, null, null, 'bad_port', 'no_hostname']);
eq('hostOfTarget returns null for middleware protocols', hostOfTarget('postgres', 'db.example.com:5432'), null);

eq('middlewareTargetPlaceholder uses protocol & encryption default ports', [
  middlewareTargetPlaceholder('redis', 'plain'),
  middlewareTargetPlaceholder('grpc', 'plain'),
  middlewareTargetPlaceholder('grpc', 'tls'),
  middlewareTargetPlaceholder('smtp', 'plain'),
  middlewareTargetPlaceholder('smtp', 'starttls'),
  middlewareTargetPlaceholder('smtp', 'tls'),
  middlewareTargetPlaceholder('imap', 'tls'),
  middlewareTargetPlaceholder('mqtt', 'tls'),
], [
  'redis.example.com:6379',
  'grpc.example.com:50051',
  'grpc.example.com:443',
  'mail.example.com:25',
  'mail.example.com:587',
  'mail.example.com:465',
  'mail.example.com:993',
  'broker.example.com:8883',
]);

const redisBase = JSON.stringify({
  notificationEnabled: true,
  notificationChannelIds: ['ch1'],
  alert_fail_threshold: 2,
  check_sources: [{ type: 'server' }, { type: 'agent', agent_id: AGENT_A }],
  check_consensus: 'majority',
  headers: { 'X-Drop': '1' },
});
const redisKeep = serializeMiddlewareOptions(
  'redis',
  { ...createDefaultMiddlewareDraft(), transport: 'tls', serverName: 'cache.example.com', username: 'default', password: '', clearPassword: false, maxLatencyMs: '250' },
  redisBase,
  { isEdit: true, hasPassword: true, backendSource: 'server' },
);
eq('redis edit omits password to preserve stored secret and strips incompatible fields', redisKeep, {
  options: {
    alert_fail_threshold: 2,
    notificationEnabled: true,
    notificationChannelIds: ['ch1'],
    check_sources: [{ type: 'server' }, { type: 'agent', agent_id: AGENT_A }],
    check_consensus: 'majority',
    tls: true,
    serverName: 'cache.example.com',
    maxLatencyMs: 250,
    username: 'default',
  },
  error: null,
});
eq('redis edit omit never includes password key', Object.hasOwn(redisKeep.options, 'password'), false);

const redisReplace = serializeMiddlewareOptions(
  'redis',
  { ...createDefaultMiddlewareDraft(), password: 'new-secret-value', clearPassword: false },
  '{}',
  { isEdit: true, hasPassword: true },
);
eq('redis replace sends non-empty password string', [redisReplace.error, redisReplace.options.password], [null, 'new-secret-value']);

const redisClear = serializeMiddlewareOptions(
  'redis',
  { ...createDefaultMiddlewareDraft(), password: '', clearPassword: true },
  '{}',
  { isEdit: true, hasPassword: true },
);
eq('redis clear sends empty string password, never null', [redisClear.error, redisClear.options.password], [null, '']);

const smtpStarttls = serializeMiddlewareOptions(
  'smtp',
  { ...createDefaultMiddlewareDraft(), transport: 'starttls', serverName: 'mail.example.com' },
  '{}',
);
eq('smtp starttls sets starttls without tls conflict', [smtpStarttls.error, smtpStarttls.options.starttls, smtpStarttls.options.tls], [null, true, undefined]);

const mqttBadAuth = serializeMiddlewareOptions(
  'mqtt',
  { ...createDefaultMiddlewareDraft(), password: 'secret-without-user', username: '' },
  '{}',
);
eq('mqtt rejects password without username', mqttBadAuth.error, 'middleware_credentials_invalid');

const mqttEditMissingUser = serializeMiddlewareOptions(
  'mqtt',
  { ...createDefaultMiddlewareDraft(), username: '', password: '', clearPassword: false },
  '{}',
  { isEdit: true, hasPassword: true },
);
eq('mqtt edit rejects clearing username while stored password remains', mqttEditMissingUser.error, 'middleware_credentials_invalid');

const pgParsed = parseMiddlewareDraft('postgres', JSON.stringify({ tls: true, user: 'monitor', database: 'appdb', maxLatencyMs: 800 }));
eq('parseMiddlewareDraft restores postgres fields cleanly', [pgParsed.transport, pgParsed.user, pgParsed.database, pgParsed.maxLatencyMs], ['tls', 'monitor', 'appdb', '800']);

const redisSummary = parseMiddlewareSummary('redis', JSON.stringify({ tls: true, username: 'default', password: 'must-not-leak' }), true);
eq('parseMiddlewareSummary exposes non-sensitive metadata without password', redisSummary, {
  transport: 'tls',
  serverName: undefined,
  maxLatencyMs: undefined,
  username: 'default',
  user: undefined,
  database: undefined,
  service: undefined,
  clientId: undefined,
  hasPassword: true,
  hasAuth: true,
});

const MIDDLEWARE_CODES = [
  'middleware_target_invalid',
  'middleware_options_invalid',
  'middleware_source_unsupported',
  'middleware_tls_invalid',
  'middleware_starttls_invalid',
  'middleware_tls_conflict',
  'middleware_server_name_invalid',
  'middleware_max_latency_invalid',
  'middleware_username_invalid',
  'middleware_password_invalid',
  'middleware_user_invalid',
  'middleware_database_invalid',
  'middleware_service_invalid',
  'middleware_client_id_invalid',
  'middleware_credentials_invalid',
  'middleware_addons_unsupported',
  'middleware_transport_invalid',
  'monitor_type_unsupported',
];
eq('all 18 middleware error codes are verified', MIDDLEWARE_CODES.length, 18);
for (const code of MIDDLEWARE_CODES) {
  eq(`apiErrorMessageKey maps ${code}`, apiErrorMessageKey(new ApiError(code, 400)), `admin.error.${code}`);
}

console.log('\ngroupScheduledMaintenance - merging and ordering scheduled notices');

eq(
  'single scheduled item stays one group with shared description',
  groupScheduledMaintenance([
    { title: 'Tokyo upgrade', description: 'Rolling switchover', startsAt: '2026-11-30T02:52:00.000Z', endsAt: '2026-11-30T03:22:00.000Z' },
  ]),
  [{
    title: 'Tokyo upgrade',
    sharedDescription: 'Rolling switchover',
    periods: [{ title: 'Tokyo upgrade', description: 'Rolling switchover', startsAt: '2026-11-30T02:52:00.000Z', endsAt: '2026-11-30T03:22:00.000Z' }],
  }],
);

eq(
  'same title and same description merge into one group sorted by startsAt',
  groupScheduledMaintenance([
    { title: 'Tokyo upgrade', description: 'Rolling switchover', startsAt: '2026-12-06T02:00:00.000Z', endsAt: '2026-12-06T02:30:00.000Z' },
    { title: 'Tokyo upgrade', description: 'Rolling switchover', startsAt: '2026-11-30T02:52:00.000Z', endsAt: '2026-11-30T03:22:00.000Z' },
  ]),
  [{
    title: 'Tokyo upgrade',
    sharedDescription: 'Rolling switchover',
    periods: [
      { title: 'Tokyo upgrade', description: 'Rolling switchover', startsAt: '2026-11-30T02:52:00.000Z', endsAt: '2026-11-30T03:22:00.000Z' },
      { title: 'Tokyo upgrade', description: 'Rolling switchover', startsAt: '2026-12-06T02:00:00.000Z', endsAt: '2026-12-06T02:30:00.000Z' },
    ],
  }],
);

eq(
  'same title with different descriptions keeps one title and per-period descriptions sorted chronologically',
  groupScheduledMaintenance([
    { title: 'Tokyo upgrade', description: 'Phase 2', startsAt: '2026-12-06T02:00:00.000Z', endsAt: '2026-12-06T02:30:00.000Z' },
    { title: 'Tokyo upgrade', description: 'Phase 1', startsAt: '2026-11-30T02:52:00.000Z', endsAt: '2026-11-30T03:22:00.000Z' },
  ]),
  [{
    title: 'Tokyo upgrade',
    sharedDescription: null,
    periods: [
      { title: 'Tokyo upgrade', description: 'Phase 1', startsAt: '2026-11-30T02:52:00.000Z', endsAt: '2026-11-30T03:22:00.000Z' },
      { title: 'Tokyo upgrade', description: 'Phase 2', startsAt: '2026-12-06T02:00:00.000Z', endsAt: '2026-12-06T02:30:00.000Z' },
    ],
  }],
);

eq(
  'distinct titles stay separate in first-seen order',
  groupScheduledMaintenance([
    { title: 'Network upgrade', description: 'Edge routers', startsAt: '2026-12-01T01:00:00.000Z', endsAt: '2026-12-01T01:30:00.000Z' },
    { title: 'Database vacuum', description: 'Read-only window', startsAt: '2026-12-02T01:00:00.000Z', endsAt: '2026-12-02T01:30:00.000Z' },
    { title: 'Network upgrade', description: 'Edge routers', startsAt: '2026-12-08T01:00:00.000Z', endsAt: '2026-12-08T01:30:00.000Z' },
  ]).map((g) => ({ title: g.title, count: g.periods.length, shared: g.sharedDescription })),
  [
    { title: 'Network upgrade', count: 2, shared: 'Edge routers' },
    { title: 'Database vacuum', count: 1, shared: 'Read-only window' },
  ],
);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
