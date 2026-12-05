import { requestJson } from '@/api/client';
import { useApiErrorMessage } from '@/api/useApiErrorMessage';
import { HistoryNotice } from '@/components/charts/HistoryNotice';
import { TrendChart, type TrendPoint } from '@/components/charts/TrendChart';
import { CustomLayoutBlock } from '@/components/layout/CustomLayoutBlocks';
import { LayoutBlockWrapper } from '@/components/layout/LayoutBlockWrapper';
import { COUNTRY_CENTRES, countryCode, regionLabel } from '@/components/servers/geo';
import { CountryFocusMap } from '@/components/servers/MapView';
import '@/components/servers/servers.css';
import { OutboundLatencyCard } from '@/components/servers/OutboundLatencyCard';
import { IpStackBadges } from '@/components/servers/SegmentedBar';
import { ServerBillingQuotaCard } from '@/components/servers/ServerBillingQuotaCard';
import { Meter, Ring } from '@/components/ui/MetricMeters';
import { Drawer, Modal } from '@/components/ui/MotionOverlays';
import { Segmented } from '@/components/ui/Segmented';
import { toast } from '@/components/ui/toast';
import { usePreviewInteraction } from '@/config/preview-draft';
import { useLocale } from '@/i18n/IntlProvider';
import { isCustomBlockType, normalizePageLayout, type PageLayoutBlock } from '@/lib/page-layout';
import { loadTone, percentOf } from '@/lib/resource-metrics';
import type { Tone } from '@/types/tone';
import { Button, DrawerBody, DrawerContent, DrawerHeader, ModalBody, ModalContent, ModalFooter, ModalHeader, Skeleton } from '@heroui/react';
import clsx from 'clsx';
import {
  Activity,
  AlertTriangle,
  ArrowUpCircle,
  ArrowUpRight,
  ChartSpline,
  Cpu,
  HardDrive,
  Info,
  Loader2,
  MemoryStick,
  Network,
  Pause,
  Pencil,
  Play,
  Plus,
  RadioTower,
  RefreshCw,
  SearchCheck,
  SquareTerminal,
  Trash2,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { useTranslations } from 'use-intl';
import { EmptyState, KeyValueList } from '../components/ConsolePrimitives';
import { CountryFlag, countryOf } from '../components/CountryFlag';
import { OsBadge } from '../components/OsBadge';
import { formatBytes, formatClock, formatRate } from '../format';
import { AdminPage } from '../layout/AdminPage';
import { MonitorForm } from '../monitors/MonitorForm';
import { StatusPill } from '../monitors/MonitorIndicators';
import { parseOptions } from '../monitors/options';
import type { OverviewMonitor } from '../monitors/types';
import { usePanelLayout } from '../settings/panel-layouts-api';
import { useConsoleRefreshInterval, useOverview } from '../useConsoleData';
import { AgentCommandsDialog } from './AgentCommandsDialog';
import { AgentContainersCard } from './AgentContainersCard';
import { AgentEditDrawer } from './AgentEditDrawer';
import { AgentHardwareCards } from './AgentHardwareCards';
import { AgentManagementGate } from './AgentManagementGate';
import { agentsApi } from './api';
import { useAgentTaxonomy } from './Taxonomy';
import type { AgentDetailResponse, AgentMount, FleetAgent } from './types';

type HistoryRange = '1h' | '6h' | '24h';
const RANGE_SECS: Record<HistoryRange, number> = { '1h': 3600, '6h': 21600, '24h': 86400 };

type AgentAlertRuleOption = {
  enabled?: boolean;
  threshold?: number;
  duration_sec?: number;
  recovery_pct?: number;
};

type MonitorOptionsShape = {
  alerts?: Partial<Record<'cpu' | 'memory' | 'disk' | 'load', AgentAlertRuleOption>>;
  check_source?: { type?: string; agent_id?: string };
  check_sources?: Array<{ type?: string; agent_id?: string }>;
};

function formatPercent(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  return `${value.toFixed(1)}%`;
}

function formatUptime(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) return '—';
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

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

function usedPercent(mount: AgentMount): number | null {
  if (Number.isFinite(mount.used_percent)) return mount.used_percent;
  return percentOf(mount.used, mount.total);
}

/** 后台全页主机详情，支持按 admin_agent_detail 布局动态编排与预览。 */
export function AgentDetailPage() {
  return (
    <AgentManagementGate>
      <AgentDetailContent />
    </AgentManagementGate>
  );
}

function AgentDetailContent() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const t = useTranslations('admin.agents');
  const adminT = useTranslations('admin');
  const presT = useTranslations('presentation');
  const apiErrorMessage = useApiErrorMessage();
  const { locale } = useLocale();
  const refreshInterval = useConsoleRefreshInterval();
  const taxonomy = useAgentTaxonomy();
  const overview = useOverview();

  const panelLayout = usePanelLayout('admin_agent_detail');
  const preview = usePreviewInteraction('admin_agent_detail');
  const effectiveLayout = useMemo(
    () => normalizePageLayout('admin_agent_detail', preview.draft?.pageLayout ?? panelLayout),
    [preview.draft?.pageLayout, panelLayout],
  );
  const blocks = effectiveLayout.detail?.blocks ?? [];

  const [detail, setDetail] = useState<AgentDetailResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [range, setRange] = useState<HistoryRange>('24h');
  const [editOpen, setEditOpen] = useState(false);
  const [editingMonitor, setEditingMonitor] = useState<OverviewMonitor | null>(null);
  const [commandsOpen, setCommandsOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const requestRef = useRef<AbortController | null>(null);

  const load = useCallback(async (silent = false) => {
    if (!id) return;
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    if (!silent) setLoading(true);
    try {
      const response = await agentsApi.agentDetail(id, controller.signal);
      if (controller.signal.aborted) return;
      setDetail(response);
      setError('');
    } catch (reason) {
      if (controller.signal.aborted) return;
      setError(apiErrorMessage(reason));
    } finally {
      if (!controller.signal.aborted) setLoading(false);
      if (requestRef.current === controller) requestRef.current = null;
    }
  }, [id, apiErrorMessage]);

  useEffect(() => {
    void load(false);
    const timer = window.setInterval(() => {
      if (!requestRef.current) void load(true);
    }, refreshInterval);
    return () => {
      window.clearInterval(timer);
      requestRef.current?.abort();
    };
  }, [load, refreshInterval]);

  const agent: FleetAgent | null = detail?.agent ?? null;
  const mounts = detail?.mounts ?? agent?.mounts ?? [];
  const interfaces = detail?.interfaces ?? agent?.interfaces ?? [];

  const { linkedHostMonitors, mountedProbeMonitors } = useMemo(() => {
    const all = overview.data?.monitors ?? [];
    if (!agent) {
      return {
        linkedHostMonitors: [] as OverviewMonitor[],
        mountedProbeMonitors: [] as Array<{ monitor: OverviewMonitor; isMultiNode: boolean }>,
      };
    }
    const host: OverviewMonitor[] = [];
    const probes: Array<{ monitor: OverviewMonitor; isMultiNode: boolean }> = [];
    for (const monitor of all) {
      if (monitor.type === 'agent' && monitor.agent_id === agent.id) {
        host.push(monitor);
        continue;
      }
      if (monitor.type === 'agent') continue;
      const opts = parseOptions<MonitorOptionsShape>(monitor.options_json);
      const viaSingle =
        (monitor.source === 'agent' && monitor.source_id === agent.id) ||
        (opts.check_source?.type === 'agent' && opts.check_source.agent_id === agent.id);
      const viaMulti =
        Array.isArray(opts.check_sources) &&
        opts.check_sources.some((node) => node?.type === 'agent' && node.agent_id === agent.id);
      if (viaSingle || viaMulti) {
        probes.push({ monitor, isMultiNode: viaMulti });
      }
    }
    return { linkedHostMonitors: host, mountedProbeMonitors: probes };
  }, [overview.data?.monitors, agent]);

  const filteredHistory = useMemo(() => {
    const pts = detail?.history ?? [];
    if (!pts.length) return [];
    const maxTs = pts[pts.length - 1].ts;
    const cutoff = maxTs - RANGE_SECS[range];
    return pts.filter((point) => point.ts >= cutoff);
  }, [detail?.history, range]);

  const cpuSeries = useMemo<TrendPoint[]>(
    () => filteredHistory.map((p) => ({ t: p.ts, value: p.cpu })),
    [filteredHistory],
  );
  const memSeries = useMemo<TrendPoint[]>(
    () => filteredHistory.map((p) => ({ t: p.ts, value: p.mem_pct })),
    [filteredHistory],
  );
  const netDownSeries = useMemo<TrendPoint[]>(
    () => filteredHistory.map((p) => ({ t: p.ts, value: p.net_down })),
    [filteredHistory],
  );
  const netUpSeries = useMemo<TrendPoint[]>(
    () => filteredHistory.map((p) => ({ t: p.ts, value: p.net_up })),
    [filteredHistory],
  );

  const issueCommand = async (action: 're_report' | 'check_update' | 'upgrade' | 'restart') => {
    if (!agent || busy !== null) return;
    setBusy(action);
    try {
      await agentsApi.issueCommand(agent.id, action);
      toast.success(t('commandQueued'));
      await load(true);
    } catch (reason) {
      toast.error(apiErrorMessage(reason));
    } finally {
      setBusy(null);
    }
  };

  const toggleActive = async () => {
    if (!agent || busy !== null) return;
    setBusy('toggle');
    try {
      await agentsApi.setAgentActive(agent.id, !agent.active);
      toast.success(t('savedToast'));
      await load(true);
    } catch (reason) {
      toast.error(apiErrorMessage(reason));
    } finally {
      setBusy(null);
    }
  };

  const confirmDelete = async () => {
    if (!agent || busy !== null) return;
    setBusy('delete');
    try {
      await agentsApi.removeAgent(agent.id);
      toast.success(t('removedToast'));
      navigate('/admin/agents', { replace: true });
    } catch (reason) {
      toast.error(apiErrorMessage(reason));
      setBusy(null);
    }
  };

  const createHostMonitor = async () => {
    if (!agent || busy !== null) return;
    setBusy('create-monitor');
    try {
      await requestJson('/api/monitors', {
        method: 'POST',
        body: JSON.stringify({
          name: agent.name,
          type: 'agent',
          target: '',
          agent_id: agent.id,
          is_public: agent.is_public === 1,
        }),
      });
      toast.success(t('syncMonitorCreated'));
      await Promise.all([overview.mutate(), load(true)]);
    } catch (reason) {
      toast.error(apiErrorMessage(reason));
    } finally {
      setBusy(null);
    }
  };

  const monitorStatusMeta = (monitor: OverviewMonitor): { tone: Tone; label: string } => {
    if (!monitor.active) return { tone: 'idle', label: t('statePaused') };
    if (monitor.st === 1) return { tone: 'up', label: t('monitorStatusUp') };
    if (monitor.st === 2) return { tone: 'warn', label: t('monitorStatusWarn') };
    if (monitor.st === 0) return { tone: 'down', label: t('monitorStatusDown') };
    return { tone: 'idle', label: t('monitorStatusPending') };
  };

  const blockLabel = (block: PageLayoutBlock) => {
    if (typeof block.props?.title === 'string' && block.props.title.trim()) return block.props.title.trim();
    if (typeof block.props?.label === 'string' && block.props.label.trim()) return block.props.label.trim();
    switch (block.type) {
      case 'header_identity': return agent?.name ?? adminT('themes.layoutEditor.blocks.header_identity');
      case 'admin_actions': return adminT('themes.layoutEditor.blocks.admin_actions');
      case 'live_gauges': return adminT('themes.layoutEditor.blocks.live_gauges');
      case 'history_charts': return adminT('themes.layoutEditor.blocks.history_charts');
      case 'billing_quota': return adminT('themes.layoutEditor.blocks.billing_quota');
      case 'outbound_latency': return adminT('themes.layoutEditor.blocks.outbound_latency');
      case 'hardware_sensors': return adminT('themes.layoutEditor.blocks.hardware_sensors');
      case 'containers': return adminT('themes.layoutEditor.blocks.containers');
      case 'network_mounts': return adminT('themes.layoutEditor.blocks.network_mounts');
      case 'system_meta_map': return adminT('themes.layoutEditor.blocks.system_meta_map');
      case 'custom_notice': return adminT('themes.layoutEditor.customBlocks.custom_notice');
      case 'custom_markdown': return adminT('themes.layoutEditor.customBlocks.custom_markdown');
      case 'custom_html': return adminT('themes.layoutEditor.customBlocks.custom_html');
      case 'divider': return adminT('themes.layoutEditor.customBlocks.divider');
      default: return block.type;
    }
  };

  const pageTitle = agent?.name ?? t('title');
  const pageActions = !preview.isPreview ? (
    <Button
      isIconOnly
      size="sm"
      variant="light"
      aria-label={t('refresh')}
      onPress={() => void load(false)}
    >
      <RefreshCw size={15} />
    </Button>
  ) : undefined;

  if (loading && !agent) {
    return (
      <AdminPage title={pageTitle} back={{ href: '/admin/agents', label: t('title') }} actions={pageActions}>
        <div className="flex flex-col gap-4">
          <Skeleton className="h-24 rounded-xl" />
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <Skeleton className="h-28 rounded-xl" />
            <Skeleton className="h-28 rounded-xl" />
            <Skeleton className="h-28 rounded-xl" />
          </div>
          <Skeleton className="h-64 rounded-xl" />
        </div>
      </AdminPage>
    );
  }

  if (!agent) {
    return (
      <AdminPage title={t('title')} back={{ href: '/admin/agents', label: t('title') }} actions={pageActions}>
        <EmptyState
          title={error || t('emptyTitle')}
          action={
            <Button size="sm" variant="flat" onPress={() => void load(false)}>
              {adminT('action.retry')}
            </Button>
          }
        />
      </AdminPage>
    );
  }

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
  const country = countryCode(agent.region);
  const centre = country ? COUNTRY_CENTRES[country] : undefined;
  const canCommand = agent.active && agent.online === true && agent.capabilities?.includes('commands');

  const renderBlock = (block: PageLayoutBlock) => {
    if (!block.visible) return null;

    if (isCustomBlockType(block.type)) {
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

    if (block.type === 'header_identity') {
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
        >
          <header className="polaris-card flex flex-wrap items-center gap-4 p-5">
            <div className="flex min-w-0 flex-1 items-center gap-3.5">
              <OsBadge os={agent.os} />
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="truncate text-[18px] font-semibold tracking-[-0.015em] text-[var(--polaris-ink)]">
                    {agent.name}
                  </h2>
                  <StatusPill tone={stateTone} label={stateLabel} pulse={state === 'offline'} />
                  <IpStackBadges hasIpv4={Boolean(agent.public_ip)} hasIpv6={Boolean(agent.public_ipv6)} />
                </div>
                <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12.5px] text-[var(--polaris-ink-3)]">
                  {agent.region ? (
                    <span className="inline-flex items-center gap-1">
                      <CountryFlag code={countryOf(agent.region)} size={13} />
                      <span>{regionLabel(agent.region, locale) ?? agent.region}</span>
                    </span>
                  ) : null}
                  {agent.public_ip ? <span className="font-mono">{agent.public_ip}</span> : null}
                  {agent.isp ? <span>{agent.isp}</span> : null}
                  {agent.version ? <span className="font-mono">v{agent.version}</span> : null}
                </p>
              </div>
            </div>
            <dl className="grid grid-cols-3 gap-x-6 gap-y-1 text-right max-sm:w-full max-sm:text-left">
              <div>
                <dt className="text-[11.5px] text-[var(--polaris-ink-4)]">{t('fieldUptime')}</dt>
                <dd className="polaris-num mt-0.5 text-[14px] font-semibold text-[var(--polaris-ink)]">{formatUptime(agent.uptime_sec)}</dd>
              </div>
              <div>
                <dt className="text-[11.5px] text-[var(--polaris-ink-4)]">{t('fieldLoad')}</dt>
                <dd className="polaris-num mt-0.5 text-[14px] font-semibold text-[var(--polaris-ink)]">{agent.load_1 !== null ? agent.load_1.toFixed(2) : '—'}</dd>
              </div>
              <div>
                <dt className="text-[11.5px] text-[var(--polaris-ink-4)]">{t('colReport')}</dt>
                <dd className="polaris-num mt-0.5 text-[14px] font-semibold text-[var(--polaris-ink)]">{formatAgo(agent.stale_for_sec, t)}</dd>
              </div>
            </dl>
          </header>
        </LayoutBlockWrapper>
      );
    }

    if (block.type === 'admin_actions') {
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
        >
          <div className="flex flex-col gap-3">
            <section className="polaris-card flex flex-wrap items-center gap-2 p-3.5">
              <Button size="sm" variant="flat" startContent={<Pencil size={14} />} onPress={() => setEditOpen(true)}>
                {t('editTitle')}
              </Button>
              <Button size="sm" variant="flat" startContent={<SquareTerminal size={14} />} isDisabled={agent.last_reported_at === null} onPress={() => setCommandsOpen(true)}>
                {t('sectionCommands')}
              </Button>
              <Button size="sm" variant="flat" startContent={<RefreshCw size={14} />} isDisabled={!canCommand || busy !== null} isLoading={busy === 're_report'} onPress={() => void issueCommand('re_report')}>
                {t('commandReReport')}
              </Button>
              <Button size="sm" variant="flat" startContent={<SearchCheck size={14} />} isDisabled={!canCommand || busy !== null} isLoading={busy === 'check_update'} onPress={() => void issueCommand('check_update')}>
                {t('commandCheckUpdate')}
              </Button>
              {agent.version_state === 'behind' ? (
                <Button size="sm" color="warning" variant="flat" startContent={<ArrowUpCircle size={14} />} isDisabled={!canCommand || busy !== null} isLoading={busy === 'upgrade'} onPress={() => void issueCommand('upgrade')}>
                  {t('commandUpgrade')}
                </Button>
              ) : null}
              <Button size="sm" variant="flat" startContent={agent.active ? <Pause size={14} /> : <Play size={14} />} isDisabled={busy !== null} isLoading={busy === 'toggle'} onPress={() => void toggleActive()}>
                {agent.active ? adminT('action.pause') : adminT('action.resume')}
              </Button>
              <Button size="sm" color="danger" variant="light" className="ml-auto" startContent={<Trash2 size={14} />} isDisabled={busy !== null} onPress={() => setDeleteOpen(true)}>
                {t('remove')}
              </Button>
            </section>

            <section className="polaris-card flex flex-col gap-3 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="flex items-center gap-2 text-[13.5px] font-semibold text-[var(--polaris-ink)]">
                  <Activity size={15} className="text-[var(--polaris-ink-4)]" aria-hidden="true" />
                  {t('linkedMonitorsTitle')}
                </h3>
                <Link
                  to="/admin"
                  className="inline-flex items-center gap-1 text-[12px] font-medium text-primary hover:underline"
                >
                  {t('syncMonitorOpenList')}
                  <ArrowUpRight size={13} aria-hidden="true" />
                </Link>
              </div>

              <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                {/* Linked Host Monitors & Resource Alerts / 关联主机监控 & 资源告警 */}
                <div className="polaris-well flex flex-col gap-2.5 rounded-xl p-3.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[12px] font-medium text-[var(--polaris-ink-2)]">
                      {t('linkedHostMonitorTitle')}
                    </span>
                    <span className="polaris-num text-[11.5px] text-[var(--polaris-ink-4)]">
                      {linkedHostMonitors.length}
                    </span>
                  </div>
                  {linkedHostMonitors.length > 0 ? (
                    <div className="flex flex-col gap-2">
                      {linkedHostMonitors.map((monitor) => {
                        const status = monitorStatusMeta(monitor);
                        const opts = parseOptions<MonitorOptionsShape>(monitor.options_json);
                        const activeAlerts = (['cpu', 'memory', 'disk', 'load'] as const)
                          .map((key) => {
                            const rule = opts.alerts?.[key];
                            if (!rule?.enabled || typeof rule.threshold !== 'number') return null;
                            return {
                              key,
                              label: adminT(`form.agentAlert.${key}`),
                              text: key === 'load' ? `${rule.threshold}` : `${rule.threshold}%`,
                            };
                          })
                          .filter((item): item is { key: 'cpu' | 'memory' | 'disk' | 'load'; label: string; text: string } => item !== null);
                        return (
                          <div
                            key={monitor.id}
                            className="flex flex-col gap-1.5 rounded-lg border border-[var(--polaris-line-soft)] bg-[var(--polaris-card)] px-3 py-2.5"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <Link
                                to="/admin"
                                className="min-w-0 truncate text-[12.5px] font-medium text-[var(--polaris-ink)] hover:text-primary hover:underline"
                              >
                                {monitor.name}
                              </Link>
                              <div className="flex shrink-0 items-center gap-1.5">
                                <span className="rounded-md bg-[var(--polaris-well)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--polaris-ink-3)]">
                                  {monitor.is_public === 1 ? t('visibilityPublic') : t('visibilityPrivate')}
                                </span>
                                <StatusPill tone={status.tone} label={status.label} />
                                <Button
                                  size="sm"
                                  isIconOnly
                                  variant="light"
                                  className="h-6 w-6 min-w-6"
                                  aria-label={adminT('action.edit')}
                                  isDisabled={preview.isPreview}
                                  onPress={() => setEditingMonitor(monitor)}
                                >
                                  <Pencil size={12} />
                                </Button>
                              </div>
                            </div>
                            <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--polaris-ink-3)]">
                              {activeAlerts.length > 0 ? (
                                activeAlerts.map((rule) => (
                                  <span
                                    key={rule.key}
                                    className="polaris-num rounded bg-[var(--polaris-well)] px-1.5 py-0.5 text-[var(--polaris-ink-2)]"
                                  >
                                    {rule.label} ≥ {rule.text}
                                  </span>
                                ))
                              ) : (
                                <span className="text-[var(--polaris-ink-4)]">{t('linkedHostAlertNone')}</span>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-dashed border-[var(--polaris-line)] px-3 py-2.5">
                      <p className="text-[12px] text-[var(--polaris-ink-3)]">{t('linkedHostMonitorEmpty')}</p>
                      <Button
                        size="sm"
                        variant="flat"
                        color="primary"
                        startContent={<Plus size={13} />}
                        isLoading={busy === 'create-monitor'}
                        isDisabled={busy !== null || preview.isPreview}
                        onPress={() => void createHostMonitor()}
                      >
                        {t('linkedHostMonitorCreate')}
                      </Button>
                    </div>
                  )}
                </div>

                {/* Mounted Remote Probe Tasks / 挂载的远程拨测任务 */}
                <div className="polaris-well flex flex-col gap-2.5 rounded-xl p-3.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-[12px] font-medium text-[var(--polaris-ink-2)]">
                      <RadioTower size={13} className="text-[var(--polaris-ink-4)]" aria-hidden="true" />
                      {t('mountedProbesTitle')}
                    </span>
                    <span className="polaris-num text-[11.5px] text-[var(--polaris-ink-4)]">
                      {mountedProbeMonitors.length}
                    </span>
                  </div>
                  {mountedProbeMonitors.length > 0 ? (
                    <div className="flex flex-col gap-1.5">
                      {mountedProbeMonitors.map(({ monitor, isMultiNode }) => {
                        const status = monitorStatusMeta(monitor);
                        const latencyText = monitor.checked_at > 0 && Number.isFinite(monitor.v) && monitor.v > 0
                          ? `${Math.round(monitor.v)} ms`
                          : '—';
                        return (
                          <div
                            key={monitor.id}
                            className="flex items-center justify-between gap-2 rounded-lg border border-[var(--polaris-line-soft)] bg-[var(--polaris-card)] px-3 py-2 transition-colors hover:border-[var(--polaris-line)]"
                          >
                            <button
                              type="button"
                              disabled={preview.isPreview}
                              onClick={() => setEditingMonitor(monitor)}
                              className="flex min-w-0 flex-1 items-center gap-2 text-left disabled:cursor-default"
                            >
                              <span className="shrink-0 rounded bg-[var(--polaris-well)] px-1.5 py-0.5 font-mono text-[10.5px] font-medium uppercase text-[var(--polaris-ink-3)]">
                                {monitor.type}
                              </span>
                              <span className="truncate text-[12.5px] font-medium text-[var(--polaris-ink)] hover:text-primary">
                                {monitor.name}
                              </span>
                              {isMultiNode ? (
                                <span className="shrink-0 rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                                  {t('mountedProbeMultiNode')}
                                </span>
                              ) : null}
                            </button>
                            <div className="flex shrink-0 items-center gap-1.5">
                              <span className="polaris-num text-[11.5px] text-[var(--polaris-ink-3)]">{latencyText}</span>
                              <StatusPill tone={status.tone} label={status.label} />
                              <Button
                                size="sm"
                                isIconOnly
                                variant="light"
                                className="h-6 w-6 min-w-6"
                                aria-label={adminT('action.edit')}
                                isDisabled={preview.isPreview}
                                onPress={() => setEditingMonitor(monitor)}
                              >
                                <Pencil size={12} />
                              </Button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <p className="rounded-lg border border-dashed border-[var(--polaris-line)] px-3 py-2.5 text-[12px] text-[var(--polaris-ink-4)]">
                      {t('mountedProbesEmpty')}
                    </p>
                  )}
                </div>
              </div>
            </section>
          </div>
        </LayoutBlockWrapper>
      );
    }

    if (block.type === 'live_gauges') {
      const items = [
        { key: 'cpu', label: t('colCpu'), value: agent.cpu_usage, icon: <Cpu size={16} />, sub: agent.cpu_cores ? `${agent.cpu_cores} cores` : null },
        { key: 'memory', label: t('colMemory'), value: memPercent, icon: <MemoryStick size={16} />, sub: `${formatBytes(agent.mem_used)} / ${formatBytes(agent.mem_total)}` },
        { key: 'disk', label: t('colDisk'), value: diskPercent, icon: <HardDrive size={16} />, sub: `${formatBytes(agent.disk_used)} / ${formatBytes(agent.disk_total)}` },
      ];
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
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            {items.map((item) => {
              const tone = agent.online === true ? loadTone(item.value) : 'idle';
              return (
                <div key={item.key} className="polaris-card flex items-center gap-3.5 p-4">
                  <Ring value={(item.value ?? 0) / 100} size={58} stroke={6} tone={tone === 'up' ? 'primary' : tone} label={`${item.label}: ${formatPercent(item.value)}`}>
                    <span className="text-[var(--polaris-ink-4)]">{item.icon}</span>
                  </Ring>
                  <div className="min-w-0 flex-1">
                    <p className="text-[12px] text-[var(--polaris-ink-3)]">{item.label}</p>
                    <p className="polaris-num text-[20px] font-semibold tracking-tight text-[var(--polaris-ink)]">
                      {formatPercent(item.value)}
                    </p>
                    {item.sub ? <p className="polaris-num truncate text-[11.5px] text-[var(--polaris-ink-4)]">{item.sub}</p> : null}
                  </div>
                </div>
              );
            })}
          </div>
        </LayoutBlockWrapper>
      );
    }

    if (block.type === 'history_charts') {
      const clock = (sec: number) => formatClock(sec, locale);
      const tip = (sec: number) => new Date(sec * 1000).toLocaleString(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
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
          <section className="polaris-card p-5">
            <div className="mb-4 flex flex-wrap items-center gap-3">
              <h3 className="flex items-center gap-2 text-[14px] font-semibold text-[var(--polaris-ink)]">
                <ChartSpline size={15} className="text-[var(--polaris-ink-4)]" aria-hidden="true" />
                {t('sectionTrend')}
              </h3>
              <span className="ml-auto">
                <Segmented
                  label={t('sectionTrend')}
                  value={range}
                  onChange={(value) => setRange(value as HistoryRange)}
                  options={[
                    { value: '1h', label: '1h' },
                    { value: '6h', label: '6h' },
                    { value: '24h', label: '24h' },
                  ]}
                />
              </span>
            </div>
            <HistoryNotice status={detail?.history_status} sampled={detail?.history_sampled} onRetry={() => void load(false)} />
            {filteredHistory.length < 2 ? (
              <p className="rounded-lg bg-[var(--polaris-well)] px-4 py-8 text-center text-[12.5px] text-[var(--polaris-ink-3)]">
                {adminT('list.noHistory')}
              </p>
            ) : (
              <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
                <div>
                  <p className="mb-1.5 text-[12px] font-medium text-[var(--polaris-ink-2)]">{t('colCpu')}</p>
                  <TrendChart data={cpuSeries} label={t('colCpu')} format={(v) => `${Math.round(v)}%`} formatX={clock} formatTip={tip} domain={[0, 100]} height={180} />
                </div>
                <div>
                  <p className="mb-1.5 text-[12px] font-medium text-[var(--polaris-ink-2)]">{t('colMemory')}</p>
                  <TrendChart data={memSeries} label={t('colMemory')} format={(v) => `${Math.round(v)}%`} formatX={clock} formatTip={tip} domain={[0, 100]} height={180} />
                </div>
                <div>
                  <p className="mb-1.5 text-[12px] font-medium text-[var(--polaris-ink-2)]">{presT('download')}</p>
                  <TrendChart data={netDownSeries} label={presT('download')} format={(v) => formatRate(v)} formatX={clock} formatTip={tip} height={170} />
                </div>
                <div>
                  <p className="mb-1.5 text-[12px] font-medium text-[var(--polaris-ink-2)]">{presT('upload')}</p>
                  <TrendChart data={netUpSeries} label={presT('upload')} format={(v) => formatRate(v)} formatX={clock} formatTip={tip} height={170} />
                </div>
              </div>
            )}
          </section>
        </LayoutBlockWrapper>
      );
    }

    if (block.type === 'billing_quota') {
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
          <ServerBillingQuotaCard data={{ ...agent, billing_public: true }} />
        </LayoutBlockWrapper>
      );
    }

    if (block.type === 'outbound_latency') {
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
          <OutboundLatencyCard agentId={agent.id} />
        </LayoutBlockWrapper>
      );
    }

    if (block.type === 'hardware_sensors') {
      const hasHw = Boolean(detail?.gpus_json || detail?.sensors_json);
      if (!hasHw && !preview.isPreview) return null;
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
          {hasHw ? (
            <AgentHardwareCards gpusJson={detail?.gpus_json} sensorsJson={detail?.sensors_json} />
          ) : (
            <section className="polaris-card p-4 text-[12px] text-[var(--polaris-ink-4)]">
              {adminT('themes.layoutEditor.blocks.hardware_sensors')}
            </section>
          )}
        </LayoutBlockWrapper>
      );
    }

    if (block.type === 'containers') {
      const hasContainers = Boolean(detail?.containers_json);
      if (!hasContainers && !preview.isPreview) return null;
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
          {hasContainers ? (
            <AgentContainersCard containersJson={detail?.containers_json} />
          ) : (
            <section className="polaris-card p-4 text-[12px] text-[var(--polaris-ink-4)]">
              {adminT('themes.layoutEditor.blocks.containers')}
            </section>
          )}
        </LayoutBlockWrapper>
      );
    }

    if (block.type === 'network_mounts') {
      if (!mounts.length && !interfaces.length && !preview.isPreview) return null;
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
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            {mounts.length > 0 ? (
              <section className="polaris-card p-4 sm:p-5">
                <h3 className="mb-3 flex items-center gap-2 text-[14px] font-semibold text-[var(--polaris-ink)]">
                  <HardDrive size={15} className="text-[var(--polaris-ink-4)]" aria-hidden="true" />
                  {t('sectionDisks')}
                </h3>
                <div className="flex flex-col gap-3">
                  {mounts.map((mount) => {
                    const pct = usedPercent(mount);
                    return (
                      <div key={mount.name} className="flex flex-col gap-1">
                        <div className="flex items-center justify-between gap-2 text-[12.5px]">
                          <span className="truncate font-mono text-[var(--polaris-ink)]">{mount.name}</span>
                          <span className="polaris-num shrink-0 text-[var(--polaris-ink-3)]">
                            {formatBytes(mount.used)} / {formatBytes(mount.total)} ({formatPercent(pct)})
                          </span>
                        </div>
                        <Meter value={pct} tone={loadTone(pct) === 'up' ? 'primary' : loadTone(pct)} />
                      </div>
                    );
                  })}
                </div>
              </section>
            ) : null}
            {interfaces.length > 0 ? (
              <section className="polaris-card p-4 sm:p-5">
                <h3 className="mb-3 flex items-center gap-2 text-[14px] font-semibold text-[var(--polaris-ink)]">
                  <Network size={15} className="text-[var(--polaris-ink-4)]" aria-hidden="true" />
                  {t('sectionNetwork')}
                </h3>
                <div className="divide-y divide-[var(--polaris-line-soft)] text-[12.5px]">
                  {interfaces.map((iface) => (
                    <div key={iface.name} className="flex items-center justify-between gap-3 py-2">
                      <span className="truncate font-mono text-[var(--polaris-ink)]">{iface.name}</span>
                      <span className="polaris-num shrink-0 text-[var(--polaris-ink-3)]">
                        ↑ {formatRate(iface.up_rate)} · ↓ {formatRate(iface.down_rate)}
                      </span>
                    </div>
                  ))}
                </div>
              </section>
            ) : null}
          </div>
        </LayoutBlockWrapper>
      );
    }

    if (block.type === 'system_meta_map') {
      const metaItems = [
        agent.os?.trim() ? { label: presT('os'), value: agent.os.trim() } : null,
        agent.arch?.trim() ? { label: t('fieldArch'), value: agent.arch.trim() } : null,
        agent.kernel?.trim() ? { label: t('fieldKernel'), value: agent.kernel.trim() } : null,
        agent.cpu_model?.trim() ? { label: t('fieldCpuModel'), value: agent.cpu_model.trim() } : null,
        agent.virtualization?.trim() ? { label: t('fieldVirtualization'), value: agent.virtualization.trim() } : null,
        agent.public_ip?.trim() ? { label: t('fieldPublicIpv4'), value: agent.public_ip.trim(), mono: true } : null,
        agent.public_ipv6?.trim() ? { label: t('fieldPublicIpv6'), value: agent.public_ipv6.trim(), mono: true } : null,
        agent.isp?.trim() ? { label: t('fieldIsp'), value: agent.isp.trim() } : null,
        agent.version?.trim() ? { label: t('fieldVersion'), value: `v${agent.version.trim()}`, mono: true } : null,
      ].filter((item): item is NonNullable<typeof item> => item !== null);
      if (metaItems.length === 0 && !(centre && country) && !preview.isPreview) return null;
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
          <section className="polaris-card p-5">
            <h3 className="mb-3 flex items-center gap-2 text-[14px] font-semibold text-[var(--polaris-ink)]">
              <Info size={15} className="text-[var(--polaris-ink-4)]" aria-hidden="true" />
              {t('sectionIdentity')}
            </h3>
            <div className={clsx('grid grid-cols-1 gap-6 items-stretch', metaItems.length > 0 && centre && 'lg:grid-cols-[minmax(0,1fr)_minmax(380px,1.25fr)]')}>
              {metaItems.length > 0 ? <KeyValueList items={metaItems} /> : null}
              {centre && country ? (
                <figure className="flex h-full min-w-0 flex-col justify-between rounded-xl border border-[var(--polaris-line-soft)] bg-[var(--polaris-well)] p-4">
                  <div className="flex min-h-[240px] w-full flex-1 items-center justify-center">
                    <CountryFocusMap
                      country={country}
                      tone={stateTone === 'up' ? 'up' : stateTone === 'down' ? 'down' : 'idle'}
                      label={regionLabel(agent.region, locale) ?? country}
                      markers={[
                        {
                          key: country,
                          lat: centre[0],
                          lon: centre[1],
                          count: 1,
                          tone: stateTone === 'up' ? 'up' : stateTone === 'down' ? 'down' : 'idle',
                          label: regionLabel(agent.region, locale) ?? country,
                        },
                      ]}
                    />
                  </div>
                  <figcaption className="mt-2.5 flex items-center gap-1.5 text-[12.5px] text-[var(--polaris-ink-3)]">
                    <CountryFlag code={country} size={14} />
                    {regionLabel(agent.region, locale)}
                  </figcaption>
                </figure>
              ) : null}
            </div>
          </section>
        </LayoutBlockWrapper>
      );
    }

    return null;
  };

  return (
    <AdminPage
      title={pageTitle}
      back={{ href: '/admin/agents', label: t('title') }}
      actions={pageActions}
    >
      <div className="flex min-h-0 flex-1 flex-col gap-4 pb-8">
        {error ? (
          <div role="alert" className="flex items-center gap-2.5 rounded-xl border border-danger/20 bg-danger/[0.06] px-4 py-2.5 text-small text-danger-600">
            <AlertTriangle size={15} className="shrink-0" />
            <span className="min-w-0 flex-1 truncate">{error}</span>
          </div>
        ) : null}

        {blocks.map(renderBlock)}
      </div>

      {editOpen ? (
        <AgentEditDrawer
          key={agent.id}
          agent={agent}
          onClose={() => { setEditOpen(false); void taxonomy.load(); }}
          onUpdated={() => { void load(true); void taxonomy.load(); }}
        />
      ) : null}
      {commandsOpen ? (
        <AgentCommandsDialog
          agent={agent}
          onClose={() => setCommandsOpen(false)}
          onCommandsLoaded={() => undefined}
          onUpdated={() => void load(true)}
        />
      ) : null}
      <Drawer
        isOpen={editingMonitor !== null}
        onOpenChange={(open) => {
          if (!open) setEditingMonitor(null);
        }}
        placement="right"
        size="xl"
        scrollBehavior="inside"
      >
        <DrawerContent>
          {(onClose) => (
            <>
              <DrawerHeader className="flex flex-col gap-0.5 border-b border-[var(--polaris-line)] px-6 py-4">
                <p className="text-[15px] font-semibold tracking-[-0.01em]">{adminT('form.edit')}</p>
                {editingMonitor ? (
                  <p className="truncate text-[12.5px] font-normal text-[var(--polaris-ink-3)]">
                    {editingMonitor.name}
                  </p>
                ) : null}
              </DrawerHeader>
              <DrawerBody className="polaris-scroll-x flex min-h-0 flex-col pt-5 pb-0">
                {editingMonitor ? (
                  <MonitorForm
                    key={editingMonitor.id}
                    monitor={editingMonitor}
                    defaults={overview.data?.defaults}
                    onSaved={async (options) => {
                      if (!options?.keepOpen) {
                        onClose();
                        setEditingMonitor(null);
                      }
                      await Promise.all([overview.mutate(), load(true)]);
                      toast.success(adminT('toast.saved'));
                    }}
                    onCancel={onClose}
                  />
                ) : null}
              </DrawerBody>
            </>
          )}
        </DrawerContent>
      </Drawer>
      <Modal isOpen={deleteOpen} onClose={() => busy !== 'delete' && setDeleteOpen(false)} size="sm">
        <ModalContent>
          <ModalHeader>{t('remove')}</ModalHeader>
          <ModalBody>
            <p className="text-small text-default-500">{agent.name}</p>
          </ModalBody>
          <ModalFooter>
            <Button variant="light" isDisabled={busy === 'delete'} onPress={() => setDeleteOpen(false)}>
              {adminT('action.cancel')}
            </Button>
            <Button color="danger" isLoading={busy === 'delete'} onPress={() => void confirmDelete()}>
              {busy === 'delete' ? <Loader2 size={14} className="animate-spin" /> : null}
              {adminT('action.delete')}
            </Button>
          </ModalFooter>
        </ModalContent>
      </Modal>
    </AdminPage>
  );
}
