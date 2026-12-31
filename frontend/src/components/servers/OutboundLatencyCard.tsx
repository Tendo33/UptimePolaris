import { requestJson } from '@/api/client';
import { publicApiUrl } from '@/api/public-url';
import { useApiErrorMessage } from '@/api/useApiErrorMessage';
import { MULTI_NODE_COLORS, type MultiNodeSeriesItem } from '@/components/charts/MultiNodeLatencyChart';
import { Segmented } from '@/components/ui/Segmented';
import { useLocale } from '@/i18n/IntlProvider';
import {
  jitterTone,
  latencyTone,
  lossTone,
  parsePublicAgentLatencyResponse,
  type LatencyRange,
  type PublicAgentLatencyResponse,
} from '@/types/agent-telemetry';
import clsx from 'clsx';
import { Activity } from 'lucide-react';
import { useTheme } from 'next-themes';
import { Suspense, lazy, useMemo, useState } from 'react';
import useSWR from 'swr';
import { useTranslations } from 'use-intl';

const MultiNodeLatencyChart = lazy(() =>
  import('@/components/charts/MultiNodeLatencyChart').then((m) => ({ default: m.MultiNodeLatencyChart })),
);

const LATENCY_RANGES: readonly LatencyRange[] = ['1h', '6h', '24h', '7d'];

export function OutboundLatencyCard({
  agentId,
  className,
}: {
  agentId: string | null | undefined;
  className?: string;
}) {
  const t = useTranslations('presentation');
  const subT = useTranslations('subscriptions');
  const apiErrorMessage = useApiErrorMessage();
  const { locale } = useLocale();
  const { resolvedTheme } = useTheme();
  const dark = resolvedTheme === 'dark';
  const [range, setRange] = useState<LatencyRange>('24h');
  const [hiddenIds, setHiddenIds] = useState<Set<string>>(() => new Set());

  const { data, error, isLoading, mutate } = useSWR<PublicAgentLatencyResponse>(
    agentId ? publicApiUrl(`/api/public/agents/${encodeURIComponent(agentId)}/latency?range=${range}`) : null,
    async (url: string) => {
      const raw = await requestJson<unknown>(url);
      return parsePublicAgentLatencyResponse(raw);
    },
    { revalidateOnFocus: false, refreshInterval: 60_000, shouldRetryOnError: false },
  );

  const targets = data?.targets ?? [];

  const toggleTarget = (id: string) => {
    setHiddenIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else if (next.size < Math.max(0, targets.length - 1)) next.add(id);
      return next;
    });
  };

  const series = useMemo<MultiNodeSeriesItem[]>(
    () =>
      targets.map((item, idx) => {
        const swatch = MULTI_NODE_COLORS[idx % MULTI_NODE_COLORS.length];
        return {
          id: item.target_id,
          label: item.name,
          colorLight: swatch.light,
          colorDark: swatch.dark,
          hidden: hiddenIds.has(item.target_id),
          history: (item.points ?? [])
            .map((p) => ({
              timestamp: Math.floor(Date.parse(p.checked_at) / 1000),
              status: (p.success ? 1 : 0) as 0 | 1 | 2,
              latency_ms: p.latency_ms ?? 0,
            }))
            .filter((p) => Number.isFinite(p.timestamp)),
        };
      }),
    [targets, hiddenIds],
  );

  const hasPoints = useMemo(
    () => series.some((s) => s.history.some((p) => p.status !== 0 && Number.isFinite(p.latency_ms))),
    [series],
  );

  if (!agentId || (!isLoading && !error && targets.length === 0)) return null;

  const formatX = (sec: number) =>
    range === '7d'
      ? new Date(sec * 1000).toLocaleDateString(locale, { month: 'short', day: 'numeric' })
      : new Date(sec * 1000).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });

  return (
    <section className={clsx('polaris-card p-5', className)} aria-label={t('outboundLatency')}>
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <h2 className="flex items-center gap-2 text-[14px] font-semibold tracking-[-0.01em] text-[var(--polaris-ink)]">
          <Activity size={15} className="text-[var(--polaris-ink-4)]" aria-hidden="true" />
          {t('outboundLatency')}
        </h2>
        <div className="ml-auto">
          <Segmented<LatencyRange>
            value={range}
            onChange={setRange}
            label={t('outboundLatencyRange')}
            options={LATENCY_RANGES.map((r) => ({ value: r, label: r }))}
          />
        </div>
      </div>

      {data?.latency_probes_paused ? (
        <p role="status" className="mb-3 text-tiny text-[var(--polaris-ink-2)]">{t('latencyProbesPaused')}</p>
      ) : null}

      {error ? (
        <div role="alert" className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-danger/25 bg-danger/5 px-3.5 py-2.5 text-[12.5px] text-danger">
          <span>{apiErrorMessage(error)}</span>
          <button
            type="button"
            onClick={() => void mutate()}
            className="font-medium underline underline-offset-4 hover:opacity-80"
          >
            {subT('retry')}
          </button>
        </div>
      ) : null}

      {isLoading && targets.length === 0 ? (
        <div className="polaris-well h-[220px] animate-pulse rounded-xl" aria-hidden="true" />
      ) : targets.length > 0 ? (
        <>
          {/* Summary cards & legend toggles / 汇总卡片与图例筛选 */}
          <div className="mb-4 grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
            {targets.map((target, idx) => {
              const swatch = MULTI_NODE_COLORS[idx % MULTI_NODE_COLORS.length];
              const color = dark ? swatch.dark : swatch.light;
              const hidden = hiddenIds.has(target.target_id);
              const toneCtx = { expected_ms: target.expected_ms, baseline_ms: target.baseline_ms };
              const msTone = latencyTone(target.avg_ms, toneCtx);
              const jTone = jitterTone(target.jitter_ms, toneCtx);
              const hasSamples = target.points.length > 0;
              const lTone = lossTone(target.loss_percent);
              return (
                <button
                  key={target.target_id}
                  type="button"
                  aria-pressed={!hidden}
                  onClick={() => toggleTarget(target.target_id)}
                  className={clsx(
                    'polaris-well flex flex-col gap-2 rounded-xl border px-3.5 py-3 text-left transition-all',
                    hidden
                      ? 'border-[var(--polaris-line-soft)] opacity-50'
                      : 'border-[var(--polaris-line)] hover:border-[var(--polaris-line-strong)]',
                  )}
                >
                  <div className="flex items-center gap-2">
                    <span
                      aria-hidden="true"
                      className="h-2.5 w-2.5 shrink-0 rounded-full"
                      style={{ backgroundColor: color, opacity: hidden ? 0.35 : 1 }}
                    />
                    <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-[var(--polaris-ink)]">
                      {target.name}
                    </span>
                    <span className="rounded bg-[var(--polaris-active)] px-1.5 py-px font-mono text-[10px] uppercase text-[var(--polaris-ink-3)]">
                      {target.protocol}
                    </span>
                  </div>
                  <div className="grid grid-cols-4 gap-2 text-[11.5px]">
                    <div>
                      <span className="block text-[10.5px] text-[var(--polaris-ink-4)]">{t('latencyAvg')}</span>
                      <span
                        className={clsx(
                          'polaris-num font-semibold',
                          msTone === 'down' ? 'text-danger-600' : msTone === 'warn' ? 'text-warning-700' : 'text-[var(--polaris-ink)]',
                        )}
                      >
                        {target.avg_ms != null ? `${Math.round(target.avg_ms)} ms` : '—'}
                      </span>
                    </div>
                    <div>
                      <span className="block text-[10.5px] text-[var(--polaris-ink-4)]">P95</span>
                      <span className="polaris-num font-semibold text-[var(--polaris-ink)]">
                        {target.p95_ms != null ? `${Math.round(target.p95_ms)} ms` : '—'}
                      </span>
                    </div>
                    <div>
                      <span className="block text-[10.5px] text-[var(--polaris-ink-4)]">{t('latencyLoss')}</span>
                      <span
                        className={clsx(
                          'polaris-num font-semibold',
                          !hasSamples ? 'text-[var(--polaris-ink-4)]' : lTone === 'down' ? 'text-danger-600' : lTone === 'warn' ? 'text-warning-700' : 'text-emerald-600 dark:text-emerald-400',
                        )}
                      >
                        {hasSamples ? `${target.loss_percent.toFixed(1)}%` : '—'}
                      </span>
                    </div>
                    <div>
                      <span className="block text-[10.5px] text-[var(--polaris-ink-4)]">{t('latencyJitter')}</span>
                      <span
                        className={clsx(
                          'polaris-num font-semibold',
                          jTone === 'down'
                            ? 'text-danger-600'
                            : jTone === 'warn'
                              ? 'text-warning-700'
                              : jTone === 'up'
                                ? 'text-[var(--polaris-ink)]'
                                : 'text-[var(--polaris-ink-4)]',
                        )}
                      >
                        {target.jitter_ms != null ? `${Math.round(target.jitter_ms)} ms` : '—'}
                      </span>
                    </div>
                  </div>
                </button>
              );
            })}
          </div>

          {hasPoints ? (
            <Suspense fallback={<div className="polaris-well h-[220px] animate-pulse rounded-xl" aria-hidden="true" />}>
              <MultiNodeLatencyChart
                series={series}
                label={t('outboundLatency')}
                formatX={formatX}
                formatTip={(sec) => new Date(sec * 1000).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' })}
                height={230}
              />
            </Suspense>
          ) : (
            <div className="polaris-well flex h-[160px] items-center justify-center rounded-xl text-[12.5px] text-[var(--polaris-ink-3)]">
              {t('outboundLatencyEmpty')}
            </div>
          )}
        </>
      ) : null}
    </section>
  );
}
