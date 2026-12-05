import assert from 'node:assert/strict';
import { agentRuntimeConfigForCapabilities, parseAgentRuntimeConfig, sameAgentRuntimeConfig } from '../../shared/agent-runtime-config';
import { asBasicReportParams } from '../../backends/worker/src/lib/agent/protocol';
import fixture from '../fixtures/agent-telemetry-config.json';

const { core, defaults } = fixture;
const keys = Object.keys(defaults) as (keyof typeof defaults)[];
const full = { ...core, ...defaults };
assert.deepEqual(parseAgentRuntimeConfig(core), full);
for (let mask = 0; mask < 1 << keys.length; mask++) {
  const partial = Object.fromEntries(keys.filter((_, i) => mask & (1 << i)).map(key => [key, !defaults[key]]));
  assert.deepEqual(parseAgentRuntimeConfig({ ...core, ...partial }), { ...full, ...partial });
}
for (const key of keys) {
  for (const invalid of [null, undefined, 0, 1, 'true', [], {}]) {
    assert.equal(parseAgentRuntimeConfig({ ...core, [key]: invalid }), null, key);
  }
  assert.equal(sameAgentRuntimeConfig(full, { ...full, [key]: !defaults[key] }), false, key);
}
for (const key of Object.keys(core)) {
  const missing: Record<string, unknown> = { ...full };
  delete missing[key];
  assert.equal(parseAgentRuntimeConfig(missing), null, key);
}
for (const key of ['unknown', 'collect_unknown', 'constructor', '__proto__']) {
  assert.equal(parseAgentRuntimeConfig({ ...core, [key]: true }), null, key);
}
for (const value of [null, [], true, 'config']) assert.equal(parseAgentRuntimeConfig(value), null);
for (const key of ['sample_interval_secs', 'report_interval_secs']) {
  for (const invalid of ['5', null, NaN, Infinity, 1.5]) assert.equal(parseAgentRuntimeConfig({ ...full, [key]: invalid }), null);
}
for (const capabilities of [[], ['commands'], ['Telemetry_config_v1']]) {
  const dispatched = agentRuntimeConfigForCapabilities(full, capabilities);
  assert.equal(Object.keys(dispatched).length, 7);
  assert.deepEqual(dispatched, core);
}
const dispatched = agentRuntimeConfigForCapabilities(full, ['commands', 'telemetry_config_v1']);
assert.equal(Object.keys(dispatched).length, 16);
assert.deepEqual(dispatched, full);
assert.equal(sameAgentRuntimeConfig(full, { ...full, exclude_nics: ['lo', 'lo'] }), true);

const basic = { name: 'fixture', cpu_cores: 1, mem_total: 1024, version: '1.0.0', transport: 'http', report_interval_secs: 60, capabilities: [] };
for (const key of ['os', 'arch', 'kernel', 'cpu_model', 'virtualization'] as const) {
  for (const value of [undefined, null, 'metadata']) {
    const parsed = asBasicReportParams({ ...basic, [key]: value });
    assert.ok(parsed);
    assert.equal(parsed[key], value ?? null);
  }
  for (const invalid of [0, false, [], {}]) assert.equal(asBasicReportParams({ ...basic, [key]: invalid }), null, key);
  assert.equal(asBasicReportParams(basic)?.[key], null);
}
console.log('PASS telemetry contract: 512 switch subsets, defaults, strict validation, 7/16-key dispatch, equality and optional metadata');
