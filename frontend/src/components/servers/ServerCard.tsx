import { Tooltip } from '@heroui/react';
import { CountryFlag } from '@/admin/components/CountryFlag';
import { OsBadge } from '@/admin/components/OsBadge';
import { formatBytes, formatRate } from '@/admin/format';
import { useLocale } from '@/i18n/IntlProvider';
import { DEFAULT_SERVER_CARD_FIELDS, type ServerCardFieldSettings } from '@/lib/page-layout';
import {
  hasPublicBilling,
  jitterTone,
  latencyTone,
  lossTone,
  type PublicServerWithTelemetry,
} from '@/types/agent-telemetry';
import type { Tone } from '@/types/tone';
import clsx from 'clsx';
import { ArrowDown, ArrowDownUp, ArrowUp, Clock3 } from 'lucide-react';
import { memo } from 'react';
import { Link } from 'react-router';
import { useTranslations } from 'use-intl';
import type { PublicServer } from '../../../../shared/public-servers';
import { countryCode, regionLabel } from './geo';
import { known, loadTone, percentText, resourcePercent } from './model';
import { IpStackBadges, MiniLatencyStrip, MiniLossStrip, SegmentedBar } from './SegmentedBar';
import { formatBillingExpiryLabel, formatBillingPriceLabel } from './ServerBillingQuotaCard';
import { CompareToggle, PinButton, Recency, StateDot, TagChips, uptimeText } from './ServerParts';
import type { LiveSample } from './useVisitorState';

export interface MachineItemProps {
  server: PublicServer; href: string; now: number; samples: LiveSample[] | undefined;
  pinned: boolean; selected: boolean; selectionFull: boolean;
  onPin: (id: string) => void; onSelect: (id: string) => void; onTag: (id: string) => void;
}

const PADDING = { compact: 'p-3.5 gap-2.5', normal: 'p-4 gap-3', comfortable: 'p-5 gap-3.5' } as const;

const LOSS_STATUS_POINTS = 6;

const METRIC_INK: Record<Tone, string> = {
  up: 'text-[var(--polaris-ink)]',
  warn: 'text-warning-700',
  down: 'text-danger-600',
  pending: 'text-orange-700 dark:text-orange-400',
  idle: 'text-[var(--polaris-ink-4)]',
};

/**
 * High-density public host probe card:
 * status + hostname + OS icon; compact region/V4/V6/tags strip;
 * 2x2 segmented-bar metrics (CPU/MEM/DISK/LOAD); 3-column network & billing summary;
 * monthly traffic quota row; outbound latency probe rows.
 */
export const ServerCard = memo(function ServerCard({ server, href, now, pinned, selected, selectionFull, onPin, onSelect, onTag, density, cardFields = DEFAULT_SERVER_CARD_FIELDS }: MachineItemProps & { density: keyof typeof PADDING; cardFields?: ServerCardFieldSettings }) {
  const t = useTranslations('presentation');
  const { locale } = useLocale();
  const ext = server as PublicServerWithTelemetry;
  const online = server.online === true;
  const country = countryCode(server.region);
  const regionText = regionLabel(server.region, locale);

  const cpuVal = resourcePercent(server, 'cpu');
  const memVal = resourcePercent(server, 'memory');
  const diskVal = resourcePercent(server, 'disk');
  const loadVal = known(server.load) ? server.load : null;
  const loadPct = loadVal !== null ? Math.min(100, (loadVal / 4) * 100) : null;
  const loadBarTone: Tone = !online || loadVal === null ? 'idle' : loadVal >= 3 ? 'down' : loadVal >= 1.5 ? 'warn' : 'up';

  const metrics: Array<{ key: string; label: string; value: string; percent: number | null; tone: Tone }> = [
    ...(server.cpu !== undefined ? [{ key: 'cpu', label: t('cpu'), value: percentText(cpuVal), percent: cpuVal, tone: online ? loadTone(cpuVal) : 'idle' as Tone }] : []),
    ...(server.memoryUsed !== undefined ? [{ key: 'memory', label: t('memory'), value: percentText(memVal), percent: memVal, tone: online ? loadTone(memVal) : 'idle' as Tone }] : []),
    ...(server.diskUsed !== undefined ? [{ key: 'disk', label: t('disk'), value: percentText(diskVal), percent: diskVal, tone: online ? loadTone(diskVal) : 'idle' as Tone }] : []),
    ...(server.load !== undefined ? [{ key: 'load', label: t('load'), value: loadVal !== null ? loadVal.toFixed(2) : '—', percent: loadPct, tone: loadBarTone }] : []),
  ];

  const showBilling = cardFields.showBilling && hasPublicBilling(ext);
  const hasRates = server.upload !== undefined || server.download !== undefined;
  const txTotal = ext.traffic_tx_bytes ?? server.sent;
  const rxTotal = ext.traffic_rx_bytes ?? server.received;
  const hasTotals = txTotal !== undefined || rxTotal !== undefined;
  const showSummaryBar = hasRates || hasTotals || showBilling;

  const usedBytes = ext.traffic_used_bytes ?? (
    txTotal !== undefined || rxTotal !== undefined ? (txTotal ?? 0) + (rxTotal ?? 0) : null
  );
  const quotaBytes = ext.traffic_quota_bytes ?? null;
  const hasTrafficRow = cardFields.showTrafficQuota && (usedBytes !== null || quotaBytes !== null);
  const quotaPct =
    ext.traffic_used_percent != null
      ? ext.traffic_used_percent
      : quotaBytes && quotaBytes > 0 && usedBytes !== null
        ? Math.min(100, (usedBytes / quotaBytes) * 100)
        : null;
  const alertPct = ext.traffic_alert_percent ?? 85;
  const quotaTone: Tone =
    quotaPct == null
      ? 'up'
      : quotaPct >= 95
        ? 'down'
        : quotaPct >= alertPct
          ? 'warn'
          : 'up';

  const billingExpiry = showBilling ? formatBillingExpiryLabel(ext, t) : null;
  const billingPrice = showBilling ? formatBillingPriceLabel(ext, locale, t) : null;
  const summaries = cardFields.showOutboundLatency ? (ext.latency_summaries ?? []) : [];

  return (
    <article
      data-server-id={server.id}
      aria-label={server.name}
      className={clsx(
        'server-card polaris-card polaris-card-press group relative flex min-w-0 flex-col',
        PADDING[density],
        selected && 'is-selected',
        server.online === false && 'is-offline',
      )}
    >
      {/* Top title bar: status dot + hostname + right OS icon */}
      <header className="server-card-header flex min-w-0 items-center gap-2">
        <StateDot server={server} />
        <h3 className="min-w-0 flex-1 truncate text-[14px] leading-5 font-semibold tracking-[-0.01em] text-[var(--polaris-ink)]">
          <Link to={href} className="server-link truncate">
            {server.name}
          </Link>
        </h3>
        {server.os !== undefined ? <OsBadge os={server.os ?? null} size="sm" /> : null}
      </header>

      {/* Second row: region/group pill + V4/V6 badges + tags + pin/compare (locked single line for uniform card height) */}
      <div className="server-card-tags-row relative z-10 -mt-1 flex h-7 flex-nowrap items-center gap-1">
        <div className="flex min-w-0 flex-1 flex-nowrap items-center gap-1 overflow-hidden">
          {regionText || server.group?.name ? (
            <span className="inline-flex h-[18px] max-w-[6.5rem] shrink-0 items-center gap-1 rounded-full bg-[var(--polaris-active)] px-1.5 text-[10.5px] font-medium text-[var(--polaris-ink-2)]">
              {country ? <CountryFlag code={country} size={11} /> : null}
              <span className="truncate">{regionText ?? server.group?.name}</span>
            </span>
          ) : null}
          {cardFields.showIpStack ? <IpStackBadges hasIpv4={ext.has_ipv4} hasIpv6={ext.has_ipv6} /> : null}
          {cardFields.showTags ? <TagChips server={server} onTag={onTag} limit={2} singleLine /> : null}
        </div>
        <span className="server-card-actions ml-auto flex shrink-0 items-center">
          <PinButton pinned={pinned} name={server.name} onToggle={() => onPin(server.id)} className={pinned ? '' : 'server-reveal'} />
          <CompareToggle selected={selected} disabled={selectionFull} name={server.name} onToggle={() => onSelect(server.id)} className={selected ? '' : 'server-reveal'} />
        </span>
      </div>

      {/* 2x2 segmented-bar core metrics */}
      {metrics.length > 0 ? (
        <div className={clsx('grid grid-cols-2 gap-x-3 gap-y-2.5', !online && 'opacity-70')}>
          {metrics.map((m) => (
            <div key={m.key} className="min-w-0">
              <div className="mb-1 flex items-baseline justify-between gap-1 text-[11px] leading-none">
                <span className="truncate text-[var(--polaris-ink-3)]">{m.label}</span>
                <span className={clsx('polaris-num shrink-0 font-mono text-[11.5px] font-semibold', METRIC_INK[m.tone])}>
                  {m.value}
                </span>
              </div>
              <SegmentedBar percent={m.percent} tone={m.tone} segments={16} height="h-1.5" label={`${m.label} ${m.value}`} />
            </div>
          ))}
        </div>
      ) : null}

      {/* 3-column (or 2-column) network & billing summary bar */}
      {showSummaryBar ? (
        <div
          className={clsx(
            'polaris-well grid gap-2 rounded-lg border border-[var(--polaris-line-soft)] px-2.5 py-2 text-[11px]',
            showBilling ? 'grid-cols-3' : 'grid-cols-2',
          )}
        >
          {/* Col 1: Live up/down rates */}
          <div className="min-w-0">
            <div className="flex items-center gap-1 text-[10.5px] text-[var(--polaris-ink-4)]">
              <span className={clsx('h-1.5 w-1.5 shrink-0 rounded-full', online ? 'bg-success' : 'bg-default-300')} aria-hidden="true" />
              <span className="truncate">{t('networkRate')}</span>
            </div>
            <div className="polaris-num mt-0.5 flex flex-col gap-0.5 font-mono text-[11px] text-[var(--polaris-ink-2)]">
              <span className="inline-flex items-center gap-0.5 truncate">
                <ArrowUp size={10} className="shrink-0 text-[var(--polaris-ink-4)]" aria-hidden="true" />
                {formatRate(server.upload)}
              </span>
              <span className="inline-flex items-center gap-0.5 truncate">
                <ArrowDown size={10} className="shrink-0 text-[var(--polaris-ink-4)]" aria-hidden="true" />
                {formatRate(server.download)}
              </span>
            </div>
          </div>

          {/* Col 2: Cycle/cumulative up/down traffic */}
          <div className="min-w-0 border-l border-[var(--polaris-line-soft)] pl-2">
            <div className="truncate text-[10.5px] text-[var(--polaris-ink-4)]">{t('networkTotal')}</div>
            <div className="polaris-num mt-0.5 flex flex-col gap-0.5 font-mono text-[11px] text-[var(--polaris-ink-2)]">
              <span className="inline-flex items-center gap-0.5 truncate">
                <ArrowUp size={10} className="shrink-0 text-[var(--polaris-ink-4)]" aria-hidden="true" />
                {formatBytes(txTotal)}
              </span>
              <span className="inline-flex items-center gap-0.5 truncate">
                <ArrowDown size={10} className="shrink-0 text-[var(--polaris-ink-4)]" aria-hidden="true" />
                {formatBytes(rxTotal)}
              </span>
            </div>
          </div>

          {/* Col 3: Billing & expiry (only when billing_public && has billing data) */}
          {showBilling && billingExpiry && billingPrice ? (
            <div className="min-w-0 border-l border-[var(--polaris-line-soft)] pl-2">
              <div
                className={clsx(
                  'truncate text-[10.5px] font-medium',
                  billingExpiry.tone === 'down'
                    ? 'text-danger-600'
                    : billingExpiry.tone === 'warn'
                      ? 'text-warning-700'
                      : 'text-[var(--polaris-ink-4)]',
                )}
              >
                {billingExpiry.text}
              </div>
              <div className="polaris-num mt-1 truncate font-mono text-[11.5px] font-semibold text-[var(--polaris-ink)]">
                {billingPrice}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Monthly traffic quota row */}
      {hasTrafficRow ? (
        <div className="flex flex-col gap-1">
          <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--polaris-ink-3)]">
            <span className="inline-flex min-w-0 items-center gap-1 truncate">
              <ArrowDownUp size={11} className="shrink-0 text-[var(--polaris-ink-4)]" aria-hidden="true" />
              <span className="truncate">{t('monthlyTraffic')}</span>
            </span>
            {cardFields.showUptime && server.uptime !== undefined ? (
              <span className="polaris-num inline-flex shrink-0 items-center gap-1 text-[11px] text-[var(--polaris-ink-4)]">
                <Clock3 size={10.5} aria-hidden="true" />
                {t('onlineDuration', { duration: uptimeText(server) })}
              </span>
            ) : null}
          </div>
          <div className="flex items-center gap-2">
            <SegmentedBar
              percent={quotaBytes ? quotaPct : usedBytes && usedBytes > 0 ? 15 : 0}
              tone={quotaBytes ? quotaTone : 'up'}
              segments={18}
              height="h-1.5"
              className="min-w-0 flex-1"
              label={t('monthlyTraffic')}
            />
            <span
              className={clsx(
                'polaris-num shrink-0 font-mono text-[10.5px]',
                quotaTone === 'down'
                  ? 'font-semibold text-danger-600'
                  : quotaTone === 'warn'
                    ? 'font-semibold text-warning-700'
                    : 'text-[var(--polaris-ink-3)]',
              )}
            >
              {formatBytes(usedBytes ?? 0)} / {quotaBytes ? formatBytes(quotaBytes) : '∞'}
            </span>
          </div>
        </div>
      ) : null}

      {/* Outbound latency summaries */}
      {summaries.length > 0 ? (
        <div className="flex flex-col gap-1.5 border-t border-[var(--polaris-line-soft)] pt-2.5">
          {ext.latency_probes_paused ? (
            <p className="text-tiny text-[var(--polaris-ink-2)]">{t('latencyProbesPaused')}</p>
          ) : null}
          {summaries.map((item) => {
            const toneCtx = { expected_ms: item.expected_ms, baseline_ms: item.baseline_ms };
            const msTone = latencyTone(item.latest_ms, toneCtx);
            const jTone = jitterTone(item.jitter_ms, toneCtx);
            const points = item.points ?? [];
            const loss = points.length ? `${item.loss_percent.toFixed(1)}%` : '—';
            const lTone = lossTone(item.loss_percent);
            const lossWindow = points.length
              ? `${t('latencyLossWindow', { count: points.length })}: ${loss}`
              : t('latencyNoProbes');
            const statusWindow = points.length
              ? t('latencyStatusWindow', { count: Math.min(points.length, LOSS_STATUS_POINTS) })
              : null;
            return (
              <div key={item.target_id} className="flex items-center gap-1.5 text-[11px]">
                <span className="min-w-0 flex-1 truncate text-[var(--polaris-ink-2)]" title={item.name}>
                  {item.name}
                </span>
                <span
                  className={clsx(
                    'polaris-num shrink-0 font-mono text-[11px] font-semibold',
                    msTone === 'down'
                      ? 'text-danger-600'
                      : msTone === 'warn'
                        ? 'text-warning-700'
                        : msTone === 'up'
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : 'text-[var(--polaris-ink-4)]',
                  )}
                >
                  {item.latest_ms != null ? `${Math.round(item.latest_ms)} ms` : '—'}
                </span>
                {item.jitter_ms != null ? (
                  <span
                    title={`${t('latencyJitter')}: ${Math.round(item.jitter_ms)} ms`}
                    className={clsx(
                      'polaris-num shrink-0 font-mono text-[10px]',
                      jTone === 'down'
                        ? 'font-semibold text-danger-600'
                        : jTone === 'warn'
                          ? 'font-semibold text-warning-700'
                          : 'text-[var(--polaris-ink-4)]',
                    )}
                  >
                    {`J ${Math.round(item.jitter_ms)}ms`}
                  </span>
                ) : null}
                <MiniLatencyStrip
                  points={item.points ?? []}
                  maxPoints={8}
                  expectedMs={item.expected_ms}
                  baselineMs={item.baseline_ms}
                />
                <Tooltip
                  content={<div>{lossWindow}{statusWindow ? <div className="hidden 2xl:block">{statusWindow}</div> : null}</div>}
                  delay={300}
                  closeDelay={0}
                >
                  <span tabIndex={0} className="inline-flex shrink-0 items-center gap-1.5 rounded-sm focus-visible:outline focus-visible:outline-1">
                    <span className="sr-only">{lossWindow}{statusWindow ? <span className="hidden 2xl:inline">{`; ${statusWindow}`}</span> : null}</span>
                    <span
                      aria-hidden="true"
                      className={clsx(
                        'polaris-num w-9 shrink-0 text-right font-mono text-[10.5px]',
                        lTone === 'down'
                          ? 'font-semibold text-danger-600'
                          : lTone === 'warn'
                            ? 'text-warning-700'
                            : 'text-[var(--polaris-ink-4)]',
                      )}
                    >
                      {loss}
                    </span>
                    <MiniLossStrip points={points} maxPoints={LOSS_STATUS_POINTS} className="hidden 2xl:flex" />
                  </span>
                </Tooltip>
              </div>
            );
          })}
        </div>
      ) : null}

      {/* Compact footer recency when no traffic row showed uptime */}
      <footer className="mt-auto flex items-center justify-between gap-2 border-t border-[var(--polaris-line-soft)] pt-2 text-[11px] text-[var(--polaris-ink-4)]">
        {cardFields.showUptime && !hasTrafficRow && server.uptime !== undefined ? (
          <span className="polaris-num inline-flex items-center gap-1">
            <Clock3 size={11} aria-hidden="true" />
            {t('onlineDuration', { duration: uptimeText(server) })}
          </span>
        ) : (
          <span className="truncate">{server.arch ?? ''}</span>
        )}
        <Recency server={server} now={now} className="ml-auto text-[11px]" />
      </footer>
    </article>
  );
});
