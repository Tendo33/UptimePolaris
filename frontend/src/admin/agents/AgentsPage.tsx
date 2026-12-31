import { CustomLayoutBlock } from '@/components/layout/CustomLayoutBlocks';
import { LayoutBlockWrapper } from '@/components/layout/LayoutBlockWrapper';
import { usePreviewInteraction } from '@/config/preview-draft';
import { isCustomBlockType, normalizePageLayout, type PageLayoutBlock } from '@/lib/page-layout';
import { loadTone, percentOf } from '@/lib/resource-metrics';
import { usePanelLayout } from '../settings/panel-layouts-api';
import { AnimatePresence, LayoutGroup, motion, useIsPresent } from 'framer-motion';
import { NAV_TRANSITION, FEEDBACK_TRANSITION } from '@/lib/motion';
import { Modal, Dropdown, Select } from '@/components/ui/MotionOverlays';
import { useApiErrorMessage } from '@/api/useApiErrorMessage';
import {
  Button,
  Checkbox,
  DropdownItem,
  DropdownMenu,
  DropdownTrigger,
  Input,
  ModalBody,
  ModalContent,
  ModalFooter,
  ModalHeader,
  SelectItem,
  Tooltip,
} from '@heroui/react';
import clsx from 'clsx';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ArrowUpCircle,
  ArrowUpDown,
  Download,
  Eye,
  EyeOff,
  Gpu,
  KeyRound,
  ListChecks,
  Loader2,
  MoreHorizontal,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  SearchCheck,
  SquareTerminal,
  Trash2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { toast } from '@/components/ui/toast';
import { useTranslations } from 'use-intl';
import { Meter } from '../../components/ui/MetricMeters';
import { formatBytes, formatOneDecimal } from '../format';
import type { Tone } from '../../types/tone';
import { EmptyState } from '../components/ConsolePrimitives';
import { CountryFlag, placeOf } from '../components/CountryFlag';
import { IconTile } from '../components/IconTile';
import { RackArt, SearchArt } from '../components/illustrations';
import { OsBadge } from '../components/OsBadge';
import { FillingPanel } from '../components/Panel';
import { AdminPage } from '../layout/AdminPage';
import { useFleet } from '../useConsoleData';
import { StatusPill } from '../monitors/MonitorIndicators';
import { AddAgentPanel } from './AddAgentPanel';
import { AgentManagementGate } from './AgentManagementGate';
import { AgentCommandsDialog } from './AgentCommandsDialog';
import { AgentEditDrawer } from './AgentEditDrawer';
import { AgentVersionPopover } from './AgentVersionPopover';
import { agentsApi } from './api';
import { gpuSummary, gpuTemperatureTone, type GpuSummary } from './gpuSummary';
import { useAgentTaxonomy } from './Taxonomy';
import { FleetInsights, FleetOverview, countryOf } from './FleetOverview';
import { useAgentUpdateCheck } from './useAgentUpdateCheck';
import type { AgentCommandRecord, BatchCommandAction, FleetAgent } from './types';

/** A percentage with one decimal, or an em dash. / 保留一位小数的百分比；无值时显示破折号。 */
function formatPercent(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  return `${value.toFixed(1)}%`;
}

/** Coarsest useful "time ago"; under 90s uses seconds. / 最粗但仍有意义的时间单位；90 秒内用秒。 */
function formatAgo(
  seconds: number | null,
  t: ReturnType<typeof useTranslations<'admin.agents'>>,
): string {
  if (seconds === null) return t('never');
  if (seconds < 90) return t('agoSeconds', { n: Math.max(0, Math.round(seconds)) });
  if (seconds < 5400) return t('agoMinutes', { n: Math.round(seconds / 60) });
  if (seconds < 172800) return t('agoHours', { n: Math.round(seconds / 3600) });
  return t('agoDays', { n: Math.round(seconds / 86400) });
}

/** Whether the batch route will accept this machine, and why not when it will not. / 判断批量接口是否接受该机器，以及不可接受时的原因。 */
function batchEligibility(agent: FleetAgent): 'ok' | 'offline' | 'unsupported' | 'paused' {
  if (!agent.active) return 'paused';
  if (agent.online !== true) return 'offline';
  if (agent.capabilities?.includes('commands') !== true) return 'unsupported';
  return 'ok';
}

type BatchResultRow = { id: string; name: string; ok: boolean; error?: string };
type BatchResultState = { action: BatchCommandAction; rows: BatchResultRow[] };
type UpgradeProgress = { queuedAt: number; state: 'pending' | 'leased' };
type AgentSortKey = 'default' | 'cpu' | 'memory' | 'disk' | 'latency' | 'load' | 'uptime';

function agentLatencyPaused(agent: FleetAgent): boolean {
  return agent.probe_enabled === false && Boolean(agent.latency_summaries?.length);
}

function agentLatencyMs(agent: FleetAgent): number | null {
  if (agentLatencyPaused(agent)) return null;
  const summaries = agent.latency_summaries;
  if (!Array.isArray(summaries) || summaries.length === 0) return null;
  const values = summaries
    .map((item) => item.latest_ms)
    .filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
  if (values.length === 0) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

/** Compact uptime for the table cell: "3d", "7h", "12m". / 表格单元格用的紧凑运行时间：“3d”“7h”“12m”。 */
function formatUptimeCompact(seconds: number | null): string {
  if (seconds === null || seconds <= 0) return '—';
  if (seconds >= 86400) return `${Math.floor(seconds / 86400)}d`;
  if (seconds >= 3600) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.max(1, Math.floor(seconds / 60))}m`;
}

/** Full uptime for the tooltip: "3d 4h". / 悬停提示用的完整运行时间：“3d 4h”。 */
function formatUptimeFull(seconds: number | null): string {
  if (seconds === null || seconds <= 0) return '—';
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  return days ? `${days}d ${hours}h` : hours ? `${hours}h` : `${Math.max(1, Math.floor(seconds / 60))}m`;
}

/** 展示 Agent 清单与状态，协调筛选、批量命令和详情操作。 / Display the Agent fleet and status, coordinating filters, batch commands, and details. */
export function AgentsPage() {
  return <AgentManagementGate><AgentFleetPage /></AgentManagementGate>;
}

function AgentFleetPage() {
  const t = useTranslations('admin.agents');
  const apiErrorMessage = useApiErrorMessage();
  const adminT = useTranslations('admin');
  const taxonomy = useAgentTaxonomy();
  const [groupFilter, setGroupFilter] = useState<string | null>(null);
  const [tagFilter, setTagFilter] = useState<string | null>(null);
  const fleet = useFleet();
  const agents = fleet.data?.agents ?? null;
  const summary = fleet.data?.summary ?? null;
  const error = fleet.error ? apiErrorMessage(fleet.error) : '';
  const [query, setQuery] = useState('');
  const [stateFilter, setStateFilter] = useState<string | null>(null);
  const [regionFilter, setRegionFilter] = useState<string | null>(null);
  const [sortBy, setSortBy] = useState<AgentSortKey>('default');
  const [sortDir, setSortDir] = useState<'desc' | 'asc'>('desc');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const panelLayout = usePanelLayout('admin_agents');
  const preview = usePreviewInteraction('admin_agents');
  const effectiveLayout = useMemo(
    () => normalizePageLayout('admin_agents', preview.draft?.pageLayout ?? panelLayout),
    [preview.draft?.pageLayout, panelLayout],
  );

  const toggleSort = (key: Exclude<AgentSortKey, 'default'>) => {
    if (sortBy !== key) {
      setSortBy(key);
      setSortDir('desc');
    } else if (sortDir === 'desc') {
      setSortDir('asc');
    } else {
      setSortBy('default');
    }
  };
  const [busy, setBusy] = useState<string | null>(null);
  const navigate = useNavigate();
  const [addOpen, setAddOpen] = useState(false);
  const [installing, setInstalling] = useState<FleetAgent | null>(null);
  const [commandAgentId, setCommandAgentId] = useState<string | null>(null);
  const [editing, setEditing] = useState<FleetAgent | null>(null);
  const [batchRunning, setBatchRunning] = useState<BatchCommandAction | null>(null);
  const [batchResult, setBatchResult] = useState<BatchResultState | null>(null);
  const [upgradeOpen, setUpgradeOpen] = useState(false);
  const [deleteTargets, setDeleteTargets] = useState<FleetAgent[] | null>(null);
  const [deleting, setDeleting] = useState(false);
  const deletingRef = useRef(false);
  const [deleteErrors, setDeleteErrors] = useState<Record<string, string>>({});
  const [inProgress, setInProgress] = useState<Record<string, UpgradeProgress>>({});
  const [clock, setClock] = useState(() => Math.floor(Date.now() / 1000));
  const [params, setParams] = useSearchParams();

  useEffect(() => { setClock(Math.floor(Date.now() / 1000)); }, [fleet.data]);

  const openAgent = useCallback((agent: FleetAgent) => {
    if (agent.last_reported_at === null) {
      setInstalling(agent);
      setAddOpen(true);
    } else {
      navigate(`/admin/agents/${encodeURIComponent(agent.id)}`);
    }
  }, [navigate]);

  const load = async () => {
    await fleet.mutate().catch(() => undefined);
  };
  const updateCheck = useAgentUpdateCheck(load);

  /** Deep links `?agent=` and `?enroll=1`, consumed once. / 深链接 `?agent=` 和 `?enroll=1`，读取一次后移除。 */
  useEffect(() => {
    const focus = params.get('agent');
    const enroll = params.get('enroll');
    if (!focus && !enroll) return;
    if (focus && agents === null) return;
    if (focus) {
      const match = agents?.find((agent) => agent.id === focus);
      if (match) openAgent(match);
    }
    if (enroll) setAddOpen(true);
    const next = new URLSearchParams(params);
    next.delete('agent');
    next.delete('enroll');
    setParams(next, { replace: true });
  }, [agents, params, setParams, navigate, openAgent]);

  /** Client-side filter & resource/latency sort; the whole fleet is already in one response. / 前端筛选与资源/延迟排序；整个机器列表已在一次响应中。 */
  const rows = useMemo(() => {
    if (!agents) return [];
    const needle = query.trim().toLowerCase();
    const filtered = agents.filter((agent) => {
      if (needle) {
        const haystack = [agent.name, agent.os, agent.public_ip, agent.isp, agent.region]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(needle)) return false;
      }
      if (taxonomy.enabled && groupFilter && (groupFilter === '__ungrouped' ? agent.group_id !== null : agent.group_id !== groupFilter)) return false;
      if (taxonomy.enabled && tagFilter && !(agent.tags ?? []).some(tag => tag.id === tagFilter)) return false;
      if (regionFilter !== null && (countryOf(agent.region) ?? '?') !== regionFilter) return false;
      if (stateFilter !== null) {
        if (stateFilter === 'online' && !(agent.active && agent.online === true)) return false;
        if (stateFilter === 'offline' && !(agent.active && agent.online === false)) return false;
        if (stateFilter === 'never' && agent.last_reported_at !== null) return false;
        if (stateFilter === 'behind' && agent.version_state !== 'behind') return false;
        if (stateFilter === 'current' && agent.version_state !== 'current') return false;
        if (stateFilter === 'unknown' && agent.version_state !== 'unknown' && agent.version_state !== 'not_reported') return false;
        if (stateFilter === 'paused' && agent.active) return false;
      }
      return true;
    });
    if (sortBy === 'default') return filtered;
    const metricOf = (agent: FleetAgent): number | null => {
      if (sortBy === 'cpu') return agent.cpu_usage !== null && Number.isFinite(agent.cpu_usage) ? agent.cpu_usage : null;
      if (sortBy === 'memory') return percentOf(agent.mem_used, agent.mem_total);
      if (sortBy === 'disk') return percentOf(agent.disk_used, agent.disk_total);
      if (sortBy === 'load') return agent.load_1;
      if (sortBy === 'uptime') return agent.uptime_sec;
      return agentLatencyMs(agent);
    };
    const factor = sortDir === 'asc' ? 1 : -1;
    return [...filtered].sort((a, b) => {
      const av = metricOf(a);
      const bv = metricOf(b);
      if (av === null && bv === null) return 0;
      if (av === null) return 1;
      if (bv === null) return -1;
      return (av - bv) * factor;
    });
  }, [agents, query, stateFilter, regionFilter, taxonomy.enabled, groupFilter, tagFilter, sortBy, sortDir]);

  /** The latency column only earns its width when at least one row has a reading. / 至少一行有延迟读数时才显示延迟列。 */
  const hasLatency = useMemo(
    () => (agents ?? []).some((agent) => agentLatencyPaused(agent) || agentLatencyMs(agent) !== null),
    [agents],
  );


  const allSelected = rows.length > 0 && rows.every((agent) => selected.has(agent.id));

  const toggleAll = () => {
    setSelected(allSelected ? new Set() : new Set(rows.map((agent) => agent.id)));
  };

  const toggleOne = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  /** Keep the table's in-progress markers in step with the dialog's command list. / 使表格中的进行中标记与对话框命令列表同步。 */
  const noteCommands = useCallback((id: string, commands: AgentCommandRecord[]) => {
    setClock(Math.floor(Date.now() / 1000));
    const pending = commands.find(
      (row) =>
        (row.state === 'pending' || row.state === 'leased') &&
        row.action === 'upgrade',
    );
    setInProgress((prev) => {
      if (!pending) {
        if (!(id in prev)) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      }
      const state: UpgradeProgress['state'] = pending.state === 'leased' ? 'leased' : 'pending';
      if (prev[id]?.queuedAt === pending.queued_at && prev[id]?.state === state) return prev;
      return { ...prev, [id]: { queuedAt: pending.queued_at, state } };
    });
  }, []);

  // Markers are cleared by timestamp, not by another request. / 按时间戳清除标记，无需额外请求。
  useEffect(() => {
    if (Object.keys(inProgress).length === 0) return;
    const timer = window.setInterval(() => {
      const now = Math.floor(Date.now() / 1000);
      setClock(now);
      setInProgress((prev) => {
        const kept = Object.entries(prev).filter(([, progress]) => now - progress.queuedAt < 300);
        return kept.length === Object.keys(prev).length ? prev : Object.fromEntries(kept);
      });
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [inProgress]);

  const selectedAgents = useMemo(
    () => (agents ?? []).filter((agent) => selected.has(agent.id)),
    [agents, selected],
  );

  const setVisibility = async (ids: string[], isPublic: boolean) => {
    if (!taxonomy.enabled || busy !== null) return;
    setBusy(ids.length === 1 ? ids[0] : 'visibility');
    try {
      await agentsApi.setVisibility(ids, isPublic);
      await load();
      toast.success(adminT('groups.saved'));
    } catch (reason) { toast.error(apiErrorMessage(reason)); }
    finally { setBusy(null); }
  };

  const hasUpgrade = selectedAgents.some((agent) => agent.version_state === 'behind');
  const upgradeTargets = selectedAgents.filter((agent) => agent.version_state === 'behind' && batchEligibility(agent) === 'ok');
  const upgradeExcluded = selectedAgents.filter((agent) => agent.version_state !== 'behind' || batchEligibility(agent) !== 'ok');

  const batchError = (code: string | undefined): string => {
    if (!code) return t('commandFailed');
    return apiErrorMessage(code);
  };

  const runBatch = async (action: BatchCommandAction, ids: string[] = [...selected]) => {
    if (ids.length === 0) return;
    const names = new Map((agents ?? []).map((agent) => [agent.id, agent.name]));
    setBatchRunning(action);
    try {
      const response = await agentsApi.batchCommands(ids, action);
      const resultRows: BatchResultRow[] = response.results.map((row) => ({
        id: row.id,
        name: names.get(row.id) ?? row.id,
        ok: row.ok,
        error: row.error,
      }));
      setBatchResult({ action, rows: resultRows });

      const okRows = resultRows.filter((row) => row.ok);
      const failed = resultRows.length - okRows.length;
      if (resultRows.length === 0) {
        toast.error(t('commandFailed'));
      } else if (failed === 0) {
        toast.success(t('batchQueued', { n: okRows.length }));
      } else {
        toast.warning(t('batchPartial', { failed, total: resultRows.length }));
      }

      if (action === 'upgrade') {
        const now = Math.floor(Date.now() / 1000);
        setInProgress((prev) => {
          const next = { ...prev };
          for (const row of okRows) next[row.id] = { queuedAt: now, state: 'pending' };
          return next;
        });
      }

      setSelected(new Set());
      await load();
    } catch (e) {
      toast.error(apiErrorMessage(e));
    } finally {
      setBatchRunning(null);
    }
  };

  const requestDelete = (targets: FleetAgent[]) => {
    setDeleteErrors({});
    setDeleteTargets([...targets]);
  };
  const confirmDelete = async () => {
    if (deletingRef.current || !deleteTargets?.length) return;
    deletingRef.current = true;
    setDeleting(true);
    setDeleteErrors({});
    const removed = new Set<string>();
    const errors: Record<string, string> = {};
    for (let offset = 0; offset < deleteTargets.length; offset += 4) {
      const chunk = deleteTargets.slice(offset, offset + 4);
      const results = await Promise.allSettled(chunk.map((agent) => agentsApi.removeAgent(agent.id)));
      results.forEach((result, index) => {
        if (result.status === 'fulfilled') removed.add(chunk[index].id);
        else errors[chunk[index].id] = apiErrorMessage(result.reason);
      });
    }
    setSelected((previous) => new Set([...previous].filter((id) => !removed.has(id))));
    setDeleteTargets(deleteTargets.some((agent) => !removed.has(agent.id)) ? deleteTargets.filter((agent) => !removed.has(agent.id)) : null);
    setDeleteErrors(errors);
    setDeleting(false);
    deletingRef.current = false;
    if (removed.size) toast.success(t('batchRemovedToast', { n: removed.size }));
    await load();
  };

  const layoutBlocks = effectiveLayout.list?.blocks ?? [];

  const blockLabel = (block: PageLayoutBlock) => {
    if (typeof block.props?.title === 'string' && block.props.title.trim()) return block.props.title.trim();
    if (typeof block.props?.label === 'string' && block.props.label.trim()) return block.props.label.trim();
    switch (block.type) {
      case 'fleet_stats': return t('layoutBlockFleetStats');
      case 'region_distribution': return t('layoutBlockRegionDistribution');
      case 'agent_table': return t('layoutBlockAgentTable');
      case 'custom_notice': return adminT('themes.layoutEditor.customBlocks.custom_notice');
      case 'custom_markdown': return adminT('themes.layoutEditor.customBlocks.custom_markdown');
      case 'custom_html': return adminT('themes.layoutEditor.customBlocks.custom_html');
      case 'divider': return adminT('themes.layoutEditor.customBlocks.divider');
      default: return block.type;
    }
  };

  const sortHeader = (field: Exclude<AgentSortKey, 'default'>, label: string) => {
    const active = sortBy === field;
    const Icon = !active ? ArrowUpDown : sortDir === 'desc' ? ArrowDown : ArrowUp;
    return (
      <button
        type="button"
        onClick={() => toggleSort(field)}
        className={clsx(
          'inline-flex items-center gap-1 rounded px-1 -mx-1 py-0.5 transition-colors hover:text-[var(--polaris-ink)]',
          active && 'font-semibold text-primary',
        )}
      >
        <span>{label}</span>
        <Icon size={12} aria-hidden="true" className={active ? 'text-primary' : 'text-default-400'} />
      </button>
    );
  };

  const agentTableSection = (
    <FillingPanel padded={false} className="min-h-[20rem]">
      {/* Toolbar: filters left, the page's primary action right - the shape
          every list page in this console already uses.
          工具栏左侧为筛选、右侧为页面主要操作，与控制台其他列表页一致。 */}
      <div className="flex flex-wrap items-center gap-2 border-b border-[var(--polaris-line)] p-3">
        <Input
          size="sm"
          className="w-full text-tiny sm:w-64 [&_input]:text-tiny"
          placeholder={t('search')}
          value={query}
          onValueChange={setQuery}
          startContent={<Search className="shrink-0 text-default-400" size={15} />}
          endContent={
            query ? (
              <button
                type="button"
                aria-label={adminT('action.cancel')}
                onClick={() => setQuery('')}
                className="text-default-400 transition-colors hover:text-foreground"
              >
                <X size={15} />
              </button>
            ) : null
          }
          isClearable={false}
        />

        <Select
          items={[
            { key: 'online', label: t('stateOnline') },
            { key: 'offline', label: t('stateOffline') },
            { key: 'never', label: t('stateNever') },
            { key: 'current', label: t('versionCurrent') },
            { key: 'behind', label: t('stateBehind') },
            { key: 'unknown', label: t('versionUnknown') },
            { key: 'paused', label: t('statePaused') },
          ]}
          size="sm"
          className="w-36 text-tiny"
          aria-label={t('filterState')}
          placeholder={t('filterState')}
          selectedKeys={stateFilter ? [stateFilter] : []}
          onSelectionChange={(keys) => {
            const key = [...keys][0];
            setStateFilter(key === undefined ? null : String(key));
          }}
        >
          {(option) => <SelectItem key={option.key} textValue={option.label}>{option.label}</SelectItem>}
        </Select>

        {taxonomy.enabled ? <>
          <Select size="sm" className="w-40" aria-label={adminT('agentTaxonomy.group')} placeholder={adminT('agentTaxonomy.group')} selectedKeys={groupFilter ? [groupFilter] : []} onSelectionChange={keys => setGroupFilter([...keys][0] ? String([...keys][0]) : null)}>
            {[{ id: '__ungrouped', name: adminT('agentTaxonomy.ungrouped') }, ...taxonomy.groups].map(group => <SelectItem key={group.id} textValue={group.name}>{group.name}</SelectItem>)}
          </Select>
          <Select size="sm" className="w-40" aria-label={adminT('agentTaxonomy.tags')} placeholder={adminT('agentTaxonomy.tags')} selectedKeys={tagFilter ? [tagFilter] : []} onSelectionChange={keys => setTagFilter([...keys][0] ? String([...keys][0]) : null)}>
            {taxonomy.tags.map(tag => <SelectItem key={tag.id} textValue={tag.name}>{tag.name}</SelectItem>)}
          </Select>
        </> : null}

        {(query || stateFilter || regionFilter || groupFilter || tagFilter || sortBy !== 'default') ? (
          <Button
            size="sm"
            variant="light"
            onPress={() => {
              setQuery('');
              setStateFilter(null);
              setRegionFilter(null);
              setGroupFilter(null);
              setTagFilter(null);
              setSortBy('default');
            }}
          >
            {t('clearFilters')}
          </Button>
        ) : null}

      </div>

      {batchResult ? (
        <div className="border-b border-[var(--polaris-line)] bg-[var(--polaris-well)] px-4 py-2.5">
          <div className="flex items-center gap-2">
            <span className="text-small font-medium">{t('batchResults')}</span>
            <span className="text-tiny text-default-500">{t(`command_${batchResult.action}`)}</span>
            <span className="text-tiny text-default-400">·</span>
            <span className="text-tiny text-default-500">
              {t('batchResultSummary', {
                ok: batchResult.rows.filter((row) => row.ok).length,
                failed: batchResult.rows.filter((row) => !row.ok).length,
              })}
            </span>
            <Button
              isIconOnly
              size="sm"
              variant="light"
              className="ml-auto"
              aria-label={t('close')}
              onPress={() => setBatchResult(null)}
            >
              <X size={14} />
            </Button>
          </div>
          <ul className="polaris-divide mt-1 max-h-40 overflow-y-auto">
            {batchResult.rows.map((row) => (
              <li key={row.id} className="flex flex-wrap items-center gap-x-2 gap-y-0.5 py-1.5">
                <span className="min-w-0 truncate text-small">{row.name}</span>
                <StatusPill
                  className="ml-auto shrink-0"
                  tone={row.ok ? 'up' : 'down'}
                  label={row.ok ? t('commandQueued') : t('commandFailed')}
                />
                {!row.ok ? (
                  <span className="w-full truncate text-tiny text-default-400" title={batchError(row.error)}>
                    {batchError(row.error)}
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {agents === null && error ? null : agents === null ? (
        <p className="flex items-center justify-center gap-2 py-12 text-small text-default-500">
          <Loader2 size={16} className="animate-spin text-default-400" />
          {t('loading')}
        </p>
      ) : rows.length === 0 ? (
        agents.length === 0 ? (
          <EmptyState
            art={<RackArt />}
            title={t('emptyTitle')}
            hint={t('emptyHint')}
            className="flex-1 justify-center"
            action={
              <Button color="primary" size="sm" startContent={<KeyRound size={15} />} onPress={() => setAddOpen(true)}>
                {t('enroll')}
              </Button>
            }
          />
        ) : (
          <EmptyState art={<SearchArt />} title={t('noMatch')} className="flex-1 justify-center" />
        )
      ) : (
        <div className="min-h-0 flex-1 overflow-auto">
          <table className="w-full border-collapse text-small">
            <thead className="sticky top-0 z-10 bg-[var(--polaris-well)]">
              <tr className="border-b border-[var(--polaris-line)] text-tiny text-default-500">
                <th className="w-10 px-3 py-2.5">
                  <Checkbox
                    size="sm"
                    aria-label={t('selectAll')}
                    isSelected={allSelected}
                    isIndeterminate={!allSelected && rows.some((agent) => selected.has(agent.id))}
                    onChange={toggleAll}
                  />
                </th>
                <th className="px-3 py-2.5 text-left font-medium whitespace-nowrap">{t('colName')}</th>
                <th className="hidden w-28 px-3 py-2.5 text-left font-medium whitespace-nowrap xl:table-cell">
                  {sortHeader('cpu', t('colCpu'))}
                </th>
                <th className="hidden w-28 px-3 py-2.5 text-left font-medium whitespace-nowrap xl:table-cell">
                  {sortHeader('memory', t('colMemory'))}
                </th>
                <th className="hidden w-28 px-3 py-2.5 text-left font-medium whitespace-nowrap xl:table-cell">
                  {sortHeader('disk', t('colDisk'))}
                </th>
                <th className="hidden px-3 py-2.5 text-left font-medium whitespace-nowrap lg:table-cell">
                  {sortHeader('load', t('colLoad'))}
                </th>
                <th className="hidden px-3 py-2.5 text-left font-medium whitespace-nowrap xl:table-cell">
                  {sortHeader('uptime', t('colUptime'))}
                </th>
                {hasLatency || sortBy === 'latency' ? (
                  <th className="hidden w-24 px-3 py-2.5 text-left font-medium whitespace-nowrap xl:table-cell">
                    {sortHeader('latency', t('colLatency'))}
                  </th>
                ) : null}
                <th className="hidden px-3 py-2.5 text-left font-medium whitespace-nowrap lg:table-cell">
                  {t('colReport')}
                </th>
                <th className="hidden px-3 py-2.5 text-left font-medium whitespace-nowrap lg:table-cell">
                  {t('colProbes')}
                </th>
                <th className="px-3 py-2.5 text-right font-medium whitespace-nowrap">{t('colActions')}</th>
              </tr>
            </thead>
            <tbody>
              <LayoutGroup>
                <AnimatePresence initial={false}>
                  {rows.map((agent) => (
                    <AgentRow
                      key={agent.id}
                      agent={agent}
                      taxonomyLabel={taxonomy.enabled ? [taxonomy.groups.find(group => group.id === agent.group_id)?.name, ...(agent.tags ?? []).map(tag => tag.name)].filter(Boolean).join(' · ') : ''}
                      visibilityEnabled={taxonomy.enabled}
                      onVisibility={() => void setVisibility([agent.id], agent.is_public !== 1)}
                      t={t}
                      selected={selected.has(agent.id)}
                      onToggle={() => toggleOne(agent.id)}
                      busy={busy === agent.id}
                      updating={inProgress[agent.id] !== undefined && clock - inProgress[agent.id].queuedAt < 300 ? inProgress[agent.id].state : null}
                      onEdit={() => setEditing(agent)}
                      latestVersion={summary?.latestVersion ?? null}
                      onCommandsLoaded={noteCommands}
                      onUpdated={() => void load()}
                      onOpen={() => openAgent(agent)}
                      onOpenCommands={() => setCommandAgentId(agent.id)}
                      onRemove={() => requestDelete([agent])}
                      showLatency={hasLatency || sortBy === 'latency'}
                    />
                  ))}
                </AnimatePresence>
              </LayoutGroup>
            </tbody>
          </table>
        </div>
      )}

      <div className="flex shrink-0 items-center gap-3 border-t border-[var(--polaris-line)] bg-[var(--polaris-well)] px-4 py-2 text-tiny text-default-500">
        {agents && agents.length > 0 ? (
          <span className="tabular-nums">{t('footShown', { shown: rows.length, total: agents.length })}</span>
        ) : null}
        {selected.size > 0 ? (
          <span className="text-primary">{t('footSelected', { n: selected.size })}</span>
        ) : null}
        <span className="ml-auto font-mono text-[11px] tabular-nums">
          {summary?.latestVersion ? `${t('fieldVersion')} v${summary.latestVersion}` : ''}
        </span>
      </div>
    </FillingPanel>
  );

  return (
    <AdminPage
      title={t('title')}
      description={t('description')}
      actions={
        <>
          <Button
            size="sm"
            variant="bordered"
            className="border-[var(--polaris-line-strong)] bg-[var(--polaris-card)]"
            isLoading={fleet.isValidating}
            startContent={fleet.isValidating ? null : <RefreshCw size={14} />}
            onPress={() => void load()}
          >
            {t('refresh')}
          </Button>
          <Button color="primary" size="sm" startContent={<Plus size={15} />} onPress={() => setAddOpen(true)}>
            {t('enroll')}
          </Button>
        </>
      }
    >
      <div className="flex min-h-0 flex-1 flex-col gap-5">
        {addOpen ? (
          <AddAgentPanel
            key={installing?.id ?? 'new'}
            open={addOpen}
            agent={installing ?? undefined}
            onClose={() => { setAddOpen(false); setInstalling(null); void load(); void taxonomy.load(); }}
            onCreated={async () => { await Promise.all([load(), taxonomy.load()]); }}
          />
        ) : null}

        {taxonomy.error ? <p role="alert" className="text-small text-danger">{apiErrorMessage(taxonomy.error)}</p> : null}
        {error ? (
          <div className="flex items-center gap-3 rounded-xl border border-danger/20 bg-danger/[0.06] px-4 py-2.5 text-small text-danger-600">
            <AlertTriangle size={16} className="shrink-0" />
            <span className="min-w-0 flex-1 truncate" title={error}>
              {error}
            </span>
            <Button size="sm" variant="flat" color="danger" onPress={() => void load()}>
              {adminT('action.retry')}
            </Button>
          </div>
        ) : null}

        {selected.size > 0 ? (
          <div className="sticky top-16 z-20 flex flex-wrap items-center gap-2 rounded-xl border border-[var(--polaris-line-strong)] bg-[var(--polaris-card)]/95 px-3 py-2 shadow-[var(--polaris-shadow-float)] backdrop-blur-md lg:top-3">
            <IconTile icon={<ListChecks />} hue="primary" size="sm" />
            <span className="text-small font-semibold">{t('selectedCount', { n: selected.size })}</span>
            <span className="mx-0.5 hidden h-5 w-px bg-[var(--polaris-line-strong)] sm:block" />
            {taxonomy.enabled ? <Dropdown><DropdownTrigger><Button size="sm" variant="flat" startContent={<Eye size={15} />} isDisabled={batchRunning !== null || busy !== null}>{adminT('groups.visibility')}</Button></DropdownTrigger><DropdownMenu aria-label={adminT('groups.visibility')}><DropdownItem key="public" startContent={<Eye size={15} />} onPress={() => void setVisibility([...selected], true)}>{adminT('action.showOnPublic')}</DropdownItem><DropdownItem key="private" startContent={<EyeOff size={15} />} onPress={() => void setVisibility([...selected], false)}>{adminT('action.hideFromPublic')}</DropdownItem></DropdownMenu></Dropdown> : null}
            <Button
              size="sm"
              variant="flat"
              startContent={<RefreshCw size={15} />}
              isDisabled={batchRunning !== null || busy !== null}
              isLoading={batchRunning === 're_report'}
              onPress={() => void runBatch('re_report')}
            >
              {t('commandReReport')}
            </Button>
            <Button
              size="sm"
              variant="flat"
              startContent={<SearchCheck size={15} />}
              isDisabled={updateCheck.checking}
              isLoading={updateCheck.checking}
              onPress={() => void updateCheck.check()}
            >
              {updateCheck.checking ? adminT('versionStatus.checking') : t('commandCheckUpdate')}
            </Button>
            {hasUpgrade ? <Button
              size="sm"
              color="warning"
              variant="flat"
              startContent={<ArrowUpCircle size={15} />}
              isDisabled={batchRunning !== null || busy !== null}
              onPress={() => setUpgradeOpen(true)}
            >
              {t('commandUpgrade')}
            </Button> : null}
            <Button size="sm" color="danger" variant="flat" startContent={<Trash2 size={15} />} isDisabled={batchRunning !== null || busy !== null || deleting} onPress={() => requestDelete(selectedAgents)}>{t('batchRemove')}</Button>
            <Button
              size="sm"
              variant="light"
              className="ml-auto"
              isDisabled={batchRunning !== null}
              onPress={() => setSelected(new Set())}
            >
              {t('batchClear')}
            </Button>
          </div>
        ) : null}

        {layoutBlocks.map((block) => {
          if (!block.visible) return null;
          if (typeof isCustomBlockType === 'function' && isCustomBlockType(block.type)) {
            return (
              <LayoutBlockWrapper
                key={block.id}
                block={block}
                label={blockLabel(block)}
                isPreview={preview.isPreview}
                selectedBlockId={preview.selectedBlockId}
                hoveredBlockId={preview.hoveredBlockId}
                onSelectBlock={preview.selectBlock}
              >
                <CustomLayoutBlock block={block} isPreview={preview.isPreview} />
              </LayoutBlockWrapper>
            );
          }
          if (block.type === 'fleet_stats') {
            if (!summary || !agents || agents.length === 0) return null;
            return (
              <LayoutBlockWrapper
                key={block.id}
                block={block}
                label={blockLabel(block)}
                isPreview={preview.isPreview}
                selectedBlockId={preview.selectedBlockId}
                hoveredBlockId={preview.hoveredBlockId}
                onSelectBlock={preview.selectBlock}
              >
                <FleetOverview
                  agents={agents}
                  summary={summary}
                  now={clock}
                  stateFilter={stateFilter}
                  onFilter={(bucket) => setStateFilter((prev) => (prev === bucket ? null : bucket))}
                  regionFilter={regionFilter}
                  onRegionFilter={(code) => setRegionFilter((prev) => (prev === code ? null : code))}
                />
              </LayoutBlockWrapper>
            );
          }
          if (block.type === 'region_distribution') {
            if (!agents || agents.length === 0) return null;
            return (
              <LayoutBlockWrapper
                key={block.id}
                block={block}
                label={blockLabel(block)}
                isPreview={preview.isPreview}
                selectedBlockId={preview.selectedBlockId}
                hoveredBlockId={preview.hoveredBlockId}
                onSelectBlock={preview.selectBlock}
              >
                <FleetInsights agents={agents} onOpen={openAgent} />
              </LayoutBlockWrapper>
            );
          }
          if (block.type === 'agent_table') {
            return (
              <LayoutBlockWrapper
                key={block.id}
                block={block}
                label={blockLabel(block)}
                collapsible={false}
                isPreview={preview.isPreview}
                selectedBlockId={preview.selectedBlockId}
                hoveredBlockId={preview.hoveredBlockId}
                onSelectBlock={preview.selectBlock}
                className="flex min-h-0 flex-1 flex-col"
              >
                {agentTableSection}
              </LayoutBlockWrapper>
            );
          }
          return null;
        })}
      </div>

      {agents?.filter(agent => agent.id === commandAgentId).map(agent => <AgentCommandsDialog key={agent.id} agent={agent} onClose={() => setCommandAgentId(null)} onCommandsLoaded={noteCommands} onUpdated={load} />)}
      {editing ? <AgentEditDrawer key={editing.id} agent={editing} onClose={() => { setEditing(null); void taxonomy.load(); }} onUpdated={() => { void load(); void taxonomy.load(); }} /> : null}

      <Modal isOpen={deleteTargets !== null} onClose={() => !deleting && setDeleteTargets(null)} isDismissable={!deleting} isKeyboardDismissDisabled={deleting} size="md" scrollBehavior="inside">
        <ModalContent>
          <ModalHeader>{t('batchRemoveTitle', { n: deleteTargets?.length ?? 0 })}</ModalHeader>
          <ModalBody>
            <p className="text-small text-default-500">{t('batchRemoveHint')}</p>
            <ul className="polaris-well polaris-divide max-h-72 overflow-y-auto">
              {deleteTargets?.map((agent) => <li key={agent.id} className="px-3 py-2.5"><p className="break-words text-small font-medium">{agent.name}</p>{deleteErrors[agent.id] ? <p role="alert" className="mt-1 text-tiny text-danger">{deleteErrors[agent.id]}</p> : null}</li>)}
            </ul>
          </ModalBody>
          <ModalFooter>
            <Button variant="light" autoFocus isDisabled={deleting} onPress={() => setDeleteTargets(null)}>{adminT('action.cancel')}</Button>
            <Button color="danger" isLoading={deleting} onPress={() => void confirmDelete()}>{adminT('action.delete')}</Button>
          </ModalFooter>
        </ModalContent>
      </Modal>

      <Modal isOpen={upgradeOpen} onClose={() => setUpgradeOpen(false)} size="md" scrollBehavior="inside">
        <ModalContent>
          <ModalHeader>{t('batchUpgradeTitle')}</ModalHeader>
          <ModalBody className="gap-4">
            <p className="text-small text-default-500">{t('batchUpgradeHint')}</p>

            <div>
              <p className="mb-1.5 text-tiny text-default-500">
                {t('batchUpgradeAffected', { n: upgradeTargets.length })}
              </p>
              <ul className="max-h-40 overflow-y-auto rounded-medium border border-divider divide-y divide-divider/60">
                {upgradeTargets.length === 0 ? (
                  <li className="px-3 py-2 text-tiny text-default-400">{t('batchUpgradeNone')}</li>
                ) : (
                  upgradeTargets.map((agent) => (
                    <li key={agent.id} className="truncate px-3 py-1.5 text-small">
                      {agent.name}
                    </li>
                  ))
                )}
              </ul>
            </div>

            {upgradeExcluded.length > 0 ? (
              <div>
                <p className="mb-1.5 text-tiny text-default-500">
                  {t('batchUpgradeExcluded', { n: upgradeExcluded.length })}
                </p>
                <ul className="max-h-40 overflow-y-auto rounded-medium border border-divider divide-y divide-divider/60">
                  {upgradeExcluded.map((agent) => {
                    const reason = batchEligibility(agent);
                    return (
                      <li key={agent.id} className="flex items-center gap-2 px-3 py-1.5">
                        <span className="min-w-0 truncate text-small text-default-400">{agent.name}</span>
                        <span className="ml-auto shrink-0 text-tiny text-warning">
                          {t(
                            agent.version_state !== 'behind' ? (agent.version_state === 'current' ? 'versionCurrent' : 'versionUnknown') : reason === 'paused'
                              ? 'batchExcludePaused'
                              : reason === 'unsupported'
                                ? 'batchExcludeUnsupported'
                                : 'batchExcludeOffline',
                          )}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ) : null}
          </ModalBody>
          <ModalFooter>
            <Button variant="light" autoFocus onPress={() => setUpgradeOpen(false)}>
              {adminT('action.cancel')}
            </Button>
            <Button
              color="warning"
              isLoading={batchRunning === 'upgrade'}
              isDisabled={upgradeTargets.length === 0 || batchRunning !== null}
              onPress={() => {
                const ids = upgradeTargets.map((agent) => agent.id);
                setUpgradeOpen(false);
                void runBatch('upgrade', ids);
              }}
            >
              {t('commandUpgrade')}
            </Button>
          </ModalFooter>
        </ModalContent>
      </Modal>
    </AdminPage>
  );
}

/** Compact GPU line for the fleet row: peak utilization, aggregate video memory, peak temperature. / 清单行的紧凑 GPU 行：利用率峰值、显存合计、温度峰值。 */
function GpuSummaryBadge({ agent, t, summary }: { agent: FleetAgent; t: ReturnType<typeof useTranslations<'admin.agents'>>; summary: GpuSummary }) {
  const tone = gpuTemperatureTone(summary.temp_c);
  const tempTone = tone === 'danger'
    ? 'text-danger-600 dark:text-danger-400'
    : tone === 'warning' ? 'text-warning-700 dark:text-warning-400' : 'text-default-500';
  const utilText = summary.util_pct === null ? null : `${summary.util_pct.toFixed(1)}%`;
  const memText = summary.mem_used_bytes === null && summary.mem_total_bytes === null
    ? null
    : `${formatBytes(summary.mem_used_bytes)} / ${formatBytes(summary.mem_total_bytes)}`;
  const hasLeadingMetric = utilText !== null || memText !== null;
  return (
    <Tooltip
      delay={300}
      closeDelay={0}
      placement="top-start"
      content={
        <div className="flex max-w-xs flex-col gap-1 py-1">
          {summary.lines.map(line => (
            <span key={line.index} className="flex flex-wrap items-baseline gap-x-2 font-mono text-[11.5px]">
              <span className="break-all text-[var(--polaris-ink-2)]">{line.name}</span>
              <span className="text-[var(--polaris-ink-3)]">
                {[
                  line.util_pct === null ? null : `${line.util_pct.toFixed(1)}%`,
                  line.mem_used_bytes === null && line.mem_total_bytes === null ? null : `${formatBytes(line.mem_used_bytes)} / ${formatBytes(line.mem_total_bytes)}`,
                  line.temp_c === null ? null : t('hardwareTemperatureValue', { value: formatOneDecimal(line.temp_c) }),
                ].filter(Boolean).join(' · ') || t('gpuSummaryNone')}
              </span>
            </span>
          ))}
        </div>
      }
    >
      <span
        tabIndex={0}
        className="inline-flex w-fit max-w-full cursor-default flex-wrap items-center gap-x-1.5 gap-y-0.5 text-tiny tabular-nums text-default-500 outline-none focus-visible:rounded-sm focus-visible:ring-1 focus-visible:ring-primary"
        aria-label={t('gpuSummaryFor', { name: agent.name })}
      >
        <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap font-medium text-[var(--polaris-ink-2)]">
          <Gpu size={12} className="shrink-0" aria-hidden="true" />
          {t('gpuSummaryLabel')}{summary.count > 1 ? ` ${summary.count}×` : ''}
        </span>
        {utilText ? <span className="whitespace-nowrap">{utilText}</span> : null}
        {memText ? (
          <>
            {utilText ? <span aria-hidden="true">·</span> : null}
            <span className="whitespace-nowrap">{memText}</span>
          </>
        ) : null}
        {summary.temp_c === null ? null : (
          <>
            {hasLeadingMetric ? <span aria-hidden="true">·</span> : null}
            <span className={clsx('inline-flex shrink-0 items-center gap-1 whitespace-nowrap', tempTone)}>
              {tone === 'normal' ? null : <AlertTriangle size={11} className="shrink-0" aria-hidden="true" />}
              {tone === 'normal' ? null : <span className="sr-only">{t('hardwareHighTemperature')}</span>}
              {t('hardwareTemperatureValue', { value: formatOneDecimal(summary.temp_c) })}
            </span>
          </>
        )}
      </span>
    </Tooltip>
  );
}

function AgentRow({
  visibilityEnabled,
  onVisibility,
  taxonomyLabel,
  agent,
  t,
  selected,
  onToggle,
  busy,
  updating,
  onEdit,
  latestVersion,
  onCommandsLoaded,
  onUpdated,
  onOpen,
  onOpenCommands,
  onRemove,
  showLatency,
}: {
  visibilityEnabled: boolean;
  onVisibility: () => void;
  agent: FleetAgent;
  taxonomyLabel: string;
  /**
   * Scoped translator, passed down rather than re-created.
   *
   * Typed as the intersection use-intl returns — a callable with message-key
   * helpers. A bare `(key) => string` rejects the real translator because the
   * library type carries the namespace and the rich/plain overloads.
   * 类型必须保留 use-intl 的调用签名和 helper，不能用裸函数类型。
   */
  t: ReturnType<typeof useTranslations<'admin.agents'>>;
  selected: boolean;
  onToggle: () => void;
  busy: boolean;
  updating: UpgradeProgress['state'] | null;
  onEdit: () => void;
  latestVersion: string | null;
  onCommandsLoaded: (id: string, commands: AgentCommandRecord[]) => void;
  onUpdated: () => void;
  onOpen: () => void;
  onOpenCommands: () => void;
  onRemove: () => void;
  /** Whether the latency cell renders; the header hides it in step. / 是否渲染延迟单元格；表头同步隐藏。 */
  showLatency: boolean;
}) {
  const present = useIsPresent();
  const adminT = useTranslations('admin');
  const needsInstall = agent.last_reported_at === null;
  /*
    Liveness, with "never reported" as its own state.

    A fresh enrollment has not sent a frame yet; showing that as offline would
    send an operator looking for a fault in a machine that is still installing.

    “从未上报”是独立在线状态：新注册的 Agent 可能还在安装，尚未发送首帧；
    将其显示为离线会误导操作人员排查尚不存在的故障。
  */
  const state: 'online' | 'offline' | 'never' | 'paused' = !agent.active
    ? 'paused'
    : agent.online === true
      ? 'online'
      : agent.online === false
        ? 'offline'
        : 'never';

  const stateTone: Tone = state === 'online' ? 'up' : state === 'offline' ? 'down' : 'idle';
  const stateLabel = t(
    state === 'online' ? 'stateOnline' : state === 'offline' ? 'stateOffline' : state === 'never' ? 'stateNever' : 'statePaused',
  );

  const memPercent = percentOf(agent.mem_used, agent.mem_total);
  const diskPercent = percentOf(agent.disk_used, agent.disk_total);
  const latencyMs = agentLatencyMs(agent);
  const country = countryOf(agent.region);
  const place = placeOf(agent.region);
  const gpu = useMemo(() => gpuSummary(agent.gpus_json), [agent.gpus_json]);

  /*
    1m load against the core count: the absolute number means nothing without
    knowing how many cores are carrying it. The dot carries the verdict, the
    digits the detail.
    1 分钟负载需对照核心数才有意义：圆点给出结论，数字给出细节。
  */
  const loadPerCore = agent.load_1 !== null && Number.isFinite(agent.load_1) && agent.cpu_cores ? agent.load_1 / agent.cpu_cores : null;

  const uptimeCompact = formatUptimeCompact(agent.uptime_sec);
  const uptimeFull = formatUptimeFull(agent.uptime_sec);

  return (
    <motion.tr
      inert={!present}
      aria-hidden={!present || undefined}
      layout="position"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ layout: NAV_TRANSITION, opacity: FEEDBACK_TRANSITION }}
      className={clsx(
        'group border-b border-[var(--polaris-line-soft)] transition-colors last:border-0 hover:bg-primary/[0.025]',
        selected && 'bg-primary/[0.04]',
        !agent.active && 'text-default-400',
      )}
    >
      <td className="px-3 py-3">
        <Checkbox
          size="sm"
          aria-label={t('selectOne', { name: agent.name })}
          isSelected={selected}
          onChange={onToggle}
          classNames={{ base: 'm-0' }}
        />
      </td>

      <td className="max-w-[20rem] px-3 py-3">
        <div className="flex min-w-0 items-center gap-3">
            <OsBadge os={agent.os} badge={state === 'online' ? 'up' : state === 'offline' ? 'down' : state === 'never' ? 'idle' : undefined} />
            <div className="flex min-w-0 flex-col">
              <div className="flex min-w-0 items-center gap-1.5">
                <button
                  type="button"
                  onClick={onOpen}
                  className="truncate text-left font-medium transition-colors hover:text-primary"
                >
                  {agent.name}
                </button>
                {updating ? (
                  <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-primary/25 bg-primary/[0.06] px-1.5 text-[11px] font-medium text-primary">
                    <Loader2 size={10} className="animate-spin" aria-hidden="true" />
                    {updating === 'leased' ? t('updateInProgress') : `${t('command_upgrade')} · ${t('commandQueued')}`}
                  </span>
                ) : null}
                {state !== 'online' && !updating ? (
                  <StatusPill
                    className="h-[18px] shrink-0 px-1.5 text-[11px]"
                    tone={stateTone}
                    label={stateLabel}
                    pulse={state === 'offline'}
                  />
                ) : null}
                {!needsInstall ? (
                  <AgentVersionPopover compact agent={agent} latestVersion={latestVersion} onCommandsLoaded={onCommandsLoaded} onUpdated={onUpdated} />
                ) : null}
              </div>
              {/* The secondary line carries what identifies the host: where it
                  is, and its address. It is what an operator matches a name
                  against when the name is wrong.
                  第二行显示位置和地址等主机标识，名称有误时可据此核对。 */}
              <span className="flex min-w-0 items-center gap-1.5 text-[11.5px] text-default-400">
                {agent.region ? <CountryFlag code={country} size={13} /> : null}
                <span className="truncate">
                  {[place, agent.public_ip ?? agent.public_ipv6, agent.region ? null : agent.os]
                    .filter(Boolean)
                    .join(' · ') || agent.isp || '—'}
                </span>
              </span>
              {agent.active && agent.is_public === 1 && needsInstall ? <span className="truncate text-tiny text-default-500">{t('publicAfterFirstReport')}</span> : null}
              {taxonomyLabel ? <span className="truncate text-tiny text-default-500">{taxonomyLabel}</span> : null}
              {gpu ? <GpuSummaryBadge agent={agent} t={t} summary={gpu} /> : null}
              {visibilityEnabled && agent.is_public !== 1 ? <span className="flex items-center gap-1 text-tiny text-default-500"><EyeOff size={12} />{adminT('list.private')}</span> : null}
            </div>
          </div>
      </td>

      {[agent.cpu_usage, memPercent, diskPercent].map((value, index) => (
        <td key={index} className="hidden w-28 px-3 py-3 xl:table-cell">
          {value === null || !Number.isFinite(value) ? (
            <span className="text-default-400">—</span>
          ) : (
            <span className="flex flex-col gap-1">
              <span className="text-tiny font-semibold tabular-nums">{formatPercent(value)}</span>
              <Meter value={value} tone={loadTone(value) === 'up' ? 'primary' : loadTone(value)} />
            </span>
          )}
        </td>
      ))}

      <td className="hidden px-3 py-3 whitespace-nowrap text-tiny lg:table-cell">
        {agent.load_1 === null || !Number.isFinite(agent.load_1) ? (
          <span className="text-default-400">—</span>
        ) : (
          <span
            className="inline-flex items-center gap-1.5 font-mono tabular-nums"
            title={t('loadTooltip', { load: agent.load_1.toFixed(2), cores: agent.cpu_cores ?? '?' })}
          >
            <span
              aria-hidden="true"
              className={clsx(
                'h-1.5 w-1.5 shrink-0 rounded-full',
                loadPerCore === null ? 'bg-default-300'
                  : loadPerCore < 0.7 ? 'bg-success'
                  : loadPerCore < 1.0 ? 'bg-warning'
                  : 'bg-danger',
              )}
            />
            {agent.load_1.toFixed(2)}
          </span>
        )}
      </td>

      <td className="hidden px-3 py-3 whitespace-nowrap text-tiny xl:table-cell">
        {agent.uptime_sec === null || agent.uptime_sec <= 0 ? (
          <span className="text-default-400">—</span>
        ) : (
          <span className="polaris-num" title={uptimeFull}>
            {uptimeCompact}
          </span>
        )}
      </td>

      {showLatency ? (
        <td className="hidden w-24 px-3 py-3 whitespace-nowrap text-tiny xl:table-cell">
          {agentLatencyPaused(agent) ? (
            <span className="text-[var(--polaris-ink-2)]">{t('latencyProbePaused')}</span>
          ) : latencyMs === null ? (
            <span className="text-default-400">—</span>
          ) : (
            <span className="font-mono font-semibold tabular-nums text-[var(--polaris-ink-2)]">
              {`${Math.round(latencyMs)} ms`}
            </span>
          )}
        </td>
      ) : null}

      <td className="hidden px-3 py-3 whitespace-nowrap text-tiny text-default-500 lg:table-cell">
        <span className="flex items-center gap-1.5">
          <span
            className={clsx(
              'h-1.5 w-1.5 rounded-full',
              state === 'online' ? 'polaris-live bg-success' : state === 'offline' ? 'bg-danger' : 'bg-default-300',
            )}
          />
          {formatAgo(agent.stale_for_sec, t)}
        </span>
      </td>

      <td className="hidden px-3 py-3 whitespace-nowrap text-tiny text-default-500 lg:table-cell">
        {agent.probe_target_count > 0 ? (
          <span className="tabular-nums">{agent.probe_target_count}</span>
        ) : (
          <span className="text-default-400">—</span>
        )}
      </td>

      <td className="px-3 py-3">
        <div className="flex items-center justify-end gap-0.5">
          {needsInstall ? (
            <Button
              size="sm"
              variant="bordered"
              radius="full"
              startContent={<Download size={13} className="shrink-0 text-primary" aria-hidden="true" />}
              className="mr-1 h-7 min-w-0 gap-1.5 border-[var(--polaris-line-strong)] bg-[var(--polaris-card)] px-2.5 text-[12px] font-medium text-[var(--polaris-ink)] shadow-[0_1px_2px_rgb(0_0_0/0.04)] transition-colors hover:border-[var(--polaris-ink-3)] hover:bg-[var(--polaris-hover)]"
              onPress={onOpen}
            >
              {t('install')}
            </Button>
          ) : (
            <Button isIconOnly size="sm" variant="light" aria-label={t('viewDetail')} onPress={onOpen}>
              <Eye size={15} />
            </Button>
          )}
          <Button
            isIconOnly
            size="sm"
            variant="light"
            aria-label={t('editTitle')}
            isDisabled={busy}
            onPress={onEdit}
          >
            <Pencil size={15} />
          </Button>
          <Dropdown placement="bottom-end">
            <DropdownTrigger><Button isIconOnly size="sm" variant="light" aria-label={t('moreActions')} isDisabled={busy}><MoreHorizontal size={16} /></Button></DropdownTrigger>
            <DropdownMenu aria-label={t('moreActions')}>
              {visibilityEnabled ? <DropdownItem key="visibility" startContent={agent.is_public === 1 ? <EyeOff size={15} /> : <Eye size={15} />} onPress={onVisibility}>{adminT(agent.is_public === 1 ? 'action.hideFromPublic' : 'action.showOnPublic')}</DropdownItem> : null}
              {!needsInstall ? <DropdownItem key="commands" startContent={<SquareTerminal size={15} />} onPress={onOpenCommands}>{t('sectionCommands')}</DropdownItem> : null}
              <DropdownItem key="remove" showDivider className="text-danger" color="danger" startContent={<Trash2 size={15} />} onPress={onRemove}>{t('remove')}</DropdownItem>
            </DropdownMenu>
          </Dropdown>
        </div>
      </td>
    </motion.tr>
  );
}
