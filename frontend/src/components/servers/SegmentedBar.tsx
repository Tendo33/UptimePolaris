import type { AgentLatencyPoint } from '@/types/agent-telemetry';
import { latencyTone } from '@/types/agent-telemetry';
import type { Tone } from '@/types/tone';
import clsx from 'clsx';

const SEGMENT_ACTIVE: Record<Tone, string> = {
  up: 'bg-[var(--polaris-ok)]',
  warn: 'bg-[var(--polaris-warn)]',
  down: 'bg-[var(--polaris-down)]',
  pending: 'bg-[var(--polaris-pend)]',
  idle: 'bg-[var(--polaris-idle)]',
};

/** 16–20 segment fine-grained bar matching Polaris tokens. / 16–20 格精细分段进度条，适配 Polaris 主题令牌。 */
export function SegmentedBar({
  percent,
  tone,
  segments = 18,
  height = 'h-2',
  label,
  className,
}: {
  percent: number | null;
  tone: Tone;
  segments?: number;
  height?: string;
  label?: string;
  className?: string;
}) {
  const clamped = percent != null && Number.isFinite(percent) ? Math.max(0, Math.min(100, percent)) : 0;
  const filled = percent != null && Number.isFinite(percent) && clamped > 0
    ? Math.max(1, Math.round((clamped / 100) * segments))
    : 0;

  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuenow={percent != null && Number.isFinite(percent) ? Math.round(clamped) : undefined}
      aria-valuemin={0}
      aria-valuemax={100}
      className={clsx('flex items-stretch gap-[2px]', height, className)}
    >
      {Array.from({ length: segments }, (_, i) => (
        <span
          key={i}
          className={clsx(
            'min-w-[2px] flex-1 rounded-[1.5px] transition-colors',
            i < filled ? SEGMENT_ACTIVE[tone] : 'bg-[var(--polaris-active)]',
          )}
        />
      ))}
    </div>
  );
}

/** Mini latency strip for outbound probe target rows on ServerCard. / 卡片出向延迟目标的迷你延迟格条。 */
export function MiniLatencyStrip({
  points,
  maxPoints = 12,
  expectedMs,
  baselineMs,
  className,
}: {
  points: AgentLatencyPoint[];
  maxPoints?: number;
  expectedMs?: number | null;
  baselineMs?: number | null;
  className?: string;
}) {
  const slice = points.slice(-maxPoints);
  const pad = Math.max(0, maxPoints - slice.length);
  const toneContext = { expected_ms: expectedMs, baseline_ms: baselineMs };
  return (
    <div className={clsx('flex h-2.5 items-end gap-[1.5px]', className)} aria-hidden="true">
      {Array.from({ length: pad }, (_, i) => (
        <span key={`p-${i}`} className="h-1 w-[3px] rounded-[1px] bg-[var(--polaris-active)]" />
      ))}
      {slice.map((point, idx) => {
        const tone = !point.success ? 'idle' : latencyTone(point.latency_ms, toneContext);
        const h = !point.success || point.latency_ms == null
          ? 'h-1'
          : tone === 'up'
            ? 'h-[45%]'
            : tone === 'warn'
              ? 'h-[72%]'
              : 'h-full';
        return (
          <span
            key={`${point.checked_at}-${idx}`}
            className={clsx('w-[3px] rounded-[1px]', h, SEGMENT_ACTIVE[tone])}
          />
        );
      })}
    </div>
  );
}

/** Mini connectivity / packet-loss strip for outbound probe target rows. / 卡片出向延迟目标的迷你连通与丢包格条。 */
export function MiniLossStrip({
  points,
  maxPoints = 10,
  className,
}: {
  points: AgentLatencyPoint[];
  maxPoints?: number;
  className?: string;
}) {
  const slice = points.slice(-maxPoints);
  const pad = Math.max(0, maxPoints - slice.length);
  return (
    <div className={clsx('flex h-2 items-stretch gap-[1.5px]', className)} aria-hidden="true">
      {Array.from({ length: pad }, (_, i) => (
        <span key={`p-${i}`} className="w-[3px] rounded-[1px] bg-[var(--polaris-active)]" />
      ))}
      {slice.map((point, idx) => (
        <span
          key={`${point.checked_at}-${idx}`}
          className={clsx('w-[3px] rounded-[1px]', point.success ? 'bg-[var(--polaris-ok)]' : 'bg-[var(--polaris-down)]')}
        />
      ))}
    </div>
  );
}

/** Dual-stack V4 / V6 soft green capsules. / 双栈 V4 / V6 柔和绿色胶囊。 */
export function IpStackBadges({
  hasIpv4,
  hasIpv6,
  className,
}: {
  hasIpv4?: boolean;
  hasIpv6?: boolean;
  className?: string;
}) {
  if (!hasIpv4 && !hasIpv6) return null;
  return (
    <span className={clsx('inline-flex items-center gap-1', className)}>
      {hasIpv4 ? (
        <span className="inline-flex h-[18px] items-center rounded-full border border-emerald-500/25 bg-emerald-500/10 px-1.5 font-mono text-[10px] font-semibold tracking-wide text-emerald-700 dark:text-emerald-400">
          V4
        </span>
      ) : null}
      {hasIpv6 ? (
        <span className="inline-flex h-[18px] items-center rounded-full border border-emerald-500/25 bg-emerald-500/10 px-1.5 font-mono text-[10px] font-semibold tracking-wide text-emerald-700 dark:text-emerald-400">
          V6
        </span>
      ) : null}
    </span>
  );
}
