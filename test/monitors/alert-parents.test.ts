import assert from 'node:assert/strict';
import fixtures from './fixtures/monitor-alert-parents.json';
import { MONITOR_ALERT_PARENT_MAX_DEPTH, monitorAlertOptionsError, monitorAlertParentError } from '../../shared/monitor-alerts';
import { monitorParentSuppressesAlerts } from '../../backends/worker/src/lib/monitor/alerts';
import { applyMaintenanceToAlerts } from '../../backends/worker/src/lib/jobs/tick';
import { DOWN, PENDING, UP, WARN, type LiveEntry, type LiveState, type Monitor } from '../../backends/worker/src/types';
import type { NotifyEvent } from '../../backends/worker/src/lib/notification/message';
import type { DBAdapter } from '../../backends/worker/src/lib/db/adapter';
import { commitMonitorConfiguration, MonitorAlertParentInvalid } from '../../backends/worker/src/lib/monitor/writes';

for (const value of fixtures.invalid) {
  assert.equal(monitorAlertOptionsError({ alert_parent_monitor_id: value }), 'alert_parent_monitor_id_invalid');
}
assert.equal(monitorAlertOptionsError({}), null);
for (const fixture of fixtures.graphs) {
  const parents = new Map(Object.entries(fixture.parents).map(([id, parent]) => [id, parent ?? undefined]));
  assert.equal(monitorAlertParentError(fixture.id, fixture.parent, parents), fixture.error, fixture.name);
}

const monitor = (id: string, parent?: string, active = 1) => ({
  id, name: id, type: 'http', target: 'https://example.test', active,
  options_json: JSON.stringify({ alert_parent_monitor_id: parent, alert_repeat_interval_sec: 60 }),
}) as Monitor;
const reading = (st: LiveEntry['st']): LiveEntry => ({ st, ts: 100, v: 1, code: 500, msg: 'fault', fails: 1 });
const parent = monitor('parent');
const child = monitor('child', parent.id);
const event = (status: NotifyEvent['status']): NotifyEvent => ({
  monitorId: child.id, monitorName: child.name, monitorType: child.type, monitorTarget: child.target,
  status, prevStatus: UP, message: 'fault', at: 160,
});

for (const status of [DOWN, WARN] as const) {
  for (const repeat of [false, true]) {
    const previous: LiveState = { parent: reading(DOWN), child: repeat ? { ...reading(status), last_alert_at: 100 } : reading(UP) };
    const entry = reading(status);
    const result = applyMaintenanceToAlerts([child], previous, { child: entry }, repeat ? [] : [event(status)], false, 160, [parent, child]);
    assert.deepEqual(result, [], `${status} ${repeat ? 'repeat' : 'transition'} held`);
    assert.equal(entry.alert_pending, true);
    assert.equal(entry.last_alert_at, repeat ? 100 : undefined);

    const held = { ...entry };
    assert.equal(applyMaintenanceToAlerts([child], { ...previous, child: entry }, { child: held }, [], false, 200, [parent, child]).length, 0);
    assert.equal(held.alert_pending, true);
    const waiting = { ...reading(PENDING), stable_st: status };
    assert.equal(applyMaintenanceToAlerts([child], { parent: reading(UP), child: held }, { child: waiting }, [], false, 201, [parent, child]).length, 0);
    assert.equal(waiting.alert_pending, true);
    const released = reading(status);
    const releasedEvents = applyMaintenanceToAlerts([child], { parent: reading(UP), child: waiting }, { child: released }, [], false, 202, [parent, child]);
    assert.equal(releasedEvents.length, 1);
    assert.equal(releasedEvents[0].status, status);
    assert.equal(released.alert_pending, undefined);
    assert.equal(released.last_alert_at, 202);
    assert.equal(applyMaintenanceToAlerts([child], { child: released, parent: reading(UP) }, { child: reading(status) }, [], false, 203, [parent, child]).length, 0);
  }
}

for (const status of [UP, WARN, PENDING, undefined]) {
  const live: LiveState = status === undefined ? {} : { parent: { ...reading(status), stable_st: DOWN } };
  assert.equal(applyMaintenanceToAlerts([child], live, { child: reading(DOWN) }, [event(DOWN)], false, 160, [parent, child]).length, 1);
}
assert.equal(applyMaintenanceToAlerts([child], { parent: reading(DOWN) }, { child: reading(WARN) }, [event(WARN)], false, 160, [{ ...parent, active: 0 }, child]).length, 1);
assert.equal(applyMaintenanceToAlerts([child], { parent: reading(DOWN), child: reading(DOWN) }, { child: reading(UP) }, [event(UP)], false, 160, [parent, child]).length, 1);
assert.equal(applyMaintenanceToAlerts([child], { parent: reading(DOWN), child: { ...reading(DOWN), alert_pending: true } }, { child: reading(UP) }, [event(UP)], false, 160, [parent, child]).length, 0);
assert.equal(applyMaintenanceToAlerts([parent, child], { parent: reading(UP) }, { child: reading(DOWN), parent: reading(DOWN) }, [event(DOWN)], false, 160).length, 0);
assert.equal(applyMaintenanceToAlerts([parent, child], { parent: reading(DOWN) }, { child: reading(DOWN), parent: reading(UP) }, [event(DOWN)], false, 160).length, 1);

// Suppress the RDAP change itself, but hold a simultaneous availability alert as usual.
{
  const domain = { ...child, type: 'rdap' as const, target: 'example.test' };
  const stateEvent = { ...event(WARN), monitorType: domain.type, monitorTarget: domain.target };
  const change = { ...stateEvent, eventKey: 'rdap-change', message: 'RDAP changed', availabilityFallback: stateEvent };
  for (const [maintenance, parentStatus] of [[true, UP], [false, DOWN]] as const) {
    const previous = { parent: reading(parentStatus), child: reading(UP) };
    const held = reading(WARN);
    assert.deepEqual(applyMaintenanceToAlerts([domain], previous, { child: held }, [change], maintenance, 160, [parent, domain]), []);
    assert.equal(held.alert_pending, true);
    const followup = applyMaintenanceToAlerts([domain], { parent: reading(UP), child: held }, { child: reading(WARN) }, [], false, 161, [parent, domain]);
    assert.deepEqual(followup.map(e => [e.eventKey, e.status, e.message]), [['maintenance-ended', WARN, 'fault']]);
  }
  const sent = applyMaintenanceToAlerts([domain], { child: reading(UP) }, { child: reading(WARN) }, [change], false, 160);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].eventKey, 'rdap-change');
  assert.equal('availabilityFallback' in sent[0], false);
}

const grandparent = monitor('grandparent');
const middle = monitor('parent', grandparent.id, 0);
assert.equal(monitorParentSuppressesAlerts(child, new Map([grandparent, middle, child].map(m => [m.id, m])), { grandparent: reading(DOWN), parent: reading(DOWN) }, {}), true);
assert.equal(monitorParentSuppressesAlerts(child, new Map([child, monitor('parent', 'child')].map(m => [m.id, m])), {}, {}), false);
assert.equal(monitorParentSuppressesAlerts(child, new Map([[child.id, child]]), { parent: reading(DOWN) }, {}), false);
const chain = Array.from({ length: MONITOR_ALERT_PARENT_MAX_DEPTH + 2 }, (_, i) => monitor(`depth-${i}`, `depth-${i + 1}`));
const byId = new Map(chain.map(m => [m.id, m]));
assert.equal(monitorParentSuppressesAlerts(chain[0], byId, { [`depth-${MONITOR_ALERT_PARENT_MAX_DEPTH}`]: reading(DOWN) }, {}), true);
assert.equal(monitorParentSuppressesAlerts(chain[0], byId, { [`depth-${MONITOR_ALERT_PARENT_MAX_DEPTH + 1}`]: reading(DOWN) }, {}), false);

const operations: string[] = [];
const tx = {
  type: 'postgres',
  query: async () => { operations.push('read graph'); return [parent]; },
  execute: async (sql: string) => { operations.push(sql); return { rowsAffected: 1 }; },
} as unknown as DBAdapter;
const pg = { type: 'postgres', transaction: async (work: (db: DBAdapter) => Promise<number[]>) => work(tx) } as DBAdapter;
assert.deepEqual(await commitMonitorConfiguration(pg, child.id, child.options_json, 160, [{ sql: 'save configuration', params: [] }]), [1]);
assert.deepEqual(operations, ['LOCK TABLE monitors IN SHARE ROW EXCLUSIVE MODE', 'read graph', 'save configuration']);
await assert.rejects(commitMonitorConfiguration(pg, child.id, JSON.stringify({ alert_parent_monitor_id: 'missing' }), 160, [{ sql: 'invalid write', params: [] }]),
  error => error instanceof MonitorAlertParentInvalid && error.message === 'alert_parent_monitor_not_found');
assert.equal(operations.includes('invalid write'), false);
console.log('PASS monitor alert parents: shared validation, fault/repeat suppression, recovery and bounded traversal');
