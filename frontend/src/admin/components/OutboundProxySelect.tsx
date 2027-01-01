import { useBackendCapabilities } from '@/api/backend';
import { requestJson } from '@/api/client';
import { Select } from '@/components/ui/MotionOverlays';
import { Button, SelectItem } from '@heroui/react';
import useSWR from 'swr';
import { useTranslations } from 'use-intl';

interface OutboundProfiles {
  default: string;
  proxies: { name: string; protocol: 'http' | 'https' | 'socks5' }[];
}

export function OutboundProxySelect({ value, onChange, disabled }: {
  value: string;
  onChange: (name: string) => void;
  disabled: boolean;
}) {
  const t = useTranslations('admin');
  const backend = useBackendCapabilities().data;
  const enabled = backend?.runtime === 'go' && (backend.monitoring.outboundProxies || Boolean(value));
  const { data, error, mutate } = useSWR(enabled ? '/api/admin/outbound-proxies' : null,
    (path: string) => requestJson<OutboundProfiles>(path), { revalidateOnFocus: false });
  if (!enabled) return null;
  if (!data && error) return (
    <div role="alert" className="flex items-center gap-2 text-small text-danger">
      {t('form.outboundLoadFailed')}
      <Button size="sm" variant="light" onPress={() => void mutate()}>{t('action.retry')}</Button>
    </div>
  );
  const direct = t('form.outboundDirect');
  const global = data?.default === 'direct' ? direct : data?.default;
  const items = [
    { key: '_default', label: [t('form.outboundInherit'), global].filter(Boolean).join(' · ') },
    { key: 'direct', label: direct },
    ...(data?.proxies ?? []).map(({ name, protocol }) => ({ key: name, label: name + ' · ' + protocol.toUpperCase() })),
  ];
  const missing = Boolean(value && !items.some(item => item.key === value));
  if (missing) items.push({ key: value, label: value });
  return (
    <Select label={t('form.outboundProxy')} items={items} variant="bordered" disallowEmptySelection
      selectedKeys={[value || '_default']} isDisabled={disabled || !data} isLoading={!data}
      disabledKeys={missing ? [value] : []} isInvalid={Boolean(data && missing)}
      errorMessage={t('error.outbound_proxy_invalid')}
      onChange={event => onChange(event.target.value === '_default' ? '' : event.target.value)}>
      {item => <SelectItem key={item.key}>{item.label}</SelectItem>}
    </Select>
  );
}
