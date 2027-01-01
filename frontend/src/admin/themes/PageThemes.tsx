import { appPath } from '../../lib/base-path';
import { useEffect, useState } from 'react';
import { Button, Skeleton } from '@heroui/react';
import {
  Activity,
  ArrowUpRight,
  Bot,
  Cpu,
  Eye,
  Monitor,
  Palette,
  RotateCcw,
  Server,
  SlidersHorizontal,
} from 'lucide-react';
import { useSearchParams } from 'react-router';
import { useTranslations } from 'use-intl';
import { useApiErrorMessage } from '@/api/useApiErrorMessage';
import type { LayoutTargetKey } from '@/lib/page-layout';
import { builtinThemeOptions } from '../../../../shared/builtin-theme';
import type {
  PageKind,
  PageSettings,
} from '../../../../shared/presentation';
import { usePresentation } from '../settings/presentation-api';
import { Panel } from '../components/Panel';
import { ThemeEditor } from './ThemeEditor';
import type { InstalledTheme, ThemeDefinition } from './types';

/** 极简微型页面骨架示意，区分监控状态页、机器展示页与 AI 展示页。 / Minimalist miniature wireframe preview per public page kind. */
function PageWireframe({ kind, custom }: { kind: PageKind; custom: boolean }) {
  const accent = custom
    ? 'bg-secondary/75'
    : kind === 'monitor'
      ? 'bg-emerald-500/80'
      : kind === 'agent'
        ? 'bg-sky-500/80'
        : 'bg-violet-500/80';

  return (
    <div
      aria-hidden="true"
      className="relative flex h-24 w-full flex-col justify-between overflow-hidden rounded-lg border border-[var(--polaris-line-soft)] bg-[var(--polaris-canvas)] p-2.5"
    >
      {/* Top bar */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <span className={`h-2 w-2 rounded-full ${accent}`} />
          <span className="h-1.5 w-12 rounded-full bg-[var(--polaris-ink)]/20" />
        </div>
        <span className="h-1.5 w-6 rounded-full bg-[var(--polaris-ink)]/10" />
      </div>

      {/* Body skeleton by kind */}
      {kind === 'monitor' ? (
        <div className="flex flex-col gap-1.5">
          {[0, 1, 2].map((row) => (
            <div key={row} className="flex items-center gap-1.5">
              <span className="h-1.5 w-8 rounded-full bg-[var(--polaris-ink)]/15" />
              <div className="flex flex-1 gap-0.5">
                {Array.from({ length: 12 }).map((_, idx) => (
                  <span
                    key={idx}
                    className={`h-2.5 flex-1 rounded-[2px] ${idx === 9 && row === 1 ? 'bg-amber-400/75' : 'bg-emerald-500/45'}`}
                  />
                ))}
              </div>
            </div>
          ))}
        </div>
      ) : kind === 'agent' ? (
        <div className="grid grid-cols-3 gap-1.5">
          {[0, 1, 2].map((card) => (
            <div
              key={card}
              className="flex flex-col gap-1 rounded border border-[var(--polaris-line-soft)] bg-[var(--polaris-card)] p-1.5"
            >
              <span className="h-1.5 w-7 rounded-full bg-[var(--polaris-ink)]/20" />
              <span className="h-1 w-full rounded-full bg-sky-500/35" />
              <span className="h-1 w-3/4 rounded-full bg-emerald-500/35" />
            </div>
          ))}
        </div>
      ) : (
        <div className="flex flex-col gap-1.5">
          <div className="grid grid-cols-2 gap-1.5">
            {[0, 1].map((card) => (
              <div
                key={card}
                className="flex items-center justify-between rounded border border-[var(--polaris-line-soft)] bg-[var(--polaris-card)] px-1.5 py-1"
              >
                <span className="h-1.5 w-8 rounded-full bg-[var(--polaris-ink)]/20" />
                <span className="h-2 w-4 rounded-sm bg-violet-500/45" />
              </div>
            ))}
          </div>
          <div className="h-3 w-full rounded border border-[var(--polaris-line-soft)] bg-[var(--polaris-card)] px-1.5 py-1">
            <span className="block h-1 w-2/3 rounded-full bg-violet-500/35" />
          </div>
        </div>
      )}
    </div>
  );
}

// 页面选版、启用状态与选项分别保存；冲突更新由展示配置接口处理。
// Save theme selection, enabled state, and options separately through the presentation configuration API.
export function PageThemes({
  themes,
  busy,
  editorTrigger,
  onReset,
  onPreview,
}: {
  themes: InstalledTheme[];
  busy: boolean;
  editorTrigger?: number;
  onReset: (kind: PageKind) => void;
  onPreview: (short: string, version: string, theme: string) => void;
}) {
  const t = useTranslations('admin.themes'),
    p = useTranslations('admin.presentation'),
    message = useApiErrorMessage();
  const data = usePresentation();
  const [params, setParams] = useSearchParams();
  const [editing, setEditing] = useState<{
    kind?: PageKind;
    page?: PageSettings;
    definition?: ThemeDefinition;
    initialTarget?: LayoutTargetKey;
  } | null>(null);

  // Support deep link `/admin/themes?editor=admin_agents|admin_agent_detail|admin_monitors|admin_ai|monitor|agent|ai`.
  useEffect(() => {
    const editorTarget = params.get('editor');
    if (
      editorTarget !== 'monitor' &&
      editorTarget !== 'agent' &&
      editorTarget !== 'ai' &&
      editorTarget !== 'admin_agents' &&
      editorTarget !== 'admin_agent_detail' &&
      editorTarget !== 'admin_monitors' &&
      editorTarget !== 'admin_ai'
    ) {
      return;
    }
    setEditing({ initialTarget: editorTarget });
    const next = new URLSearchParams(params);
    next.delete('editor');
    setParams(next, { replace: true });
  }, [params, setParams]);

  // Allow page header CTA to open the unified canvas editor on the default monitor page.
  useEffect(() => {
    if (!editorTrigger) return;
    setEditing({ initialTarget: 'monitor' });
  }, [editorTrigger]);

  if (data.error)
    return (
      <Panel>
        <p role="alert" className="text-small text-danger">
          {message(data.error)}
        </p>
        <Button size="sm" variant="light" onPress={() => void data.mutate()}>
          {p('retry')}
        </Button>
      </Panel>
    );
  if (!data.data) return <Skeleton className="h-56 rounded-xl" />;

  const kinds: PageKind[] = [
    'monitor',
    ...(data.data.config.agentEnabled ? ['agent' as const] : []),
    ...(data.data.config.aiEnabled ? ['ai' as const] : []),
  ];

  const resolvePublicEntry = (kind: PageKind) => {
    const page = data.data!.config.pages[kind];
    const theme = themes.find((item) => item.short === page.theme?.short);
    const version = theme?.versions.find((item) => item.versionKey === page.theme?.version);
    const installedDefinition = version?.themes.find(
      (item) => item.id === page.theme?.theme && item.target === kind,
    );
    const definition: ThemeDefinition | undefined = page.theme
      ? installedDefinition
      : {
          id: kind,
          name: p('builtIn'),
          target: kind,
          entry: '',
          capabilities: [],
          available: true,
          options: builtinThemeOptions(kind).map((option) => ({
            ...option,
            label: t(`builtinOptions.${option.key}`),
            choiceLabels: option.choices
              ? Object.fromEntries(option.choices.map((choice) => [choice, t(`builtinChoices.${choice}`)]))
              : undefined,
          })),
        };
    return { page, theme, version, definition };
  };

  const publicEntries = kinds.map((kind) => ({
    kind,
    ...resolvePublicEntry(kind),
  }));

  const adminPanels: Array<{ target: LayoutTargetKey; label: string; icon: typeof Activity }> = [
    { target: 'admin_monitors', label: t('layoutEditor.targetAdminMonitors'), icon: Activity },
    { target: 'admin_agents', label: t('layoutEditor.targetAdminAgents'), icon: Server },
    { target: 'admin_agent_detail', label: t('layoutEditor.targetAdminAgentDetail'), icon: Cpu },
    ...(data.data.config.aiEnabled
      ? [{ target: 'admin_ai' as const, label: t('layoutEditor.targetAdminAi'), icon: Bot }]
      : []),
  ];

  return (
    <>
      <section className="flex flex-col gap-5">
        {/* Public Pages / 公开展示页 */}
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="flex items-center gap-2 text-[14px] font-semibold text-[var(--polaris-ink)]">
              <Palette size={15} className="text-[var(--polaris-ink-3)]" />
              {t('studio.publicPages')}
            </h2>
            <span className="text-[12px] text-[var(--polaris-ink-4)]">
              {t('studio.publicPagesHint')}
            </span>
          </div>

          <div
            className={
              'grid grid-cols-1 gap-4 ' +
              (publicEntries.length >= 3 ? 'md:grid-cols-3' : publicEntries.length === 2 ? 'md:grid-cols-2' : '')
            }
          >
            {publicEntries.map(({ kind, page, theme, version, definition }) => {
              const Icon = kind === 'monitor' ? Monitor : kind === 'ai' ? Bot : Server;
              const isCustom = Boolean(page.theme);
              const themeLabel = isCustom
                ? [theme?.name ?? page.theme!.short, version?.version ?? page.theme!.version]
                    .filter(Boolean)
                    .join(' · ')
                : p('builtIn');

              return (
                <div
                  key={kind}
                  className="polaris-card group flex flex-col gap-3.5 p-4 transition-colors hover:border-[var(--polaris-line-strong)]"
                >
                  <PageWireframe kind={kind} custom={isCustom} />

                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <Icon size={15} className="shrink-0 text-[var(--polaris-ink-3)]" />
                      <h3 className="truncate text-[14px] font-semibold text-[var(--polaris-ink)]">
                        {t(kind === 'monitor' ? 'monitorBoard' : kind === 'ai' ? 'aiBoard' : 'serverBoard')}
                      </h3>
                    </div>
                    <span
                      className={
                        'shrink-0 truncate max-w-[140px] rounded-full border px-2 py-0.5 text-[11px] font-medium ' +
                        (isCustom
                          ? 'border-primary/25 bg-primary/10 text-primary'
                          : 'border-[var(--polaris-line)] bg-[var(--polaris-well)] text-[var(--polaris-ink-3)]')
                      }
                      title={themeLabel}
                    >
                      {themeLabel}
                    </span>
                  </div>

                  {page.theme && !definition?.available ? (
                    <p role="status" className="text-[11.5px] text-warning-700">
                      {t('unsupported')}
                    </p>
                  ) : null}

                  <div className="mt-auto flex flex-wrap items-center gap-1.5 border-t border-[var(--polaris-line-soft)] pt-3">
                    {definition?.available ? (
                      <Button
                        size="sm"
                        variant="flat"
                        className="h-7 px-2.5 text-[12px] font-medium"
                        startContent={<SlidersHorizontal size={13} />}
                        isDisabled={busy}
                        onPress={() => setEditing({ kind, page, definition, initialTarget: kind })}
                      >
                        {t('studio.editCanvas')}
                      </Button>
                    ) : null}
                    {page.theme ? (
                      <Button
                        size="sm"
                        variant="light"
                        className="h-7 px-2 text-[12px]"
                        startContent={<Eye size={13} />}
                        isDisabled={busy || !definition?.available}
                        onPress={() =>
                          onPreview(
                            page.theme!.short,
                            page.theme!.version,
                            page.theme!.theme,
                          )
                        }
                      >
                        {t('previewPage')}
                      </Button>
                    ) : (
                      <Button
                        as="a"
                        size="sm"
                        variant="light"
                        className="h-7 px-2 text-[12px]"
                        href={appPath('/?preview=' + kind)}
                        target="_blank"
                        rel="noopener noreferrer"
                        startContent={<Eye size={13} />}
                      >
                        {t('previewPage')}
                      </Button>
                    )}
                    {page.theme ? (
                      <Button
                        size="sm"
                        variant="light"
                        className="ml-auto h-7 px-2 text-[12px]"
                        startContent={<RotateCcw size={13} />}
                        isDisabled={busy}
                        onPress={() => onReset(kind)}
                      >
                        {t('restoreBuiltIn')}
                      </Button>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* Admin Panels / 后台管理面板 */}
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="flex items-center gap-2 text-[14px] font-semibold text-[var(--polaris-ink)]">
              <SlidersHorizontal size={15} className="text-[var(--polaris-ink-3)]" />
              {t('studio.adminPanels')}
            </h2>
            <span className="text-[12px] text-[var(--polaris-ink-4)]">
              {t('studio.adminPanelsHint')}
            </span>
          </div>

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
            {adminPanels.map(({ target, label, icon: PanelIcon }) => (
              <button
                key={target}
                type="button"
                disabled={busy}
                onClick={() => setEditing({ initialTarget: target })}
                className="polaris-card group flex items-center justify-between gap-3 px-3.5 py-3 text-left transition-colors hover:border-[var(--polaris-line-strong)] hover:bg-[var(--polaris-well)]/50 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <span className="flex min-w-0 items-center gap-2.5">
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--polaris-line-soft)] bg-[var(--polaris-well)] text-[var(--polaris-ink-3)] transition-colors group-hover:text-[var(--polaris-ink)]">
                    <PanelIcon size={15} />
                  </span>
                  <span className="truncate text-[13px] font-medium text-[var(--polaris-ink)]">
                    {label}
                  </span>
                </span>
                <ArrowUpRight
                  size={14}
                  className="shrink-0 text-[var(--polaris-ink-4)] transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-[var(--polaris-ink)]"
                />
              </button>
            ))}
          </div>
        </div>
      </section>

      {editing ? (
        <ThemeEditor {...editing} themes={themes} onClose={() => setEditing(null)} />
      ) : null}
    </>
  );
}
