import type { LatencyScope } from './latency-scope';
export const BILLING_CYCLES = ['monthly', 'quarterly', 'semiannual', 'annual', 'biennial', 'triennial', 'one_time', 'free'] as const;
export interface HostConfig {
  billing_amount: number | null;
  billing_currency: string | null;
  billing_cycle: typeof BILLING_CYCLES[number] | null;
  billing_expires_at: string | null;
  billing_auto_renew: boolean;
  billing_alert_days: number | null;
  billing_public: boolean;
  traffic_quota_bytes: number | null;
  traffic_quota_mode: 'both' | 'tx' | 'rx';
  traffic_reset_day: number;
  traffic_alert_percent: number | null;
}
export const HOST_DEFAULTS: HostConfig = {
  billing_amount: null, billing_currency: 'USD', billing_cycle: null, billing_expires_at: null,
  billing_auto_renew: false, billing_alert_days: null, billing_public: false,
  traffic_quota_bytes: null, traffic_quota_mode: 'both', traffic_reset_day: 1, traffic_alert_percent: null,
};
export class HostValidationError extends Error {
  constructor(readonly code: string, readonly field?: string) { super(code); }
}
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const numeric = (v: unknown, min: number, max: number, integer = false): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max && (!integer || Number.isSafeInteger(v));

export function validBillingDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value)) return false;
  const [year, month, day] = value.slice(0, 10).split('-').map(Number);
  const days = [31, year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > days[month - 1]) return false;
  if (value.length > 10 && (+value.slice(11, 13) > 23 || +value.slice(14, 16) > 59 || +value.slice(17, 19) > 59)) return false;
  if (/[+-]\d{2}:\d{2}$/.test(value) && (+value.slice(-5, -3) > 23 || +value.slice(-2) > 59)) return false;
  return Number.isFinite(Date.parse(value));
}

export type HostPatch = Partial<HostConfig & { sort_order: number }>;

export function validateHostPatch(input: unknown): HostPatch {
  if (!record(input) || !Object.keys(input).length) throw new HostValidationError('invalid_request');
  for (const [field, value] of Object.entries(input)) {
    if (field !== 'sort_order' && !Object.hasOwn(HOST_DEFAULTS, field)) throw new HostValidationError('invalid_request', field);
    let valid = false;
    switch (field) {
      case 'sort_order': valid = numeric(value, -2147483648, 2147483647, true); break;
      case 'billing_amount': valid = value === null || numeric(value, 0, Number.MAX_VALUE); break;
      case 'billing_currency': valid = value === null || typeof value === 'string' && /^[A-Z]{3}$/.test(value); break;
      case 'billing_cycle': valid = value === null || BILLING_CYCLES.includes(value as never); break;
      case 'billing_expires_at': valid = value === null || validBillingDate(value); break;
      case 'billing_auto_renew': case 'billing_public': valid = typeof value === 'boolean'; break;
      case 'billing_alert_days': valid = value === null || numeric(value, 0, 365, true); break;
      case 'traffic_quota_bytes': valid = value === null || numeric(value, 0, Number.MAX_SAFE_INTEGER, true); break;
      case 'traffic_quota_mode': valid = ['both', 'tx', 'rx'].includes(value as string); break;
      case 'traffic_reset_day': valid = numeric(value, 1, 28, true); break;
      case 'traffic_alert_percent': valid = value === null || numeric(value, 1, 100); break;
    }
    if (!valid) throw new HostValidationError(`invalid_${field}`, field);
  }
  return input as Partial<HostConfig>;
}

export function hostConfig(row: Record<string, unknown>): HostConfig {
  const result = { ...HOST_DEFAULTS };
  for (const field of Object.keys(result) as (keyof HostConfig)[]) {
    if (row[field] !== undefined) (result as unknown as Record<string, unknown>)[field] = row[field];
  }
  result.billing_auto_renew = row.billing_auto_renew === true || Number(row.billing_auto_renew) === 1;
  result.billing_public = row.billing_public === true || Number(row.billing_public) === 1;
  for (const field of ['billing_amount', 'billing_alert_days', 'traffic_quota_bytes', 'traffic_reset_day', 'traffic_alert_percent'] as const) {
    if (result[field] !== null) result[field] = Number(result[field]);
  }
  return result;
}

export function ipFamily(value: unknown): 0 | 4 | 6 {
  if (typeof value !== 'string') return 0;
  const ip = value.trim().split('/')[0].split('%')[0];
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(ip) && ip.split('.').every(n => +n <= 255 && (n.length === 1 || n[0] !== '0'))) return 4;
  if (!ip.includes(':') || !/^[\da-fA-F:.]+$/.test(ip)) return 0;
  try { const host = new URL(`http://[${ip}]/`).hostname; if (host) return host.startsWith('[::ffff:') ? 4 : 6; } catch { /* invalid literal */ }
  return 0;
}
export function dualStack(row: Record<string, unknown>): { has_ipv4: boolean; has_ipv6: boolean } {
  let v4 = false, v6 = false;
  const visit = (value: unknown) => {
    if (Array.isArray(value)) value.forEach(visit);
    else if (record(value)) for (const key of ['ipv4','ipv6','public_ip','public_ipv6','publicIp','publicIpv6','address','addresses','ip','ips','interfaces']) visit(value[key]);
    else { const family = ipFamily(value); v4 ||= family === 4; v6 ||= family === 6; }
  };
  visit(row);
  return { has_ipv4: v4, has_ipv6: v6 };
}

export function trafficCycle(now: number, resetDay: number): { start: number; end: number } {
  const date = new Date(now * 1000), year = date.getUTCFullYear();
  const month = date.getUTCMonth() - (date.getUTCDate() < resetDay ? 1 : 0);
  return { start: Date.UTC(year, month, resetDay) / 1000, end: Date.UTC(year, month + 1, resetDay) / 1000 };
}
export interface TrafficState { cycle_start: number; cycle_end: number; reset_day: number; last_observed_at: number; last_tx: number; last_rx: number; tx_bytes: number; rx_bytes: number }
export function advanceTraffic(previous: TrafficState | null, observed: number, tx: number, rx: number, resetDay: number): TrafficState {
  if (previous && observed <= previous.last_observed_at) return previous;
  const cycle = trafficCycle(observed, resetDay);
  const same = previous?.cycle_start === cycle.start && previous.reset_day === resetDay;
  return { cycle_start: cycle.start, cycle_end: cycle.end, reset_day: resetDay, last_observed_at: observed, last_tx: tx, last_rx: rx,
    tx_bytes: (same ? previous.tx_bytes : 0) + (previous ? tx >= previous.last_tx ? tx - previous.last_tx : tx : 0),
    rx_bytes: (same ? previous.rx_bytes : 0) + (previous ? rx >= previous.last_rx ? rx - previous.last_rx : rx : 0) };
}
export function trafficView(config: HostConfig, state: TrafficState | null, now: number) {
  const cycle = trafficCycle(now, config.traffic_reset_day);
  const same = state !== null && Number(state.cycle_start) === cycle.start && Number(state.reset_day) === config.traffic_reset_day;
  const tx = same ? Number(state.tx_bytes) : 0, rx = same ? Number(state.rx_bytes) : 0;
  const used = config.traffic_quota_mode === 'tx' ? tx : config.traffic_quota_mode === 'rx' ? rx : tx + rx;
  return { traffic_quota_bytes: config.traffic_quota_bytes, traffic_quota_mode: config.traffic_quota_mode,
    traffic_reset_day: config.traffic_reset_day, traffic_alert_percent: config.traffic_alert_percent,
    traffic_tx_bytes: tx, traffic_rx_bytes: rx, traffic_used_bytes: used,
    traffic_used_percent: config.traffic_quota_bytes && config.traffic_quota_bytes > 0 ? used / config.traffic_quota_bytes * 100 : null,
    traffic_cycle_start: new Date(cycle.start * 1000).toISOString(), traffic_cycle_end: new Date(cycle.end * 1000).toISOString() };
}
export function billingDue(config: HostConfig, now: number): boolean {
  return !config.billing_auto_renew && (config.billing_alert_days ?? 0) > 0 && config.billing_expires_at !== null &&
    Date.parse(config.billing_expires_at) / 1000 - now <= config.billing_alert_days! * 86400;
}

export interface LatencyTarget extends LatencyScope { id: string; name: string; protocol: 'tcp' | 'icmp'; host: string; port: number | null; interval_seconds: number; timeout_ms: number; expected_ms: number | null; is_public: boolean; enabled: boolean; sort_order: number; created_at: string; updated_at: string }
export function validateLatencyTarget(input: unknown, previous?: LatencyTarget): Omit<LatencyTarget, 'id' | 'created_at' | 'updated_at'> {
  if (!record(input)) throw new HostValidationError('invalid_request');
  const defaults = { name: '', protocol: 'tcp', host: '', port: null, interval_seconds: 60, timeout_ms: 3000, expected_ms: null, agent_ids: [], group_ids: [], excluded_agent_ids: [], is_public: true, enabled: true, sort_order: 0 };
  for (const key of Object.keys(input)) if (!Object.hasOwn(defaults, key)) throw new HostValidationError('invalid_request', key);
  const row = { ...defaults, ...previous, ...input };
  const check = (valid: boolean, field: string) => { if (!valid) throw new HostValidationError(`invalid_latency_${field}`, field); };
  check(typeof row.name === 'string' && row.name.trim().length > 0 && [...row.name.trim()].length <= 200, 'name');
  check(row.protocol === 'tcp' || row.protocol === 'icmp', 'protocol');
  check(typeof row.host === 'string' && row.host.length <= 253 && (ipFamily(row.host) > 0 || /^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*\.?$/.test(row.host)) && !/[\s/%\[\]]/.test(row.host), 'host');
  check(row.protocol === 'tcp' ? numeric(row.port, 1, 65535, true) : row.port === null, 'port');
  check(numeric(row.interval_seconds, 15, 3600, true), 'interval_seconds');
  check(numeric(row.timeout_ms, 500, 15000, true), 'timeout_ms');
  check(row.expected_ms === null || (numeric(row.expected_ms, 1, 15000, true) && row.expected_ms <= row.timeout_ms), 'expected_ms');
  for (const key of ['agent_ids', 'group_ids', 'excluded_agent_ids'] as const) {
    const ids = row[key];
    check(Array.isArray(ids) && ids.length <= 500 && ids.every(id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id)), key);
    row[key] = [...new Set(ids)];
  }
  check(typeof row.is_public === 'boolean', 'is_public'); check(typeof row.enabled === 'boolean', 'enabled');
  check(numeric(row.sort_order, -2147483648, 2147483647, true), 'sort_order');
  return { ...row, name: row.name.trim() } as Omit<LatencyTarget, 'id' | 'created_at' | 'updated_at'>;
}
export interface LatencyPoint { checked_at: string; latency_ms: number | null; success: boolean }
export interface AgentLatencyPreset {
  id: string;
  name: string;
  protocol: 'tcp' | 'icmp';
  host: string;
  port: number | null;
  interval_seconds: number;
  timeout_ms: number;
  expected_ms?: number | null;
  is_public: boolean;
}
export function validateAgentLatencyPresets(input: unknown, createId: () => string = () => crypto.randomUUID()): AgentLatencyPreset[] {
  if (!record(input) || Object.keys(input).some(key => key !== 'presets')) throw new HostValidationError('invalid_request');
  if (!Array.isArray(input.presets)) throw new HostValidationError('invalid_latency_presets', 'presets');
  if (input.presets.length > 50) throw new HostValidationError('latency_preset_limit_exceeded', 'presets');
  const ids = new Set<string>();
  const presets = input.presets.map(item => {
    if (!record(item) || Object.keys(item).some(key => !['id', 'name', 'protocol', 'host', 'port', 'interval_seconds', 'timeout_ms', 'expected_ms', 'is_public'].includes(key))) throw new HostValidationError('invalid_request');
    const { id = '', ...fields } = item;
    if (typeof id !== 'string' || id !== '' && !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new HostValidationError('invalid_latency_preset_id', 'id');
    if (id && ids.has(id)) throw new HostValidationError('duplicate_latency_preset_id', 'id');
    if (id) ids.add(id);
    if (typeof fields.name !== 'string' || !fields.name.trim() || [...fields.name.trim()].length > 80) throw new HostValidationError('invalid_latency_name', 'name');
    if (!Object.hasOwn(fields, 'protocol')) throw new HostValidationError('invalid_latency_protocol', 'protocol');
    if (!Object.hasOwn(fields, 'port')) throw new HostValidationError('invalid_latency_port', 'port');
    const target = validateLatencyTarget(fields);
    return { id, name: target.name, protocol: target.protocol, host: target.host, port: target.port,
      interval_seconds: target.interval_seconds, timeout_ms: target.timeout_ms, expected_ms: target.expected_ms, is_public: target.is_public };
  });
  for (const preset of presets) {
    if (preset.id) continue;
    do { preset.id = createId(); } while (ids.has(preset.id));
    ids.add(preset.id);
  }
  return presets;
}
export const LATENCY_BASELINE_WINDOW_SEC = 604800;
export const LATENCY_BASELINE_MIN_SAMPLES = 30;
export interface LatencySummary {
  target_id: string;
  name: string;
  protocol: 'tcp' | 'icmp';
  expected_ms: number | null;
  latest_ms: number | null;
  loss_percent: number;
  baseline_ms: number | null;
  baseline_sample_count: number;
  jitter_ms: number | null;
  points: LatencyPoint[];
}
export function latencyBaselineStats(sortedValues: number[]) {
  const n = sortedValues.length;
  if (n < LATENCY_BASELINE_MIN_SAMPLES) {
    return { baseline_ms: null, baseline_sample_count: n, jitter_ms: null };
  }
  const rankP10 = Math.max(1, Math.floor((n + 9) / 10));
  const rankP50 = Math.max(1, Math.floor((n + 1) / 2));
  const rankP95 = Math.max(1, Math.floor((19 * n + 19) / 20));
  const baseline_ms = sortedValues[rankP10 - 1];
  const jitter_ms = Math.max(0, sortedValues[rankP95 - 1] - sortedValues[rankP50 - 1]);
  return { baseline_ms, baseline_sample_count: n, jitter_ms };
}
export function latencySummary(points: LatencyPoint[]) {
  const sorted = [...points].sort((a, b) => a.checked_at.localeCompare(b.checked_at));
  const values = sorted.filter(p => p.success && p.latency_ms !== null).map(p => p.latency_ms!).sort((a, b) => a - b);
  return { latest_ms: sorted.at(-1)?.success ? sorted.at(-1)!.latency_ms : null,
    avg_ms: values.length ? values.reduce((a, b) => a + b, 0) / values.length : null,
    p95_ms: values.length ? values[Math.ceil(values.length * 0.95) - 1] : null,
    loss_percent: sorted.length ? sorted.filter(p => !p.success).length / sorted.length * 100 : 0, points: sorted };
}
export const LATENCY_RANGES = { '1h': 3600, '6h': 21600, '24h': 86400, '7d': 604800 } as const;
