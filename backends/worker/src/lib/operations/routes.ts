import { Hono } from 'hono';
import { basePath } from '../http/base-path';
import type { Env } from '../../types';
import { badgeOptions, badgeValue, canonicalJson, etagMatches, metricsFamilies, outputEtag, renderBadge, renderFeed, renderPrometheus, type MetricsSnapshot } from '../../../../../shared/status-operations';
import { pageMonitors, requestPage } from '../presentation/context';
import { loadAllMonitors, loadLiveFresh, loadUptime } from '../monitor/store';
import { getDB } from '../db/factory';
import { readAll } from '../settings/store';
import { agentIsOnline, agentStaleAfterSec } from '../agent/liveness';
import { getProbeSourceState } from '../public/probe-source';
import { currentUser } from '../auth/routes';
import { safeEqual } from '../auth/service';
import { AiStore } from '../ai/store';
import { publicIncidents } from './incidents';

export const operationsRoutes = new Hono<{ Bindings: Env }>();
operationsRoutes.onError(() => Response.json({ error: 'database_unavailable' }, { status: 503, headers: { 'cache-control': 'private, no-store' } }));
export function publicOutput(request: Request, body: string, contentType: string): Response {
  const etag = outputEtag(body), headers = { 'content-type': contentType, etag,
    'cache-control': request.headers.has('authorization') || request.headers.has('cookie') || new URL(request.url).searchParams.has('preview') ? 'private, no-store' : 'public, max-age=0, must-revalidate',
    'x-content-type-options': 'nosniff' };
  const unchanged = etagMatches(request.headers.get('if-none-match'), etag);
  return new Response(unchanged ? null : body, { status: unchanged ? 304 : 200, headers });
}
export async function operationsVisible(env: Env, request: Request) {
  const live = await loadLiveFresh(env);
  return (await pageMonitors(env, request)).filter(m => m.type === 'agent' || m.type === 'push' || (live[m.id]?.ts ?? 0) > 0);
}
async function sourceAgents(env: Env) {
  const rows = await getDB(env).query<Record<string, unknown>>('SELECT a.id,a.name,a.active,a.options_json,ml.version,ml.probe_capabilities,ml.reported_at,ml.report_interval_secs FROM agents a LEFT JOIN machine_live ml ON ml.agent_id=a.id');
  return new Map(rows.map(a => [String(a.id), a]));
}
export const dayPercent = (days: { t: number; u: number; w: number }[]) => {
  days = days.slice(-90);
  const total = days.reduce((n,d) => n+d.t, 0);
  return total ? Math.round(days.reduce((n,d) => n+d.u+d.w, 0) / total * 10000) / 100 : null;
};
operationsRoutes.get('/api/public/badge/:target{.*}', async c => {
  const path = new URL(c.req.url).pathname;
  const match = /^\/api\/public\/badge\/monitors\/([1-9]\d*)\.svg$/.exec(path);
  if (path !== '/api/public/badge/status.svg' && !match) return c.json({ error: 'not_found' }, 404);
  const page = await requestPage(c.env, c.req.raw);
  if (!page.enabled || !page.configured || page.kind !== 'monitor') return c.json({ error: 'not_found' }, 404);
  const visible = await operationsVisible(c.env, c.req.raw), selected = match ? visible.filter(m => m.num_id === Number(match[1])) : visible;
  if (match && !selected.length) return c.json({ error: 'not_found' }, 404);
  const options = badgeOptions(new URL(c.req.url).searchParams);
  if (typeof options === 'string') return c.json({ error: options }, 400);
  const live = await loadLiveFresh(c.env), history = await loadUptime(c.env, selected.map(m => m.id)), agents = await sourceAgents(c.env), now = Math.floor(Date.now()/1000);
  const available = selected.map(m => getProbeSourceState(m,live[m.id],agents,now).source_available);
  const result = badgeValue(options.metric, selected.map((m,i) => available[i] ? live[m.id]?.st ?? 4 : null), selected.map((m,i) => available[i] ? dayPercent(history.get(m.id) ?? []) : null));
  return publicOutput(c.req.raw, renderBadge(options.label ?? (match ? selected[0].name : options.metric), result.value, result.color, options.style), 'image/svg+xml; charset=utf-8');
});
operationsRoutes.get('/api/public/incidents', async c => {
  const incidents = await publicIncidents(c.env, c.req.raw);
  if (incidents === null) return c.json({ error: 'not_found' }, 404);
  const safeIds = new Set((await operationsVisible(c.env,c.req.raw)).map(m => m.id));
  const rows = incidents.map(i => ({ ...i, monitor_ids: i.monitor_ids.filter(id => safeIds.has(id)), monitors: i.monitors.filter(m => safeIds.has(m.id)) }));
  return publicOutput(c.req.raw, canonicalJson({ incidents: rows }), 'application/json; charset=utf-8');
});
for (const format of ['rss','atom'] as const) operationsRoutes.get('/api/public/feed.' + format, async c => {
  const incidents = await publicIncidents(c.env, c.req.raw);
  if (incidents === null) return c.json({ error: 'not_found' }, 404);
  const { values } = await readAll(c.env, true), url = new URL(c.req.url);
  return publicOutput(c.req.raw, renderFeed(format, { title: String(values['site.title']), description: String(values['site.description']), origin: url.origin + basePath(c.env), path: url.pathname }, incidents), `application/${format === 'rss' ? 'rss' : 'atom'}+xml; charset=utf-8`);
});
operationsRoutes.get('/metrics', async c => {
  c.header('cache-control', 'private, no-store');
  const { values } = await readAll(c.env, true);
  if (!values['metrics.enabled']) return c.json({ error: 'not_found' }, 404);
  const bearer = /^Bearer\s+(\S+)$/i.exec(c.req.header('authorization') ?? '')?.[1] ?? '';
  const token = String(values['metrics.token']);
  if (!(bearer && (token && safeEqual(bearer,token) || c.env.ADMIN_TOKEN && safeEqual(bearer,c.env.ADMIN_TOKEN))) && !(await currentUser(c)).user) return c.json({ error: 'unauthorized' },401);
  const db = getDB(c.env), monitors = (await loadAllMonitors(c.env)).filter(m => m.active === 1), live = await loadLiveFresh(c.env), history = await loadUptime(c.env,monitors.map(m => m.id));
  const agents = await db.query<Record<string, unknown>>('SELECT a.id,a.name,ml.* FROM agents a LEFT JOIN machine_live ml ON ml.agent_id=a.id WHERE a.active=1');
  const sources = await sourceAgents(c.env), now = Math.floor(Date.now()/1000);
  const models = await new AiStore(db).models();
  const numeric = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : value === null || value === undefined ? null : Number.isFinite(Number(value)) ? Number(value) : null;
  const snapshot: MetricsSnapshot = {
    monitors: monitors.map(m => {
      const available = getProbeSourceState(m,live[m.id],sources,now).source_available;
      const percentage = dayPercent(history.get(m.id) ?? []);
      return { id:m.id,name:m.name,type:m.type,status:available ? live[m.id]?.st ?? null : null,latency:available && m.type !== 'push' ? live[m.id]?.v ?? null : null,uptime:percentage === null ? null : percentage / 100 };
    }),
    agents: agents.map(a => {
      const online = agentIsOnline(a.reported_at as number | null,now,agentStaleAfterSec(a.report_interval_secs as number | null));
      return { id:String(a.id),name:String(a.name),online:online === null ? null : online ? 1 : 0,
        cpu_usage:numeric(a.cpu_usage),mem_used:numeric(a.mem_used),mem_total:numeric(a.mem_total),disk_used:numeric(a.disk_used),disk_total:numeric(a.disk_total),load_1:numeric(a.load_1),load_5:numeric(a.load_5),load_15:numeric(a.load_15) };
    }),
    models:models.filter(m => m.enabled).map(m => ({ id:m.id,name:m.name,channel_id:m.channelId,status:m.live.freshness === 'current' ? m.live.outcome === 'ok' ? 1 : 0 : null,latency:m.live.freshness === 'current' ? m.live.latencyMs : null,uptime:m.live.availabilityPct === null ? null : m.live.availabilityPct / 100 })),
  };
  return c.body(renderPrometheus(metricsFamilies(snapshot)),200,{ 'content-type':'text/plain; version=0.0.4; charset=utf-8','cache-control':'private, no-store' });
});
