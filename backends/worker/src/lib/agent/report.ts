import { dualStack } from '../../../../../shared/host-monitor';
import { hostSQL, trafficWrite } from './host-monitor';
import type { Agent, Env } from '../../types';
import { getDB, withDBScope } from '../db/factory';
import { agentSummaryWrites, writeAgentHistory } from './history';
import type { DBAdapter } from '../db/adapter';
import { agentLiveSQL } from '../db/sql/agent';
import { invalidateVisibilityRevisionCache, visibilityRevisionWrite } from '../public/cache';
import { asBasicReportParams, asReportParams, parseDirectLatencySamples, type AgentRpcFrame } from './protocol';
import { invalidateAgentTokenCache } from './registry';
import { submitDirectLatencyResults } from './direct-latency';
import type { LatencyResults } from '../../../../../shared/agent-latency';
import { parseDirectMonitorProbeSamples } from '../../../../../shared/agent-monitor-probes';
import { submitDirectMonitorProbeResults } from './direct-monitor-probes';

export function isSupportedFrame(frame: unknown): frame is AgentRpcFrame {
  if (!frame || typeof frame !== 'object') return false;
  const value = frame as AgentRpcFrame;
  if (value.method === 'basicReport') return asBasicReportParams(value.params) !== null;
  if (value.method === 'report') return asReportParams(value.params) !== null;
  if (value.method === 'latency_results') return parseDirectLatencySamples(value.params, Math.floor(Date.now() / 1000)) !== null;
  if (value.method === 'probe_results') return parseDirectMonitorProbeSamples(value.params) !== null;
  return value.method === 'event';
}

export async function dispatchRpc(
  env: Env,
  monitor: Agent,
  msg: AgentRpcFrame,
): Promise<{ ack: boolean; ignored: boolean; deferred?: boolean } & Partial<LatencyResults>> {
  if (msg?.method === 'latency_results') return { ack: true, ignored: false, ...await submitDirectLatencyResults(env, monitor, msg.params) };
  if (msg?.method === 'probe_results') return { ack: true, ignored: false, ...await submitDirectMonitorProbeResults(env, monitor, msg.params) };
  if (!isSupportedFrame(msg)) return { ack: false, ignored: false };
  switch (msg.method) {
    case 'basicReport': {
      const p = asBasicReportParams(msg.params);
      if (!p) {
        console.warn(JSON.stringify({ event: 'agent_bad_basicReport', monitor: monitor.id }));
        return { ack: false, ignored: false };
      }
      return { ack: true, ignored: !(await handleBasicReport(env, monitor.id, p)) };
    }
    case 'report': {
      const p = asReportParams(msg.params);
      if (!p) {
        console.warn(JSON.stringify({ event: 'agent_bad_report', monitor: monitor.id }));
        return { ack: false, ignored: false };
      }
      const now = Math.floor(Date.now() / 1000);
      if (p.observed_at > now + 300) return { ack: true, ignored: false, deferred: true };
      if (p.observed_at < now - 86_400) return { ack: true, ignored: true };
      return { ack: true, ignored: !(await handleReport(env, monitor.id, p)) };
    }
    case 'event':
      // Agent-side lifecycle event (shutdown, restart, sampler error). Not
      // folded into machine_live - it is informational, and the agent's
      // absence will show up via reported_at going stale on the next cron
      // tick regardless. Logging alone is the right amount of attention.
      // Agent 生命周期事件（关闭、重启、采样器错误）仅供参考，不合并到 machine_live。
      // Agent 离线后 reported_at 会在下次定时检查中自然过期，因此记录日志即可。
      console.log(
        JSON.stringify({ event: 'agent_event', monitor: monitor.id, params: msg.params }),
      );
      return { ack: true, ignored: false };
    default:
      // Reject methods unsupported by this handler.
      // 拒绝此处理器不支持的方法。
      console.warn(
        JSON.stringify({ event: 'agent_unknown_method', monitor: monitor.id, method: msg.method }),
      );
      return { ack: false, ignored: false };
  }
}

async function withAgentWrite<T>(
  env: Env,
  agentId: string,
  write: (db: DBAdapter) => Promise<T>,
): Promise<T | null> {
  return withDBScope(env, async scopedEnv => {
    const db = getDB(scopedEnv);
    if (db.type === 'd1') return write(db);
    return db.transaction(async tx => {
      const agent = await tx.queryOne<{ active: number }>('SELECT active FROM agents WHERE id=$1 FOR UPDATE', [agentId]);
      return agent?.active === 1 ? write(tx) : null;
    });
  });
}

async function writeBatch(db: DBAdapter, statements: { sql: string; params: unknown[] }[]): Promise<number[]> {
  if (db.type === 'd1') return db.commit(statements);
  const counts: number[] = [];
  for (const { sql, params } of statements) counts.push((await db.execute(sql, params)).rowsAffected);
  return counts;
}

async function handleBasicReport(
  env: Env,
  monitorId: string,
  p: import('./protocol').BasicReportParams,
): Promise<boolean> {
  return withDBScope(env, async scopedEnv => {
    const applied = await withAgentWrite(scopedEnv, monitorId, db => persistBasicReport(db, monitorId, p));
    if (applied) invalidateAgentTokenCache(scopedEnv, { id: monitorId });
    return applied === true;
  });
}

async function persistBasicReport(
  db: DBAdapter,
  monitorId: string,
  p: import('./protocol').BasicReportParams,
): Promise<boolean> {
  const now = Math.floor(Date.now() / 1000);
  const flags = dualStack(p as unknown as Record<string, unknown>);
  const [applied] = await writeBatch(db, [{ sql: agentLiveSQL[db.type].upsertStatic, params: [
    monitorId,
    p.os ?? null,
    p.arch ?? null,
    p.kernel ?? null,
    p.cpu_model ?? null,
    p.cpu_cores,
    p.publicIp ?? null,
    p.publicIpv6 ?? null,
    p.isp ?? null,
    p.region ?? null,
    p.virtualization ?? null,
    p.transport,
    p.version,
    p.report_interval_secs,
    JSON.stringify(p.capabilities),
    now,
    ...(db.type === 'd1' ? [monitorId] : []),
  ] }, { sql: hostSQL(db, 'UPDATE agents SET has_ipv4=?,has_ipv6=? WHERE id=? AND active=1'), params: [Number(flags.has_ipv4), Number(flags.has_ipv6), monitorId] }]);
  return applied > 0;
}

async function handleReport(
  env: Env,
  agentId: string,
  p: import('./protocol').ReportParams,
): Promise<boolean> {
  return withDBScope(env, async scopedEnv => {
    const result = await withAgentWrite(scopedEnv, agentId, db => persistReport(db, agentId, p));
    if (result?.visibilityChanged) invalidateVisibilityRevisionCache(scopedEnv);
    if (!result || (!result.advanced && result.inserted.length === 0)) return false;
    writeAgentHistory(scopedEnv, agentId, p, result.advanced, result.inserted);
    return true;
  });
}

async function persistReport(
  db: DBAdapter,
  agentId: string,
  p: import('./protocol').ReportParams,
) {
  const now = Math.floor(Date.now() / 1000);
  const previous = await db.queryOne<{ active: number; reported_at: number | null }>(
    hostSQL(db, 'SELECT a.active,ml.reported_at FROM agents a LEFT JOIN machine_live ml ON ml.agent_id=a.id WHERE a.id=?'), [agentId]);
  if (!previous?.active) return null;
  const observedAt = p.observed_at;
  const history = agentSummaryWrites(db.type, agentId, p, now);
  if (previous.reported_at !== null && observedAt <= previous.reported_at) {
    const counts = await writeBatch(db, history);
    return { advanced: false, inserted: history.filter((_, i) => counts[i] > 0).map(write => write.row), visibilityChanged: false };
  }
  const interfacesJson = p.interfaces == null ? null : JSON.stringify(p.interfaces);
  const mountsJson = p.mounts == null ? null : JSON.stringify(p.mounts);
  const write = { sql: agentLiveSQL[db.type].upsertDynamic, params: [
    agentId,
    p.cpu.usage,
    p.ram.used,
    p.ram.total,
    p.swap.used,
    p.swap.total,
    p.load.load1,
    p.load.load5,
    p.load.load15,
    p.disk.used,
    p.disk.total,
    p.network.up,
    p.network.down,
    p.network.totalUp,
    p.network.totalDown,
    p.connections.tcp,
    p.connections.udp,
    p.process,
    p.uptime,
    p.message ?? '',
    interfacesJson,
    mountsJson,
    observedAt,
    now, // updated_at / 更新时间
    p.gpus?.length ? JSON.stringify(p.gpus) : null,
    p.sensors?.length ? JSON.stringify(p.sensors) : null,
    p.containers?.length ? JSON.stringify(p.containers) : null,
    ...(db.type === 'd1' ? [agentId] : []),
    Number(p.gpus != null),
    Number(p.sensors != null),
    Number(p.containers != null),
  ] };
  const traffic = await trafficWrite(db, agentId, observedAt, p.network.totalUp, p.network.totalDown);
  const revision = previous.reported_at === null ? [visibilityRevisionWrite(now, db.type === 'postgres')] : [];
  const counts = await writeBatch(db, [...traffic, write, ...history, ...revision]);
  return {
    advanced: counts[traffic.length] > 0,
    inserted: history.filter((_, i) => counts[traffic.length + 1 + i] > 0).map(write => write.row),
    visibilityChanged: revision.length > 0,
  };
}
