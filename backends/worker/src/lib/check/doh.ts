import { decode, encode, DNSSEC_OK, RECURSION_DESIRED, type Answer, type Packet } from '@dnsquery/dns-packet';
import { isHttpsDnsResolver } from '../../../../../shared/dns-options';
import { readBoundedBody } from '../http/binary';
import type { ExternalRequestBudget } from '../http/request-budget';
import type { DnsOptions } from '../../types';

const MEDIA_TYPE = 'application/dns-message';
const text = new TextDecoder();
const nameKey = (value: string) => value.toLowerCase().replace(/\.$/, '');

function recordText(rr: Answer): string | undefined {
  switch (rr.type) {
    case 'CNAME':
    case 'NS':
      return nameKey(rr.data) === '' ? '.' : rr.data.replace(/\.?$/, '.');
    case 'A':
    case 'AAAA':
      return rr.data;
    case 'MX':
      return (rr.data.preference ?? 0) + ' ' + (nameKey(rr.data.exchange) === '' ? '.' : rr.data.exchange.replace(/\.?$/, '.'));
    case 'TXT':
      return (Array.isArray(rr.data) ? rr.data : [rr.data]).map(s => typeof s === 'string' ? s : text.decode(s)).join('');
    default:
      return undefined;
  }
}

/** RFC 8484 POST. Do not redirect the DNS query body to another endpoint. */
export async function queryDoh(host: string, kind: DnsOptions['recordType'], resolver: string, requireAD: boolean, signal: AbortSignal, budget?: ExternalRequestBudget) {
  if (!isHttpsDnsResolver(resolver) || !/^[a-z0-9.-]+$/i.test(host)) throw new Error('invalid DoH query');
  const query: Packet = {
    type: 'query', id: 0, flags: RECURSION_DESIRED,
    questions: [{ name: host, type: kind }],
    // The codec accepts the RFC 6891 OPT header fields, omitted from its public type.
    ...(requireAD ? { additionals: [{ type: 'OPT', name: '.', udpPayloadSize: 1232, flags: DNSSEC_OK, options: [] }] as unknown as Packet['additionals'] } : {}),
  };
  budget?.reserve();
  let response: Response;
  try {
    response = await fetch(resolver, {
      method: 'POST', headers: { accept: MEDIA_TYPE, 'content-type': MEDIA_TYPE }, body: new Uint8Array(encode(query)), signal, redirect: 'manual',
    });
  } catch (error) {
    if (signal.aborted) throw new Error('DoH timed out');
    throw error;
  }
  const statusCode = response.status;
  const fail = (error: string, rcode?: string) => ({ statusCode, rcode, records: [] as string[], error });
  if (statusCode !== 200) {
    await response.body?.cancel().catch(() => {});
    return fail('DoH HTTP ' + statusCode);
  }
  if (response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== MEDIA_TYPE) {
    await response.body?.cancel().catch(() => {});
    return fail('invalid DoH response content type');
  }
  let answer: Packet;
  try {
    const bytes = await readBoundedBody(response.body, 65535);
    answer = decode(bytes);
    if ((decode as typeof decode & { bytes: number }).bytes !== bytes.byteLength) return fail('invalid DoH response length');
  }
  catch { return fail(signal.aborted ? 'DoH timed out' : 'invalid DoH response'); }
  const q = answer.questions?.[0];
  if (answer.type !== 'response' || answer.id !== 0 || answer.opcode !== 'QUERY' || answer.flag_tc ||
      answer.questions?.length !== 1 || q?.class !== 'IN' || q?.type !== kind || nameKey(q.name) !== nameKey(host)) {
    return fail('DoH response question mismatch');
  }
  const rcode = String(answer.rcode);
  const opt = answer.additionals?.find(rr => rr.type === 'OPT') as { extendedRcode?: number } | undefined;
  if (rcode !== 'NOERROR' || opt?.extendedRcode) return fail('DNS response code ' + (opt?.extendedRcode ? 'extended ' + opt.extendedRcode : rcode), rcode);
  if (requireAD && !answer.flag_ad) return fail('resolver did not authenticate DNS response', rcode);
  const answers = (answer.answers ?? []).filter(rr => rr.class === 'IN');
  // Follow only aliases rooted at the requested owner. Unrelated answers cannot satisfy the monitor.
  const owners = new Set<string>();
  const aliases = new Map(answers.flatMap(rr => rr.type === 'CNAME' ? [[nameKey(rr.name), nameKey(rr.data)] as const] : []));
  let owner: string | undefined = nameKey(host);
  while (owner !== undefined && !owners.has(owner)) {
    owners.add(owner);
    owner = kind === 'CNAME' ? undefined : aliases.get(owner);
  }
  const records = [...new Set(answers.flatMap(rr => {
    if (rr.type !== kind || !owners.has(nameKey(rr.name))) return [];
    const value = recordText(rr);
    return value === undefined ? [] : [value];
  }))];
  if (!records.length) return fail('DNS response contained no ' + kind + ' records', rcode);
  return { statusCode, rcode, records, error: '' };
}
