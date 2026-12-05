import { Input, Switch } from '@heroui/react';
import { useTranslations } from 'use-intl';
import { useState } from 'react';
import { AGENT_TELEMETRY_DEFAULTS, type AgentRuntimeConfig } from '../../../../shared/agent-runtime-config';

const TELEMETRY_FIELDS: ReadonlyArray<{
  key: keyof typeof AGENT_TELEMETRY_DEFAULTS;
  labelKey: string;
}> = [
  { key: 'collect_public_ip', labelKey: 'collectPublicIp' },
  { key: 'collect_geo', labelKey: 'collectGeo' },
  { key: 'collect_system_meta', labelKey: 'collectSystemMeta' },
  { key: 'collect_interfaces', labelKey: 'collectInterfaces' },
  { key: 'collect_mounts', labelKey: 'collectMounts' },
  { key: 'collect_processes', labelKey: 'collectProcesses' },
  { key: 'collect_gpus', labelKey: 'collectGpus' },
  { key: 'collect_sensors', labelKey: 'collectSensors' },
  { key: 'collect_containers', labelKey: 'collectContainers' },
];

/** 编辑 Agent 采样、上报间隔、网卡与挂载点过滤及按需采集隐私开关。 / Edit Agent sampling/reporting intervals, NIC/mount filters, and opt-in telemetry/privacy toggles. */
export function AgentRuntimeFields({ value, onChange, disabled, autoUpdateSupported, telemetrySupported = true }: {
  value: AgentRuntimeConfig;
  onChange: (next: AgentRuntimeConfig) => void;
  disabled: boolean;
  autoUpdateSupported: boolean;
  telemetrySupported?: boolean;
}) {
  const t = useTranslations('admin.agent');
  // 保留输入中的逗号和空格，提交给父组件时再解析为列表。 / Preserve commas and spaces while editing; parse the list before passing it to the parent.
  const [filters, setFilters] = useState(() => ({ include_nics: value.include_nics.join(', '), exclude_nics: value.exclude_nics.join(', '), include_mounts: value.include_mounts.join(', '), exclude_mounts: value.exclude_mounts.join(', ') }));
  const normalized: AgentRuntimeConfig = { ...AGENT_TELEMETRY_DEFAULTS, ...value };
  const collectPublicIp = normalized.collect_public_ip;
  const cadenceInvalid = !Number.isInteger(value.sample_interval_secs) || !Number.isInteger(value.report_interval_secs) || value.sample_interval_secs < 1 || value.sample_interval_secs > value.report_interval_secs || value.report_interval_secs > 1800;
  return <div className="flex flex-col gap-3">
    <div className="grid gap-3 sm:grid-cols-2">
      <Input type="number" name="sample_interval_secs" label={t('sampleInterval')} min={1} max={1800} value={String(value.sample_interval_secs || '')} onValueChange={(input) => onChange({ ...normalized, sample_interval_secs: Number(input) })} isDisabled={disabled} isInvalid={cadenceInvalid} />
      <Input type="number" name="report_interval_secs" label={t('reportInterval')} min={1} max={1800} value={String(value.report_interval_secs || '')} onValueChange={(input) => onChange({ ...normalized, report_interval_secs: Number(input) })} isDisabled={disabled} isInvalid={cadenceInvalid} />
      {(['include_nics', 'exclude_nics', 'include_mounts', 'exclude_mounts'] as const).map((key, index) => <Input key={key} name={key} label={t(['includeNics', 'excludeNics', 'includeMounts', 'excludeMounts'][index])} value={filters[key]} onValueChange={(input) => { setFilters((previous) => ({ ...previous, [key]: input })); onChange({ ...normalized, [key]: input.split(',').map((entry) => entry.trim()).filter(Boolean) }); }} isDisabled={disabled} />)}
    </div>
    {cadenceInvalid ? <p role="alert" className="text-tiny text-danger">{t('cadenceInvalid')}</p> : null}
    <div className="polaris-well px-3.5 py-3"><Switch name="auto_update" isSelected={value.auto_update} onValueChange={(auto_update) => onChange({ ...normalized, auto_update })} isDisabled={disabled || !autoUpdateSupported}>{t('autoUpdate')}</Switch><p className="mt-1 text-tiny text-default-500">{t(autoUpdateSupported ? 'autoUpdateHint' : 'autoUpdateUnavailable')}</p></div>
    <section className="polaris-well flex flex-col gap-2.5 px-3.5 py-3" aria-label={t('telemetryTitle')}>
      <div>
        <h4 className="text-[12.5px] font-semibold text-[var(--polaris-ink)]">{t('telemetryTitle')}</h4>
        <p className="mt-0.5 text-tiny text-default-500">{t('telemetryHint')}</p>
      </div>
      {!telemetrySupported ? (
        <p role="status" className="rounded-lg border border-warning/30 bg-warning/[0.08] px-3 py-2 text-tiny text-warning-700 dark:text-warning-400">
          {t('telemetryUpgradeRequired')}
        </p>
      ) : null}
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {TELEMETRY_FIELDS.map(({ key, labelKey }) => {
          const geoBlocked = key === 'collect_geo' && !collectPublicIp;
          return (
            <Switch
              key={key}
              size="sm"
              name={key}
              isSelected={normalized[key]}
              onValueChange={(selected) => onChange({ ...normalized, [key]: selected })}
              isDisabled={disabled || geoBlocked}
            >
              <span className="text-[12px] text-[var(--polaris-ink)]">{t(labelKey)}</span>
            </Switch>
          );
        })}
      </div>
      {!collectPublicIp ? (
        <p role="status" className="rounded-lg border border-[var(--polaris-line)] bg-[var(--polaris-card)] px-3 py-2 text-tiny text-[var(--polaris-ink-2)]">
          {t('collectPublicIpDisabledHint')}
        </p>
      ) : null}
    </section>
  </div>;
}
