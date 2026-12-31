import type { HostConfig, LatencySummary } from './host-monitor';
export interface PublicServer extends Partial<HostConfig> {
  has_ipv4?: boolean; has_ipv6?: boolean;
  traffic_used_bytes?: number; traffic_tx_bytes?: number; traffic_rx_bytes?: number;
  traffic_used_percent?: number | null; traffic_cycle_start?: string; traffic_cycle_end?: string;
  latency_summaries?: LatencySummary[];
  latency_probes_paused?: true;
  id: string; name: string; online: boolean | null; reportedAt: number | null;
  group: { id: string; name: string } | null;
  tags: { id: string; name: string; color: string }[];
  os?: string | null; arch?: string | null; region?: string | null;
  cpu?: number | null; memoryUsed?: number | null; memoryTotal?: number | null;
  diskUsed?: number | null; diskTotal?: number | null; load?: number | null;
  upload?: number | null; download?: number | null;
  sent?: number | null; received?: number | null; uptime?: number | null;
}
export interface PublicServerHistory {
  ts: number; cpu?: number | null; memory?: number | null;
  upload?: number | null; download?: number | null;
}
