import { useApiErrorMessage } from '@/api/useApiErrorMessage';
import { adminTokenApi } from '@/auth/api';
import { Modal } from '@/components/ui/MotionOverlays';
import { toast } from '@/components/ui/toast';
import { Button, Checkbox, Input, ModalBody, ModalContent, ModalFooter, ModalHeader, Skeleton } from '@heroui/react';
import { Copy, Plus } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type { AdminApiScope, AdminApiToken } from '../../../../shared/admin-api-tokens';

type Dialog = { kind: 'create' } | { kind: 'issued'; token: string } | { kind: 'revoke'; item: AdminApiToken };

function defaultExpiry() {
  const date = new Date();
  date.setDate(date.getDate() + 30);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

export function AdminApiTokensPanel() {
  const t = useTranslations('admin.apiTokens');
  const locale = useLocale();
  const message = useApiErrorMessage();
  const [items, setItems] = useState<AdminApiToken[] | null>(null);
  const [error, setError] = useState('');
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState('');
  const [expiry, setExpiry] = useState('');
  const [monitors, setMonitors] = useState(false);
  const [agents, setAgents] = useState(false);
  const labels: Record<AdminApiScope, string> = {
    read: t('read'), 'monitors:write': t('monitors'), 'agents:write': t('agents'),
  };
  const format = (seconds: number) => new Date(seconds * 1000).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' });
  const tokenLabel = (item: AdminApiToken) => `${item.name} · ${item.id.slice(0, 8)}`;
  const expiresAt = Math.floor(Date.parse(expiry) / 1000);
  const validExpiry = expiresAt > Date.now() / 1000 && expiresAt <= 253402300799;

  const load = useCallback(async () => {
    setError('');
    try { setItems((await adminTokenApi.list()).tokens); }
    catch (err) { setError(message(err)); }
  }, [message]);
  useEffect(() => { void load(); }, [load]);

  function startCreate() {
    setName('');
    setExpiry(defaultExpiry());
    setMonitors(false);
    setAgents(false);
    setDialog({ kind: 'create' });
  }

  async function create() {
    if (busy || !name.trim() || !validExpiry) return;
    const scopes: AdminApiScope[] = ['read'];
    if (monitors) scopes.push('monitors:write');
    if (agents) scopes.push('agents:write');
    setBusy(true);
    try {
      const { item, token } = await adminTokenApi.create({ name: name.trim(), expires_at: expiresAt, scopes });
      setItems(prev => [item, ...(prev ?? [])]);
      setDialog({ kind: 'issued', token });
    } catch (err) { toast.error(message(err)); }
    finally { setBusy(false); }
  }

  async function revoke(item: AdminApiToken) {
    if (busy) return;
    setBusy(true);
    try {
      await adminTokenApi.revoke(item.id);
      setItems(prev => prev?.filter(row => row.id !== item.id) ?? []);
      setDialog(null);
      toast.success(t('revoked'));
    } catch (err) { toast.error(message(err)); }
    finally { setBusy(false); }
  }

  async function copy(token: string) {
    try { await navigator.clipboard.writeText(token); toast.success(t('copied')); }
    catch { toast.error(message('clipboard_copy_failed')); }
  }

  return (
    <div className="mt-4 border-t border-[var(--polaris-line-soft)] pt-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-auto basis-60">
          <h3 className="text-[14px] font-semibold text-[var(--polaris-ink)]">{t('title')}</h3>
          <p className="mt-1 text-[13px] text-[var(--polaris-ink-3)]">{t('description')}</p>
        </div>
        <Button size="sm" color="primary" startContent={<Plus size={14} />} isDisabled={!items} onPress={startCreate}>
          {t('create')}
        </Button>
      </div>
      {error ? (
        <div role="alert" className="mt-3 flex items-center gap-2 text-sm text-danger">
          {error}<Button size="sm" variant="light" onPress={() => void load()}>{t('retry')}</Button>
        </div>
      ) : !items ? <Skeleton className="mt-3 h-10 rounded-lg" /> : items.length === 0 ? (
        <p className="mt-3 text-[13px] text-[var(--polaris-ink-3)]">{t('empty')}</p>
      ) : (
        <ul className="mt-3 divide-y divide-[var(--polaris-line-soft)]">
          {items.map(item => (
            <li key={item.id} className="flex flex-wrap items-center justify-between gap-3 py-3 text-[13px]">
              <div className="min-w-0 flex-auto basis-56">
                <div className="flex flex-wrap items-center gap-2">
                  <strong className="break-all font-medium">{item.name}</strong>
                  <code className="text-xs text-[var(--polaris-ink-3)]" title={item.id}>{item.id.slice(0, 8)}</code>
                  {item.expires_at * 1000 <= Date.now() && <span className="text-warning-600">{t('expired')}</span>}
                </div>
                <p className="mt-1 text-[var(--polaris-ink-2)]">{item.scopes.map(scope => labels[scope]).join(' · ')}</p>
                <p className="mt-1 flex flex-wrap gap-x-4 text-[var(--polaris-ink-3)]">
                  <span>{t('created')}: {format(item.created_at)}</span>
                  <span>{t('expires')}: {format(item.expires_at)}</span>
                  <span>{t('lastUsed')}: {item.last_used_at ? format(item.last_used_at) : t('never')}</span>
                </p>
              </div>
              <Button size="sm" variant="light" color="danger" aria-label={t('revokeName', { name: tokenLabel(item) })}
                onPress={() => setDialog({ kind: 'revoke', item })}>{t('revoke')}</Button>
            </li>
          ))}
        </ul>
      )}
      {dialog && (
        <Modal isOpen isDismissable={!busy && dialog.kind !== 'issued'} isKeyboardDismissDisabled={busy || dialog.kind === 'issued'}
          hideCloseButton={busy || dialog.kind === 'issued'} onOpenChange={open => { if (!open && !busy) setDialog(null); }}>
          <ModalContent className="bg-[var(--polaris-card)]">
            <ModalHeader className="break-all">{dialog.kind === 'revoke' ? t('revokeName', { name: tokenLabel(dialog.item) }) : dialog.kind === 'issued' ? t('issued') : t('create')}</ModalHeader>
            <ModalBody className="gap-4 text-sm">
              {dialog.kind === 'create' ? (
                <>
                  <Input autoFocus isRequired label={t('name')} maxLength={80} value={name} onValueChange={setName} />
                  <Input isRequired type="datetime-local" label={t('expires')} value={expiry} onValueChange={setExpiry}
                    isInvalid={!validExpiry} errorMessage={!validExpiry ? t('future') : undefined} />
                  <div className="flex flex-col gap-2">
                    <p className="text-[var(--polaris-ink-2)]">{t('permissions')}</p>
                    <Checkbox size="sm" isSelected={monitors} onValueChange={setMonitors}>{labels['monitors:write']}</Checkbox>
                    <Checkbox size="sm" isSelected={agents} onValueChange={setAgents}>{labels['agents:write']}</Checkbox>
                  </div>
                </>
              ) : dialog.kind === 'issued' ? (
                <>
                  <p>{t('once')}</p>
                  <code className="select-all break-all rounded-lg bg-default-100 p-3 font-mono text-[13px]" dir="ltr">{dialog.token}</code>
                </>
              ) : <p>{t('confirm')}</p>}
            </ModalBody>
            <ModalFooter>
              {dialog.kind === 'issued' ? (
                <>
                  <Button variant="bordered" startContent={<Copy size={15} />} onPress={() => void copy(dialog.token)}>{t('copy')}</Button>
                  <Button color="primary" onPress={() => setDialog(null)}>{t('done')}</Button>
                </>
              ) : (
                <>
                  <Button variant="bordered" isDisabled={busy} onPress={() => setDialog(null)}>{t('cancel')}</Button>
                  {dialog.kind === 'create' ? (
                    <Button color="primary" isDisabled={!name.trim() || !validExpiry} isLoading={busy} onPress={() => void create()}>{t('create')}</Button>
                  ) : (
                    <Button color="danger" isLoading={busy} onPress={() => void revoke(dialog.item)}>{t('revoke')}</Button>
                  )}
                </>
              )}
            </ModalFooter>
          </ModalContent>
        </Modal>
      )}
    </div>
  );
}
