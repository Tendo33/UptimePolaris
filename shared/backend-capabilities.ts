import { isActiveProbeType, SERVER_PROBE_TYPES, WORKER_PROBES } from './probe-capabilities';
import { MIDDLEWARE_TYPES } from './middleware';
export const MONITOR_TYPES = ['http', 'http_chain', 'tcp', 'ssh', 'rdap', 'udp', 'icmp', 'dns', 'tls', 'websocket', 'push', 'agent', ...MIDDLEWARE_TYPES, ...SERVER_PROBE_TYPES] as const;
export { SERVER_PROBE_TYPES, isServerProbe, type ServerProbeType } from './probe-capabilities';
export type MonitorType = typeof MONITOR_TYPES[number];
export type BackendProbeSource = 'worker' | 'server';

export interface BackendCapabilities {
  runtime: 'worker' | 'go';
  apiVersion: 1;
  probeSource: BackendProbeSource;
  monitoring: {
    types: MonitorType[];
    nativeTypes: MonitorType[];
    proxyHealth?: boolean;
    outboundProxies?: boolean;
    minimumIntervalSec: number;
    minimumTimeoutMs: number;
    maximumTimeoutMs: number;
    sslMode: 'certificate-records' | 'tls-handshake';
  };
  themes: { storage: 'r2' | 'filesystem'; installationAvailable: boolean };
  checkQueue?: { supported: boolean };
  subscriptions?: { supported: boolean; schemaVersion: 1; minimumIntervalSec: number; capabilities: string[]; limits: typeof import('./subscriptions').SUBSCRIPTION_LIMITS };
}

export function isProbeMonitorType(type: string): boolean {
  return isActiveProbeType(type);
}

export const WORKER_MONITOR_TYPES: MonitorType[] = [...MONITOR_TYPES];
export const WORKER_NATIVE_TYPES: MonitorType[] = [...WORKER_PROBES];
