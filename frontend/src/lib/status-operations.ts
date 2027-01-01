import {
  INCIDENT_IMPACTS,
  INCIDENT_STATUSES,
  validXmlText,
  type BadgeOptions,
  type Incident,
  type IncidentImpact,
  type IncidentStatus,
} from '../../../shared/status-operations';

export type BadgeMetric = BadgeOptions['metric'];
export type BadgeStyle = BadgeOptions['style'];

export interface PublicIncidentMonitor {
  id: string;
  num_id: number;
  name: string;
}

export interface PublicIncident extends Incident {
  monitors: PublicIncidentMonitor[];
}

export interface BadgePathInput {
  monitorNumId?: number;
  metric?: BadgeMetric;
  style?: BadgeStyle;
  label?: string;
}

export interface BadgeSnippets {
  path: string;
  svgUrl: string;
  markdown: string;
  html: string;
}

export const BADGE_LABEL_MAX = 80;
export const INCIDENT_TITLE_MAX = 200;
export const INCIDENT_MESSAGE_MAX = 10000;
export const METRICS_TOKEN_MIN = 16;
export const METRICS_TOKEN_MAX = 256;

const METRICS_TOKEN_RE = /^[\x21-\x7e]+$/;

export function validateBadgeLabel(label: string): 'ok' | 'invalid' {
  if (label === '') return 'ok';
  return validXmlText(label, BADGE_LABEL_MAX) ? 'ok' : 'invalid';
}

export function buildBadgePath({
  monitorNumId,
  metric = 'status',
  style = 'flat',
  label = '',
}: BadgePathInput): string {
  const base = monitorNumId !== undefined
    ? `/api/public/badge/monitors/${encodeURIComponent(String(monitorNumId))}.svg`
    : '/api/public/badge/status.svg';
  const params = new URLSearchParams();
  if (metric !== 'status') params.set('metric', metric);
  if (style !== 'flat') params.set('style', style);
  const trimmed = label.trim();
  if (trimmed && validXmlText(trimmed, BADGE_LABEL_MAX)) {
    params.set('label', trimmed);
  }
  const query = params.toString();
  return query ? `${base}?${query}` : base;
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeMarkdownAlt(value: string): string {
  return value.replace(/[[\]\\]/g, '\\$&');
}

export function buildBadgeSnippets(
  origin: string,
  input: BadgePathInput,
  altText: string,
  linkPath?: string,
): BadgeSnippets {
  const cleanOrigin = origin.replace(/\/+$/, '');
  const path = buildBadgePath(input);
  const svgUrl = `${cleanOrigin}${path}`;
  const alt = altText.trim() || 'Status';
  const targetUrl = linkPath ? `${cleanOrigin}${linkPath.startsWith('/') ? linkPath : `/${linkPath}`}` : null;
  const imgMarkdown = `![${escapeMarkdownAlt(alt)}](${svgUrl})`;
  const markdown = targetUrl ? `[${imgMarkdown}](${targetUrl})` : imgMarkdown;
  const imgHtml = `<img src="${escapeHtmlAttr(svgUrl)}" alt="${escapeHtmlAttr(alt)}" />`;
  const html = targetUrl ? `<a href="${escapeHtmlAttr(targetUrl)}">${imgHtml}</a>` : imgHtml;
  return { path, svgUrl, markdown, html };
}

export function buildFeedUrls(origin: string): { rss: string; atom: string } {
  const cleanOrigin = origin.replace(/\/+$/, '');
  return {
    rss: `${cleanOrigin}/api/public/feed.rss`,
    atom: `${cleanOrigin}/api/public/feed.atom`,
  };
}

export type MetricsTokenValidation = 'empty' | 'ok' | 'too_short' | 'too_long' | 'invalid_chars';

export function validateMetricsToken(value: string): MetricsTokenValidation {
  if (value === '') return 'empty';
  if (!METRICS_TOKEN_RE.test(value)) return 'invalid_chars';
  if (value.length < METRICS_TOKEN_MIN) return 'too_short';
  if (value.length > METRICS_TOKEN_MAX) return 'too_long';
  return 'ok';
}

const TOKEN_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

export function generateMetricsToken(length = 40): string {
  const size = Math.max(METRICS_TOKEN_MIN, Math.min(METRICS_TOKEN_MAX, length));
  const bytes = new Uint8Array(size);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < size; i++) {
    out += TOKEN_ALPHABET[bytes[i] % TOKEN_ALPHABET.length];
  }
  return out;
}

export function buildPrometheusConfig(origin: string, tokenConfigured: boolean, tokenValue?: string): string {
  let scheme = 'https';
  let target = 'status.example.com';
  let base = '';
  try {
    const parsed = new URL(origin);
    scheme = parsed.protocol.replace(':', '') || 'https';
    target = parsed.host || target;
    base = parsed.pathname.replace(/\/$/, '');
  } catch {
    // Keep fallback host when origin is unavailable.
  }
  const lines = [
    'scrape_configs:',
    '  - job_name: uptime-polaris',
    `    metrics_path: ${base}/metrics`,
    `    scheme: ${scheme}`,
  ];
  if (tokenConfigured || (tokenValue && tokenValue.trim())) {
    const credential = tokenValue && tokenValue.trim() ? tokenValue.trim() : '<YOUR_METRICS_TOKEN>';
    lines.push('    authorization:', '      type: Bearer', `      credentials: ${credential}`);
  }
  lines.push('    static_configs:', `      - targets: ['${target}']`);
  return lines.join('\n');
}

export interface IncidentCreateDraft {
  title: string;
  status: IncidentStatus;
  impact: IncidentImpact;
  isPublic: boolean;
  monitorIds: string[];
  message: string;
}

export interface IncidentPatchDraft {
  title: string;
  impact: IncidentImpact;
  isPublic: boolean;
  monitorIds: string[];
}

export interface IncidentUpdateDraft {
  status: IncidentStatus;
  message: string;
}

export function validateIncidentCreateDraft(draft: IncidentCreateDraft): {
  error: string | null;
  payload?: {
    title: string;
    status: IncidentStatus;
    impact: IncidentImpact;
    is_public: boolean;
    monitor_ids: string[];
    message: string;
  };
} {
  const title = draft.title.trim();
  if (!validXmlText(title, INCIDENT_TITLE_MAX)) return { error: 'invalid_incident_title' };
  if (!INCIDENT_STATUSES.includes(draft.status)) return { error: 'invalid_incident_status' };
  if (!INCIDENT_IMPACTS.includes(draft.impact)) return { error: 'invalid_incident_impact' };
  const message = draft.message.trim();
  if (!validXmlText(message, INCIDENT_MESSAGE_MAX)) return { error: 'invalid_incident_message' };
  const monitorIds = [...new Set(draft.monitorIds)];
  if (monitorIds.length > 100) return { error: 'invalid_incident_monitors' };
  return {
    error: null,
    payload: {
      title,
      status: draft.status,
      impact: draft.impact,
      is_public: draft.isPublic,
      monitor_ids: monitorIds,
      message,
    },
  };
}

export function validateIncidentPatchDraft(draft: IncidentPatchDraft): {
  error: string | null;
  payload?: {
    title: string;
    impact: IncidentImpact;
    is_public: boolean;
    monitor_ids: string[];
  };
} {
  const title = draft.title.trim();
  if (!validXmlText(title, INCIDENT_TITLE_MAX)) return { error: 'invalid_incident_title' };
  if (!INCIDENT_IMPACTS.includes(draft.impact)) return { error: 'invalid_incident_impact' };
  const monitorIds = [...new Set(draft.monitorIds)];
  if (monitorIds.length > 100) return { error: 'invalid_incident_monitors' };
  return {
    error: null,
    payload: {
      title,
      impact: draft.impact,
      is_public: draft.isPublic,
      monitor_ids: monitorIds,
    },
  };
}

export function validateIncidentUpdateDraft(draft: IncidentUpdateDraft): {
  error: string | null;
  payload?: {
    status: IncidentStatus;
    message: string;
  };
} {
  if (!INCIDENT_STATUSES.includes(draft.status)) return { error: 'invalid_incident_status' };
  const message = draft.message.trim();
  if (!validXmlText(message, INCIDENT_MESSAGE_MAX)) return { error: 'invalid_incident_message' };
  return {
    error: null,
    payload: {
      status: draft.status,
      message,
    },
  };
}

export function splitPublicIncidents(incidents: PublicIncident[]): {
  active: PublicIncident[];
  resolved: PublicIncident[];
} {
  const active: PublicIncident[] = [];
  const resolved: PublicIncident[] = [];
  for (const incident of incidents) {
    if (incident.status === 'resolved') resolved.push(incident);
    else active.push(incident);
  }
  active.sort((a, b) => b.updated_at - a.updated_at || b.created_at - a.created_at);
  resolved.sort((a, b) => (b.resolved_at ?? b.updated_at) - (a.resolved_at ?? a.updated_at));
  return { active, resolved };
}
