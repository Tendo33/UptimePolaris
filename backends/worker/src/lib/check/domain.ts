import { registeredDomain, registrationSnapshot } from '../../../../../shared/registration';
import { UP, WARN } from '../../types';
import { budgetedFetch, ExternalBudgetExceeded, type ExternalRequestBudget } from '../http/request-budget';
import { errMsg, hostOf, parseProbeTimestamp } from '../util';
import type { CheckResult } from './types';

/** RDAP discovery from IANA's bootstrap file, cached per isolate. / 从 IANA bootstrap 文件发现 RDAP，按 isolate 缓存。 */
const IANA_BOOTSTRAP = 'https://data.iana.org/rdap/dns.json';

/** Fallback for when the bootstrap fetch fails. / 获取引导文件失败时的回退表。 */
const FALLBACK_RDAP: Record<string, string> = {
  com: 'https://rdap.verisign.com/com/v1/',
  net: 'https://rdap.verisign.com/net/v1/',
  org: 'https://rdap.publicinterestregistry.org/rdap/',
  io: 'https://rdap.identitydigital.services/rdap/',
  dev: 'https://rdap.nic.google/',
  app: 'https://rdap.nic.google/',
};

interface BootstrapService {
  0: string[];
  1: string[];
}

let bootstrapCache: { at: number; map: Map<string, string> } | null = null;
const BOOTSTRAP_TTL_MS = 24 * 60 * 60 * 1000;

async function loadBootstrap(signal: AbortSignal, { budget, timeoutMs }: DomainCheckOptions): Promise<Map<string, string>> {
  const now = Date.now();
  if (bootstrapCache && now - bootstrapCache.at < BOOTSTRAP_TTL_MS) {
    return bootstrapCache.map;
  }

  budget?.ensureTime(timeoutMs);
  const res = await budgetedFetch(IANA_BOOTSTRAP, {
    signal,
    headers: { accept: 'application/json' },
  }, budget);
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`IANA bootstrap HTTP ${res.status}`);
  }

  const json = (await res.json()) as { services: BootstrapService[] };
  const map = new Map<string, string>();

  for (const svc of json.services ?? []) {
    const tlds = svc[0] ?? [];
    // Prefer an https endpoint; the first entry is not guaranteed to be one.
    // 优先选择 HTTPS 端点；第一个条目不一定是 HTTPS。
    const urls = svc[1] ?? [];
    const base = urls.find((u) => u.startsWith('https://'));
    if (!base) continue;
    for (const tld of tlds) map.set(tld.toLowerCase(), base.endsWith('/') ? base : `${base}/`);
  }

  bootstrapCache = { at: now, map };
  return map;
}

/** Resolve the RDAP base URL for a domain's TLD. / 解析域名顶级域对应的 RDAP 基地址。 */
async function rdapBaseFor(options: DomainCheckOptions, signal: AbortSignal): Promise<string> {
  const tld = options.domain.split('.').pop()?.toLowerCase() ?? '';

  try {
    const map = await loadBootstrap(signal, options);
    const found = map.get(tld);
    if (found) return found;
  } catch (error) {
    if (signal.aborted || error instanceof ExternalBudgetExceeded) throw error;
    if (options.budget?.remaining === 0) throw new ExternalBudgetExceeded();
    // Bootstrap unreachable; fall through to the static table.
    // 无法获取引导文件时回退到静态表。
  }

  const fallback = FALLBACK_RDAP[tld];
  if (fallback) return fallback;

  throw new Error(`no RDAP server known for .${tld}`);
}

export function registrableDomain(input: string): string {
  return registeredDomain(hostOf(input));
}

export interface RdapEvent {
  eventAction: string;
  eventDate: string;
}

export interface DomainCheckOptions {
  /** Only add-ons reduce the hostname; standalone RDAP queries the supplied name. / 仅附加检查提取注册域，独立 RDAP 按指定名称查询。 */
  domain: string;
  timeoutMs: number;
  /** Warn at or below this many days remaining. / 剩余天数不超过此阈值时预警。 */
  warnDays: number;
  budget?: ExternalRequestBudget;
}

/** Registration lookup over RDAP JSON; takes the registrable domain, not a Monitor. / 通过 RDAP JSON 查询注册信息；接收可注册域名。 */
export async function checkDomain(o: DomainCheckOptions): Promise<CheckResult> {
  const start = Date.now();
  const domain = o.domain;
  try {
    const signal = AbortSignal.timeout(o.timeoutMs);
    const base = await rdapBaseFor(o, signal);
    // Both requests share one timeout, but each must fit the remaining Queue window.
    // 两次请求共用一次超时，但发起每次请求前都要检查队列剩余时间。
    o.budget?.ensureTime(o.timeoutMs);
    const res = await budgetedFetch(base + 'domain/' + encodeURIComponent(domain), {
      signal,
      headers: { accept: 'application/rdap+json, application/json' },
    }, o.budget);

    if (res.status === 404) {
      await res.body?.cancel();
      return { status: WARN, latencyMs: Date.now() - start, statusCode: 404, message: `RDAP: ${domain} not found` };
    }
    if (!res.ok) {
      await res.body?.cancel();
      return { status: WARN, latencyMs: Date.now() - start, statusCode: res.status, message: `RDAP HTTP ${res.status}` };
    }

    const data = (await res.json()) as { events?: RdapEvent[]; ldhName?: string; status?: string[];
      entities?: { roles?: string[]; vcardArray?: [string, unknown[][]] }[] };
    if (data.ldhName && data.ldhName.toLowerCase().replace(/\.$/, '') !== domain.toLowerCase()) {
      return { status: WARN, latencyMs: Date.now() - start, statusCode: 200, message: 'RDAP domain mismatch' };
    }
    const registrar = data.entities?.find(e => e.roles?.includes('registrar'))?.vcardArray?.[1]?.find(row => row[0] === 'fn')?.[3];
    const states = Array.isArray(data.status) ? data.status.filter(x => typeof x === 'string').sort() : [];
    const detail = [typeof registrar === 'string' ? registrar : '', states.join(', ')].filter(Boolean).join(' · ').slice(0, 240);
    const expiry = (data.events ?? []).find((e) => e.eventAction === 'expiration');

    if (!expiry) {
      return { status: WARN, latencyMs: Date.now() - start, statusCode: res.status, message: 'no expiration event in RDAP' };
    }

    const days = (parseProbeTimestamp(expiry.eventDate, 'rdap') - Date.now()) / 86400000;
    if (!Number.isFinite(days)) {
      return { status: WARN, latencyMs: Date.now() - start, statusCode: res.status, message: 'RDAP data error: invalid expiration date' };
    }
    const latencyMs = Date.now() - start;
    const status = days <= o.warnDays || states.some(s => /^(client hold|server hold|inactive|redemption period|pending delete)$/i.test(s)) ? WARN : UP;

    return {
      status,
      latencyMs,
      statusCode: res.status,
      // Check-layer detail stays English; the UI localizes from `daysLeft`. / 检查层详情用英语；界面根据 `daysLeft` 本地化。
      message: `${data.ldhName ?? domain} · expires ${expiry.eventDate.slice(0, 10)} · ${Math.round(days)} days left${detail ? ' · ' + detail : ''}`,
      daysLeft: days,
      registration: registrationSnapshot(registrar, data.status),
    };
  } catch (e) {
    if (e instanceof ExternalBudgetExceeded) throw e;
    return { status: WARN, latencyMs: Date.now() - start, statusCode: 0, message: errMsg(e) };
  }
}
