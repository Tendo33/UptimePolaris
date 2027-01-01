import { basePath } from '../../lib/base-path';
import { Modal } from '@/components/ui/MotionOverlays';
import { useApiErrorMessage } from '@/api/useApiErrorMessage';
import { Button, ModalBody, ModalContent, ModalFooter, ModalHeader, Switch } from '@heroui/react';
import { Check, Copy } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { AgentRuntimeConfig } from '../../../../shared/agent-runtime-config';
import { safeInstallCommand } from '../../../../shared/agent-install';
import { settingsApi } from '../settings/api';
import { AgentCommandHelp } from './AgentCommandHelp';

export function AgentReinstallDialog({ token, config, onClose }: { token: string; config: AgentRuntimeConfig | null; onClose: () => void }) {
  const t = useTranslations('admin');
  const rootT = useTranslations();
  const apiErrorMessage = useApiErrorMessage();
  const [error, setError] = useState('');
  const [copied, setCopied] = useState('');
  const [registerCommand, setRegisterCommand] = useState(true);
  const [privacyMinimal, setPrivacyMinimal] = useState(false);
  const [mirrorState, setMirrorState] = useState<{ status: 'ready' | 'error'; value: string; error: string }>({ status: 'ready', value: '', error: '' });
  const endpoint = window.location.origin + basePath;

  useEffect(() => {
    let active = true;
    settingsApi.listSettings().then((response) => {
      if (!active) return;
      const value = typeof response.values['site.githubMirror'] === 'string' ? response.values['site.githubMirror'] : '';
      setMirrorState({ status: 'ready', value, error: '' });
    }).catch((err) => {
      if (!active) return;
      setMirrorState({ status: 'error', value: '', error: apiErrorMessage(err) });
    });
    return () => { active = false; };
  }, [apiErrorMessage]);
  const copy = async (command: string, key: string) => {
    try { await navigator.clipboard.writeText(command); setCopied(key); setError(''); }
    catch { setError(apiErrorMessage('clipboard_copy_failed')); }
  };
  return (
    <Modal isOpen onClose={onClose} size="3xl" scrollBehavior="inside">
      <ModalContent>
        <ModalHeader>{t('agents.reinstall')}</ModalHeader>
        <ModalBody className="gap-4">
          <p className="text-small text-default-500">{t('agents.reinstallHint')}</p>
          <Switch isSelected={registerCommand} onValueChange={setRegisterCommand}>{t('agent.registerCommand')}</Switch>
          <div className="polaris-well flex items-center justify-between gap-4 px-3.5 py-2.5">
            <div className="min-w-0">
              <p className="text-tiny font-medium">{t('agent.privacyMinimal')}</p>
              <p className="mt-0.5 text-tiny text-default-500">{t('agent.privacyMinimalHint')}</p>
            </div>
            <Switch size="sm" aria-label={t('agent.privacyMinimal')} classNames={{ base: 'shrink-0' }} isSelected={privacyMinimal} onValueChange={setPrivacyMinimal} />
          </div>
          <p className="text-tiny text-default-500">{t('agent.autoDetectArch')}</p>
          {error ? <p role="alert" className="text-small text-danger">{error}</p> : null}
          {mirrorState.status === 'error' ? <p role="alert" className="text-small text-danger">{mirrorState.error}</p> : null}
          {mirrorState.status === 'ready' ? ([
            { os: 'linux', label: 'Linux' },
            { os: 'windows', label: 'Windows' },
            { os: 'darwin', label: 'macOS' },
          ] as const).map(({ os, label }) => {
            const plan = safeInstallCommand({ endpoint, token, mode: 'system',
              operation: 'reinstall', detectPlatform: true, registerCommand, privacyMinimal,
              sampleInterval: config?.sample_interval_secs ?? 5, reportInterval: config?.report_interval_secs ?? 60,
              includeNics: config?.include_nics.join(',') ?? '', excludeNics: config?.exclude_nics.join(',') ?? '',
              includeMounts: config?.include_mounts.join(',') ?? '', excludeMounts: config?.exclude_mounts.join(',') ?? '',
              installDir: '', serviceName: 'polaris-agent', autoUpdate: config?.auto_update === true,
              githubMirror: mirrorState.value,
            }, os);
            return <section key={os} className="polaris-well p-3.5">
              <div className="mb-2 flex items-center justify-between gap-3"><h3 className="font-mono text-small font-medium">{label}</h3><Button isIconOnly size="sm" variant="light" aria-label={`${t('action.copy')} ${label}`} isDisabled={!plan.command} onPress={() => plan.command && void copy(plan.command, os)}>{copied === os ? <Check size={15} /> : <Copy size={15} />}</Button></div>
              {plan.command ? <code className="block break-all font-mono text-tiny leading-relaxed whitespace-pre-wrap">{plan.command}</code> : <p className="text-tiny text-danger">{rootT('error.invalidRequest')}</p>}
            </section>;
          }) : null}
          {registerCommand ? <AgentCommandHelp mode="system" /> : null}
        </ModalBody>
        <ModalFooter><Button variant="light" onPress={onClose}>{t('agents.close')}</Button></ModalFooter>
      </ModalContent>
    </Modal>
  );
}
