import { Drawer, Modal, Select } from '@/components/ui/MotionOverlays';
import { Segmented } from '@/components/ui/Segmented';
import { requestJson } from '@/api/client';
import { useApiErrorMessage } from '@/api/useApiErrorMessage';
import type { BillingCycle, TrafficQuotaMode } from '@/types/agent-telemetry';
import { Button, Checkbox, DrawerBody, DrawerContent, DrawerFooter, DrawerHeader, Input, ModalBody, ModalContent, ModalFooter, ModalHeader, SelectItem, Switch } from '@heroui/react';

const BILLING_CYCLES: readonly BillingCycle[] = ['monthly', 'quarterly', 'semiannual', 'annual', 'biennial', 'triennial', 'one_time', 'free'];
const BILLING_CURRENCIES = ['USD', 'EUR', 'CNY', 'JPY', 'GBP', 'HKD', 'SGD', 'CAD', 'AUD'] as const;
const TRAFFIC_QUOTA_MODES: readonly TrafficQuotaMode[] = ['both', 'tx', 'rx'];
const GB_BYTES = 1024 ** 3;
const TB_BYTES = 1024 ** 4;

function bytesToQuotaForm(bytes: number | null | undefined): { value: string; unit: 'GB' | 'TB' } {
  if (bytes == null || !Number.isFinite(bytes) || bytes <= 0) return { value: '', unit: 'GB' };
  if (bytes >= TB_BYTES) return { value: String(Math.round((bytes / TB_BYTES) * 100) / 100), unit: 'TB' };
  return { value: String(Math.round((bytes / GB_BYTES) * 100) / 100), unit: 'GB' };
}

function quotaFormToBytes(value: string, unit: 'GB' | 'TB'): number | null {
  const num = Number(value.trim());
  if (!value.trim() || !Number.isFinite(num) || num <= 0) return null;
  return Math.round(num * (unit === 'TB' ? TB_BYTES : GB_BYTES));
}
import { useEffect, useRef, useState } from 'react';
import { toast } from '@/components/ui/toast';
import { useTranslations } from 'use-intl';
import { ArrowUpRight, Calendar, CheckCircle2, Plus, RefreshCw } from 'lucide-react';
import { Link } from 'react-router';
import { parseAgentRuntimeConfig, type AgentConfigurationState } from '../../../../shared/agent-runtime-config';
import { AgentRuntimeFields } from './AgentRuntimeFields';
import { AgentReinstallDialog } from './AgentReinstallDialog';
import { AgentLatencySection } from './AgentLatencySection';
import { KeyValueList } from '../components/ConsolePrimitives';
import { agentsApi, taxonomyApi } from './api';
import { TaxonomyFields, useAgentTaxonomy } from './Taxonomy';
import { configEditConflicts, syncConfigEdit, type ConfigEdit } from './config-edit';
import type { AgentDetailResponse, FleetAgent } from './types';

/** 编辑 Agent 的基本信息和期望运行配置，并跟踪配置应用状态。 / Edit Agent details and desired runtime configuration, and track its application status. */
export function AgentEditDrawer({ agent, onClose, onUpdated }: {
  agent: FleetAgent;
  onClose: () => void;
  onUpdated: () => void;
}) {
  const t = useTranslations('admin.agents');
  const adminT = useTranslations('admin');
  const apiErrorMessage = useApiErrorMessage();
  const taxonomy = useAgentTaxonomy();
  const [groupId, setGroupId] = useState<string | null>(agent.group_id ?? null);
  const [tagIds, setTagIds] = useState<string[]>((agent.tags ?? []).map(tag => tag.id));
  const [savedTaxonomy, setSavedTaxonomy] = useState({ groupId: agent.group_id ?? null, tagIds: (agent.tags ?? []).map(tag => tag.id).sort() });
  const [name, setName] = useState(agent.name);
  const [sortOrder, setSortOrder] = useState(String(agent.sort_order ?? 0));
  const [active, setActive] = useState(agent.active);
  const [probeEnabled, setProbeEnabled] = useState(agent.probe_enabled !== false);
  const [isPublic, setIsPublic] = useState(agent.is_public === 1);
  const [savedPublic, setSavedPublic] = useState(agent.is_public === 1);
  const [saved, setSaved] = useState({ name: agent.name, active: agent.active, probeEnabled: agent.probe_enabled !== false });

  // Billing & expiry state / 账单与到期提醒状态
  const initialQuota = bytesToQuotaForm(agent.traffic_quota_bytes);
  const [billingAmount, setBillingAmount] = useState(agent.billing_amount != null ? String(agent.billing_amount) : '');
  const [billingCurrency, setBillingCurrency] = useState(agent.billing_currency || 'USD');
  const [billingCycle, setBillingCycle] = useState<string>(agent.billing_cycle ?? '');
  const [billingExpiresAt, setBillingExpiresAt] = useState(agent.billing_expires_at ? agent.billing_expires_at.slice(0, 10) : '');
  const [billingAutoRenew, setBillingAutoRenew] = useState(Boolean(agent.billing_auto_renew));
  const [billingAlertDays, setBillingAlertDays] = useState(agent.billing_alert_days != null ? String(agent.billing_alert_days) : '');
  const [billingPublic, setBillingPublic] = useState(Boolean(agent.billing_public));

  // Monthly traffic quota state / 月流量配额状态
  const [savedQuotaBytes, setSavedQuotaBytes] = useState<number | null>(agent.traffic_quota_bytes ?? null);
  const [quotaDirty, setQuotaDirty] = useState(false);
  const [quotaValue, setQuotaValue] = useState(initialQuota.value);
  const [quotaUnit, setQuotaUnit] = useState<'GB' | 'TB'>(initialQuota.unit);
  const [quotaMode, setQuotaMode] = useState<TrafficQuotaMode>(agent.traffic_quota_mode ?? 'both');
  const [quotaResetDay, setQuotaResetDay] = useState(String(agent.traffic_reset_day ?? 1));
  const [quotaAlertPct, setQuotaAlertPct] = useState(agent.traffic_alert_percent != null ? String(agent.traffic_alert_percent) : '');

  const buildMetaPayload = () => {
    const parsedSortOrderRaw = sortOrder.trim() === '' ? 0 : Number(sortOrder.trim());
    const parsedSortOrder = Number.isFinite(parsedSortOrderRaw)
      ? Math.max(-2147483648, Math.min(2147483647, Math.trunc(parsedSortOrderRaw)))
      : 0;
    const parsedAmount = billingAmount.trim() === '' ? null : Number(billingAmount);
    const parsedAlertDays = billingAlertDays.trim() === '' ? null : Math.max(0, Math.round(Number(billingAlertDays)));
    const parsedResetDay = Math.min(28, Math.max(1, Math.round(Number(quotaResetDay) || 1)));
    const parsedAlertPct = quotaAlertPct.trim() === '' ? null : Math.min(100, Math.max(1, Math.round(Number(quotaAlertPct))));
    return {
      sort_order: parsedSortOrder,
      billing_amount: parsedAmount !== null && Number.isFinite(parsedAmount) ? parsedAmount : null,
      billing_currency: billingCurrency || 'USD',
      billing_cycle: (billingCycle || null) as BillingCycle | null,
      billing_expires_at: billingExpiresAt.trim() || null,
      billing_auto_renew: billingAutoRenew,
      billing_alert_days: parsedAlertDays !== null && Number.isFinite(parsedAlertDays) ? parsedAlertDays : null,
      billing_public: billingPublic,
      traffic_quota_bytes: quotaDirty ? quotaFormToBytes(quotaValue, quotaUnit) : savedQuotaBytes,
      traffic_quota_mode: quotaMode,
      traffic_reset_day: parsedResetDay,
      traffic_alert_percent: parsedAlertPct !== null && Number.isFinite(parsedAlertPct) ? parsedAlertPct : null,
    };
  };
  const [savedMeta, setSavedMeta] = useState(() => JSON.stringify(buildMetaPayload()));
  const [busy, setBusy] = useState(false);
  const [pauseCount, setPauseCount] = useState<number | null>(null);
  const [pauseMonitors, setPauseMonitors] = useState(true);
  const [error, setError] = useState('');
  const [detail, setDetail] = useState<AgentDetailResponse | null>(null);
  const [detailError, setDetailError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [runtime, setRuntime] = useState<AgentConfigurationState | null>(null);
  const [configEdit, setConfigEdit] = useState<ConfigEdit | null>(null);
  const draft = configEdit?.draft ?? null;
  const [runtimeError, setRuntimeError] = useState('');
  const [reinstall, setReinstall] = useState(false);
  const [syncingMonitor, setSyncingMonitor] = useState(false);
  const [syncedMonitor, setSyncedMonitor] = useState(false);
  const [latencyChanged, setLatencyChanged] = useState(false);
  const datePickerRef = useRef<HTMLInputElement | null>(null);
  const mounted = useRef(true);
  const saving = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    let cancelled = false;
    setDetailError('');
    void agentsApi.agentDetail(agent.id).then((value) => {
      if (!cancelled) setDetail(value);
    }).catch((reason) => {
      if (!cancelled) setDetailError(apiErrorMessage(reason));
    });
    return () => { cancelled = true; };
  }, [agent.id, attempt, apiErrorMessage]);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      try {
        const value = await agentsApi.configuration(agent.id);
        if (cancelled) return;
        setRuntime(value);
        setRuntimeError('');
        setConfigEdit((previous) => syncConfigEdit(previous, value));
        timer = setTimeout(() => void refresh(), value.status === 'pending' || value.status === 'error' ? 3000 : 10000);
      } catch (failure) { if (!cancelled) setRuntimeError(apiErrorMessage(failure)); }
    };
    void refresh();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [agent.id, attempt, apiErrorMessage, runtime?.desired_revision]);

  const configuration = parseAgentRuntimeConfig(draft);
  const configChanged = configuration !== null && JSON.stringify(configuration) !== JSON.stringify(configEdit?.baseline);
  const configConflict = configEditConflicts(configEdit, runtime);
  const configInvalid = draft !== null && configuration === null;
  const taxonomyChanged = taxonomy.enabled && (groupId !== savedTaxonomy.groupId || JSON.stringify([...tagIds].sort()) !== JSON.stringify(savedTaxonomy.tagIds));
  const visibilityChanged = taxonomy.enabled && isPublic !== savedPublic;
  const currentMetaPayload = buildMetaPayload();
  const metaChanged = JSON.stringify(currentMetaPayload) !== savedMeta;
  const changed = latencyChanged || visibilityChanged || taxonomyChanged || metaChanged || name.trim() !== saved.name || active !== saved.active || probeEnabled !== saved.probeEnabled || configChanged;
  const hasLinkedMonitor = syncedMonitor || (detail?.active_host_monitor_count ?? 0) > 0;
  const syncHostMonitor = async () => {
    if (syncingMonitor || hasLinkedMonitor) return;
    setSyncingMonitor(true);
    try {
      await requestJson('/api/monitors', {
        method: 'POST',
        body: JSON.stringify({
          name: name.trim() || agent.name,
          type: 'agent',
          target: '',
          agent_id: agent.id,
          is_public: isPublic,
        }),
      });
      setSyncedMonitor(true);
      toast.success(t('syncMonitorCreated'));
    } catch (reason) {
      toast.error(apiErrorMessage(reason));
    } finally {
      setSyncingMonitor(false);
    }
  };

  const save = async (confirmed = false) => {
    if (saving.current || !name.trim() || !changed || configInvalid || configChanged && (!runtime?.allowed || configConflict)) return;
    saving.current = true;
    setBusy(true);
    setError('');
    if (saved.active && !active && !confirmed) {
      try {
        const latest = await agentsApi.agentDetail(agent.id);
        if (!mounted.current) return;
        setDetail(latest);
        if (latest.active_host_monitor_count > 0) {
          setPauseCount(latest.active_host_monitor_count);
          setPauseMonitors(true);
          setBusy(false);
          saving.current = false;
          return;
        }
      } catch (failure) {
        if (!mounted.current) return;
        setError(apiErrorMessage(failure));
        setBusy(false);
        saving.current = false;
        return;
      }
    }
    setPauseCount(null);
    const next = { name: name.trim(), active, probeEnabled };
    const writes: Array<{ field: 'name' | 'active' | 'probeEnabled' | 'runtime' | 'taxonomy' | 'visibility' | 'meta'; request: Promise<unknown> }> = [
      ...(visibilityChanged ? [{ field: 'visibility' as const, request: agentsApi.setVisibility([agent.id], isPublic) }] : []),
      ...(next.name !== saved.name ? [{ field: 'name' as const, request: agentsApi.renameAgent(agent.id, next.name) }] : []),
      ...(next.active !== saved.active ? [{ field: 'active' as const, request: agentsApi.setAgentActive(agent.id, next.active, confirmed && pauseMonitors) }] : []),
      ...(next.probeEnabled !== saved.probeEnabled ? [{ field: 'probeEnabled' as const, request: agentsApi.setAgentProbeEnabled(agent.id, next.probeEnabled) }] : []),
      ...(taxonomyChanged ? [{ field: 'taxonomy' as const, request: taxonomyApi.assign(agent.id, groupId, tagIds) }] : []),
      ...(metaChanged ? [{ field: 'meta' as const, request: agentsApi.updateAgentMeta(agent.id, currentMetaPayload) }] : []),
      ...(configChanged && configuration && runtime ? [{ field: 'runtime' as const, request: agentsApi.saveConfiguration(agent.id, configuration, configEdit?.revision ?? null) }] : []),
    ];
    // 每项独立保存；只更新成功项的基线，失败项可继续重试。 / Save each item independently; update the baseline only for successful items so failures can be retried.
    const results = await Promise.allSettled(writes.map((write) => write.request));
    if (!mounted.current) return;
    const baseline = { ...saved };
    const failures: string[] = [];
    results.forEach((result, index) => {
      if (result.status === 'rejected') {
        failures.push(apiErrorMessage(result.reason));
        if (writes[index].field === 'runtime') setAttempt((value) => value + 1);
      }
      else if (writes[index].field === 'name') baseline.name = next.name;
      else if (writes[index].field === 'active') baseline.active = next.active;
      else if (writes[index].field === 'probeEnabled') baseline.probeEnabled = next.probeEnabled;
      else if (writes[index].field === 'taxonomy') setSavedTaxonomy({ groupId, tagIds: [...tagIds].sort() });
      else if (writes[index].field === 'visibility') setSavedPublic(isPublic);
      else if (writes[index].field === 'meta') {
        setSavedQuotaBytes(currentMetaPayload.traffic_quota_bytes);
        setQuotaDirty(false);
        setSavedMeta(JSON.stringify(currentMetaPayload));
      }
      else {
        const revision = (result.value as { revision: string }).revision;
        setConfigEdit({ draft: configuration, baseline: configuration, revision });
        setRuntime((previous) => previous ? { ...previous, desired: configuration, desired_revision: revision, status: 'pending', error: null } : previous);
      }
    });
    setSaved(baseline);
    setBusy(false);
    saving.current = false;
    if (failures.length < results.length || latencyChanged) onUpdated();
    if (failures.length) {
      setError([...(failures.length < results.length ? [t('savePartial')] : []), ...failures].join('\n'));
    } else {
      setLatencyChanged(false);
      toast.success(t('savedToast'));
      onClose();
    }
  };

  return (
    <>
      <Drawer isOpen onClose={() => !busy && onClose()} isDismissable={!busy} isKeyboardDismissDisabled={busy} placement="right" size="xl" scrollBehavior="inside" classNames={{ base: 'bg-[var(--polaris-canvas)]' }}>
      <DrawerContent>
        <DrawerHeader className="flex flex-col gap-1 border-b border-[var(--polaris-line)] bg-[var(--polaris-card)] pr-12">
          <span>{t('editTitle')}</span>
          <span className="text-tiny font-normal text-default-500">{agent.name}</span>
        </DrawerHeader>
        <DrawerBody className="polaris-scroll-x gap-4 py-4">
          {/* Basic identity & visibility / 基本信息与公开展示 */}
          <section className="polaris-card flex flex-col gap-3.5 p-4" aria-label={t('colName')}>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1fr)_9.5rem]">
              <Input
                size="sm"
                variant="bordered"
                label={t('colName')}
                value={name}
                onValueChange={setName}
                maxLength={200}
                isRequired
                isDisabled={busy}
                autoFocus
              />
              <Input
                type="number"
                size="sm"
                variant="bordered"
                step={1}
                label={t('sortOrder')}
                description={t('sortOrderHint')}
                placeholder="0"
                value={sortOrder}
                onValueChange={setSortOrder}
                isDisabled={busy}
              />
            </div>
            {taxonomy.enabled ? (
              <TaxonomyFields
                groups={taxonomy.groups}
                tags={taxonomy.tags}
                groupId={groupId}
                tagIds={tagIds}
                onGroupChange={setGroupId}
                onTagsChange={setTagIds}
                onCreateGroup={taxonomy.createGroup}
                onCreateTag={taxonomy.createTag}
                disabled={busy || !!taxonomy.error}
              />
            ) : null}
            {taxonomy.error ? <p role="alert" className="text-small text-danger">{apiErrorMessage(taxonomy.error)}</p> : null}
            {taxonomy.enabled ? (
              <div className="flex items-center justify-between gap-4 border-t border-[var(--polaris-line-soft)] pt-3">
                <div className="min-w-0">
                  <p className="text-[12.5px] font-medium text-[var(--polaris-ink)]">{adminT('action.showOnPublic')}</p>
                  {isPublic && agent.last_reported_at === null ? (
                    <p className="mt-0.5 text-tiny text-default-500">{t('publicAfterFirstReport')}</p>
                  ) : null}
                </div>
                <Switch
                  size="sm"
                  aria-label={adminT('action.showOnPublic')}
                  classNames={{ base: 'shrink-0' }}
                  isSelected={isPublic}
                  onValueChange={setIsPublic}
                  isDisabled={busy}
                />
              </div>
            ) : null}

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--polaris-line-soft)] pt-3">
              <div className="min-w-0">
                <p className="text-[12.5px] font-medium text-[var(--polaris-ink)]">{t('syncMonitorSection')}</p>
                <p className="mt-0.5 text-tiny text-default-500">
                  {hasLinkedMonitor ? t('syncMonitorLinkedHint') : t('syncMonitorHint')}
                </p>
              </div>
              {hasLinkedMonitor ? (
                <div className="flex items-center gap-2">
                  <span className="inline-flex items-center gap-1 rounded-full bg-success/10 px-2.5 py-1 text-[11.5px] font-medium text-success-700 dark:text-success-400">
                    <CheckCircle2 size={13} aria-hidden="true" />
                    {t('syncMonitorLinked')}
                  </span>
                  <Button as={Link} to="/admin" size="sm" variant="light" endContent={<ArrowUpRight size={13} />} onPress={onClose}>
                    {t('syncMonitorOpenList')}
                  </Button>
                </div>
              ) : (
                <Button
                  size="sm"
                  variant="flat"
                  color="primary"
                  startContent={<Plus size={13} />}
                  isLoading={syncingMonitor}
                  isDisabled={busy || detail === null}
                  onPress={() => void syncHostMonitor()}
                >
                  {t('syncMonitorAddNow')}
                </Button>
              )}
            </div>
          </section>

          {/* Install & lifecycle toggles / 安装与生命周期 */}
          <section className="polaris-card overflow-hidden" aria-label={t('sectionInstall')}>
            <div className="border-b border-[var(--polaris-line-soft)] px-4 py-2.5">
              <h3 className="text-[13px] font-semibold text-[var(--polaris-ink)]">{t('sectionInstall')}</h3>
            </div>
            <div className="divide-y divide-[var(--polaris-line-soft)]">
              <div className="flex items-center justify-between gap-4 px-4 py-3">
                <div className="min-w-0">
                  <p className="text-[12.5px] font-medium text-[var(--polaris-ink)]">{t('agentActive')}</p>
                  <p id={`active-hint-${agent.id}`} className="mt-0.5 text-tiny text-default-500">{t('agentActiveHint')}</p>
                </div>
                <Switch
                  size="sm"
                  aria-label={t('agentActive')}
                  aria-describedby={`active-hint-${agent.id}`}
                  classNames={{ base: 'shrink-0' }}
                  isSelected={active}
                  onValueChange={setActive}
                  isDisabled={busy}
                />
              </div>
              <div className="flex items-center justify-between gap-4 px-4 py-3">
                <div className="min-w-0">
                  <p id={`probe-label-${agent.id}`} className="text-[12.5px] font-medium text-[var(--polaris-ink)]">{t('probeEnabled')}</p>
                  <p id={`probe-hint-${agent.id}`} className="mt-0.5 text-tiny text-default-500">{t('addProbeNodeHint')}</p>
                </div>
                <Switch
                  size="sm"
                  name="probe_enabled"
                  aria-labelledby={`probe-label-${agent.id}`}
                  aria-describedby={`probe-hint-${agent.id}`}
                  classNames={{ base: 'shrink-0' }}
                  isSelected={probeEnabled}
                  onValueChange={setProbeEnabled}
                  isDisabled={busy}
                />
              </div>
            </div>
          </section>

          {/* Billing & expiry reminders / 账单与到期提醒 */}
          <section className="polaris-card flex flex-col gap-3.5 p-4" aria-label={t('billingSection')}>
            <div>
              <h3 className="text-[13px] font-semibold text-[var(--polaris-ink)]">{t('billingSection')}</h3>
              <p className="mt-0.5 text-tiny text-default-500">{t('billingSectionHint')}</p>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="grid grid-cols-[minmax(0,1fr)_5.5rem] gap-2">
                <Input
                  type="number"
                  size="sm"
                  variant="bordered"
                  min={0}
                  step="0.01"
                  label={t('billingAmount')}
                  placeholder="5.99"
                  value={billingAmount}
                  onValueChange={setBillingAmount}
                  isDisabled={busy || billingCycle === 'free'}
                />
                <Select
                  size="sm"
                  variant="bordered"
                  label={t('billingCurrency')}
                  selectedKeys={[billingCurrency]}
                  disallowEmptySelection
                  isDisabled={busy}
                  onChange={(e) => setBillingCurrency(e.target.value)}
                >
                  {BILLING_CURRENCIES.map((code) => (
                    <SelectItem key={code} textValue={code}>{code}</SelectItem>
                  ))}
                </Select>
              </div>
              <Select
                size="sm"
                variant="bordered"
                label={t('billingCycle')}
                selectedKeys={billingCycle ? [billingCycle] : []}
                isDisabled={busy}
                onChange={(e) => setBillingCycle(e.target.value)}
              >
                {BILLING_CYCLES.map((cycle) => (
                  <SelectItem key={cycle} textValue={t(`billingCycleOption.${cycle}`)}>
                    {t(`billingCycleOption.${cycle}`)}
                  </SelectItem>
                ))}
              </Select>
              <div className="relative">
                <Input
                  type="text"
                  inputMode="numeric"
                  size="sm"
                  variant="bordered"
                  label={t('billingExpiresAt')}
                  placeholder={billingCycle === 'free' ? t('billingExpiresLongTermPlaceholder') : 'YYYY-MM-DD'}
                  value={billingExpiresAt}
                  onValueChange={setBillingExpiresAt}
                  isDisabled={busy}
                  endContent={
                    <div className="inline-flex shrink-0 items-center gap-1">
                      {billingCycle === 'free' ? (
                        billingExpiresAt.trim() ? (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => setBillingExpiresAt('')}
                            className="rounded-md border border-[var(--polaris-line)] bg-[var(--polaris-well)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--polaris-ink-2)] transition-colors hover:text-[var(--polaris-ink)]"
                          >
                            {t('billingSetLongTerm')}
                          </button>
                        ) : (
                          <span className="rounded-md bg-success/10 px-1.5 py-0.5 text-[11px] font-medium text-success-700 dark:text-success-400">
                            {t('billingLongTerm')}
                          </span>
                        )
                      ) : null}
                      <button
                        type="button"
                        disabled={busy}
                        aria-label={t('billingPickDate')}
                        onClick={() => {
                          const el = datePickerRef.current;
                          if (!el) return;
                          if (typeof el.showPicker === 'function') el.showPicker();
                          else el.focus();
                        }}
                        className="inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--polaris-ink-3)] transition-colors hover:bg-[var(--polaris-hover)] hover:text-[var(--polaris-ink)]"
                      >
                        <Calendar size={14} aria-hidden="true" />
                      </button>
                    </div>
                  }
                />
                <input
                  ref={datePickerRef}
                  type="date"
                  tabIndex={-1}
                  aria-hidden="true"
                  value={/^\d{4}-\d{2}-\d{2}$/.test(billingExpiresAt.trim()) ? billingExpiresAt.trim() : ''}
                  onChange={(e) => setBillingExpiresAt(e.target.value)}
                  className="pointer-events-none absolute right-2 bottom-1 h-0 w-0 opacity-0"
                />
              </div>
              <Input
                type="number"
                size="sm"
                variant="bordered"
                min={0}
                max={365}
                label={t('billingAlertDays')}
                placeholder="7"
                value={billingAlertDays}
                onValueChange={setBillingAlertDays}
                isDisabled={busy}
              />
            </div>
            <div className="polaris-well grid grid-cols-1 gap-2.5 rounded-xl px-3.5 py-2.5 sm:grid-cols-2">
              <Switch size="sm" isSelected={billingAutoRenew} onValueChange={setBillingAutoRenew} isDisabled={busy}>
                <span className="text-[12px]">{t('billingAutoRenew')}</span>
              </Switch>
              <Switch size="sm" isSelected={billingPublic} onValueChange={setBillingPublic} isDisabled={busy}>
                <span className="text-[12px]">{t('billingPublic')}</span>
              </Switch>
            </div>
          </section>

          {/* Monthly traffic quota / 月流量配额 */}
          <section className="polaris-card flex flex-col gap-3.5 p-4" aria-label={t('trafficSection')}>
            <div>
              <h3 className="text-[13px] font-semibold text-[var(--polaris-ink)]">{t('trafficSection')}</h3>
              <p className="mt-0.5 text-tiny text-default-500">{t('trafficSectionHint')}</p>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <Input
                type="number"
                size="sm"
                variant="bordered"
                min={0}
                step="0.1"
                label={t('trafficQuota')}
                placeholder={t('trafficQuotaUnlimited')}
                value={quotaValue}
                onValueChange={(value) => {
                  setQuotaDirty(true);
                  setQuotaValue(value);
                }}
                isDisabled={busy}
                endContent={
                  <div
                    role="group"
                    aria-label={t('trafficUnit')}
                    className="inline-flex shrink-0 items-center rounded-md border border-[var(--polaris-line)] bg-[var(--polaris-well)] p-0.5"
                  >
                    {(['GB', 'TB'] as const).map((unit) => (
                      <button
                        key={unit}
                        type="button"
                        disabled={busy}
                        aria-pressed={quotaUnit === unit}
                        onClick={() => {
                          setQuotaDirty(true);
                          setQuotaUnit(unit);
                        }}
                        className={
                          quotaUnit === unit
                            ? 'rounded px-1.5 py-0.5 font-mono text-[11px] font-semibold bg-[var(--polaris-card)] text-[var(--polaris-ink)] shadow-xs'
                            : 'rounded px-1.5 py-0.5 font-mono text-[11px] text-[var(--polaris-ink-3)] hover:text-[var(--polaris-ink)]'
                        }
                      >
                        {unit}
                      </button>
                    ))}
                  </div>
                }
              />
              <Input
                type="number"
                size="sm"
                variant="bordered"
                min={1}
                max={100}
                label={t('trafficAlertPercent')}
                placeholder="85"
                value={quotaAlertPct}
                onValueChange={setQuotaAlertPct}
                isDisabled={busy}
                endContent={<span className="text-tiny text-[var(--polaris-ink-4)]">%</span>}
              />
              <Input
                type="number"
                size="sm"
                variant="bordered"
                min={1}
                max={28}
                label={t('trafficResetDay')}
                value={quotaResetDay}
                onValueChange={setQuotaResetDay}
                isDisabled={busy}
              />
            </div>
            <div className="polaris-well flex flex-wrap items-center justify-between gap-2.5 rounded-xl px-3.5 py-2.5">
              <span className="text-[12px] font-medium text-[var(--polaris-ink-2)]">{t('trafficQuotaMode')}</span>
              <Segmented<TrafficQuotaMode>
                value={quotaMode}
                onChange={setQuotaMode}
                label={t('trafficQuotaMode')}
                options={TRAFFIC_QUOTA_MODES.map((mode) => ({
                  value: mode,
                  label: t(`trafficModeOption.${mode}`),
                }))}
              />
            </div>
          </section>

          {/* Outbound latency targets / 出向延迟探测目标 */}
          <AgentLatencySection agentId={agent.id} groupId={savedTaxonomy.groupId} groups={taxonomy.groups}
            probeEnabled={saved.probeEnabled} disabled={busy} onChanged={() => { setLatencyChanged(true); onUpdated(); }} />

          {/* Runtime configuration / 当前配置 */}
          <section className="polaris-card flex flex-col gap-3 p-4" aria-label={t('configTitle')}>
            <div className="flex items-center justify-between gap-3">
              <div>
                <h3 className="text-[13px] font-semibold text-[var(--polaris-ink)]">{t('configTitle')}</h3>
                <p className="mt-0.5 text-tiny text-default-500">{t('configHint')}</p>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <Button isIconOnly size="sm" variant="light" aria-label={t('refresh')} isDisabled={busy} onPress={() => setAttempt((value) => value + 1)}><RefreshCw size={15} /></Button>
                <Button size="sm" variant="flat" isDisabled={!detail?.install?.token || busy} onPress={() => setReinstall(true)}>{t('reinstall')}</Button>
              </div>
            </div>
            {runtime ? <>
              {!runtime.supported ? <p role="status" className="polaris-well p-3 text-small text-default-500">{t('configUnreported')}</p> : <>
                <p role="status" className={runtime.status === 'error' ? 'text-tiny text-danger' : 'text-tiny text-default-500'}>{t(runtime.status === 'pending' ? 'configPending' : runtime.status === 'error' ? 'configFailed' : 'configSynced')}</p>
                {runtime.error ? <p className="break-words text-tiny text-danger">{runtime.error}</p> : null}
                {!runtime.allowed ? <p className="text-tiny text-default-500">{t('configPermission')}</p> : null}
                {configConflict ? <div role="alert" className="text-small text-danger"><p>{t('configConflict')}</p><Button size="sm" variant="light" isDisabled={busy} onPress={() => setConfigEdit(syncConfigEdit(null, runtime))}>{t('reloadConfig')}</Button></div> : null}
                {draft ? <AgentRuntimeFields value={draft} onChange={(value) => setConfigEdit((previous) => previous ? { ...previous, draft: value } : previous)} disabled={busy || !runtime.allowed} autoUpdateSupported={runtime.installation?.auto_update_supported === true} telemetrySupported={(detail?.agent.capabilities ?? agent.capabilities ?? []).includes('telemetry_config_v1')} /> : null}
                {runtime.installation ? <KeyValueList items={[
                  { label: adminT('agent.installMode'), value: runtime.installation.service_tier ?? '—' },
                  { label: t('configFile'), value: runtime.installation.config_path, mono: true },
                  { label: t('executableFile'), value: runtime.installation.executable_path, mono: true },
                ]} /> : null}
              </>}
            </> : !runtimeError ? <p role="status" className="text-small text-default-500">{t('loading')}</p> : null}
            {runtimeError ? <div role="alert" className="text-small text-danger"><p>{runtimeError}</p><Button size="sm" variant="light" onPress={() => setAttempt((value) => value + 1)}>{adminT('action.retry')}</Button></div> : null}
            {detailError ? (
              <div role="alert" className="flex items-center gap-2 text-small text-danger">
                <span>{detailError}</span>
                <Button size="sm" variant="light" onPress={() => setAttempt((value) => value + 1)}>{adminT('action.retry')}</Button>
              </div>
            ) : null}
          </section>
          {error ? <p role="alert" className="whitespace-pre-line text-small text-danger">{error}</p> : null}
        </DrawerBody>
        <DrawerFooter className="border-t border-[var(--polaris-line)] bg-[var(--polaris-card)]">
          <Button variant="light" onPress={onClose} isDisabled={busy}>{t('cancel')}</Button>
          <Button color="primary" isLoading={busy} isDisabled={!changed || !name.trim() || configInvalid || configChanged && (!runtime?.allowed || configConflict)} onPress={() => void save()}>{adminT('action.save')}</Button>
        </DrawerFooter>
      </DrawerContent>
      {reinstall && detail?.install?.token ? <AgentReinstallDialog token={detail.install.token} config={runtime?.desired ?? runtime?.current ?? null} onClose={() => setReinstall(false)} /> : null}
    </Drawer>
    <Modal isOpen={pauseCount !== null} onClose={() => setPauseCount(null)}>
      <ModalContent>
        <ModalHeader>{t('pauseAgentTitle')}</ModalHeader>
        <ModalBody>
          <p className="text-small text-default-600">{t('pauseAgentWarning', { count: pauseCount ?? 0 })}</p>
          <Checkbox size="sm" isSelected={pauseMonitors} onValueChange={setPauseMonitors}>{t('pauseLinkedMonitors', { count: pauseCount ?? 0 })}</Checkbox>
        </ModalBody>
        <ModalFooter>
          <Button variant="light" autoFocus onPress={() => setPauseCount(null)}>{adminT('action.cancel')}</Button>
          <Button color="warning" onPress={() => void save(true)}>{t('pauseAgentConfirm')}</Button>
        </ModalFooter>
      </ModalContent>
    </Modal>
    </>
  );
}
