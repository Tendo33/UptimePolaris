import type { Env } from '../../types';
import { getDB } from '../db/factory';
import { loadGroups } from '../group/groups';
import { loadMonitorTags } from '../group/tags';
import { overallAvailability } from '../monitor/daily-stats';
import { loadHeartbeats, loadLive, loadUptime } from '../monitor/store';
import { pageMonitors } from '../presentation/context';
import { publicGroupName } from './payload';
import { getProbeSourceState } from './probe-source';
import { publicMessage, publicTarget } from './redaction';

export async function buildPublicStatusPayload(env: Env, request: Request) {
  const monitors = await pageMonitors(env, request);
  const live = await loadLive(env);
  const history = await loadUptime(env, monitors.map((m) => m.id));
  const heartbeats = await loadHeartbeats(env, monitors.map((m) => m.id), live);

  /** Load labels for the full page rather than per monitor. / 一次加载整个页面的标签，而非逐监控加载。 */
  const groups = new Map((await loadGroups(env)).map((g) => [g.id, g]));
  const tags = await loadMonitorTags(env, monitors.map((m) => m.id));
  const db = getDB(env);
  const sourceRows = await db.query<Record<string, unknown>>(db.type === 'postgres'
    ? "SELECT m.id, m.name, m.active, m.options_json, ml.version, ml.probe_capabilities, ml.reported_at, ml.report_interval_secs FROM agents m LEFT JOIN machine_live ml ON ml.agent_id=m.id WHERE 1=1"
    : "SELECT m.id, m.name, m.active, m.options_json, ml.version, ml.probe_capabilities, ml.reported_at, ml.report_interval_secs FROM agents m LEFT JOIN machine_live ml ON ml.agent_id=m.id WHERE 1=1");
  const sourceById = new Map(sourceRows.map((row) => [String(row.id), row]));

  const now = Math.floor(Date.now() / 1000);
  return {
    now,
    monitors: monitors.map((m) => {
      const days = history.get(m.id) ?? [];

      const source = getProbeSourceState(m, live[m.id], sourceById, now);
      const sourceAvailable = source.source_available !== false;
      const unavailable = !sourceAvailable;

      /** Unknown or absent group references render as ungrouped; the UI supplies the localized label. / 未知或缺失的分组引用显示为未分组；界面提供本地化标签。 */
      const group = m.group_id ? groups.get(m.group_id) : undefined;

      return {
        id: m.id,
        num_id: m.num_id,
        name: m.name,
        type: m.type,
        target: publicTarget(m.target, m.type),
        st: unavailable ? null : live[m.id]?.st ?? 0,
        msg: unavailable ? 'source unavailable' : publicMessage(m.type, live[m.id]?.st, live[m.id]?.msg ?? ''),
        v: unavailable || m.type === 'push' ? null : live[m.id]?.v ?? 0,
        source: source.source,
        source_pending: source.source_pending,
        source_last_observed_at: source.source_last_observed_at,
        source_available: sourceAvailable,
        ...(!unavailable && days.length ? { uptime: Math.round(overallAvailability(days) * 10000) / 100 } : { uptime: null }),
        days: days.slice(-90),
        /** Raw ring observations with this project's status codes (0/1/2/4). / 环形缓冲区中的原始观测值，使用本项目状态码（0/1/2/4）。 */
        ring: (heartbeats.get(m.id) ?? []).map((point, index, points) => m.type === 'push' || unavailable && index === points.length - 1 ? { ...point, ms: null } : point),
        group_id: m.group_id,
        group: publicGroupName(group),
        // `group: null` marks ungrouped; the frontend localises the heading. / `group: null` 表示未分组；标题由前端本地化。
        is_ungrouped: !group,
        // The same tag shape as `/api/public/monitors`:
        // one tag representation across every read path, so a renderer has one
        // thing to understand.
        // 与 `/api/public/monitors` 使用相同标签结构；所有读取路径共用一种表示，方便渲染器处理。
        tags: tags.get(m.id) ?? [],
      };
    }),
  };
}
