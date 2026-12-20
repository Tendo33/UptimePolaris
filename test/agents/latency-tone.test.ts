import assert from 'node:assert/strict';
import { jitterTone, latencyTone } from '../../frontend/src/types/agent-telemetry';

// Null / invalid values -> idle
assert.equal(latencyTone(null), 'idle');
assert.equal(latencyTone(undefined), 'idle');
assert.equal(latencyTone(Number.NaN), 'idle');
assert.equal(jitterTone(null), 'idle');
assert.equal(jitterTone(undefined), 'idle');
assert.equal(jitterTone(Number.NaN), 'idle');

// Fallback (neither expected_ms nor baseline_ms): <=80 up, <=180 warn, >180 down
assert.equal(latencyTone(80), 'up');
assert.equal(latencyTone(81), 'warn');
assert.equal(latencyTone(180), 'warn');
assert.equal(latencyTone(181), 'down');

// Single reference (cross-region 150ms baseline -> warnAt=235, downAt=325)
assert.equal(latencyTone(150, { baseline_ms: 150 }), 'up');
assert.equal(latencyTone(234.9, { baseline_ms: 150 }), 'up');
assert.equal(latencyTone(235, { baseline_ms: 150 }), 'warn');
assert.equal(latencyTone(324.9, { baseline_ms: 150 }), 'warn');
assert.equal(latencyTone(325, { baseline_ms: 150 }), 'down');

// Low-latency anti-false-positive (5ms baseline -> warnAt=17.5, downAt=35): 8ms stays up
assert.equal(latencyTone(8, { baseline_ms: 5 }), 'up');
assert.equal(latencyTone(17.5, { baseline_ms: 5 }), 'warn');
assert.equal(latencyTone(35, { baseline_ms: 5 }), 'down');

// Both expected_ms and baseline_ms -> stricter (min) threshold wins
// expected=100 (warnAt=160, downAt=225), baseline=180 (warnAt=280, downAt=385) -> uses 160 / 225
assert.equal(latencyTone(159, { expected_ms: 100, baseline_ms: 180 }), 'up');
assert.equal(latencyTone(160, { expected_ms: 100, baseline_ms: 180 }), 'warn');
assert.equal(latencyTone(225, { expected_ms: 100, baseline_ms: 180 }), 'down');

// Jitter tone: fallback (<5 up, >=5 warn, >=15 down)
assert.equal(jitterTone(4.9), 'up');
assert.equal(jitterTone(5), 'warn');
assert.equal(jitterTone(14.9), 'warn');
assert.equal(jitterTone(15), 'down');

// Jitter tone with reference (ref = expected_ms ?? baseline_ms)
// ref=200 -> warnAt=max(5, 20)=20, downAt=max(15, 50)=50
assert.equal(jitterTone(19.9, { expected_ms: 200, baseline_ms: 50 }), 'up');
assert.equal(jitterTone(20, { expected_ms: 200, baseline_ms: 50 }), 'warn');
assert.equal(jitterTone(49.9, { expected_ms: 200, baseline_ms: 50 }), 'warn');
assert.equal(jitterTone(50, { expected_ms: 200, baseline_ms: 50 }), 'down');

// ref=10 -> warnAt=max(5, 1)=5, downAt=max(15, 2.5)=15
assert.equal(jitterTone(4.9, { baseline_ms: 10 }), 'up');
assert.equal(jitterTone(5, { baseline_ms: 10 }), 'warn');
assert.equal(jitterTone(15, { baseline_ms: 10 }), 'down');

console.log('latencyTone and jitterTone tests passed');
