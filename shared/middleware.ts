import { probeSourceOptionsError, type CheckNode, type MultiProbeOptions } from './monitor-consensus';
import { MONITOR_ALERT_FIELDS, monitorAlertOptionsError, type MonitorAlertOptions } from './monitor-alerts';
import { isServerProbe, type ServerProbeType } from './probe-capabilities';
import serverProbes from './server-probes.json';
import { isSshFingerprint } from './ssh';
import { isMonitorHostname } from './monitor-hostname';
import { notificationChannelIds } from './notification-routing';

export const MIDDLEWARE_TYPES = ['redis', 'postgres', 'mysql', 'grpc', 'smtp', 'imap', 'mqtt'] as const;
export type MiddlewareType = typeof MIDDLEWARE_TYPES[number];
export const MIDDLEWARE_PORTS = { redis: 6379, postgres: 5432, mysql: 3306, grpc: 50051, smtp: 25, imap: 143, mqtt: 1883 } as const;
export const MIDDLEWARE_TLS_PORTS = { ...MIDDLEWARE_PORTS, grpc: 443, smtp: 465, imap: 993, mqtt: 8883 } as const;
export const MIDDLEWARE_DEFAULTS = { tls: false, starttls: false, user: 'polaris', database: 'postgres', service: '', clientIdPrefix: 'polaris' } as const;
export const MIDDLEWARE_FIELDS = {
  redis: ['username', 'password'], postgres: ['user', 'database'], mysql: [], grpc: ['service'],
  smtp: ['starttls'], imap: ['starttls'], mqtt: ['clientId', 'username', 'password'],
} as const;
export const MIDDLEWARE_ERROR_CODES = [
  'middleware_target_invalid', 'middleware_options_invalid', 'middleware_source_unsupported',
  'middleware_tls_invalid', 'middleware_starttls_invalid', 'middleware_tls_conflict',
  'middleware_server_name_invalid', 'middleware_max_latency_invalid', 'middleware_username_invalid',
  'middleware_password_invalid', 'middleware_user_invalid', 'middleware_database_invalid', 'middleware_service_invalid',
  'middleware_client_id_invalid', 'middleware_credentials_invalid', 'middleware_addons_unsupported',
  'middleware_transport_invalid', 'monitor_type_unsupported',
] as const;
export interface MiddlewareOptions extends MonitorAlertOptions, MultiProbeOptions {
  tls?: boolean;
  starttls?: boolean;
  serverName?: string;
  username?: string;
  password?: string;
  user?: string;
  database?: string;
  service?: string;
  clientId?: string;
  maxLatencyMs?: number;
  host_key_fingerprint?: string;
  check_source?: CheckNode;
  notificationEnabled?: boolean;
  notificationChannelIds?: string[];
}

export function isMiddlewareType(type: unknown): type is MiddlewareType {
  return typeof type === 'string' && (MIDDLEWARE_TYPES as readonly string[]).includes(type);
}

export type ServiceType = MiddlewareType | ServerProbeType;
export function isServiceType(type: unknown): type is ServiceType {
  return isMiddlewareType(type) || typeof type === 'string' && isServerProbe(type);
}

// Removing or reordering nodes does not disclose a saved credential to anyone new.
export function canReuseCredential(type: ServiceType, savedTarget: string, target: unknown, previous: MiddlewareOptions, next: MiddlewareOptions): boolean {
  if (normalizeMiddlewareTarget(type, target, next) !== savedTarget || previous.username !== next.username ||
      previous.host_key_fingerprint !== next.host_key_fingerprint || previous.serverName !== next.serverName ||
      (previous.tls && !next.tls)) return false;
  const nodes = (o: MiddlewareOptions) => o.check_sources ?? (o.check_source ? [o.check_source] : []);
  const trusted = new Set(nodes(previous).map(node => node.type === 'agent' ? node.agent_id : null));
  return nodes(next).every(node => node.type !== 'agent' || trusted.has(node.agent_id));
}

export function workerPortBlocked(type: string, target: string, options?: MiddlewareOptions): boolean {
  if (isServiceType(type)) return normalizeMiddlewareTarget(type, target.trim() || 'example.com', options)?.endsWith(':25') ?? false;
  return (type === 'tcp' || type === 'ssh') && /:0*25$/.test(target.trim());
}

export function middlewarePort(type: ServiceType, options: MiddlewareOptions): number {
  if (isServerProbe(type)) {
    const spec = serverProbes.find(row => row.type === type)!;
    return options.tls && spec.tlsPort ? spec.tlsPort : spec.port;
  }
  return options.tls ? MIDDLEWARE_TLS_PORTS[type] : type === 'smtp' && options.starttls ? 587 : MIDDLEWARE_PORTS[type];
}

function hostValid(host: string): boolean {
  if (!isMonitorHostname(host) || /[%\[\]]/.test(host)) return false;
  return host.includes(':') || /^\d+\.\d+\.\d+\.\d+$/.test(host) || !/^(?:\d+|0x[\da-f]+)$/i.test(host.replace(/\.$/, '').split('.').at(-1)!);
}

export function normalizeMiddlewareTarget(type: ServiceType, input: unknown, options: MiddlewareOptions = {}): string | null {
  if (typeof input !== 'string') return null;
  const target = input.trim();
  if (!target || target.length > 1024 || /[^\x21-\x7e]|[/\\@?#%]/.test(target)) return null;
  let host = target, port = String(middlewarePort(type, options));
  if (target.startsWith('[')) {
    const match = /^\[([^\]]+)\](?::([0-9]+))?$/.exec(target);
    if (!match || !match[1].includes(':')) return null;
    host = match[1]; port = match[2] ?? port;
  } else if (target.split(':').length === 2) {
    const parts = target.split(':'); host = parts[0]; port = parts[1];
  }
  if (!hostValid(host) || !/^[0-9]+$/.test(port) || Number(port) < 1 || Number(port) > 65535) return null;
  host = host.includes(':') ? new URL(`http://[${host}]/`).hostname : host.toLowerCase().replace(/\.$/, '');
  return `${host}:${Number(port)}`;
}

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const textValid = (value: unknown, limit: number, empty = true): value is string => typeof value === 'string' &&
  (empty || value.length > 0) && new TextEncoder().encode(value).length <= limit && !/[\x00-\x1f\x7f-\x9f]/.test(value) && !/[\ud800-\udfff]/u.test(value);

export function middlewareOptionsError(type: ServiceType, options: unknown, local: 'worker' | 'server' = 'server'): string | null {
  if (!record(options) || new TextEncoder().encode(JSON.stringify(options).replace(/[<>&\u2028\u2029]/g, character => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`)).length > 64000) return 'middleware_options_invalid';
  const sourceError = probeSourceOptionsError(type, options, local);
  if (sourceError) return sourceError === 'check_source_invalid' ? 'middleware_source_unsupported' : sourceError;
  const fields = isServerProbe(type) ? serverProbes.find(row => row.type === type)!.fields
    : ['tls', 'serverName', ...MIDDLEWARE_FIELDS[type]];
  const allowed = [...fields, 'maxLatencyMs', 'check_source', 'check_sources', 'check_consensus', 'notificationEnabled', 'notificationChannelIds', ...MONITOR_ALERT_FIELDS];
  if (Object.keys(options).some(key => !allowed.includes(key))) return 'middleware_options_invalid';
  if (Object.hasOwn(options, 'tls') && typeof options.tls !== 'boolean') return 'middleware_tls_invalid';
  if (Object.hasOwn(options, 'starttls') && typeof options.starttls !== 'boolean') return 'middleware_starttls_invalid';
  if (options.tls && options.starttls) return 'middleware_tls_conflict';
  if (Object.hasOwn(options, 'serverName') && (!textValid(options.serverName, 253, false) || !hostValid(options.serverName))) return 'middleware_server_name_invalid';
  if (Object.hasOwn(options, 'maxLatencyMs') && (typeof options.maxLatencyMs !== 'number' || !Number.isFinite(options.maxLatencyMs) || options.maxLatencyMs <= 0 || options.maxLatencyMs > 120000)) return 'middleware_max_latency_invalid';
  for (const [key, limit, empty] of [['username', 256, true], ['password', 4096, true], ['user', 256, false], ['database', 256, false], ['service', 1024, true], ['clientId', 128, false]] as const) {
    if (Object.hasOwn(options, key) && !textValid(options[key], limit, empty)) return `middleware_${key === 'clientId' ? 'client_id' : key}_invalid`;
  }
  if (isServerProbe(type) && options.serverName && type !== 'ftps' && type !== 'quic' && !options.tls) return 'middleware_server_name_invalid';
  if (type === 'ntp' && options.maxOffsetMs !== undefined && !(typeof options.maxOffsetMs === 'number' && options.maxOffsetMs > 0 && options.maxOffsetMs <= 86400000)) return 'options_json_invalid';
  if (type === 'quic' && options.alpn !== undefined && (typeof options.alpn !== 'string' || !/^[!-~]{1,255}$/.test(options.alpn))) return 'options_json_invalid';
  if (type === 'sftp' && (typeof options.username !== 'string' || !options.username.trim() || !isSshFingerprint(options.host_key_fingerprint))) return 'middleware_credentials_invalid';
  if (type === 'snmp' && options.password !== undefined && !textValid(options.password, 255, false)) return 'middleware_credentials_invalid';
  if (type === 'mqtt' && options.password && !options.username) return 'middleware_credentials_invalid';
  const alertError = monitorAlertOptionsError(options);
  if (alertError) return alertError;
  if (Object.hasOwn(options, 'notificationEnabled') && typeof options.notificationEnabled !== 'boolean' ||
    Object.hasOwn(options, 'notificationChannelIds') && notificationChannelIds(options.notificationChannelIds) === null) return 'options_json_invalid';
  return null;
}

export function middlewareFieldsError(fields: Record<string, unknown>): string | null {
  if (['check_ssl', 'check_domain', 'check_dns'].some(key => fields[key] !== undefined && fields[key] !== false && fields[key] !== 0)) return 'middleware_addons_unsupported';
  if (fields.method !== undefined && fields.method !== 'GET' || fields.expected_status !== undefined && fields.expected_status !== '200-299' || fields.keyword !== undefined && fields.keyword !== null) return 'middleware_transport_invalid';
  return null;
}

export function middlewareMonitorView<T extends { type: string; options_json: string }>(monitor: T): T & { hasPassword?: boolean } {
  if (!isServiceType(monitor.type)) return monitor;
  try {
    const options = JSON.parse(monitor.options_json) as Record<string, unknown>;
    const hasPassword = typeof options.password === 'string' && options.password.length > 0;
    delete options.password;
    return { ...monitor, options_json: JSON.stringify(options), hasPassword };
  } catch { return { ...monitor, options_json: '{}', hasPassword: false }; }
}
