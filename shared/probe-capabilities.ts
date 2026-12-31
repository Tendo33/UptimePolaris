export const SERVER_PROBE_TYPES = ['quic', 'ntp', 'stun', 'socks5', 'http_proxy', 'ftp', 'ftps', 'sftp', 'pop3', 'amqp', 'ldap', 'memcached', 'mongodb', 'snmp'] as const;
export type ServerProbeType = typeof SERVER_PROBE_TYPES[number];
export function isServerProbe(type: string): type is ServerProbeType {
  return (SERVER_PROBE_TYPES as readonly string[]).includes(type);
}
export const ACTIVE_PROBE_TYPES = ['http', 'tcp', 'ssh', 'rdap', 'udp', 'icmp', 'dns', 'tls', 'websocket', 'http_chain', 'redis', 'postgres', 'mysql', 'grpc', 'smtp', 'imap', 'mqtt', ...SERVER_PROBE_TYPES] as const;
export type ActiveProbeType = typeof ACTIVE_PROBE_TYPES[number];
export const AGENT_ONLY_PROBE_TYPES = ['udp', 'icmp'] as const;

export function isActiveProbeType(type: string): type is ActiveProbeType {
  return (ACTIVE_PROBE_TYPES as readonly string[]).includes(type);
}

export const WORKER_PROBES = ['http', 'http_chain', 'tcp', 'ssh', 'rdap', 'dns', 'websocket', 'redis', 'smtp', 'imap', 'mqtt', 'socks5', 'http_proxy', 'ftp', 'ftps', 'sftp', 'pop3', 'amqp', 'ldap', 'memcached', 'mongodb'] as const satisfies readonly ActiveProbeType[];

export function requiresAgentProbe(type: string, local: 'server' | 'worker' = 'server'): boolean {
  return (AGENT_ONLY_PROBE_TYPES as readonly string[]).includes(type) ||
    local === 'worker' && isActiveProbeType(type) && !(WORKER_PROBES as readonly string[]).includes(type);
}

export interface ProbeAddonSelection {
  ssl?: boolean;
  domain?: boolean;
  dns?: boolean;
}

export const QUIC_VN_CAPABILITY = 'probe_quic_vn';

export interface ProbeCapabilitySelection extends ProbeAddonSelection {
  quic_version_negotiation?: unknown;
}

export function requiredProbeCapabilities(type: string, selection: ProbeCapabilitySelection = {}): string[] {
  return [`probe_${type}`, ...(type === 'udp' && selection.quic_version_negotiation === true ? [QUIC_VN_CAPABILITY] : []),
    ...(selection.ssl ? ['probe_ssl'] : []), ...(selection.domain ? ['probe_domain'] : []), ...(selection.dns ? ['probe_dns'] : [])];
}
