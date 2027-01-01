import { useApiErrorMessage } from '@/api/useApiErrorMessage';
import { Modal, Select } from '@/components/ui/MotionOverlays';
import { Segmented } from '@/components/ui/Segmented';
import { toast } from '@/components/ui/toast';
import {
  latencyTargetSignature,
  type AgentLatencyPreset,
  type AgentLatencyTarget,
  type AgentLatencyTargetInput,
  type LatencyProtocol,
} from '@/types/agent-telemetry';
import {
  Button,
  Input,
  ModalBody,
  ModalContent,
  ModalFooter,
  ModalHeader,
  SelectItem,
  Switch,
} from '@heroui/react';
import { Check, ExternalLink, Pencil, Plus, Sparkles, Trash2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import useSWR from 'swr';
import { useTranslations } from 'use-intl';
import { latencyIncludes, type LatencyScope } from '../../../../shared/latency-scope';
import { useFleet } from '../useConsoleData';
import { latencyPresetsApi, latencyTargetsApi } from './api';

type Choice = { id: string; name: string };
const globalScope = (scope: LatencyScope) => !scope.agent_ids.length && !scope.group_ids.length;
const localScope = (scope: LatencyScope, id: string) => !scope.group_ids.length && scope.agent_ids.length === 1 && scope.agent_ids[0] === id;

function ScopePicker({ label, options, ids, disabled, onChange }: {
  label: string; options: Choice[]; ids: string[]; disabled: boolean; onChange: (ids: string[]) => void;
}) {
  const choices = new Map(options.map(item => [item.id, item.name]));
  for (const id of ids) if (!choices.has(id)) choices.set(id, id);
  return (
    <Select label={label} size="sm" variant="bordered" selectionMode="multiple" selectedKeys={ids}
      isDisabled={disabled} onSelectionChange={keys => onChange(keys === 'all' ? [...choices.keys()] : Array.from(keys, String))}>
      {[...choices].map(([id, name]) => <SelectItem key={id} textValue={name}>{name}</SelectItem>)}
    </Select>
  );
}

function emptyTargetDraft(agentId: string, sortOrder: number): AgentLatencyTargetInput {
  return {
    name: '',
    protocol: 'tcp',
    host: '',
    port: 443,
    interval_seconds: 60,
    timeout_ms: 5000,
    expected_ms: null,
    agent_ids: [agentId],
    group_ids: [],
    excluded_agent_ids: [],
    is_public: true,
    enabled: true,
    sort_order: sortOrder,
  };
}

/**
 * Per-agent outbound latency target manager inside AgentEditDrawer.
 * Lists targets bound to this agent, supports inline CRUD, and lets operators instantiate templates from Settings.
 */
export function AgentLatencySection({
  agentId, groupId, groups,
  probeEnabled,
  disabled = false,
  onChanged,
}: {
  agentId: string;
  groupId: string | null;
  groups: Choice[];
  probeEnabled: boolean;
  disabled?: boolean;
  onChanged?: () => void;
}) {
  const t = useTranslations('admin.agents');
  const adminT = useTranslations('admin');
  const apiErrorMessage = useApiErrorMessage();

  const agents = useFleet().data?.agents ?? [];
  const targetsQuery = useSWR<AgentLatencyTarget[]>(
    'admin:agent-latency-targets',
    () => latencyTargetsApi.list(),
    { revalidateOnFocus: false },
  );
  const presetsQuery = useSWR<AgentLatencyPreset[]>(
    'admin:agent-latency-presets',
    () => latencyPresetsApi.list(),
    { revalidateOnFocus: false },
  );

  const [showAll, setShowAll] = useState(false);
  const [global, setGlobal] = useState(false);
  const agentTargets = useMemo(
    () =>
      (targetsQuery.data ?? [])
        .filter(item => latencyIncludes(item, agentId, groupId))
        .sort((a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name)),
    [targetsQuery.data, agentId, groupId],
  );
  const listedTargets = showAll ? targetsQuery.data ?? [] : agentTargets;
  const groupNames = new Map(groups.map(group => [group.id, group.name]));
  const agentNames = new Map(agents.map(agent => [agent.id, agent.name]));
  const scopeLabel = (target: LatencyScope) => {
    if (globalScope(target)) return t('latencyAllAgents');
    if (localScope(target, agentId)) return t('latencyThisAgent');
    const parts = [];
    if (target.group_ids.length) parts.push(`${t('latencyGroups')}: ${target.group_ids.map(id => groupNames.get(id) ?? id).join(', ')}`);
    if (target.agent_ids.length) parts.push(`${t('latencyAgents')}: ${target.agent_ids.map(id => agentNames.get(id) ?? id).join(', ')}`);
    return parts.join(' · ');
  };
  const presets = presetsQuery.data ?? [];

  const existingSignatures = useMemo(
    () => new Set(agentTargets.map((item) => latencyTargetSignature(item))),
    [agentTargets],
  );

  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<AgentLatencyTarget | null>(null);
  const [draft, setDraft] = useState<AgentLatencyTargetInput>(() => emptyTargetDraft(agentId, 10));
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [addingPresetId, setAddingPresetId] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<AgentLatencyTarget | null>(null);

  const nextSortOrder = () =>
    agentTargets.length ? Math.max(...agentTargets.map((item) => item.sort_order)) + 10 : 10;

  const openCreate = () => {
    setEditing(null);
    setGlobal(false);
    setFormError('');
    setDraft(emptyTargetDraft(agentId, nextSortOrder()));
    setModalOpen(true);
  };

  const openEdit = (target: AgentLatencyTarget) => {
    setEditing(target);
    setGlobal(globalScope(target));
    setFormError('');
    setDraft({
      name: target.name,
      protocol: target.protocol,
      host: target.host,
      port: target.port,
      interval_seconds: target.interval_seconds,
      timeout_ms: target.timeout_ms,
      expected_ms: target.expected_ms ?? null,
      agent_ids: target.agent_ids,
      group_ids: target.group_ids,
      excluded_agent_ids: target.excluded_agent_ids,
      is_public: target.is_public,
      enabled: target.enabled,
      sort_order: target.sort_order,
    });
    setModalOpen(true);
  };

  const applyPreset = async (preset: AgentLatencyPreset) => {
    const sig = latencyTargetSignature(preset);
    if (existingSignatures.has(sig)) return;
    setAddingPresetId(preset.id);
    try {
      await latencyTargetsApi.create({
        name: preset.name,
        protocol: preset.protocol,
        host: preset.host,
        port: preset.protocol === 'tcp' ? (preset.port ?? 443) : null,
        interval_seconds: preset.interval_seconds,
        timeout_ms: preset.timeout_ms,
        expected_ms: preset.expected_ms ?? null,
        agent_ids: [agentId],
        group_ids: [],
        excluded_agent_ids: [],
        is_public: preset.is_public,
        enabled: true,
        sort_order: nextSortOrder(),
      });
      await targetsQuery.mutate();
      onChanged?.();
      toast.success(t('latencyTargetSaved'));
    } catch (e) {
      toast.error(apiErrorMessage(e));
    } finally {
      setAddingPresetId(null);
    }
  };

  const handleSave = async () => {
    const name = draft.name.trim();
    const host = draft.host.trim();
    if (!name || !host) {
      setFormError(t('latencyTargetRequired'));
      return;
    }
    if (!global && globalScope(draft)) {
      setFormError(t('latencyScopeRequired'));
      return;
    }
    const timeoutMs = Math.min(15000, Math.max(500, Math.round(draft.timeout_ms || 5000)));
    let expectedMs: number | null = null;
    if (draft.expected_ms != null) {
      const parsed = Math.round(Number(draft.expected_ms));
      if (!Number.isFinite(parsed) || parsed < 1 || parsed > 15000 || parsed > timeoutMs) {
        setFormError(t('latencyExpectedInvalid', { max: Math.min(15000, timeoutMs) }));
        return;
      }
      expectedMs = parsed;
    }
    const payload: AgentLatencyTargetInput = {
      ...draft,
      name,
      host,
      port: draft.protocol === 'tcp' ? (draft.port && draft.port > 0 ? Math.min(65535, Math.round(draft.port)) : 443) : null,
      interval_seconds: Math.min(3600, Math.max(15, Math.round(draft.interval_seconds || 60))),
      timeout_ms: timeoutMs,
      expected_ms: expectedMs,
      agent_ids: global ? [] : draft.agent_ids,
      group_ids: global ? [] : draft.group_ids,
      sort_order: Math.round(draft.sort_order || 0),
    };
    setSaving(true);
    setFormError('');
    try {
      if (editing) {
        await latencyTargetsApi.update(editing.id, payload);
      } else {
        await latencyTargetsApi.create(payload);
      }
      await targetsQuery.mutate();
      if (!latencyIncludes(payload, agentId, groupId)) setShowAll(true);
      onChanged?.();
      toast.success(t('latencyTargetSaved'));
      setModalOpen(false);
    } catch (e) {
      setFormError(apiErrorMessage(e));
    } finally {
      setSaving(false);
    }
  };

  const quickToggle = async (target: AgentLatencyTarget, patch: Partial<AgentLatencyTargetInput>) => {
    setBusyId(target.id);
    try {
      await latencyTargetsApi.update(target.id, patch);
      await targetsQuery.mutate();
      onChanged?.();
    } catch (e) {
      toast.error(apiErrorMessage(e));
    } finally {
      setBusyId(null);
    }
  };

  const confirmDelete = async () => {
    if (!pendingDelete) return;
    setBusyId(pendingDelete.id);
    try {
      await latencyTargetsApi.remove(pendingDelete.id);
      await targetsQuery.mutate();
      onChanged?.();
      toast.success(t('latencyTargetDeleted'));
      setPendingDelete(null);
    } catch (e) {
      toast.error(apiErrorMessage(e));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section className="polaris-card flex flex-col gap-3.5 p-4" aria-label={t('latencyTargetsTitle')}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-[13px] font-semibold text-[var(--polaris-ink)]">{t('latencyTargetsTitle')}</h3>
          <p className="mt-0.5 text-tiny text-default-500">{t('agentLatencySectionHint')}</p>
        </div>
        <Button
          size="sm"
          variant="flat"
          color="primary"
          className="shrink-0"
          isDisabled={disabled}
          startContent={<Plus size={14} />}
          onPress={openCreate}
        >
          {t('latencyTargetAdd')}
        </Button>
      </div>

      {!probeEnabled ? (
        <p role="status" className="polaris-well px-3 py-2.5 text-tiny text-[var(--polaris-ink-2)]">{t('latencyProbeDisabledHint')}</p>
      ) : null}

      {/* Add from global presets / 从全局预设添加 */}
      <div className="polaris-well flex flex-col gap-2 rounded-xl px-3 py-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 text-[11.5px] font-medium text-[var(--polaris-ink-2)]">
            <Sparkles size={12} className="text-[var(--polaris-ink-4)]" aria-hidden="true" />
            {t('latencyAddFromPresets')}
          </span>
          <Link
            to="/admin/settings#settings-latencyPresets"
            className="inline-flex items-center gap-1 text-[11px] text-[var(--polaris-ink-3)] hover:text-[var(--polaris-ink)]"
          >
            {t('latencyManagePresetsLink')}
            <ExternalLink size={11} aria-hidden="true" />
          </Link>
        </div>

        {presetsQuery.isLoading ? (
          <p className="text-tiny text-default-400">{t('loading')}</p>
        ) : presetsQuery.error ? (
          <p className="text-tiny text-danger">{apiErrorMessage(presetsQuery.error)}</p>
        ) : presets.length === 0 ? (
          <p className="text-tiny text-default-500">{t('latencyNoPresetsHint')}</p>
        ) : (
          <div className="flex flex-wrap gap-1.5">
            {presets.map((preset) => {
              const added = existingSignatures.has(latencyTargetSignature(preset));
              return (
                <Button
                  key={preset.id}
                  size="sm"
                  variant={added ? 'flat' : 'bordered'}
                  color={added ? 'success' : 'default'}
                  className="h-7 px-2.5 text-[11.5px]"
                  isLoading={addingPresetId === preset.id}
                  isDisabled={disabled || added || addingPresetId !== null}
                  startContent={added ? <Check size={12} /> : <Plus size={12} />}
                  onPress={() => void applyPreset(preset)}
                >
                  {preset.name}
                  <span className="ml-1 font-mono text-[10.5px] opacity-70">
                    {preset.protocol.toUpperCase()}
                  </span>
                </Button>
              );
            })}
          </div>
        )}
      </div>

      <Switch size="sm" isSelected={showAll} onValueChange={setShowAll}>
        <span className="text-tiny">{t('latencyShowAll')}</span>
      </Switch>
      {targetsQuery.error ? (
        <div role="alert" className="flex items-center justify-between gap-2 rounded-lg bg-danger/10 px-3 py-2 text-tiny text-danger">
          <span>{apiErrorMessage(targetsQuery.error)}</span>
          <Button size="sm" variant="light" color="danger" onPress={() => void targetsQuery.mutate()}>
            {adminT('action.retry')}
          </Button>
        </div>
      ) : targetsQuery.isLoading ? (
        <p className="text-tiny text-default-500">{t('loading')}</p>
      ) : listedTargets.length === 0 ? (
        <p className="rounded-xl border border-dashed border-[var(--polaris-line)] px-3 py-4 text-center text-tiny text-[var(--polaris-ink-4)]">
          {t('agentLatencyEmpty')}
        </p>
      ) : (
        <div className="divide-y divide-[var(--polaris-line-soft)] rounded-xl border border-[var(--polaris-line-soft)]">
          {listedTargets.map(target => {
            const local = localScope(target, agentId);
            const excluded = target.excluded_agent_ids.includes(agentId);
            const label = scopeLabel(target);
            return (
              <div key={target.id} className="flex flex-wrap items-center gap-2.5 px-3 py-2.5">
                <span className="inline-flex h-5 shrink-0 items-center rounded bg-[var(--polaris-active)] px-1.5 font-mono text-[10px] font-semibold uppercase text-[var(--polaris-ink-2)]">
                  {target.protocol}
                </span>
                <div className="min-w-0 flex-[1_1_9rem]">
                  <p className="truncate text-[12.5px] font-medium text-[var(--polaris-ink)]">{target.name}</p>
                  <p className="truncate text-[11px] text-default-500" title={label}>{label}</p>
                  <p className="truncate font-mono text-[11px] text-[var(--polaris-ink-4)]">
                    {target.host}{target.protocol === 'tcp' && target.port ? `:${target.port}` : ''} · {target.interval_seconds}s{target.expected_ms != null ? ` · ≤${target.expected_ms}ms` : ''}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  {!local || excluded ? (
                    latencyIncludes(target, agentId, groupId) && (
                      <Button size="sm" variant="flat" isDisabled={disabled || busyId === target.id}
                        onPress={() => void quickToggle(target, { excluded_agent_ids: excluded
                          ? target.excluded_agent_ids.filter(id => id !== agentId) : [...target.excluded_agent_ids, agentId] })}>
                        {excluded ? t('latencyRestore') : t('latencyExclude')}
                      </Button>
                    )
                  ) : (
                    <>
                      <Switch
                        size="sm"
                        aria-label={t('latencyColPublic')}
                        isSelected={target.is_public}
                        isDisabled={disabled || busyId === target.id}
                        onValueChange={(is_public) => void quickToggle(target, { is_public })}
                      >
                        <span className="text-[11px] text-[var(--polaris-ink-3)]">{t('latencyColPublic')}</span>
                      </Switch>
                      <Switch
                        size="sm"
                        aria-label={t('latencyColEnabled')}
                        isSelected={target.enabled}
                        isDisabled={disabled || busyId === target.id}
                        onValueChange={(enabled) => void quickToggle(target, { enabled })}
                      />
                    </>
                  )}
                  <Button
                    isIconOnly
                    size="sm"
                    variant="light"
                    aria-label={adminT('action.edit')}
                    isDisabled={disabled || busyId === target.id}
                    onPress={() => openEdit(target)}
                  >
                    <Pencil size={13} />
                  </Button>
                  {showAll || local ? <Button
                    isIconOnly
                    size="sm"
                    variant="light"
                    color="danger"
                    aria-label={adminT('action.delete')}
                    isDisabled={disabled || busyId === target.id}
                    onPress={() => setPendingDelete(target)}
                  >
                    <Trash2 size={13} />
                  </Button> : null}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Create / Edit target modal */}
      <Modal isOpen={modalOpen} onClose={() => !saving && setModalOpen(false)} size="md" scrollBehavior="inside">
        <ModalContent>
          <ModalHeader>{editing ? t('latencyTargetEdit') : t('latencyTargetAdd')}</ModalHeader>
          <ModalBody className="gap-3.5">
            <Input
              size="sm"
              variant="bordered"
              label={t('latencyFieldName')}
              placeholder="Cloudflare DNS"
              value={draft.name}
              onValueChange={(name) => setDraft((prev) => ({ ...prev, name }))}
              isRequired
              isDisabled={saving}
              autoFocus
            />

            <div className="polaris-well flex flex-col gap-2 rounded-xl p-3">
              <span className="text-tiny font-medium text-default-600">{t('latencyScope')}</span>
              <Switch size="sm" isSelected={global} onValueChange={setGlobal} isDisabled={saving}>{t('latencyAllAgents')}</Switch>
              {!global && <>
                <ScopePicker label={t('latencyAgents')} options={agents} ids={draft.agent_ids} disabled={saving}
                  onChange={agent_ids => setDraft(prev => ({ ...prev, agent_ids }))} />
                {(groups.length > 0 || draft.group_ids.length > 0) && <ScopePicker label={t('latencyGroups')} options={groups} ids={draft.group_ids} disabled={saving}
                  onChange={group_ids => setDraft(prev => ({ ...prev, group_ids }))} />}
              </>}
              <ScopePicker label={t('latencyExcluded')} options={agents} ids={draft.excluded_agent_ids} disabled={saving}
                onChange={excluded_agent_ids => setDraft(prev => ({ ...prev, excluded_agent_ids }))} />
              <p className="text-tiny text-default-500">{t('latencyScopeHint')}</p>
              {(global || editing && !localScope(editing, agentId) || !localScope(draft, agentId)) && (
                <p role="status" className="text-tiny font-medium text-warning-700">{t('latencySharedEdit')}</p>
              )}
            </div>
            <div className="flex flex-col gap-1.5">
              <span className="text-tiny font-medium text-default-600">{t('latencyFieldProtocol')}</span>
              <Segmented<LatencyProtocol>
                value={draft.protocol}
                onChange={(protocol) =>
                  setDraft((prev) => ({
                    ...prev,
                    protocol,
                    port: protocol === 'tcp' ? (prev.port ?? 443) : null,
                  }))
                }
                label={t('latencyFieldProtocol')}
                options={[
                  { value: 'tcp', label: 'TCP' },
                  { value: 'icmp', label: 'ICMP' },
                ]}
                className="self-start"
              />
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1fr)_7rem]">
              <Input
                size="sm"
                variant="bordered"
                label={t('latencyFieldHost')}
                placeholder="1.1.1.1"
                value={draft.host}
                onValueChange={(host) => setDraft((prev) => ({ ...prev, host }))}
                isRequired
                isDisabled={saving}
              />
              {draft.protocol === 'tcp' ? (
                <Input
                  type="number"
                  size="sm"
                  variant="bordered"
                  min={1}
                  max={65535}
                  label={t('latencyFieldPort')}
                  value={draft.port != null ? String(draft.port) : ''}
                  onValueChange={(val) => setDraft((prev) => ({ ...prev, port: val ? Number(val) : null }))}
                  isDisabled={saving}
                />
              ) : null}
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Input
                type="number"
                size="sm"
                variant="bordered"
                min={15}
                max={3600}
                label={t('latencyFieldInterval')}
                value={String(draft.interval_seconds)}
                onValueChange={(val) => setDraft((prev) => ({ ...prev, interval_seconds: Number(val) || 60 }))}
                isDisabled={saving}
              />
              <Input
                type="number"
                size="sm"
                variant="bordered"
                min={500}
                max={15000}
                label={t('latencyFieldTimeout')}
                value={String(draft.timeout_ms)}
                onValueChange={(val) => setDraft((prev) => ({ ...prev, timeout_ms: Number(val) || 5000 }))}
                isDisabled={saving}
              />
            </div>

            <Input
              type="number"
              size="sm"
              variant="bordered"
              min={1}
              max={Math.min(15000, draft.timeout_ms || 5000)}
              label={t('latencyFieldExpected')}
              description={t('latencyFieldExpectedHint')}
              placeholder={t('latencyFieldExpectedPlaceholder')}
              value={draft.expected_ms != null ? String(draft.expected_ms) : ''}
              onValueChange={(val) => setDraft((prev) => ({ ...prev, expected_ms: val.trim() === '' ? null : Number(val) }))}
              isDisabled={saving}
            />

            <div className="polaris-well grid grid-cols-1 gap-2.5 rounded-xl px-3.5 py-2.5 sm:grid-cols-2">
              <Switch
                size="sm"
                isSelected={draft.is_public}
                isDisabled={saving}
                onValueChange={(is_public) => setDraft((prev) => ({ ...prev, is_public }))}
              >
                <span className="text-[12px]">{t('latencyColPublic')}</span>
              </Switch>
              <Switch
                size="sm"
                isSelected={draft.enabled}
                isDisabled={saving}
                onValueChange={(enabled) => setDraft((prev) => ({ ...prev, enabled }))}
              >
                <span className="text-[12px]">{t('latencyColEnabled')}</span>
              </Switch>
            </div>

            {formError ? <p role="alert" className="text-small text-danger">{formError}</p> : null}
          </ModalBody>
          <ModalFooter>
            <Button variant="light" isDisabled={saving} onPress={() => setModalOpen(false)}>
              {adminT('action.cancel')}
            </Button>
            <Button color="primary" isLoading={saving} onPress={() => void handleSave()}>
              {adminT('action.save')}
            </Button>
          </ModalFooter>
        </ModalContent>
      </Modal>

      {/* Delete confirmation modal */}
      <Modal isOpen={pendingDelete !== null} onClose={() => !busyId && setPendingDelete(null)} size="sm">
        <ModalContent>
          <ModalHeader>{t('latencyTargetDeleteTitle')}</ModalHeader>
          <ModalBody>
            <p className="text-small text-default-600">
              {t(pendingDelete && !localScope(pendingDelete, agentId) ? 'latencySharedDelete' : 'latencyTargetDeleteConfirm', { name: pendingDelete?.name ?? '' })}
            </p>
          </ModalBody>
          <ModalFooter>
            <Button variant="light" isDisabled={Boolean(busyId)} onPress={() => setPendingDelete(null)}>
              {adminT('action.cancel')}
            </Button>
            <Button color="danger" isLoading={Boolean(busyId)} onPress={() => void confirmDelete()}>
              {adminT('action.delete')}
            </Button>
          </ModalFooter>
        </ModalContent>
      </Modal>
    </section>
  );
}
