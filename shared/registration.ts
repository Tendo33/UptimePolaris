import { isMonitorHostname } from './monitor-hostname';

// Common multi-label registry suffixes used only for the domain add-on,
// whose target comes from another check rather than from an explicit name.
const suffixes = new Set(`
ac.uk co.uk gov.uk ltd.uk me.uk net.uk nhs.uk org.uk plc.uk police.uk sch.uk
ac.cn com.cn edu.cn gov.cn net.cn org.cn mil.cn
ah.cn bj.cn cq.cn fj.cn gd.cn gs.cn gz.cn gx.cn ha.cn hb.cn he.cn hi.cn hl.cn
hn.cn jl.cn js.cn jx.cn ln.cn nm.cn nx.cn qh.cn sc.cn sd.cn sh.cn sn.cn
sx.cn tj.cn xj.cn xz.cn yn.cn zj.cn hk.cn mo.cn tw.cn
asn.au com.au edu.au gov.au id.au net.au org.au
ac.jp ad.jp co.jp ed.jp go.jp gr.jp lg.jp ne.jp or.jp
ac.nz co.nz geek.nz gen.nz govt.nz health.nz iwi.nz kiwi.nz maori.nz net.nz org.nz school.nz
com.br net.br org.br gov.br edu.br
com.hk edu.hk gov.hk idv.hk net.hk org.hk
com.tw edu.tw gov.tw idv.tw net.tw org.tw
com.sg edu.sg gov.sg net.sg org.sg per.sg
ac.in co.in edu.in firm.in gen.in gov.in ind.in mil.in net.in nic.in org.in res.in
ac.kr co.kr go.kr ne.kr or.kr re.kr pe.kr
ac.za co.za edu.za gov.za net.za org.za
ac.id biz.id co.id desa.id go.id mil.id my.id net.id or.id sch.id web.id
com.mx edu.mx gob.mx net.mx org.mx
com.tr edu.tr gov.tr net.tr org.tr
com.ar edu.ar gob.ar gov.ar net.ar org.ar
com.my edu.my gov.my net.my org.my
com.ph edu.ph gov.ph net.ph org.ph
com.pl net.pl org.pl com.ua net.ua org.ua
*.ck !www.ck *.sch.uk
*.kawasaki.jp !city.kawasaki.jp *.kitakyushu.jp !city.kitakyushu.jp
*.kobe.jp !city.kobe.jp *.nagoya.jp !city.nagoya.jp
*.sapporo.jp !city.sapporo.jp *.sendai.jp !city.sendai.jp
*.yokohama.jp !city.yokohama.jp
`.trim().split(/\s+/));

export function registrationName(raw: string): string | null {
  const name = raw.trim().toLowerCase().replace(/\.$/, '');
  if (!isMonitorHostname(name) || !/\.[a-z][a-z0-9-]*$/.test(name)) return null;
  return name;
}

export interface RegistrationSnapshot {
  registrar: string;
  statuses: string[];
}

const encoder = new TextEncoder();
function label(value: unknown, limit: number): string | undefined {
  if (typeof value !== 'string' || encoder.encode(value).length > limit || /[\x00-\x1f\x7f-\x9f]/.test(value)) return;
  return value.trim().replace(/\s+/gu, ' ').toLowerCase() || undefined;
}

/** Compare only complete registrar and status observations, never display text or dates. */
export function registrationSnapshot(name: unknown, states: unknown): RegistrationSnapshot | undefined {
  const registrar = label(name, 128);
  if (!registrar || !Array.isArray(states) || !states.length || states.length > 32) return;
  const statuses = new Set<string>();
  for (const value of states) {
    const state = label(value, 64);
    if (!state) return;
    statuses.add(state);
  }
  return { registrar, statuses: [...statuses].sort() };
}

export function registrationChange(before: RegistrationSnapshot | undefined, after: RegistrationSnapshot | undefined): string {
  if (!before || !after) return '';
  const changes: string[] = [];
  if (before.registrar !== after.registrar) changes.push('registrar: ' + before.registrar + ' → ' + after.registrar);
  const removed = before.statuses.filter(s => !after.statuses.includes(s));
  const added = after.statuses.filter(s => !before.statuses.includes(s));
  if (removed.length) changes.push('removed: ' + removed.join(', '));
  if (added.length) changes.push('added: ' + added.join(', '));
  return changes.length ? ('RDAP changed · ' + changes.join(' · ')).slice(0, 512) : '';
}

export function agreedRegistration(samples: { registration?: RegistrationSnapshot }[], count: number): RegistrationSnapshot | undefined {
  const first = samples[0]?.registration;
  if (!first || samples.length !== count || samples.some(s => !s.registration || registrationChange(first, s.registration))) return;
  return first;
}

export function registeredDomain(host: string): string {
  const labels = host.toLowerCase().replace(/\.$/, '').split('.');
  let length = 1;
  for (let i = 0; i < labels.length; i++) {
    const tail = labels.slice(i).join('.');
    if (suffixes.has('!' + tail)) return tail;
    if (suffixes.has(tail)) length = Math.max(length, labels.length - i);
    if (i && suffixes.has('*.' + tail)) length = Math.max(length, labels.length - i + 1);
  }
  return labels.length > length ? labels.slice(-length - 1).join('.') : '';
}
