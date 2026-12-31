import {
  MIDDLEWARE_DEFAULTS,
  middlewareOptionsError,
  middlewarePort,
  type MiddlewareOptions,
  type MiddlewareType,
} from '../../../../shared/middleware';
import { pickMonitorAlertOptions } from './alert-policy';
import { parseOptions } from './options';

export type MiddlewareTransportMode = 'plain' | 'tls' | 'starttls';

export interface MiddlewareDraft {
  transport: MiddlewareTransportMode;
  serverName: string;
  maxLatencyMs: string;
  username: string;
  password: string;
  clearPassword: boolean;
  user: string;
  database: string;
  service: string;
  clientId: string;
}

export interface MiddlewareSummary {
  transport: MiddlewareTransportMode;
  serverName?: string;
  maxLatencyMs?: number;
  username?: string;
  user?: string;
  database?: string;
  service?: string;
  clientId?: string;
  hasPassword: boolean;
  hasAuth: boolean;
}

export function supportsStarttls(type: MiddlewareType): boolean {
  return type === 'smtp' || type === 'imap';
}

export function supportsMiddlewareAuth(type: MiddlewareType): boolean {
  return type === 'redis' || type === 'mqtt';
}

const EXAMPLE_HOST: Record<MiddlewareType, string> = {
  redis: 'redis.example.com',
  postgres: 'db.example.com',
  mysql: 'db.example.com',
  grpc: 'grpc.example.com',
  smtp: 'mail.example.com',
  imap: 'mail.example.com',
  mqtt: 'broker.example.com',
};

export function middlewareTargetPlaceholder(
  type: MiddlewareType,
  transport: MiddlewareTransportMode = 'plain',
): string {
  const port = middlewarePort(type, {
    tls: transport === 'tls',
    starttls: supportsStarttls(type) && transport === 'starttls',
  });
  return `${EXAMPLE_HOST[type]}:${port}`;
}

export function createDefaultMiddlewareDraft(): MiddlewareDraft {
  return {
    transport: 'plain',
    serverName: '',
    maxLatencyMs: '',
    username: '',
    password: '',
    clearPassword: false,
    user: '',
    database: '',
    service: '',
    clientId: '',
  };
}

export function parseMiddlewareDraft(
  type: MiddlewareType,
  optionsJson: string | undefined,
): MiddlewareDraft {
  const parsed = parseOptions<MiddlewareOptions>(optionsJson);
  const transport: MiddlewareTransportMode = parsed.tls
    ? 'tls'
    : supportsStarttls(type) && parsed.starttls
      ? 'starttls'
      : 'plain';
  return {
    transport,
    serverName: typeof parsed.serverName === 'string' ? parsed.serverName : '',
    maxLatencyMs:
      typeof parsed.maxLatencyMs === 'number' && Number.isFinite(parsed.maxLatencyMs)
        ? String(parsed.maxLatencyMs)
        : '',
    username: typeof parsed.username === 'string' ? parsed.username : '',
    password: '',
    clearPassword: false,
    user: typeof parsed.user === 'string' ? parsed.user : '',
    database: typeof parsed.database === 'string' ? parsed.database : '',
    service: typeof parsed.service === 'string' ? parsed.service : '',
    clientId: typeof parsed.clientId === 'string' ? parsed.clientId : '',
  };
}

export function serializeMiddlewareOptions(
  type: MiddlewareType,
  draft: MiddlewareDraft,
  baseOptionsJson: string | undefined,
  context?: {
    isEdit?: boolean;
    hasPassword?: boolean;
    backendSource?: 'worker' | 'server';
  },
): { options: MiddlewareOptions; error: string | null } {
  const base = parseOptions<Record<string, unknown>>(baseOptionsJson);
  const out: MiddlewareOptions = {
    ...pickMonitorAlertOptions(base),
  };

  if (typeof base.notificationEnabled === 'boolean') {
    out.notificationEnabled = base.notificationEnabled;
  }
  if (Array.isArray(base.notificationChannelIds)) {
    out.notificationChannelIds = base.notificationChannelIds.filter(
      (id): id is string => typeof id === 'string',
    );
  }
  const outRecord = out as Record<string, unknown>;
  if (Array.isArray(base.check_sources)) {
    outRecord.check_sources = base.check_sources;
    if (typeof base.check_consensus === 'string') {
      outRecord.check_consensus = base.check_consensus;
    }
  } else if (base.check_source && typeof base.check_source === 'object' && !Array.isArray(base.check_source)) {
    outRecord.check_source = base.check_source;
  } else if (context?.backendSource === 'server') {
    out.check_source = { type: 'server' };
  }

  if (draft.transport === 'tls') {
    out.tls = true;
  } else if (draft.transport === 'starttls' && supportsStarttls(type)) {
    out.starttls = true;
  }

  if (draft.transport !== 'plain') {
    const sni = draft.serverName.trim();
    if (sni) out.serverName = sni;
  }

  const maxLatencyText = draft.maxLatencyMs.trim();
  if (maxLatencyText !== '') {
    const num = Number(maxLatencyText);
    if (!Number.isFinite(num)) {
      return { options: out, error: 'middleware_max_latency_invalid' };
    }
    out.maxLatencyMs = num;
  }

  if (type === 'redis') {
    const username = draft.username.trim();
    if (username) out.username = username;
    if (draft.password !== '') {
      out.password = draft.password;
    } else if (draft.clearPassword) {
      out.password = '';
    }
  } else if (type === 'postgres') {
    const user = draft.user.trim();
    const database = draft.database.trim();
    if (user) out.user = user;
    if (database) out.database = database;
  } else if (type === 'grpc') {
    const service = draft.service.trim();
    if (service) out.service = service;
  } else if (type === 'mqtt') {
    const clientId = draft.clientId.trim();
    const username = draft.username.trim();
    if (clientId) out.clientId = clientId;
    if (username) out.username = username;
    if (draft.password !== '') {
      out.password = draft.password;
    } else if (draft.clearPassword) {
      out.password = '';
    }
    const effectiveHasPassword =
      draft.password !== '' || (Boolean(context?.isEdit && context?.hasPassword) && !draft.clearPassword);
    if (effectiveHasPassword && !username) {
      return { options: out, error: 'middleware_credentials_invalid' };
    }
  }

  const error = middlewareOptionsError(type, out, context?.backendSource);
  return { options: out, error };
}

export function parseMiddlewareSummary(
  type: MiddlewareType,
  optionsJson: string | undefined,
  hasPassword = false,
): MiddlewareSummary {
  const parsed = parseOptions<MiddlewareOptions>(optionsJson);
  const transport: MiddlewareTransportMode = parsed.tls
    ? 'tls'
    : supportsStarttls(type) && parsed.starttls
      ? 'starttls'
      : 'plain';
  const username = typeof parsed.username === 'string' && parsed.username.trim() ? parsed.username.trim() : undefined;
  const user =
    type === 'postgres'
      ? (typeof parsed.user === 'string' && parsed.user.trim() ? parsed.user.trim() : MIDDLEWARE_DEFAULTS.user)
      : undefined;
  const database =
    type === 'postgres'
      ? (typeof parsed.database === 'string' && parsed.database.trim() ? parsed.database.trim() : MIDDLEWARE_DEFAULTS.database)
      : undefined;
  const service = typeof parsed.service === 'string' && parsed.service.trim() ? parsed.service.trim() : undefined;
  const clientId = typeof parsed.clientId === 'string' && parsed.clientId.trim() ? parsed.clientId.trim() : undefined;
  const serverName =
    transport !== 'plain' && typeof parsed.serverName === 'string' && parsed.serverName.trim()
      ? parsed.serverName.trim()
      : undefined;
  const maxLatencyMs =
    typeof parsed.maxLatencyMs === 'number' && Number.isFinite(parsed.maxLatencyMs)
      ? parsed.maxLatencyMs
      : undefined;

  return {
    transport,
    serverName,
    maxLatencyMs,
    username,
    user,
    database,
    service,
    clientId,
    hasPassword: Boolean(hasPassword),
    hasAuth: Boolean(username || hasPassword),
  };
}
