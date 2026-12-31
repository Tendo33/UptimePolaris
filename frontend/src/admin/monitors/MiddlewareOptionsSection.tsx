import { Segmented } from '@/components/ui/Segmented';
import { Button, Input, Switch } from '@heroui/react';
import { Eye, EyeOff, KeyRound, Lock, RotateCcw, Trash2 } from 'lucide-react';
import { useId, useState } from 'react';
import { useTranslations } from 'use-intl';
import { MIDDLEWARE_DEFAULTS, type MiddlewareType } from '../../../../shared/middleware';
import {
  supportsMiddlewareAuth,
  supportsStarttls,
  type MiddlewareDraft,
  type MiddlewareTransportMode,
} from './middleware';

export function MiddlewareOptionsSection({
  type,
  draft,
  isEdit,
  hasPassword,
  disabled,
  credentialHint,
  errorMessage,
  onChange,
}: {
  type: MiddlewareType;
  draft: MiddlewareDraft;
  isEdit: boolean;
  hasPassword: boolean;
  disabled: boolean;
  credentialHint?: string;
  errorMessage: string | null;
  onChange: (next: MiddlewareDraft) => void;
}) {
  const t = useTranslations('admin');
  const [showPassword, setShowPassword] = useState(false);
  const passwordInputId = useId();

  const patch = (fields: Partial<MiddlewareDraft>) => onChange({ ...draft, ...fields });
  const hasStarttls = supportsStarttls(type);
  const hasAuth = supportsMiddlewareAuth(type);
  const encrypted = draft.transport !== 'plain';
  const showSavedPasswordState = isEdit && hasPassword;

  return (
    <div className="polaris-well flex flex-col gap-4 p-3.5 sm:col-span-2">
      <h3 className="text-[13.5px] font-semibold text-[var(--polaris-ink)]">
        {t('form.middleware.title')}
      </h3>

      {/* Transport encryption / 传输加密 */}
      <div className="flex flex-col gap-3">
        {hasStarttls ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-[12.5px] font-medium text-[var(--polaris-ink)]">
              <Lock size={13.5} className="text-[var(--polaris-ink-4)]" aria-hidden="true" />
              <span>{t('form.middleware.encryption')}</span>
            </div>
            <Segmented<MiddlewareTransportMode>
              value={draft.transport}
              onChange={(transport) => patch({ transport })}
              label={t('form.middleware.encryption')}
              disabled={disabled}
              options={[
                { value: 'plain', label: t('form.middleware.transportPlain') },
                { value: 'tls', label: t('form.middleware.transportTls') },
                { value: 'starttls', label: t('form.middleware.transportStarttls') },
              ]}
            />
          </div>
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Switch
              size="sm"
              isSelected={draft.transport === 'tls'}
              isDisabled={disabled}
              onValueChange={(on) => patch({ transport: on ? 'tls' : 'plain' })}
            >
              <span className="text-[12.5px] font-medium text-[var(--polaris-ink)]">
                {t('form.middleware.enableTls')}
              </span>
            </Switch>
          </div>
        )}

        {encrypted ? (
          <Input
            size="sm"
            variant="bordered"
            label={t('form.middleware.serverName')}
            placeholder="service.example.com"
            description={t('form.middleware.serverNameHint')}
            maxLength={253}
            value={draft.serverName}
            onValueChange={(serverName) => patch({ serverName })}
            isDisabled={disabled}
          />
        ) : null}
      </div>

      {/* Protocol-specific fields / 协议专属字段 */}
      {type === 'postgres' ? (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Input
            size="sm"
            variant="bordered"
            label={t('form.middleware.pgUser')}
            placeholder={MIDDLEWARE_DEFAULTS.user}
            maxLength={256}
            value={draft.user}
            onValueChange={(user) => patch({ user })}
            isDisabled={disabled}
          />
          <Input
            size="sm"
            variant="bordered"
            label={t('form.middleware.pgDatabase')}
            placeholder={MIDDLEWARE_DEFAULTS.database}
            maxLength={256}
            value={draft.database}
            onValueChange={(database) => patch({ database })}
            isDisabled={disabled}
          />
        </div>
      ) : null}

      {type === 'grpc' ? (
        <Input
          size="sm"
          variant="bordered"
          label={t('form.middleware.grpcService')}
          placeholder={t('form.middleware.grpcServicePlaceholder')}
          description={t('form.middleware.grpcServiceHint')}
          maxLength={1024}
          value={draft.service}
          onValueChange={(service) => patch({ service })}
          isDisabled={disabled}
        />
      ) : null}

      {hasAuth ? (
        <div className="flex flex-col gap-3 border-t border-[var(--polaris-line-soft)] pt-3">
          {type === 'mqtt' ? (
            <Input
              size="sm"
              variant="bordered"
              label={t('form.middleware.mqttClientId')}
              placeholder={t('form.middleware.mqttClientIdPlaceholder')}
              maxLength={128}
              value={draft.clientId}
              onValueChange={(clientId) => patch({ clientId })}
              isDisabled={disabled}
            />
          ) : null}

          <Input
            size="sm"
            variant="bordered"
            label={t('form.middleware.username')}
            placeholder={t('form.middleware.optionalPlaceholder')}
            maxLength={256}
            value={draft.username}
            onValueChange={(username) => patch({ username })}
            isDisabled={disabled}
            description={type === 'mqtt' ? t('form.middleware.mqttAuthHint') : undefined}
          />

          <div className="flex flex-col gap-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label
                htmlFor={passwordInputId}
                className="text-[12px] font-medium text-[var(--polaris-ink-2)]"
              >
                {t('form.middleware.password')}
              </label>
              {showSavedPasswordState ? (
                <div className="flex items-center gap-1.5">
                  <span className="inline-flex h-5 items-center rounded-full border border-success/25 bg-success/10 px-2 text-[11px] font-medium text-success-700 dark:text-success-400">
                    {t(draft.clearPassword ? 'form.middleware.passwordWillClear' : 'form.middleware.passwordSaved')}
                  </span>
                  {draft.clearPassword ? (
                    <Button
                      size="sm"
                      variant="light"
                      className="h-6 min-w-0 px-2 text-[11px]"
                      startContent={<RotateCcw size={11} />}
                      isDisabled={disabled}
                      onPress={() => patch({ clearPassword: false })}
                    >
                      {t('form.middleware.undoClearPassword')}
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      variant="light"
                      color="danger"
                      className="h-6 min-w-0 px-2 text-[11px]"
                      startContent={<Trash2 size={11} />}
                      isDisabled={disabled}
                      onPress={() => patch({ password: '', clearPassword: true })}
                    >
                      {t('form.middleware.clearPassword')}
                    </Button>
                  )}
                </div>
              ) : null}
            </div>

            <div className="flex items-center gap-1.5">
              <div className="min-w-0 flex-1">
                <Input
                  id={passwordInputId}
                  description={credentialHint}
                  type={showPassword ? 'text' : 'password'}
                  size="sm"
                  variant="bordered"
                  autoComplete="new-password"
                  placeholder={t(
                    showSavedPasswordState
                      ? draft.clearPassword
                        ? 'form.middleware.passwordClearedPlaceholder'
                        : 'form.middleware.passwordKeepPlaceholder'
                      : 'form.middleware.optionalPlaceholder',
                  )}
                  value={draft.password}
                  onValueChange={(password) =>
                    patch({ password, clearPassword: password ? false : draft.clearPassword })
                  }
                  isDisabled={disabled}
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
                aria-label={t(showPassword ? 'login.hidePassword' : 'login.showPassword')}
                isDisabled={disabled}
                onPress={() => setShowPassword((prev) => !prev)}
              >
                {showPassword ? <EyeOff size={14} /> : <Eye size={14} />}
              </Button>
            </div>
          </div>
        </div>
      ) : null}

      {/* Latency warning threshold / 延迟警告阈值 */}
      <div className="border-t border-[var(--polaris-line-soft)] pt-3">
        <Input
          type="number"
          size="sm"
          variant="bordered"
          min={1}
          max={120000}
          label={t('form.middleware.maxLatencyMs')}
          placeholder={t('form.middleware.maxLatencyPlaceholder')}
          description={t('form.middleware.maxLatencyHint')}
          value={draft.maxLatencyMs}
          onValueChange={(maxLatencyMs) => patch({ maxLatencyMs })}
          isDisabled={disabled}
        />
      </div>

      {errorMessage ? (
        <p role="alert" className="rounded-lg border border-danger/25 bg-danger/[0.06] px-3 py-2 text-[12px] text-danger-600">
          {errorMessage}
        </p>
      ) : null}
    </div>
  );
}
