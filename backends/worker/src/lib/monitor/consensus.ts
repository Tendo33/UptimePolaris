import type { ProbeResultDetails } from '../../../../../shared/probe-results';
import { checkNodeId, probeConsensus, probeSampleMaxAge, type CheckNode, type MonitorProbeDetail, type MultiProbeOptions, type ProbeNodeDetail, type ProbeSample, type ProbeUnavailableReason } from '../../../../../shared/monitor-consensus';
import { requiredProbeCapabilities } from '../../../../../shared/probe-capabilities';
import { parseOptions, type Env, type LiveEntry, type Monitor, type ProbeSource } from '../../types';
import { agentIsOnline, agentStaleAfterSec } from '../agent/liveness';
import { sourceVersion } from '../agent/probes';
import { runAddons, runCheck } from '../check/run';
import { getDB } from '../db/factory';
import { databaseIdentity } from '../db/setup-control';
import { ExternalBudgetExceeded, ExternalRequestBudget, isWorkerCapacityError } from '../http/request-budget';
import { publicCountryCode } from '../presentation/servers';
import { commitMonitorWrites } from './writes';

const SAMPLE_PRUNE_THROTTLE_SEC = 3600;
let d1SamplePruneThrottle = new WeakMap<D1Database, Map<string, number>>();
const postgresSamplePruneThrottle = new Map<string, Map<string, number>>();

export function resetSamplePruneThrottle(env?: Env): void {
  if (!env) {
    d1SamplePruneThrottle = new WeakMap<D1Database, Map<string, number>>();
    postgresSamplePruneThrottle.clear();
    return;
  }
  const target = databaseIdentity(env);
  if (typeof target === 'string') postgresSamplePruneThrottle.delete(target);
  else d1SamplePruneThrottle.delete(target);
}

export function multiProbeOptions(monitor: Pick<Monitor, 'options_json'>): MultiProbeOptions | null {
  const options = parseOptions<MultiProbeOptions>(monitor.options_json);
  return options.check_sources ? options : null;
}

async function nodeState(env: Env, monitor: Monitor, node: CheckNode, now: number) {
  if (node.type !== 'agent') return { name: 'Worker', country: null, reason: null };
  const db = getDB(env);
  const row = await db.queryOne<Record<string, unknown>>(`SELECT a.name,a.active,a.options_json,ml.region,ml.probe_capabilities,ml.reported_at,ml.report_interval_secs
    FROM agents a LEFT JOIN machine_live ml ON ml.agent_id=a.id WHERE a.id=${db.type === 'postgres' ? '$1' : '?'}`, [node.agent_id]);
  let reason: ProbeUnavailableReason | null = null;
  if (!row) reason = 'agent_missing';
  else if (!Number(row.active)) reason = 'agent_disabled';
  else if (parseOptions<{ probe_enabled?: boolean }>(String(row.options_json)).probe_enabled === false) reason = 'probe_disabled';
  else {
    let capabilities: unknown = [];
    try { capabilities = JSON.parse(String(row.probe_capabilities ?? '[]')); } catch {}
    if (!Array.isArray(capabilities) || !requiredProbeCapabilities(monitor.type, { ssl: !!monitor.check_ssl, domain: !!monitor.check_domain, dns: !!monitor.check_dns }).every(c => (capabilities as unknown[]).includes(c))) reason = 'capability_missing';
    else if (agentIsOnline(row.reported_at as number | null, now, agentStaleAfterSec(row.report_interval_secs as number | null)) !== true) reason = 'agent_offline';
  }
  return { name: String(row?.name ?? 'Agent'), country: publicCountryCode(row?.region), reason };
}

async function nodeSamples(env: Env, monitor: Monitor, node: CheckNode, now: number): Promise<(ProbeSample & ProbeResultDetails)[]> {
  const db = getDB(env);
  const version = await sourceVersion(monitor, node as ProbeSource);
  const args = [monitor.id, checkNodeId(node), version, now - 86400];
  const refs = db.type === 'postgres' ? ['$1', '$2', '$3', '$4'] : ['?', '?', '?', '?'];
  const sql = node.type === 'agent'
    ? `SELECT scheduled_at,observed_at,status,latency_ms,addons_json FROM agent_probe_jobs WHERE monitor_id=${refs[0]} AND agent_id=${refs[1]} AND source_version=${refs[2]} AND observed_at>=${refs[3]} AND state='completed' ORDER BY observed_at DESC LIMIT 120`
    : `SELECT scheduled_at,observed_at,status,latency_ms FROM monitor_probe_samples WHERE monitor_id=${refs[0]} AND node_id=${refs[1]} AND source_version=${refs[2]} AND scheduled_at>=${refs[3]} ORDER BY scheduled_at DESC LIMIT 120`;
  const rows = await db.query<ProbeSample & { addons_json?: string }>(sql, args);
  return rows.map(row => {
    const { primary, ...addons } = parseOptions<import('../agent/probe-addons').ProbeAddonResults & { primary?: ProbeResultDetails }>(row.addons_json);
    return { ...primary, scheduled_at: Number(row.scheduled_at), observed_at: Number(row.observed_at),
      status: Number(row.status) !== 0 && Object.values(addons).some(addon => addon && addon.st !== 1) ? 2 : Number(row.status) as 0 | 1 | 2,
      latency_ms: Number(row.latency_ms) };
  }).reverse();
}

export async function monitorProbeDetail(env: Env, monitor: Monitor, now: number, publicView: boolean): Promise<MonitorProbeDetail> {
  const options = multiProbeOptions(monitor);
  const nodes: ProbeNodeDetail[] = [];
  for (const node of options?.check_sources ?? []) {
    const state = await nodeState(env, monitor, node, now);
    const samples = await nodeSamples(env, monitor, node, now);
    const latest = samples.at(-1);
    const reason: ProbeUnavailableReason | null = !monitor.active ? 'monitor_paused' : state.reason ?? (!latest ? 'no_sample' : now - latest.observed_at > probeSampleMaxAge(monitor.interval_sec, monitor.timeout_ms) ? 'sample_expired' : null);
    nodes.push({ ...(!publicView && latest ? { steps: latest.steps, daysLeft: latest.daysLeft, records: latest.records } : {}), node_id: checkNodeId(node), name: publicView && node.type === 'agent' ? `Agent ${node.agent_id.slice(0, 8)}` : state.name,
      region: state.country, country: state.country, status: reason ? 4 : latest!.status, available: reason === null, reason,
      latency_ms: reason ? null : latest!.latency_ms, observed_at: latest?.observed_at ?? null,
      history: samples.map(sample => ({ timestamp: sample.observed_at, status: sample.status, latency_ms: sample.latency_ms })) });
  }
  return { check_consensus: options?.check_consensus ?? null, probe_nodes: nodes };
}

export function probeDetailLive(entry: LiveEntry | undefined, nodes: ProbeNodeDetail[]): LiveEntry | null {
  if (!nodes.length || nodes.some(node => node.available)) return entry ?? null;
  return { ...entry, st: 4, ts: entry?.ts ?? 0, v: null, code: 0, fails: 0, successes: 0,
    source_available: false, msg: `probe nodes unavailable: ${nodes.map(node => `${node.node_id}:${node.reason}`).join(', ')}` };
}

export async function runConsensusRound(env: Env, monitor: Monitor, previous: LiveEntry | undefined, now: number, budget: ExternalRequestBudget) {
  const options = multiProbeOptions(monitor)!;
  const slot = Math.floor(now / monitor.interval_sec) * monitor.interval_sec;
  const db = getDB(env);
  if (options.check_sources!.some(node => node.type === 'worker')) {
    const samples = await nodeSamples(env, monitor, { type: 'worker' }, now);
    if (!samples.some(sample => sample.scheduled_at === slot)) {
      const result = await Promise.all([runCheck(monitor, budget), runAddons(monitor, budget)]).catch(error => {
        if (error instanceof ExternalBudgetExceeded) return null;
        throw error;
      });
      if (result && !isWorkerCapacityError(result[0].message)) {
        const [primary, addons] = result;
        const status = primary.status !== 0 && Object.values(addons).some(a => a && a.st !== 1) ? 2 : primary.status;
        const args = [monitor.id, 'worker', slot, await sourceVersion(monitor, { type: 'worker' }), now, status, primary.latencyMs];
        const refs = args.map((_, i) => db.type === 'postgres' ? `$${i + 1}` : '?').join(',');
        const target = databaseIdentity(env);
        let prunedAt = typeof target === 'string' ? postgresSamplePruneThrottle.get(target) : d1SamplePruneThrottle.get(target);
        if (!prunedAt) {
          prunedAt = new Map<string, number>();
          if (typeof target === 'string') postgresSamplePruneThrottle.set(target, prunedAt);
          else d1SamplePruneThrottle.set(target, prunedAt);
        }
        const lastPrunedAt = prunedAt.get(monitor.id);
        const shouldPrune = lastPrunedAt === undefined || now - lastPrunedAt >= SAMPLE_PRUNE_THROTTLE_SEC || now < lastPrunedAt;
        if (shouldPrune) prunedAt.set(monitor.id, now);
        const writes = [
          { sql: `INSERT INTO monitor_probe_samples(monitor_id,node_id,scheduled_at,source_version,observed_at,status,latency_ms) VALUES (${refs}) ON CONFLICT(monitor_id,node_id,scheduled_at) DO UPDATE SET source_version=excluded.source_version,observed_at=excluded.observed_at,status=excluded.status,latency_ms=excluded.latency_ms`, params: args },
          ...(shouldPrune ? [{ sql: `DELETE FROM monitor_probe_samples WHERE monitor_id=${db.type === 'postgres' ? '$1' : '?'} AND scheduled_at<${db.type === 'postgres' ? '$2' : '?'}`, params: [monitor.id, now - 86400] }] : []),
        ];
        await commitMonitorWrites(db, monitor, now, writes, { [monitor.id]: previous! });
      }
    }
  }
  const round = slot - monitor.interval_sec;
  const version = await sourceVersion(monitor, { type: 'worker' });
  const samples: ProbeSample[] = [];
  const reasons: string[] = [];
  for (const node of options.check_sources!) {
    const state = await nodeState(env, monitor, node, now);
    const history = await nodeSamples(env, monitor, node, now);
    const sample = history.find(sample => sample.scheduled_at === round);
    const reason = state.reason ?? (!sample ? history.some(sample => sample.scheduled_at < round) ? 'sample_expired' : 'no_sample' : now - sample.observed_at > probeSampleMaxAge(monitor.interval_sec, monitor.timeout_ms) ? 'sample_expired' : null);
    if (reason) reasons.push(`${checkNodeId(node)}:${reason}`);
    else samples.push(sample!);
  }
  const consensus = probeConsensus(options.check_consensus!, samples);
  const fresh = previous?.consensus_round !== round || previous?.consensus_version !== version;
  return { ...consensus, round, version, fresh,
    primary: { status: consensus.status, latencyMs: consensus.latency_ms ?? 0, statusCode: 0,
      message: consensus.status === 4 ? `probe nodes unavailable: ${reasons.join(', ')}` : `${options.check_consensus}: ${consensus.down_nodes}/${consensus.valid_nodes} nodes down` } };
}
