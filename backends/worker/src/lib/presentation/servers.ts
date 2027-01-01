import { hostViews } from '../agent/host-monitor';
import { latencySummaries, publicLatencyFields } from '../agent/latency';
import { LATENCY_RANGES } from '../../../../../shared/host-monitor';
import { queryAgentHistory } from '../agent/history';
import { Hono } from 'hono';
import type { PublicServer } from '../../../../../shared/public-servers';
import { DEFAULT_PAGE_VIEW, type PageView } from '../../../../../shared/presentation';
import type { Env } from '../../types';
import { getDB } from '../db/factory';
import { agentIsOnline, agentStaleAfterSec } from '../agent/liveness';
import { requestPage } from './context';
import { loadAgentTagLinks } from './taxonomy';

const number = (value: unknown): number | null => value === null || value === undefined || !Number.isFinite(Number(value)) ? null : Number(value);
export async function publicServers(env: Env, request: Request): Promise<PublicServer[]> {
  const { kind, enabled, configured, page } = await requestPage(env,request);
  if (kind !== 'agent' || !enabled || !configured) return [];
  return publicServersForPage(env, page);
}
export function publicCountryCode(value: unknown): string | null {
  const last = typeof value === 'string' ? value.split(',').pop()?.trim() ?? '' : '';
  return /^[A-Za-z]{2}$/.test(last) ? last.toUpperCase() : null;
}

export async function publicServersForPage(env: Env, page: PageView = DEFAULT_PAGE_VIEW): Promise<PublicServer[]> {
  const db = getDB(env), now = Math.floor(Date.now()/1000);
  const rows = await db.query<Record<string, unknown>>(`SELECT a.*,g.name AS group_name,
    ml.os,ml.arch,ml.region,ml.reported_at,ml.report_interval_secs,ml.cpu_usage,
    ml.mem_used,ml.mem_total,ml.disk_used,ml.disk_total,ml.load_1,
    ml.net_up_rate,ml.net_down_rate,ml.net_up_total,ml.net_down_total,ml.uptime
    FROM agents a LEFT JOIN agent_groups g ON g.id=a.group_id
    LEFT JOIN machine_live ml ON ml.agent_id=a.id WHERE a.active=1 AND a.is_public=1 AND ml.reported_at IS NOT NULL ORDER BY CASE WHEN g.id IS NULL THEN 1 ELSE 0 END,g.weight,g.name,g.id,a.sort_order,a.name,a.id`);
  const links = await loadAgentTagLinks(env);
  const hosts = await hostViews(env, rows, now, true);
  const summaries = await latencySummaries(env, rows.map(row => ({ id: String(row.id), group_id: row.group_id as string | null })), true, undefined, now);
  return rows.map(row => {
    const has = (metric: string) => page.metrics.includes(metric);
    const result: PublicServer = {
      ...hosts.get(String(row.id)), ...publicLatencyFields(row, summaries.get(String(row.id)) ?? []),
      id:String(row.id),name:String(row.name),online:agentIsOnline(number(row.reported_at),now,agentStaleAfterSec(number(row.report_interval_secs))),reportedAt:number(row.reported_at),
      group:row.group_id && row.group_name ? {id:String(row.group_id),name:String(row.group_name)} : null,
      tags:links.filter(tag => tag.agent_id === row.id).map(({id,name,color}) => ({id,name,color})),
      ...(page.showOs ? {os:row.os == null ? null : String(row.os),arch:row.arch == null ? null : String(row.arch)} : {}),
      ...(has('cpu') ? {cpu:number(row.cpu_usage)} : {}),
      ...(has('memory') ? {memoryUsed:number(row.mem_used),memoryTotal:number(row.mem_total)} : {}),
      ...(has('disk') ? {diskUsed:number(row.disk_used),diskTotal:number(row.disk_total)} : {}),
      ...(has('load') ? {load:number(row.load_1)} : {}),
      ...(has('network') ? {upload:number(row.net_up_rate),download:number(row.net_down_rate)} : {}),
      ...(has('traffic') ? {sent:number(row.net_up_total),received:number(row.net_down_total)} : {}),
      ...(has('uptime') ? {uptime:number(row.uptime)} : {}),
    };
    const country = page.showCountry ? publicCountryCode(row.region) : null;
    if (country) result.region = country;
    return result;
  });
}

export const serverRoutes = new Hono<{ Bindings: Env }>();
serverRoutes.get('/api/public/servers', async c => c.json({ servers:await publicServers(c.env,c.req.raw),now:Math.floor(Date.now()/1000) },200,{'cache-control':'public, max-age=0, s-maxage=15'}));
serverRoutes.get('/api/public/agents', async c => c.json({ agents: await publicServers(c.env,c.req.raw), now: Math.floor(Date.now()/1000) }));
serverRoutes.get('/api/public/agents/:id/latency', async c => {
  const range = c.req.query('range') ?? '24h';
  if (!Object.hasOwn(LATENCY_RANGES, range)) return c.json({ error: 'invalid_latency_range' }, 400);
  const id = c.req.param('id'), now = Math.floor(Date.now()/1000);
  const agent = (await publicServers(c.env,c.req.raw)).find(row => row.id === id);
  if (!agent) return c.json({ error: 'not_found' }, 404);
  const targets = await latencySummaries(c.env, [{ id, group_id: agent.group?.id ?? null }], true, now - LATENCY_RANGES[range as keyof typeof LATENCY_RANGES], now);
  return c.json({ agent_id: id, range, targets: targets.get(id) ?? [], now,
    ...(agent.latency_probes_paused ? { latency_probes_paused: true } : {}),
  });
});
serverRoutes.get('/api/public/agents/:id', async c => {
  const agent = (await publicServers(c.env,c.req.raw)).find(row => row.id === c.req.param('id'));
  return agent ? c.json({ agent, now: Math.floor(Date.now()/1000) }) : c.json({ error: 'not_found' }, 404);
});
serverRoutes.get('/api/public/servers/:id', async c => {
  const server = (await publicServers(c.env,c.req.raw)).find(row => row.id === c.req.param('id'));
  if (!server) return c.json({error:'not_found'},404);
  const {page} = await requestPage(c.env,c.req.raw), now = Math.floor(Date.now()/1000);
  const resourceHistory = page.showHistory ? await queryAgentHistory(c.env, server.id, now - page.historyHours * 3600, now) : null;
  const rows = resourceHistory?.points ?? [];
  const history = rows.map(row => ({ ts:Number(row.bucket_ts),
    ...(page.metrics.includes('cpu') ? {cpu:number(row.cpu_avg)} : {}),
    ...(page.metrics.includes('memory') ? {memory:number(row.mem_pct_avg)} : {}),
    ...(page.metrics.includes('network') ? {upload:Number(row.network_duration_sec)>0&&row.net_up_bytes!=null?Number(row.net_up_bytes)/Number(row.network_duration_sec):null,download:Number(row.network_duration_sec)>0&&row.net_down_bytes!=null?Number(row.net_down_bytes)/Number(row.network_duration_sec):null} : {}),
  }));
  return c.json({server,history,now, ...(resourceHistory ? {history_status:resourceHistory.status,history_sampled:resourceHistory.sampled} : {})},200,{'cache-control':'public, max-age=0, s-maxage=15'});
});
