export const DIRECT_LATENCY_CAPABILITY = 'direct_latency_v1';
export const MAX_DIRECT_LATENCY_SAMPLES = 64;

export interface DirectLatencyTarget {
  id: string;
  protocol: 'tcp' | 'icmp';
  host: string;
  port: number | null;
  target: string;
  interval_seconds: number;
  timeout_ms: number;
}

export interface DirectLatencySample {
  target_id: string;
  observed_at: number;
  success: boolean;
  latency_ms: number | null;
  error: string | null;
}

export interface LatencyResults {
  ok: true;
  accepted: number;
  duplicate: number;
  rejected: number;
}

export interface LatencyTargetsConfig {
  latency_targets_version: string;
  latency_targets: DirectLatencyTarget[];
}

export function parseDirectLatencySamples(input: unknown, now: number): DirectLatencySample[] | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const samples = (input as Record<string, unknown>).samples;
  if (!Array.isArray(samples) || !samples.length || samples.length > MAX_DIRECT_LATENCY_SAMPLES) return null;
  const out: DirectLatencySample[] = [];
  for (const sample of samples) {
    if (!sample || typeof sample !== 'object' || Array.isArray(sample)) return null;
    const { target_id, observed_at, success, latency_ms, error } = sample;
    if (typeof target_id !== 'string' || !target_id.trim() ||
      typeof observed_at !== 'number' || !Number.isInteger(observed_at) || observed_at < now - 600 || observed_at > now + 15 ||
      typeof success !== 'boolean') return null;
    if (success) {
      if (typeof latency_ms !== 'number' || !Number.isFinite(latency_ms) || latency_ms < 0 || error != null) return null;
    } else if (latency_ms != null || error != null && (typeof error !== 'string' || !error.trim() || [...error].length > 512)) return null;
    out.push({ target_id, observed_at, success, latency_ms: latency_ms ?? null, error: error ?? null });
  }
  return out;
}

export async function latencyTargetsVersion(targets: DirectLatencyTarget[]): Promise<string> {
  const encoder = new TextEncoder();
  // UTF-8 byte lengths make the fingerprint independent of JSON serializers.
  const canonical = targets.map(t => [t.id, t.protocol, t.host, t.port ?? '', t.target, t.interval_seconds, t.timeout_ms]
    .map(value => { const text = String(value); return `${encoder.encode(text).length}:${text}`; }).join('')).join('');
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(canonical));
  return Array.from(new Uint8Array(digest).slice(0, 8), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function latencyETagMatches(header: string | undefined, version: string): boolean {
  return (header ?? '').split(',').some(value => value.trim() === '*' || value.trim().replace(/^W\//, '') === `"${version}"`);
}
