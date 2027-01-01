import { basePath } from '../../lib/base-path';
import { useApiErrorMessage } from '@/api/useApiErrorMessage';
import { Modal } from '@/components/ui/MotionOverlays';
import { toast } from '@/components/ui/toast';
import {
  buildPrometheusConfig,
  generateMetricsToken,
  METRICS_TOKEN_MAX,
  validateMetricsToken,
} from '@/lib/status-operations';
import { Button, Input, ModalBody, ModalContent, ModalFooter, ModalHeader, Switch } from '@heroui/react';
import clsx from 'clsx';
import { Activity, Check, Copy, Eye, EyeOff, KeyRound, Sparkles, Trash2 } from 'lucide-react';
import { useId, useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import { settingsApi } from './api';

export function PrometheusMetricsCard({
  enabled,
  tokenConfigured,
  onSyncValues,
}: {
  enabled: boolean;
  tokenConfigured: boolean;
  onSyncValues: (nextValues: Record<string, unknown>) => void;
}) {
  const t = useTranslations('admin');
  const apiErrorMessage = useApiErrorMessage();
  const tokenInputId = useId();

  const [tokenInput, setTokenInput] = useState('');
  const [showToken, setShowToken] = useState(false);
  const [toggleBusy, setToggleBusy] = useState(false);
  const [tokenBusy, setTokenBusy] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [copiedKey, setCopiedKey] = useState<'endpoint' | 'token' | 'config' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const origin = typeof window !== 'undefined' ? window.location.origin + basePath : '';
  const endpointUrl = `${origin}/metrics`;

  const tokenCheck = useMemo(() => validateMetricsToken(tokenInput), [tokenInput]);
  const snippet = useMemo(
    () => buildPrometheusConfig(origin, tokenConfigured, tokenCheck === 'ok' ? tokenInput : undefined),
    [origin, tokenConfigured, tokenCheck, tokenInput],
  );

  async function copyText(text: string, key: 'endpoint' | 'token' | 'config') {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      toast.success(t('metrics.copied'));
      setTimeout(() => setCopiedKey((curr) => (curr === key ? null : curr)), 1600);
    } catch {
      toast.error(apiErrorMessage(new Error('clipboard_copy_failed')));
    }
  }

  async function toggleEnabled(next: boolean) {
    if (toggleBusy) return;
    setToggleBusy(true);
    setError(null);
    try {
      const res = await settingsApi.updateSettings({ 'metrics.enabled': next });
      onSyncValues(res.values);
      toast.success(t(next ? 'metrics.toastEnabled' : 'metrics.toastDisabled'));
    } catch (err) {
      setError(apiErrorMessage(err));
    } finally {
      setToggleBusy(false);
    }
  }

  async function saveToken() {
    if (tokenBusy) return;
    setError(null);
    if (tokenCheck !== 'ok') {
      setError(t('metrics.tokenInvalidHint'));
      return;
    }
    setTokenBusy(true);
    try {
      const res = await settingsApi.updateSettings({ 'metrics.token': tokenInput });
      onSyncValues(res.values);
      setTokenInput('');
      setShowToken(false);
      toast.success(t('metrics.toastTokenSaved'));
    } catch (err) {
      setError(apiErrorMessage(err));
    } finally {
      setTokenBusy(false);
    }
  }

  async function clearToken() {
    if (tokenBusy) return;
    setTokenBusy(true);
    setError(null);
    try {
      const res = await settingsApi.updateSettings({ 'metrics.token': '' });
      onSyncValues(res.values);
      setTokenInput('');
      setConfirmClear(false);
      toast.success(t('metrics.toastTokenCleared'));
    } catch (err) {
      setError(apiErrorMessage(err));
    } finally {
      setTokenBusy(false);
    }
  }

  const handleGenerate = () => {
    setError(null);
    setTokenInput(generateMetricsToken());
    setShowToken(true);
  };

  return (
    <div className="polaris-card mt-4 p-4">
      <div className="flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <Activity size={15} className="shrink-0 text-[var(--polaris-ink-4)]" aria-hidden="true" />
            <h3 className="text-[14px] font-semibold text-[var(--polaris-ink)]">
              {t('metrics.title')}
            </h3>
            <span
              className={clsx(
                'inline-flex h-5 items-center rounded-full border px-2 text-[11px] font-medium',
                tokenConfigured
                  ? 'border-success/25 bg-success/10 text-success-700 dark:text-success-400'
                  : 'border-[var(--polaris-line)] bg-[var(--polaris-well)] text-[var(--polaris-ink-4)]',
              )}
            >
              {t(tokenConfigured ? 'metrics.tokenConfigured' : 'metrics.tokenNotConfigured')}
            </span>
          </div>
          <p className="mt-1 text-[12.5px] leading-5 text-[var(--polaris-ink-3)]">
            {t('metrics.desc')}
          </p>
        </div>
        <Switch
          size="sm"
          aria-label={t('metrics.enableLabel')}
          isSelected={enabled}
          isDisabled={toggleBusy}
          onValueChange={(next) => void toggleEnabled(next)}
        />
      </div>

      {error ? (
        <p role="alert" className="mt-3 rounded-lg border border-danger/25 bg-danger/[0.06] px-3 py-2 text-[12.5px] text-danger-600">
          {error}
        </p>
      ) : null}

      <div className="mt-4 flex flex-col gap-4 border-t border-[var(--polaris-line-soft)] pt-4">
        <div className="flex flex-col gap-1.5">
          <label htmlFor={tokenInputId} className="text-[12.5px] font-medium text-[var(--polaris-ink)]">
            {t('metrics.tokenLabel')}
          </label>
          <div className="flex flex-wrap items-center gap-1.5">
            <div className="min-w-[14rem] flex-1">
              <Input
                id={tokenInputId}
                type={showToken ? 'text' : 'password'}
                size="sm"
                variant="bordered"
                maxLength={METRICS_TOKEN_MAX}
                placeholder={t(tokenConfigured ? 'metrics.tokenReplacePlaceholder' : 'metrics.tokenPlaceholder')}
                value={tokenInput}
                onValueChange={(next) => {
                  setTokenInput(next);
                  setError(null);
                }}
                isDisabled={tokenBusy}
                startContent={<KeyRound size={14} className="shrink-0 text-[var(--polaris-ink-4)]" />}
                classNames={{
                  inputWrapper: 'h-8 min-h-8',
                  input: 'font-mono text-[12px]',
                }}
              />
            </div>
            <Button
              size="sm"
              variant="bordered"
              isIconOnly
              className="h-8 w-8 min-w-8 shrink-0"
              aria-label={t(showToken ? 'login.hidePassword' : 'login.showPassword')}
              onPress={() => setShowToken((prev) => !prev)}
            >
              {showToken ? <EyeOff size={14} /> : <Eye size={14} />}
            </Button>
            <Button
              size="sm"
              variant="bordered"
              className="h-8 shrink-0"
              startContent={<Sparkles size={13} />}
              isDisabled={tokenBusy}
              onPress={handleGenerate}
            >
              {t('metrics.generateToken')}
            </Button>
            <Button
              size="sm"
              variant="bordered"
              isIconOnly
              className="h-8 w-8 min-w-8 shrink-0"
              aria-label={t('action.copy')}
              isDisabled={!tokenInput}
              onPress={() => void copyText(tokenInput, 'token')}
            >
              {copiedKey === 'token' ? <Check size={14} className="text-success" /> : <Copy size={14} />}
            </Button>
            <Button
              size="sm"
              color="primary"
              className="h-8 shrink-0"
              isLoading={tokenBusy}
              isDisabled={tokenCheck !== 'ok'}
              onPress={() => void saveToken()}
            >
              {t('metrics.saveToken')}
            </Button>
            {tokenConfigured ? (
              <Button
                size="sm"
                variant="light"
                color="danger"
                className="h-8 shrink-0"
                startContent={<Trash2 size={13} />}
                isDisabled={tokenBusy}
                onPress={() => setConfirmClear(true)}
              >
                {t('metrics.clearToken')}
              </Button>
            ) : null}
          </div>
          <p className="text-[11.5px] leading-snug text-[var(--polaris-ink-4)]">
            {t('metrics.tokenHint')}
          </p>
        </div>

        <div className="flex flex-col gap-1.5">
          <span className="text-[12.5px] font-medium text-[var(--polaris-ink)]">
            {t('metrics.endpointLabel')}
          </span>
          <div className="polaris-well flex items-center gap-2 px-3 py-2">
            <code className="min-w-0 flex-1 truncate font-mono text-[12px] text-[var(--polaris-ink-2)]">
              {endpointUrl}
            </code>
            <Button
              size="sm"
              variant="light"
              className="h-7 shrink-0 px-2 text-[12px]"
              startContent={copiedKey === 'endpoint' ? <Check size={13} className="text-success" /> : <Copy size={13} />}
              onPress={() => void copyText(endpointUrl, 'endpoint')}
            >
              {t('action.copy')}
            </Button>
          </div>
        </div>

        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12.5px] font-medium text-[var(--polaris-ink)]">
              {t('metrics.snippetLabel')}
            </span>
            <Button
              size="sm"
              variant="light"
              className="h-7 px-2 text-[12px]"
              startContent={copiedKey === 'config' ? <Check size={13} className="text-success" /> : <Copy size={13} />}
              onPress={() => void copyText(snippet, 'config')}
            >
              {t('metrics.copySnippet')}
            </Button>
          </div>
          <pre className="polaris-well overflow-x-auto px-3.5 py-3 font-mono text-[11.5px] leading-relaxed text-[var(--polaris-ink-2)]">
            <code>{snippet}</code>
          </pre>
        </div>
      </div>

      <Modal
        isOpen={confirmClear}
        onOpenChange={(open) => {
          if (!open && !tokenBusy) setConfirmClear(false);
        }}
        size="sm"
      >
        <ModalContent className="bg-[var(--polaris-card)]">
          <ModalHeader className="text-[15px] font-semibold text-[var(--polaris-ink)]">
            {t('metrics.clearConfirmTitle')}
          </ModalHeader>
          <ModalBody>
            <p className="text-[13px] leading-relaxed text-[var(--polaris-ink-2)]">
              {t('metrics.clearConfirmBody')}
            </p>
          </ModalBody>
          <ModalFooter>
            <Button variant="bordered" size="sm" onPress={() => setConfirmClear(false)} isDisabled={tokenBusy}>
              {t('action.cancel')}
            </Button>
            <Button color="danger" size="sm" isLoading={tokenBusy} onPress={() => void clearToken()}>
              {t('metrics.clearToken')}
            </Button>
          </ModalFooter>
        </ModalContent>
      </Modal>
    </div>
  );
}
