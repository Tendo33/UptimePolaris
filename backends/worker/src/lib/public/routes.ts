import { queryAgentHistory } from '../agent/history';
import { hostViews } from '../agent/host-monitor';
import { latencySummaries, publicLatencyFields } from '../agent/latency';
import { queryMonitorHistory } from '../analytics-engine';
import { isActiveProbeType } from '../../../../../shared/probe-capabilities';
/**
 * Public status surface: anonymous, edge-cached, always redacted.
 *
 * Redaction is not optional here (admin routes return the same fields
 * unredacted), and the cache key must include `pageId` or one theme's HTML is
 * served under another theme's asset paths. `live_state` is read, never
 * written: a public page load must not race another visitor on the shared row.
 * 公开接口必须脱敏并按 pageId 缓存；只读 live_state。
 */
export const publicRoutes = new Hono<{ Bindings: Env }>();

import { Hono } from 'hono';
import type { Env, Monitor } from '../../types';
import { agentIsOnline, agentStaleAfterSec } from '../agent/liveness';
import { BRAND_ICON_PATH, brandIconSvg } from '../brand';
import { basePath } from '../http/base-path';
import { getDB } from '../db/factory';
import { agentSQL } from '../db/sql/agent';
import { monitorSQL } from '../db/sql/monitors';
import { overallAvailability } from '../monitor/daily-stats';
import { monitorIconResponse } from '../monitor/icon';
import { loadHeartbeats, loadLive, loadUptime } from '../monitor/store';
import { iconEtag, readSiteIcon } from '../settings/site-icon';
import type { MaintenanceWindow } from '../settings/store';
import { readAll, readSiteMetadata } from '../settings/store';
import { pageTheme } from '../theme/registry';
import { pageMonitorById, pageMonitorByNumId, pageMonitors, requestPage } from '../presentation/context';
import { publicServers } from '../presentation/servers';
import { buildMaintenanceNotices, maintenanceState, publicMaintenance } from './maintenance';
import { buildPublicConfig, buildPublicMonitorPayload } from './payload';
import { staleProbeReading } from './probe-source';
import { publicAgentLive, publicMessage, publicTarget } from './redaction';
import { pushRoutes } from './push';
import { monitorProbeDetail, multiProbeOptions } from '../monitor/consensus';
import { PUBLIC_CACHE_CONTROL } from './cache';
import { buildPublicStatusPayload } from './status';
import { readPublicStatusSnapshot } from './r2-snapshot';

publicRoutes.get('/api/public/status', async (c) => c.json(
  await buildPublicStatusPayload(c.env, c.req.raw),
));

publicRoutes.get('/api/public/status.json', async (c) => {
  if (c.env.THEMES) {
    const snapshot = await readPublicStatusSnapshot(c.env, { ifNoneMatch: c.req.header('if-none-match') });
    if (snapshot) return snapshot;
  }
  return c.json(await buildPublicStatusPayload(c.env, c.req.raw), 200, {
    'cache-control': PUBLIC_CACHE_CONTROL,
    'cache-tag': 'public-status',
    'x-status-snapshot': 'LIVE',
  });
});

/** Response-time series for one monitor, used by the detail chart. / 单个监控的响应时间序列，供详情图表使用。 */
publicRoutes.get('/api/public/status/detail', async (c) => {
  const id = c.req.query('id');
  if (!id) return c.json({ error: 'id required' }, 400);
  const visible = await pageMonitorById(c.env, c.req.raw, id);
  if (!visible) return c.json({ error: 'not_found' }, 404);
  const history = await loadUptime(c.env, [id]);
  return c.json({ id, days: history.get(id) ?? [], ...await monitorProbeDetail(c.env, visible, Math.floor(Date.now()/1000), true) });
});

publicRoutes.route('/api/public/push', pushRoutes);

/** Public Agent details omit credentials; history is bounded to at most 1440 minutes. / 公共 Agent 详情不含凭据；历史最多保留 1440 分钟。 */
publicRoutes.get('/api/public/agent/detail/:numId', async (c) => {
  const numId = Number.parseInt(c.req.param('numId'), 10);
  if (!Number.isFinite(numId)) return c.json({ error: 'not_found' }, 404);

  const minutesRaw = Number.parseInt(c.req.query('minutes') ?? '60', 10);
  const minutes = Number.isFinite(minutesRaw)
    ? Math.max(1, Math.min(1440, minutesRaw))
    : 60;

  const db = getDB(c.env);
  const monitor = await db.queryOne<{
    id: string;
    name: string;
    type: string;
    target: string;
    group_id: string | null;
    active: number;
    agent_id: string | null;
  }>(monitorSQL[db.type].agentByNumId, [numId]);
  if (!monitor) return c.json({ error: 'not_found' }, 404);

  const live = await db.queryOne<Record<string, unknown>>(
    agentSQL.live[db.type].getLive,
    [monitor.agent_id],
  );
  if (live?.reported_at == null) return c.json({ error: 'not_found' }, 404);
  const showHardware = (await readAll(c.env)).values['site.showPublicAgentHardware'] === true;

  const now = Math.floor(Date.now() / 1000);
  const staleAfterSec = agentStaleAfterSec(live?.report_interval_secs as number | string | null);
  const agent = await db.queryOne<Record<string, unknown>>(`SELECT * FROM agents WHERE id=${db.type === 'postgres' ? '$1' : '?'}`, [monitor.agent_id]);
  const host = agent ? (await hostViews(c.env, [agent], now, true)).get(String(agent.id)) : {};
  const summaries = await latencySummaries(c.env, [{ id: monitor.agent_id!, group_id: agent?.group_id as string | null }], true, undefined, now);
  const latency = publicLatencyFields(agent, summaries.get(monitor.agent_id!) ?? []);
  const online = live && Number(live.agent_active) === 0 ? false : agentIsOnline(
    live?.reported_at as number | string | null,
    now,
    staleAfterSec,
  );
  const sinceTs = now - minutes * 60;
  const resourceHistory = await queryAgentHistory(c.env, monitor.agent_id!, sinceTs, now);

  /** Use monitor_uptime for the same daily availability shown in the admin overview. / 使用 monitor_uptime，确保每日可用率与管理总览一致。 */
  const uptimeByMonitor = await loadUptime(c.env, [monitor.id]);
  const availability = uptimeByMonitor.get(monitor.id) ?? [];

  /** Recent per-check history shared with the monitor detail rail. / 与监控详情状态条共用的近期逐次检查历史。 */
  const ringRows = await loadHeartbeats(c.env, [monitor.id]);

  return c.json({
    now,
    monitor: {
      id: monitor.id,
      num_id: numId,
      name: monitor.name,
      type: 'agent' as const,
      active: monitor.active,
    },
    live: live
      ? showHardware
        ? { ...publicAgentLive(live), ...host, ...latency }
        : { ...Object.fromEntries(Object.entries(publicAgentLive(live)).filter(([key]) => key !== 'interfaces_json' && key !== 'mounts_json')), ...host, ...latency }
      : null,
    online,
    staleAfterSec,
    buckets: resourceHistory.points,
    history_status: resourceHistory.status,
    history_sampled: resourceHistory.sampled,
    availability,
    ring: ringRows.get(monitor.id) ?? [],
  });
});

/** Public UI payloads follow the shapes defined in lib/ui-api.ts; cache policy is applied by middleware. / 公共界面数据遵循 lib/ui-api.ts 定义的结构；缓存策略由中间件应用。 */
const UI_CACHE = PUBLIC_CACHE_CONTROL;

publicRoutes.get('/api/public/maintenance', async (c) => c.json(
  await publicMaintenance(c.env), 200, { 'cache-control': 'no-store' },
));

publicRoutes.get('/api/public/config', async (c) => {
  const fresh = c.req.query('fresh');
  if (fresh !== undefined && fresh !== '1') return c.json({ error: 'invalid_request' }, 400);
  const pageId = c.req.query('pageId') ?? 'default';
  /** Resolve settings and maintenance notices here; keep buildPublicConfig independent of the database. / 在此解析设置和维护通知，使 buildPublicConfig 不依赖数据库。 */
  const settings = await readAll(c.env);
  const maintenanceOptions = {
    enabled: settings.values['maintenance.enabled'] === true,
    title: settings.values['maintenance.title'] as string,
    description: settings.values['maintenance.description'] as string,
    announcement: { title: settings.values['maintenance.announcementTitle'] as string, description: settings.values['maintenance.announcementDescription'] as string },
  };
  const maintenanceList = buildMaintenanceNotices(
    (settings.values['maintenance.scheduleEnabled'] ? settings.values['alerts.maintenanceWindows'] : []) as MaintenanceWindow[],
    // Epoch seconds, the unit the converter and the rest of the Worker use.
    // Unix 秒数，与转换器和 Worker 其他部分使用的单位一致。
    Math.floor(Date.now() / 1000),
    maintenanceOptions.announcement,
  );
  const context = await requestPage(c.env, c.req.raw);
  const page = context.page;
  const site = await readSiteMetadata(c.env);
  const icon = page.logo || site.icon;
  const body = buildPublicConfig(pageId, {
    title: page.title || site.title,
    description: page.description || site.description,
    icon: icon === BRAND_ICON_PATH || icon.startsWith(BRAND_ICON_PATH + '?') ? basePath(c.env) + icon : icon,
  }, maintenanceList);
  const selected = context.enabled && context.configured ? await pageTheme(c.env, context.kind, page) : null;
  const visibleIds = new Set((context.kind === 'agent'
    ? await publicServers(c.env, c.req.raw)
    : await pageMonitors(c.env, c.req.raw)).map(item => item.id));
  const themeSettings = selected ? Object.fromEntries(selected.definition.options.map(option => {
    const value = page.themeOptions[option.key] ?? option.default ?? null;
    return [option.key, (option.type === 'agent' || option.type === 'monitor') && !visibleIds.has(String(value)) ? null : value];
  })) : null;
  return c.json({ ...body, maintenance: maintenanceState(settings.values['maintenance.scheduleEnabled'] ? settings.values['alerts.maintenanceWindows'] as MaintenanceWindow[] : [], new Date(), maintenanceOptions), config: { ...body.config, theme: page.colorMode, footerText: page.footer, showCertificateExpiry: page.showExpiry },
    presentation: { aiEnabled: context.config.aiEnabled, aiOnMonitorPage: context.config.aiOnMonitorPage, kind: context.kind, enabled: context.enabled, configured: context.configured,
      layout: page.layout, density: page.density, columns: page.columns, width: page.width, radius: page.radius,
      accent: page.accent, colorMode: page.colorMode, showHistory: page.showHistory, showLatency: page.showLatency,
      showAvailability: page.showAvailability, showExpiry: page.showExpiry, showCountry: page.showCountry, locale: page.locale, pageLayout: page.pageLayout },
    theme: selected ? { short: selected.theme.short, name: selected.definition.name, version: selected.version.version } : null,
    theme_settings: themeSettings,
    theme_content_html: context.enabled && context.configured && (page.theme === null || selected) ? page.contentHtml ?? '' : null,
    theme_head_code: context.enabled && context.configured && page.theme === null ? page.headCode ?? '' : null,
  }, 200, { 'cache-control': fresh === '1' || context.preview ? 'private, no-store' : UI_CACHE });
});

publicRoutes.get('/api/public/monitors', async (c) => {
  const payload = await buildPublicMonitorPayload(c.env, c.req.raw);
  return c.json(payload, 200, { 'cache-control': UI_CACHE });
});

/** Serve the uploaded icon with an ETag, or generate the default mark using the requested size and container. / 使用 ETag 返回上传图标，或按请求的尺寸和容器生成默认图标。 */
publicRoutes.get('/api/public/icon', async (c) => {
  const uploaded = await readSiteIcon(c.env);
  if (uploaded) {
    const etag = iconEtag(uploaded);
    const ifNoneMatch = c.req.header('if-none-match');
    if (ifNoneMatch && ifNoneMatch === etag) {
      return c.body(null, 304, { etag, 'cache-control': 'public, max-age=60, must-revalidate' });
    }
    return c.body(uploaded.bytes, 200, {
      'content-type': uploaded.contentType,
      // Browser-only short TTL with revalidation; no edge hold after icon replacement. / 仅浏览器短缓存并重新验证；替换图标后不保留边缘缓存。
      'cache-control': 'public, max-age=60, must-revalidate',
      etag,
      'x-content-type-options': 'nosniff',
      // Serve uploads with a deny-all CSP as a second line behind type sniffing. / 上传内容使用拒绝所有能力的 CSP，作为类型嗅探之外的第二层。
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    });
  }

  const container = c.req.query('container') === '1';
  // Inline use wants the crop; a favicon or launcher icon wants the padding.
  // `container` implies padding, so it overrides.
  // 内联使用需要裁剪，favicon 或启动器图标需要留白；`container` 蕴含留白，因此优先。
  const tight = c.req.query('tight') === '1' && !container;
  const sizeParam = Number(c.req.query('size'));
  const size = Number.isInteger(sizeParam) && sizeParam >= 8 && sizeParam <= 1024 ? sizeParam : undefined;

  const svg = brandIconSvg({ container, size, tight });

  return c.body(svg, 200, {
    'content-type': 'image/svg+xml; charset=utf-8',
    /** Versioned URLs let browsers pick up revised generated artwork. / 带版本的 URL 使浏览器获取更新后的生成图像。 */
    'cache-control': 'public, max-age=3600, s-maxage=604800, stale-while-revalidate=86400',
  });
});

/** Proxy monitor favicons only when site.syncMonitorIcons is enabled. / 仅在启用 site.syncMonitorIcons 时代理监控网站图标。 */
publicRoutes.get('/api/public/monitor-icon', async (c) => {
  const id = c.req.query('id');
  const monitor = await pageMonitorByNumId(c.env, c.req.raw, Number(id), { type: 'http' });
  if (!monitor) return c.json({ error: 'not_found' }, 404);
  return monitorIconResponse(c.env, monitor.target);
});

publicRoutes.get('/api/public/health', (c) => c.json({ ok: true, ts: Date.now() }));

/** Monitor detail keyed by public num_id: live reading, recent checks and up to 90 daily rollups. / 按公共 num_id 查询监控详情：实时观测、近期检查和最多 90 天的汇总。 */
publicRoutes.get('/api/public/monitors/:numId', async (c) => {
  const numId = Number.parseInt(c.req.param('numId'), 10);
  if (!Number.isFinite(numId)) return c.json({ error: 'not found' }, 404);

  const row = await pageMonitorByNumId(c.env, c.req.raw, numId);
  if (!row) return c.json({ error: 'not found' }, 404);

  const live = await loadLive(c.env);
  const history = await loadUptime(c.env, [row.id]);
  const days = history.get(row.id) ?? [];
  const ring = await loadHeartbeats(c.env, [row.id], live);
  const now = Math.floor(Date.now() / 1000);
  const detailHistory = await queryMonitorHistory(c.env, row.id, live[row.id]?.recent_checks?.[0] ?? now - 86400, now);
  const probeDetail = await monitorProbeDetail(c.env, row, now, true);
  const sourceAvailable = multiProbeOptions(row) ? probeDetail.probe_nodes.some(node => node.available) && !staleProbeReading(row, live[row.id], now) : isActiveProbeType(row.type)
    ? !staleProbeReading(row, live[row.id], now)
    : live[row.id]?.source_available !== false;

  return c.json({
    id: numId,
    uuid: row.id,
    name: row.name,
    type: row.type,
    target: publicTarget(row.target, row.type),
    group_id: row.group_id,
    active: row.active,
    st: sourceAvailable ? live[row.id]?.st ?? 0 : multiProbeOptions(row) ? 4 : null,
    msg: sourceAvailable ? publicMessage(row.type, live[row.id]?.st, live[row.id]?.msg ?? '') : 'source unavailable',
    v: sourceAvailable ? live[row.id]?.v ?? (multiProbeOptions(row) ? null : 0) : null,
    source_available: sourceAvailable,
    uptime: !sourceAvailable || !days.length ? null : Math.round(overallAvailability(days) * 10000) / 100,
    days: days.slice(-90),
    ring: ring.get(row.id) ?? [],
    history: detailHistory.points,
    history_status: detailHistory.status,
    history_sampled: detailHistory.sampled,
    ...probeDetail,
  });
});
