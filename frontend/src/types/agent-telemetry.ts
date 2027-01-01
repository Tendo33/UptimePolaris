import type { LatencyScope } from '../../../shared/latency-scope';
import type { PublicServer } from '../../../shared/public-servers';
import type { Tone } from './tone';

export const BILLING_CYCLES = [
  'monthly',
  'quarterly',
  'semiannual',
  'annual',
  'biennial',
  'triennial',
  'one_time',
  'free',
] as const;
export type BillingCycle = (typeof BILLING_CYCLES)[number];

export const BILLING_CURRENCIES = ['USD', 'EUR', 'CNY', 'JPY', 'GBP', 'HKD', 'SGD', 'CAD', 'AUD'] as const;

export const TRAFFIC_QUOTA_MODES = ['both', 'tx', 'rx'] as const;
export type TrafficQuotaMode = (typeof TRAFFIC_QUOTA_MODES)[number];

export type LatencyProtocol = 'tcp' | 'icmp';
export type LatencyRange = '1h' | '6h' | '24h' | '7d';

export interface AgentLatencyPoint {
  checked_at: string;
  latency_ms: number | null;
  success: boolean;
}

export interface AgentLatencySummary {
  target_id: string;
  name: string;
  protocol: LatencyProtocol;
  expected_ms?: number | null;
  baseline_ms?: number | null;
  baseline_sample_count?: number;
  jitter_ms?: number | null;
  latest_ms: number | null;
  loss_percent: number;
  points: AgentLatencyPoint[];
}

export interface AgentTelemetryExtension {
  has_ipv4?: boolean;
  has_ipv6?: boolean;
  billing_amount?: number | null;
  billing_currency?: string | null;
  billing_cycle?: BillingCycle | null;
  billing_expires_at?: string | null;
  billing_auto_renew?: boolean;
  billing_alert_days?: number | null;
  billing_public?: boolean;
  traffic_quota_bytes?: number | null;
  traffic_quota_mode?: TrafficQuotaMode;
  traffic_reset_day?: number;
  traffic_alert_percent?: number | null;
  traffic_used_bytes?: number;
  traffic_tx_bytes?: number;
  traffic_rx_bytes?: number;
  traffic_used_percent?: number | null;
  traffic_cycle_start?: string;
  traffic_cycle_end?: string;
  latency_summaries?: AgentLatencySummary[];
  latency_probes_paused?: true;
}

export type PublicServerWithTelemetry = PublicServer & AgentTelemetryExtension;

export interface AgentLatencyTarget extends LatencyScope {
  id: string;
  name: string;
  protocol: LatencyProtocol;
  host: string;
  port: number | null;
  interval_seconds: number;
  timeout_ms: number;
  expected_ms: number | null;
  is_public: boolean;
  enabled: boolean;
  sort_order: number;
}

export type AgentLatencyTargetInput = Omit<AgentLatencyTarget, 'id'>;

export interface AgentLatencyPreset {
  id: string;
  name: string;
  protocol: LatencyProtocol;
  host: string;
  port: number | null;
  interval_seconds: number;
  timeout_ms: number;
  expected_ms?: number | null;
  is_public: boolean;
}

export const INTERNATIONAL_LATENCY_PRESETS: readonly Omit<AgentLatencyPreset, 'id'>[] = [
  { name: 'Cloudflare DNS', protocol: 'tcp', host: '1.1.1.1', port: 443, interval_seconds: 60, timeout_ms: 5000, is_public: true },
  { name: 'Google DNS', protocol: 'tcp', host: '8.8.8.8', port: 443, interval_seconds: 60, timeout_ms: 5000, is_public: true },
  { name: 'GitHub', protocol: 'tcp', host: 'github.com', port: 443, interval_seconds: 60, timeout_ms: 5000, is_public: true },
  { name: 'Cloudflare ICMP', protocol: 'icmp', host: '1.1.1.1', port: null, interval_seconds: 60, timeout_ms: 5000, is_public: true },
];

export function latencyTargetSignature(item: { protocol: LatencyProtocol; host: string; port: number | null }): string {
  const host = item.host.trim().toLowerCase();
  const port = item.protocol === 'tcp' ? (item.port ?? 443) : '';
  return `${item.protocol}|${host}|${port}`;
}

export function parseLatencyPresetsResponse(raw: unknown): AgentLatencyPreset[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid agent latency presets response');
  }
  const presets = (raw as { presets?: unknown }).presets;
  if (!Array.isArray(presets)) {
    throw new Error('Invalid agent latency presets payload');
  }
  return presets as AgentLatencyPreset[];
}

export interface PublicAgentLatencySeries {
  target_id: string;
  name: string;
  protocol: LatencyProtocol;
  expected_ms?: number | null;
  baseline_ms?: number | null;
  baseline_sample_count?: number;
  jitter_ms?: number | null;
  avg_ms: number | null;
  p95_ms: number | null;
  loss_percent: number;
  latest_ms: number | null;
  points: AgentLatencyPoint[];
}

export interface PublicAgentLatencyResponse {
  targets: PublicAgentLatencySeries[];
  latency_probes_paused?: true;
}

export function parsePublicAgentLatencyResponse(raw: unknown): PublicAgentLatencyResponse {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid public agent latency response');
  }
  const targets = (raw as { targets?: unknown }).targets;
  if (!Array.isArray(targets)) {
    throw new Error('Invalid public agent latency payload');
  }
  return {
    targets: targets as PublicAgentLatencySeries[],
    ...((raw as { latency_probes_paused?: unknown }).latency_probes_paused === true ? { latency_probes_paused: true } : {}),
  };
}

export function parseLatencyTargetsResponse(raw: unknown): AgentLatencyTarget[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid agent latency targets response');
  }
  const targets = (raw as { targets?: unknown }).targets;
  if (!Array.isArray(targets)) {
    throw new Error('Invalid agent latency targets payload');
  }
  return targets as AgentLatencyTarget[];
}

export function hasPublicBilling(data: AgentTelemetryExtension): boolean {
  if (!data.billing_public) return false;
  return Boolean(
    data.billing_cycle ||
    (typeof data.billing_amount === 'number' && Number.isFinite(data.billing_amount)) ||
    data.billing_expires_at,
  );
}

export function formatCurrencyAmount(amount: number, currency: string | null | undefined, locale: string): string {
  const code = (currency || 'USD').trim().toUpperCase();
  try {
    return new Intl.NumberFormat(locale, {
      style: 'currency',
      currency: code,
      maximumFractionDigits: code === 'JPY' ? 0 : 2,
      minimumFractionDigits: code === 'JPY' ? 0 : amount % 1 === 0 ? 0 : 2,
    }).format(amount);
  } catch {
    return `${code} ${amount.toFixed(2)}`;
  }
}

export function billingExpiryInfo(expiresAt: string | null | undefined): {
  daysLeft: number | null;
  expired: boolean;
  dateLabel: string | null;
} {
  if (!expiresAt) return { daysLeft: null, expired: false, dateLabel: null };
  const ts = Date.parse(expiresAt);
  if (!Number.isFinite(ts)) return { daysLeft: null, expired: false, dateLabel: expiresAt };
  const daysLeft = Math.ceil((ts - Date.now()) / 86_400_000);
  return {
    daysLeft,
    expired: daysLeft <= 0,
    dateLabel: new Date(ts).toISOString().slice(0, 10),
  };
}

export interface LatencyToneContext {
  expected_ms?: number | null;
  baseline_ms?: number | null;
}

function validPositiveMs(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) && value > 0 ? value : null;
}

export function latencyTone(ms: number | null | undefined, context?: LatencyToneContext): Tone {
  if (ms == null || !Number.isFinite(ms)) return 'idle';
  const expected = validPositiveMs(context?.expected_ms);
  const baseline = validPositiveMs(context?.baseline_ms);
  if (expected == null && baseline == null) {
    if (ms <= 80) return 'up';
    if (ms <= 180) return 'warn';
    return 'down';
  }
  let warnAt = Infinity;
  let downAt = Infinity;
  if (expected != null) {
    warnAt = Math.min(warnAt, expected * 1.5 + 10);
    downAt = Math.min(downAt, expected * 2 + 25);
  }
  if (baseline != null) {
    warnAt = Math.min(warnAt, baseline * 1.5 + 10);
    downAt = Math.min(downAt, baseline * 2 + 25);
  }
  if (ms >= downAt) return 'down';
  if (ms >= warnAt) return 'warn';
  return 'up';
}

export function jitterTone(jitterMs: number | null | undefined, context?: LatencyToneContext): Tone {
  if (jitterMs == null || !Number.isFinite(jitterMs)) return 'idle';
  const ref = validPositiveMs(context?.expected_ms) ?? validPositiveMs(context?.baseline_ms);
  if (ref != null) {
    const warnAt = Math.max(5, ref * 0.1);
    const downAt = Math.max(15, ref * 0.25);
    if (jitterMs >= downAt) return 'down';
    if (jitterMs >= warnAt) return 'warn';
    return 'up';
  }
  if (jitterMs >= 15) return 'down';
  if (jitterMs >= 5) return 'warn';
  return 'up';
}

export function lossTone(lossPercent: number | null | undefined): Tone {
  if (lossPercent == null || !Number.isFinite(lossPercent)) return 'idle';
  if (lossPercent <= 0) return 'up';
  if (lossPercent <= 5) return 'warn';
  return 'down';
}

export const GB_BYTES = 1024 ** 3;
export const TB_BYTES = 1024 ** 4;

export function bytesToQuotaForm(bytes: number | null | undefined): { value: string; unit: 'GB' | 'TB' } {
  if (bytes == null || !Number.isFinite(bytes) || bytes <= 0) return { value: '', unit: 'GB' };
  if (bytes >= TB_BYTES && bytes % TB_BYTES === 0) {
    return { value: String(bytes / TB_BYTES), unit: 'TB' };
  }
  if (bytes >= TB_BYTES) {
    return { value: String(Math.round((bytes / TB_BYTES) * 100) / 100), unit: 'TB' };
  }
  return { value: String(Math.round((bytes / GB_BYTES) * 100) / 100), unit: 'GB' };
}

export function quotaFormToBytes(value: string, unit: 'GB' | 'TB'): number | null {
  const num = Number(value.trim());
  if (!value.trim() || !Number.isFinite(num) || num <= 0) return null;
  return Math.round(num * (unit === 'TB' ? TB_BYTES : GB_BYTES));
}
