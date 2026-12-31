import { CountryFlag, countryOf, placeOf } from '@/admin/components/CountryFlag';
import { Segmented } from '@/components/ui/Segmented';
import { StatusDot } from '@/components/ui/StatusDot';
import { Checkbox } from '@heroui/react';
import clsx from 'clsx';
import { Server } from 'lucide-react';
import { useMemo } from 'react';
import { useTranslations } from 'use-intl';
import {
  CHECK_CONSENSUS,
  MAX_CHECK_SOURCES,
  checkNodeId,
  toggleMultiProbeNode,
  type CheckConsensus,
  type CheckNode,
} from './multi-probe';
import { probeSourceReadiness } from './presentation';
import type { ProbeAgentSource } from './types';

interface Props {
  sources: CheckNode[];
  consensus: CheckConsensus;
  backendSource?: 'server' | 'worker';
  agentOnly: boolean;
  agents: ProbeAgentSource[];
  agentRegions: Record<string, string | null>;
  requiredCapabilities: string[];
  loading: boolean;
  errorText?: string | null;
  onChangeSources: (next: CheckNode[]) => void;
  onChangeConsensus: (next: CheckConsensus) => void;
}

const CONSENSUS_LABEL_KEY: Record<CheckConsensus, string> = {
  majority: 'form.consensusMajority',
  all_down: 'form.consensusAllDown',
  any_down: 'form.consensusAnyDown',
};

const CONSENSUS_DESC_KEY: Record<CheckConsensus, string> = {
  majority: 'form.consensusMajorityDesc',
  all_down: 'form.consensusAllDownDesc',
  any_down: 'form.consensusAnyDownDesc',
};

const EXTRA_LABELS: Record<string, string> = { probe_ssl: 'SSL', probe_domain: 'RDAP', probe_quic_vn: 'QUIC VN' };

export function MultiNodeProbeSection({
  sources,
  consensus,
  backendSource,
  agentOnly,
  agents,
  agentRegions,
  requiredCapabilities,
  loading,
  errorText,
  onChangeSources,
  onChangeConsensus,
}: Props) {
  const t = useTranslations('admin');
  const selectedIds = useMemo(() => new Set(sources.map(checkNodeId)), [sources]);
  const selectedCount = sources.length;
  const atLimit = selectedCount >= MAX_CHECK_SOURCES;

  const missingSelectedIds = useMemo(() => {
    const known = new Set(agents.map((a) => a.id));
    return sources
      .filter((node): node is { type: 'agent'; agent_id: string } => node.type === 'agent' && !known.has(node.agent_id))
      .map((node) => node.agent_id);
  }, [agents, sources]);

  const consensusOptions = useMemo(
    () => CHECK_CONSENSUS.map((value) => ({ value, label: t(CONSENSUS_LABEL_KEY[value]) })),
    [t],
  );

  return (
    <div className="polaris-well flex flex-col gap-4 p-3.5">
      {/* Upper layer: Probe node selection (2-8) / 上层：探测节点选择（2–8 个） */}
      <div className="flex flex-col gap-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <p className="text-small font-medium text-[var(--polaris-ink)]">{t('form.multiNodesTitle')}</p>
            <p className="text-tiny text-default-500">{t('form.multiNodesHint')}</p>
          </div>
          <span
            className={clsx(
              'polaris-num inline-flex h-6 items-center rounded-full border px-2.5 text-[11.5px] font-semibold',
              selectedCount < 2
                ? 'border-warning/35 bg-warning/[0.08] text-warning-700'
                : 'border-[var(--polaris-line)] bg-[var(--polaris-card)] text-[var(--polaris-ink-2)]',
            )}
          >
            {t('form.multiNodesCount', { count: selectedCount, max: MAX_CHECK_SOURCES })}
          </span>
        </div>

        {loading && agents.length === 0 ? (
          <p className="py-2 text-tiny text-default-500">{t('form.sourcesLoading')}</p>
        ) : (
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {backendSource ? (() => {
              const localNode: CheckNode = { type: backendSource };
              const checked = !agentOnly && selectedIds.has(backendSource);
              const disabled = agentOnly || (!checked && atLimit);
              return (
                <label
                  key={backendSource}
                  className={clsx(
                    'flex items-start gap-2.5 rounded-lg border px-3 py-2.5 transition-colors',
                    checked
                      ? 'border-primary/40 bg-primary/[0.04]'
                      : 'border-[var(--polaris-line)] bg-[var(--polaris-card)] hover:border-[var(--polaris-line-strong)]',
                    disabled ? 'cursor-not-allowed opacity-55' : 'cursor-pointer',
                  )}
                >
                  <Checkbox
                    size="sm"
                    isSelected={checked}
                    isDisabled={disabled}
                    onValueChange={() => { if (!disabled) onChangeSources(toggleMultiProbeNode(sources, localNode)); }}
                    classNames={{ base: 'm-0 mt-0.5 p-0' }}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-[var(--polaris-active)] text-[var(--polaris-ink-2)]">
                        <Server size={11} />
                      </span>
                      <span className="truncate text-[12.5px] font-medium text-[var(--polaris-ink)]">
                        {t(backendSource === 'server' ? 'form.serverSource' : 'form.workerSource')}
                      </span>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--polaris-ink-3)]">
                      <span className="inline-flex items-center gap-1">
                        <StatusDot tone={agentOnly ? 'idle' : 'up'} size={5} />
                        {t(agentOnly ? 'form.sourceUnavailableBadge' : 'form.agentReady')}
                      </span>
                      <span className="rounded bg-[var(--polaris-active)] px-1.5 py-px font-mono text-[10px] text-[var(--polaris-ink-2)]">
                        {t('form.multiLocalBadge')}
                      </span>
                    </div>
                  </div>
                </label>
              );
            })() : null}

            {missingSelectedIds.map((agentId) => {
              const node: CheckNode = { type: 'agent', agent_id: agentId };
              return (
                <label
                  key={agentId}
                  className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-warning/30 bg-warning/[0.04] px-3 py-2.5"
                >
                  <Checkbox
                    size="sm"
                    isSelected
                    onValueChange={() => onChangeSources(toggleMultiProbeNode(sources, node))}
                    classNames={{ base: 'm-0 mt-0.5 p-0' }}
                  />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[12.5px] font-medium text-[var(--polaris-ink)]">
                      {t('form.removedAgent', { id: agentId })}
                    </p>
                    <p className="mt-0.5 text-[11px] text-warning-700">{t('form.sourceUnavailableBadge')}</p>
                  </div>
                </label>
              );
            })}

            {agents.map((agent) => {
              const readiness = probeSourceReadiness(agent, requiredCapabilities);
              const ready = readiness === 'ready';
              const checked = selectedIds.has(agent.id);
              const disabled = (!ready && !checked) || (!checked && atLimit);
              const region = agentRegions[agent.id] ?? null;
              const country = countryOf(region);
              const place = placeOf(region) ?? region;
              const stateLabel = t(
                readiness === 'ready'
                  ? 'form.agentReady'
                  : readiness === 'waiting'
                    ? 'form.agentWaiting'
                    : readiness === 'disabled'
                      ? 'form.agentProbeDisabled'
                      : readiness === 'upgrade'
                        ? 'form.agentUpgrade'
                        : 'form.agentOffline',
              );
              const protoBadges = requiredCapabilities.map(cap => ({
                cap,
                label: EXTRA_LABELS[cap] ?? t('type.' + cap.slice('probe_'.length)),
                matched: agent.capabilities.includes(cap),
              }));

              return (
                <label
                  key={agent.id}
                  className={clsx(
                    'flex items-start gap-2.5 rounded-lg border px-3 py-2.5 transition-colors',
                    checked
                      ? ready
                        ? 'border-primary/40 bg-primary/[0.04]'
                        : 'border-warning/35 bg-warning/[0.04]'
                      : 'border-[var(--polaris-line)] bg-[var(--polaris-card)]',
                    !disabled && !checked && 'hover:border-[var(--polaris-line-strong)]',
                    disabled ? 'cursor-not-allowed opacity-55' : 'cursor-pointer',
                  )}
                >
                  <Checkbox
                    size="sm"
                    isSelected={checked}
                    isDisabled={disabled}
                    onValueChange={() => onChangeSources(toggleMultiProbeNode(sources, { type: 'agent', agent_id: agent.id }))}
                    classNames={{ base: 'm-0 mt-0.5 p-0' }}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <CountryFlag code={country} size={15} />
                      <span className="truncate text-[12.5px] font-medium text-[var(--polaris-ink)]">{agent.name}</span>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[11px] text-[var(--polaris-ink-3)]">
                      <span className="inline-flex items-center gap-1">
                        <StatusDot tone={ready ? 'up' : 'idle'} size={5} />
                        <span className={clsx(!ready && 'text-[var(--polaris-ink-4)]')}>{stateLabel}</span>
                      </span>
                      {place ? (
                        <>
                          <span className="text-[var(--polaris-ink-4)]">·</span>
                          <span className="truncate">{place}</span>
                        </>
                      ) : null}
                    </div>
                    {protoBadges.length > 0 ? (
                      <div className="mt-1.5 flex flex-wrap gap-1">
                        {protoBadges.map(({ cap, label, matched }) => (
                          <span
                            key={cap}
                            className={clsx(
                              'rounded px-1.5 py-px text-[11px]',
                              matched
                                ? 'bg-primary/15 font-semibold text-primary'
                                : 'bg-danger/10 text-danger',
                            )}
                          >
                            {label}
                          </span>
                        ))}
                      </div>
                    ) : null}
                  </div>
                </label>
              );
            })}
          </div>
        )}

        {errorText ? (
          <p role="alert" className="text-tiny text-danger">{errorText}</p>
        ) : atLimit ? (
          <p className="text-tiny text-default-500">{t('form.multiNodesMaxHint')}</p>
        ) : null}
      </div>

      {/* Lower layer: Consensus strategy / 下层：共识判定策略 */}
      <div className="flex flex-col gap-2 border-t border-[var(--polaris-line-soft)] pt-3.5">
        <span className="text-small font-medium text-[var(--polaris-ink)]">{t('form.multiConsensusTitle')}</span>
        <Segmented
          value={consensus}
          options={consensusOptions}
          onChange={onChangeConsensus}
          label={t('form.multiConsensusTitle')}
          size="md"
          className="self-start"
        />
        <p className="text-tiny text-default-500">{t(CONSENSUS_DESC_KEY[consensus])}</p>
      </div>
    </div>
  );
}
