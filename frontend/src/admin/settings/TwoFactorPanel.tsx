import { useApiErrorMessage } from '@/api/useApiErrorMessage';
import { twoFactorApi } from '@/auth/api';
import { useAuth } from '@/auth/AuthContext';
import { Modal } from '@/components/ui/MotionOverlays';
import { toast } from '@/components/ui/toast';
import { qrSvgData } from '@/lib/qrcode';
import { Button, Input, ModalBody, ModalContent, ModalFooter, ModalHeader, Skeleton } from '@heroui/react';
import { AlertTriangle, Check, Copy, KeyRound, RefreshCw, ShieldAlert, ShieldCheck, ShieldOff } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { TwoFactorSetupPayload, TwoFactorStatus } from '../../../../shared/two-factor';

function formatSecretGroups(secret: string): string {
  return secret.replace(/(.{4})/g, '$1 ').trim();
}

export function TwoFactorPanel() {
  const t = useTranslations('admin.twoFactor');
  const apiErrorMessage = useApiErrorMessage();
  const { session } = useAuth();
  const isExternal =
    session?.authentication === 'trusted-header' || session?.authentication === 'cloudflare-access';

  const [status, setStatus] = useState<TwoFactorStatus | null>(null);
  const [loading, setLoading] = useState(!isExternal);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [setupData, setSetupData] = useState<TwoFactorSetupPayload | null>(null);
  const [setupBusy, setSetupBusy] = useState(false);
  const [enableCode, setEnableCode] = useState('');
  const [enableBusy, setEnableBusy] = useState(false);
  const [enableError, setEnableError] = useState<string | null>(null);
  const [secretCopied, setSecretCopied] = useState(false);

  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [codesCopied, setCodesCopied] = useState(false);

  const [activeModal, setActiveModal] = useState<'disable' | 'regenerate' | null>(null);
  const [modalPassword, setModalPassword] = useState('');
  const [modalCode, setModalCode] = useState('');
  const [modalBusy, setModalBusy] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);

  const loadStatus = useCallback(async () => {
    if (isExternal) return;
    setLoading(true);
    setLoadError(null);
    try {
      setStatus(await twoFactorApi.status());
    } catch (err) {
      setLoadError(apiErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [apiErrorMessage, isExternal]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  const qrSvg = useMemo(() => {
    if (!setupData?.otpauthUri) return null;
    return qrSvgData(setupData.otpauthUri);
  }, [setupData?.otpauthUri]);

  async function copyText(text: string, onSuccess: () => void) {
    try {
      await navigator.clipboard.writeText(text);
      onSuccess();
      toast.success(t('copied'));
    } catch {
      toast.error(apiErrorMessage('clipboard_copy_failed'));
    }
  }

  async function startSetup() {
    setSetupBusy(true);
    setEnableError(null);
    try {
      const data = await twoFactorApi.setup();
      setSetupData(data);
      setEnableCode('');
      setSecretCopied(false);
    } catch (err) {
      toast.error(apiErrorMessage(err));
    } finally {
      setSetupBusy(false);
    }
  }

  async function confirmEnable() {
    if (!enableCode.trim()) return;
    setEnableBusy(true);
    setEnableError(null);
    try {
      const res = await twoFactorApi.enable(enableCode.trim());
      setSetupData(null);
      setEnableCode('');
      setRecoveryCodes(res.recoveryCodes);
      setCodesCopied(false);
      setStatus({
        enabled: true,
        remainingRecoveryCodes: res.remainingRecoveryCodes,
        enabledAt: Math.floor(Date.now() / 1000),
      });
      toast.success(t('enabledToast'));
    } catch (err) {
      setEnableError(apiErrorMessage(err));
    } finally {
      setEnableBusy(false);
    }
  }

  function openModal(mode: 'disable' | 'regenerate') {
    setActiveModal(mode);
    setModalPassword('');
    setModalCode('');
    setModalError(null);
  }

  function closeModal() {
    if (modalBusy) return;
    setActiveModal(null);
    setModalPassword('');
    setModalCode('');
    setModalError(null);
  }

  async function submitModal() {
    if (!activeModal || !modalPassword || !modalCode.trim()) return;
    setModalBusy(true);
    setModalError(null);
    try {
      if (activeModal === 'disable') {
        await twoFactorApi.disable(modalPassword, modalCode.trim());
        setStatus({ enabled: false, remainingRecoveryCodes: 0, enabledAt: null });
        setRecoveryCodes(null);
        setActiveModal(null);
        toast.success(t('disabledToast'));
      } else {
        const res = await twoFactorApi.regenerateRecoveryCodes(modalPassword, modalCode.trim());
        setRecoveryCodes(res.recoveryCodes);
        setCodesCopied(false);
        setStatus((prev) => ({
          enabled: true,
          remainingRecoveryCodes: res.remainingRecoveryCodes,
          enabledAt: prev?.enabledAt ?? Math.floor(Date.now() / 1000),
        }));
        setActiveModal(null);
        toast.success(t('regeneratedToast'));
      }
    } catch (err) {
      setModalError(apiErrorMessage(err));
    } finally {
      setModalBusy(false);
    }
  }

  return (
    <div className="mt-4 border-t border-[var(--polaris-line-soft)] pt-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-[14px] font-semibold text-[var(--polaris-ink)]">{t('title')}</h3>
            {!isExternal && status ? (
              <span
                className={
                  status.enabled
                    ? 'inline-flex items-center gap-1 rounded-full border border-success/30 bg-success/10 px-2 py-0.5 text-[11.5px] font-medium text-success-600'
                    : 'inline-flex items-center gap-1 rounded-full border border-[var(--polaris-line)] bg-[var(--polaris-card)] px-2 py-0.5 text-[11.5px] font-medium text-[var(--polaris-ink-3)]'
                }
              >
                {status.enabled ? <ShieldCheck size={12} /> : <ShieldOff size={12} />}
                {status.enabled ? t('enabledBadge') : t('disabledBadge')}
              </span>
            ) : null}
          </div>
          <p className="mt-1 text-[12.5px] text-[var(--polaris-ink-3)]">{t('description')}</p>
        </div>

        {!isExternal && status && !status.enabled && !setupData ? (
          <Button
            size="sm"
            color="primary"
            isLoading={setupBusy}
            startContent={setupBusy ? null : <ShieldCheck size={14} />}
            onPress={() => void startSetup()}
          >
            {t('enableAction')}
          </Button>
        ) : null}
      </div>

      {isExternal ? (
        <p className="mt-3 text-[12.5px] text-[var(--polaris-ink-3)]">{t('externalManaged')}</p>
      ) : loading ? (
        <div className="mt-4 flex flex-col gap-2.5">
          <Skeleton className="h-10 rounded-lg" />
          <Skeleton className="h-10 rounded-lg" />
        </div>
      ) : loadError ? (
        <div className="mt-3 flex items-center justify-between gap-3 rounded-lg border border-danger/20 bg-danger/[0.04] px-3 py-2.5 text-[12.5px] text-danger-600">
          <span className="flex items-center gap-2">
            <AlertTriangle size={14} className="shrink-0" />
            {loadError}
          </span>
          <Button size="sm" variant="light" color="danger" onPress={() => void loadStatus()}>
            {t('retry')}
          </Button>
        </div>
      ) : (
        <>
          {recoveryCodes ? (
            <div className="mt-4 rounded-xl border border-warning/30 bg-warning/[0.05] p-4">
              <div className="flex items-start gap-2.5">
                <ShieldAlert size={16} className="mt-0.5 shrink-0 text-warning-600" />
                <div className="min-w-0 flex-1">
                  <p className="text-[13px] font-semibold text-[var(--polaris-ink)]">{t('recoveryTitle')}</p>
                  <p className="mt-0.5 text-[12px] text-[var(--polaris-ink-3)]">{t('recoveryOnceHint')}</p>
                </div>
              </div>

              <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
                {recoveryCodes.map((code) => (
                  <code
                    key={code}
                    className="rounded-lg border border-[var(--polaris-line)] bg-[var(--polaris-card)] px-2.5 py-1.5 text-center font-mono text-[12.5px] tracking-wider text-[var(--polaris-ink)] select-all"
                  >
                    {code}
                  </code>
                ))}
              </div>

              <div className="mt-3.5 flex flex-wrap items-center justify-end gap-2">
                <Button
                  size="sm"
                  variant="bordered"
                  startContent={codesCopied ? <Check size={14} /> : <Copy size={14} />}
                  onPress={() =>
                    void copyText(recoveryCodes.join('\n'), () => {
                      setCodesCopied(true);
                    })
                  }
                >
                  {codesCopied ? t('copied') : t('copyRecoveryCodes')}
                </Button>
                <Button size="sm" color="primary" onPress={() => setRecoveryCodes(null)}>
                  {t('recoverySaved')}
                </Button>
              </div>
            </div>
          ) : null}

          {setupData && qrSvg ? (
            <div className="mt-4 rounded-xl border border-[var(--polaris-line)] bg-[var(--polaris-card)] p-4">
              <div className="flex flex-col gap-5 sm:flex-row sm:items-start">
                <div className="flex shrink-0 flex-col items-center">
                  <div className="rounded-xl border border-[var(--polaris-line)] bg-white p-2.5 shadow-[0_1px_2px_rgb(0_0_0/0.05)]">
                    <svg
                      role="img"
                      aria-label={t('qrAlt')}
                      viewBox={`0 0 ${qrSvg.viewBoxSize} ${qrSvg.viewBoxSize}`}
                      width={168}
                      height={168}
                      shapeRendering="crispEdges"
                    >
                      <rect width={qrSvg.viewBoxSize} height={qrSvg.viewBoxSize} fill="#ffffff" />
                      <path d={qrSvg.path} fill="#111827" />
                    </svg>
                  </div>
                </div>

                <div className="flex min-w-0 flex-1 flex-col gap-3.5">
                  <div>
                    <p className="text-[13px] font-medium text-[var(--polaris-ink)]">{t('setupStepScan')}</p>
                    <p className="mt-0.5 text-[12px] text-[var(--polaris-ink-3)]">{t('setupStepScanHint')}</p>
                  </div>

                  <div>
                    <p className="mb-1 text-[12px] font-medium text-[var(--polaris-ink-2)]">{t('manualSecretLabel')}</p>
                    <div className="flex flex-wrap items-center gap-2">
                      <code className="rounded-lg border border-[var(--polaris-line)] bg-[var(--polaris-canvas)] px-2.5 py-1.5 font-mono text-[12px] tracking-wider text-[var(--polaris-ink)] select-all">
                        {formatSecretGroups(setupData.secret)}
                      </code>
                      <Button
                        size="sm"
                        variant="bordered"
                        startContent={secretCopied ? <Check size={13} /> : <Copy size={13} />}
                        onPress={() =>
                          void copyText(setupData.secret, () => {
                            setSecretCopied(true);
                          })
                        }
                      >
                        {secretCopied ? t('copied') : t('copySecret')}
                      </Button>
                    </div>
                  </div>

                  <div className="flex flex-col gap-2">
                    <Input
                      size="sm"
                      variant="bordered"
                      label={t('verifyCodeLabel')}
                      labelPlacement="outside"
                      placeholder={t('verifyCodePlaceholder')}
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      classNames={{ input: 'font-mono tracking-[0.14em]' }}
                      value={enableCode}
                      onValueChange={setEnableCode}
                      isDisabled={enableBusy}
                    />
                    {enableError ? (
                      <p role="alert" className="text-[12px] text-danger-600">
                        {enableError}
                      </p>
                    ) : null}
                  </div>

                  <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                    <Button
                      size="sm"
                      variant="light"
                      isDisabled={enableBusy}
                      onPress={() => {
                        setSetupData(null);
                        setEnableCode('');
                        setEnableError(null);
                      }}
                    >
                      {t('cancel')}
                    </Button>
                    <Button
                      size="sm"
                      color="primary"
                      isLoading={enableBusy}
                      isDisabled={!enableCode.trim()}
                      onPress={() => void confirmEnable()}
                    >
                      {t('confirmEnable')}
                    </Button>
                  </div>
                </div>
              </div>
            </div>
          ) : null}

          {status?.enabled ? (
            <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--polaris-line-soft)] bg-[var(--polaris-card)] px-4 py-3">
              <div className="text-[12.5px] text-[var(--polaris-ink-2)]">
                {t('remainingCodes', { count: status.remainingRecoveryCodes })}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  variant="bordered"
                  startContent={<RefreshCw size={13} />}
                  onPress={() => openModal('regenerate')}
                >
                  {t('regenerateAction')}
                </Button>
                <Button
                  size="sm"
                  color="danger"
                  variant="bordered"
                  startContent={<ShieldOff size={13} />}
                  onPress={() => openModal('disable')}
                >
                  {t('disableAction')}
                </Button>
              </div>
            </div>
          ) : null}
        </>
      )}

      <Modal isOpen={activeModal !== null} onOpenChange={(open) => { if (!open) closeModal(); }} placement="center">
        <ModalContent>
          <ModalHeader className="text-[15px] font-semibold">
            {activeModal === 'disable' ? t('disableModalTitle') : t('regenerateModalTitle')}
          </ModalHeader>
          <ModalBody className="flex flex-col gap-3.5">
            <p className="text-[13px] text-[var(--polaris-ink-3)]">
              {activeModal === 'disable' ? t('disableModalHint') : t('regenerateModalHint')}
            </p>
            <Input
              type="password"
              size="sm"
              variant="bordered"
              label={t('currentPasswordLabel')}
              labelPlacement="outside"
              autoComplete="current-password"
              startContent={<KeyRound size={14} className="shrink-0 text-default-400" />}
              value={modalPassword}
              onValueChange={setModalPassword}
              isDisabled={modalBusy}
            />
            <Input
              size="sm"
              variant="bordered"
              label={activeModal === 'disable' ? t('disableCodeLabel') : t('regenerateCodeLabel')}
              labelPlacement="outside"
              placeholder={activeModal === 'disable' ? t('disableCodePlaceholder') : t('verifyCodePlaceholder')}
              autoComplete="one-time-code"
              classNames={{ input: 'font-mono tracking-[0.12em]' }}
              value={modalCode}
              onValueChange={setModalCode}
              isDisabled={modalBusy}
            />
            {modalError ? (
              <p role="alert" className="rounded-lg border border-danger/20 bg-danger/[0.06] px-3 py-2 text-[12.5px] text-danger-600">
                {modalError}
              </p>
            ) : null}
          </ModalBody>
          <ModalFooter>
            <Button size="sm" variant="light" isDisabled={modalBusy} onPress={closeModal}>
              {t('cancel')}
            </Button>
            <Button
              size="sm"
              color={activeModal === 'disable' ? 'danger' : 'primary'}
              isLoading={modalBusy}
              isDisabled={!modalPassword || !modalCode.trim()}
              onPress={() => void submitModal()}
            >
              {activeModal === 'disable' ? t('disableConfirm') : t('regenerateConfirm')}
            </Button>
          </ModalFooter>
        </ModalContent>
      </Modal>
    </div>
  );
}
