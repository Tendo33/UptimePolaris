import assert from 'node:assert/strict';
import fixtures from './fixtures/middleware.json';
import { MONITOR_TYPES, WORKER_MONITOR_TYPES, WORKER_NATIVE_TYPES } from '../../shared/backend-capabilities';
import { MIDDLEWARE_TYPES, middlewareFieldsError, middlewareMonitorView, middlewareOptionsError, normalizeMiddlewareTarget, type MiddlewareType } from '../../shared/middleware';
import { publicMessage, publicTarget } from '../../backends/worker/src/lib/public/redaction';
import { runCheck } from '../../backends/worker/src/lib/check/run';
import type { Monitor } from '../../backends/worker/src/types';

for (const row of fixtures.validation) assert.equal(middlewareOptionsError(row.type as MiddlewareType, row.options), row.error, row.name);
for (const row of fixtures.targets) assert.equal(normalizeMiddlewareTarget(row.type as MiddlewareType, row.target, row.options), row.normalized, JSON.stringify(row.target));
for (const row of fixtures.fields) assert.equal(middlewareFieldsError(row.fields), row.error);
for (const type of MIDDLEWARE_TYPES) {
  assert.ok(MONITOR_TYPES.includes(type));
  assert.ok(WORKER_MONITOR_TYPES.includes(type));
  const native = ['redis', 'mqtt', 'smtp', 'imap'].includes(type);
  assert.equal(WORKER_NATIVE_TYPES.includes(type), native);
  const row = { type, options_json: JSON.stringify({ username: 'probe', password: 'orchid/probe+value' }) };
  const view = middlewareMonitorView(row);
  assert.equal(view.hasPassword, true);
  assert.ok(!JSON.stringify(view).includes('orchid/probe+value'));
  assert.ok(row.options_json.includes('orchid/probe+value'));
  assert.equal(publicTarget('user:hidden@example.com:6379', type), 'example.com:6379');
  assert.equal(publicMessage(type, 0, 'orchid/probe+value'), `${type.toUpperCase()} check failed`);
  if (!native) assert.equal((await runCheck({ type } as Monitor)).message, 'monitor_type_unsupported');
}
console.log(`PASS middleware shared contract: ${fixtures.validation.length} options, ${fixtures.targets.length} targets, ${fixtures.fields.length} fields`);
