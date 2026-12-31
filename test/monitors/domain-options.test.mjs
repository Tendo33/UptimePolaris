import assert from 'node:assert/strict';
import { build } from 'esbuild';

const bundle = await build({ stdin: { resolveDir: process.cwd(), contents: `
export { checkDomain } from './backends/worker/src/lib/check/domain';
export { parseOptions } from './backends/worker/src/types';
export { ExternalBudgetExceeded, ExternalDeadlineExceeded, ExternalRequestBudget } from './backends/worker/src/lib/http/request-budget';
` }, bundle: true, write: false, format: 'esm', platform: 'node' });
const { checkDomain, parseOptions, ExternalBudgetExceeded, ExternalDeadlineExceeded, ExternalRequestBudget } = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));

for (const value of [null, undefined, '']) assert.deepEqual(parseOptions(value), {});
for (const value of ['null', '[]', '1', 'true', '"text"', 'not json', '{', '   ', false, 0, {}]) {
  assert.throws(() => parseOptions(value), /parseOptions: options_json/);
}
assert.deepEqual(parseOptions('{"dns":{"expected":"answer"},"probe_enabled":false}'), { dns: { expected: 'answer' }, probe_enabled: false });
assert.equal(Object.getPrototypeOf(parseOptions('{"__proto__":{"polluted":true}}')), Object.prototype);
assert.equal({}.polluted, undefined);

const originalFetch = globalThis.fetch, originalNow = Date.now;
let now = originalNow(), cancelled = [], rdapStatus = 200, bootstrapStatus = 503, expiry, failure;
Date.now = () => now;
const unread = (status, name) => new Response(new ReadableStream({
  start(controller) { controller.enqueue(new TextEncoder().encode('unread response')); },
  cancel() { cancelled.push(name); },
}), { status });
const signals = [];
globalThis.fetch = async (input, { signal }) => {
  signals.push(signal);
  if (failure) throw failure;
  if (String(input).includes('data.iana.org')) {
    if (bootstrapStatus !== 200) return unread(bootstrapStatus, 'bootstrap');
    return Response.json({ services: [[['com'], ['https://rdap.example/']]] });
  }
  if (rdapStatus !== 200) return unread(rdapStatus, 'rdap');
  return Response.json({ events: [{ eventAction: 'expiration', eventDate: expiry }] });
};
const check = budget => checkDomain({ domain: 'example.com', timeoutMs: 1000, warnDays: 14, budget });
try {
  for (const status of [404, 429, 500]) {
    rdapStatus = status; cancelled = [];
    const result = await check();
    assert.equal(result.status, 2);
    assert.equal(result.statusCode, status);
    assert.deepEqual(cancelled, ['bootstrap', 'rdap']);
  }
  bootstrapStatus = 200; rdapStatus = 200;
  signals.length = 0;
  const short = new ExternalRequestBudget(now + 999);
  await assert.rejects(check(short), ExternalDeadlineExceeded);
  assert.equal(signals.length, 0, 'no bootstrap request outside the queue window');
  expiry = new Date(now + 90 * 86400000).toISOString();
  const ready = new ExternalRequestBudget(now + 1000);
  assert.equal((await check(ready)).status, 1);
  assert.equal(signals.length, 2);
  assert.ok(signals[0] instanceof AbortSignal);
  assert.equal(signals[0], signals[1], 'bootstrap and registry share a single probe timeout');
  await assert.rejects(check(short), ExternalDeadlineExceeded);
  assert.equal(signals.length, 2, 'a cached bootstrap must not bypass the registry deadline');
  assert.equal((await check(ready)).status, 1);
  assert.equal(ready.remaining, 47, 'cold lookup uses two requests, warm lookup uses one');
  for (const value of [undefined, null, 0, '', 'not-a-date', '999999-01-01', '2099-02-30T00:00:00Z', '2099-01-01T00:00:00', '2099-01-01T24:00:00Z']) {
    expiry = value;
    const result = await check();
    assert.equal(result.status, 2);
    assert.match(result.message, /RDAP data error: invalid expiration date/);
    assert.equal(result.daysLeft, undefined);
    assert.doesNotMatch(JSON.stringify(result), /NaN/);
  }
  for (const days of [90, 5, -10]) {
    expiry = new Date(now + days * 86400000).toISOString();
    const result = await check();
    assert.equal(result.status, days > 14 ? 1 : 2);
    assert.equal(result.daysLeft, days);
  }
  expiry = '2099-03-01T00:30:00.123456789+01:00';
  assert.equal((await check()).daysLeft, (Date.parse('2099-02-28T23:30:00.123Z') - now) / 86400000);
  now += 25 * 3600000;
  for (const error of [new ExternalBudgetExceeded(), new ExternalDeadlineExceeded()]) {
    failure = error;
    await assert.rejects(check(new ExternalRequestBudget()), actual => actual === error);
  }
  console.log('PASS strict options parsing, RDAP invalid dates, response cancellation and budget propagation');
} finally { globalThis.fetch = originalFetch; Date.now = originalNow; }
