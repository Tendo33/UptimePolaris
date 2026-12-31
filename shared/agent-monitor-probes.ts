import { addonWarnDays } from './expiry';
import { parseProbeResultDetails } from './probe-results';
import type { ActiveProbeType } from './probe-capabilities';

export const DIRECT_MONITOR_PROBE_CAPABILITY = 'direct_monitor_probe_v1';
export const MAX_DIRECT_MONITOR_PROBE_SAMPLES = 64;

export interface DirectMonitorProbeTarget {
  monitor_id: string;
  source_version: string;
  type: ActiveProbeType;
  target: string;
  method: string;
  options: Record<string, unknown>;
  expected_status: string;
  keyword: string | null;
  interval_sec: number;
  timeout_ms: number;
  check_ssl: number;
  check_domain: number;
  check_dns: number;
  warn_days: number;
}

export interface DirectMonitorProbeSample extends Record<string, unknown> {
  monitor_id: string;
  source_version: string;
  scheduled_at: number;
  observed_at: number;
  status: 0 | 1 | 2;
  latency_ms: number;
  status_code: number;
  message: string;
}

export interface MonitorProbeResults { ok: true; accepted: number; duplicate: number; rejected: number }
export interface MonitorTargetsConfig { monitor_targets_version: string; monitor_targets: DirectMonitorProbeTarget[] }

const encoder = new TextEncoder();
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown, limit: number): value is string => typeof value === 'string' && encoder.encode(value).length <= limit;
const finite = (value: unknown, min: number, max: number): value is number => typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
const integer = (value: unknown, min: number, max: number): value is number => finite(value, min, max) && Number.isSafeInteger(value);

export function parseDirectMonitorProbeSamples(input: unknown): DirectMonitorProbeSample[] | null {
  if (!record(input) || !Array.isArray(input.samples) || !input.samples.length || input.samples.length > MAX_DIRECT_MONITOR_PROBE_SAMPLES) return null;
  for (const sample of input.samples) {
    if (!record(sample) || !text(sample.monitor_id, 128) || !sample.monitor_id.trim() ||
      typeof sample.source_version !== 'string' || !sample.source_version.trim() ||
      !integer(sample.scheduled_at, 1, Number.MAX_SAFE_INTEGER) || !integer(sample.observed_at, 1, Number.MAX_SAFE_INTEGER) ||
      !integer(sample.status, 0, 2) || !finite(sample.latency_ms, 0, 3_600_000) ||
      !integer(sample.status_code, 0, 999) || !text(sample.message, 512)) return null;
  }
  return input.samples as DirectMonitorProbeSample[];
}

export function directMonitorProbeStatus(sample: DirectMonitorProbeSample, target: DirectMonitorProbeTarget, now: number): 0 | 1 | 2 | null {
  const window = Math.ceil(target.timeout_ms / 1000) + 120;
  if (sample.scheduled_at % target.interval_sec !== 0 || sample.scheduled_at > now + 15 ||
    sample.scheduled_at < now - target.interval_sec - window || sample.observed_at < sample.scheduled_at - 30 ||
    sample.observed_at > sample.scheduled_at + window || sample.observed_at < now - window || sample.observed_at > now + 15 ||
    !parseProbeResultDetails(target.type, sample, Array.isArray(target.options.steps) ? target.options.steps.length : 0)) return null;
  let status = sample.status;
  if (sample.addons !== undefined) {
    if (!record(sample.addons)) return null;
    for (const [key, value] of Object.entries(sample.addons)) {
      if (!['ssl', 'domain', 'dns'].includes(key) || !target[`check_${key}` as 'check_ssl' | 'check_domain' | 'check_dns'] ||
        !record(value) || !integer(value.status, 1, 2) || !text(value.message, 512) ||
        !integer(value.observed_at, sample.scheduled_at - 30, Math.min(now + 15, sample.scheduled_at + window))) return null;
      let warning = value.status === 2;
      if (key === 'dns') {
        if (value.records !== undefined && (!Array.isArray(value.records) || value.records.length > 64 || !value.records.every(v => text(v, 2048)))) return null;
        if (value.rcode !== undefined && !text(value.rcode, 32)) return null;
      } else {
        if (value.days_left !== null && !finite(value.days_left, -365000, 365000)) return null;
        warning ||= value.days_left === null || Number(value.days_left) <= addonWarnDays(target.options, key === 'ssl' ? 'ssl' : 'domain', target.warn_days);
        if (key === 'ssl') {
          if (typeof value.tls_valid !== 'boolean') return null;
          warning ||= !value.tls_valid;
        }
      }
      if (status !== 0 && warning) status = 2;
    }
  }
  return status;
}

function frame(value: string): string { return `${encoder.encode(value).length}:${value}`; }

function byteOrder(a: string, b: string): number {
  const left = encoder.encode(a), right = encoder.encode(b);
  for (let i = 0; i < Math.min(left.length, right.length); i++) if (left[i] !== right[i]) return left[i] - right[i];
  return left.length - right.length;
}

function canonicalValue(value: unknown): string {
  if (value === null) return 'z';
  if (typeof value === 'string') return `s${frame(value)}`;
  if (typeof value === 'boolean') return value ? 'b1' : 'b0';
  if (typeof value === 'number') {
    const bytes = new Uint8Array(8);
    new DataView(bytes.buffer).setFloat64(0, value === 0 ? 0 : value);
    return `n${Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')}`;
  }
  if (Array.isArray(value)) return `a${frame(value.map(item => frame(canonicalValue(item))).join(''))}`;
  const object = value as Record<string, unknown>;
  return `o${frame(Object.keys(object).sort(byteOrder).map(key => frame(key) + frame(canonicalValue(object[key]))).join(''))}`;
}

export async function monitorTargetsVersion(targets: DirectMonitorProbeTarget[]): Promise<string> {
  // Typed option framing preserves nested values and IEEE-754 numbers across runtimes.
  const canonical = [...targets].sort((a, b) => byteOrder(a.monitor_id, b.monitor_id)).map(t => [t.monitor_id, t.source_version,
    t.type, t.target, t.method, canonicalValue(t.options), t.expected_status, t.keyword ?? '', t.interval_sec, t.timeout_ms,
    t.check_ssl, t.check_domain, t.check_dns, t.warn_days].map(value => frame(String(value))).join('')).join('');
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(canonical));
  return Array.from(new Uint8Array(digest).slice(0, 8), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function directProbeConfigVersion(latency: string | undefined, monitor: string): string {
  return latency ? `${latency}.${monitor}` : monitor;
}
