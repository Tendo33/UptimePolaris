import { appPath } from '../../lib/base-path';
import { Modal, Select } from '@/components/ui/MotionOverlays';
import { Segmented } from '@/components/ui/Segmented';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Button,
  Input,
  ModalContent,
  SelectItem,
  Slider,
  Switch,
  Textarea,
  Tooltip,
} from '@heroui/react';
import clsx from 'clsx';
import {
  AlertTriangle,
  Bot,
  ChevronDown,
  ExternalLink,
  LayoutDashboard,
  Monitor,
  RotateCcw,
  Server,
} from 'lucide-react';
import { useTranslations } from 'use-intl';
import { useApiErrorMessage } from '@/api/useApiErrorMessage';
import { ApiError } from '@/api/errors';
import {
  PREVIEW_DRAFT_MESSAGE,
  PREVIEW_HOVER_BLOCK_MESSAGE,
  PREVIEW_READY_MESSAGE,
  PREVIEW_SELECT_BLOCK_MESSAGE,
  type PreviewDraft,
} from '@/config/preview-draft';
import {
  extractPageLayoutFromThemeOptions,
  isAdminPanelTarget,
  normalizePageLayout,
  targetViews,
  validatePageLayout,
  type LayoutTargetKey,
  type LayoutViewKey,
  type PageLayoutConfig,
} from '@/lib/page-layout';
import {
  builtinThemeOptions,
  resolveBuiltinPageView,
  validateBuiltinThemeOptions,
} from '../../../../shared/builtin-theme';
import { HEAD_CODE_MAX_BYTES, CONTENT_HTML_MAX_BYTES, utf8Length } from '../../../../shared/presentation';
import type { PageKind, PageSettings, PageTheme } from '../../../../shared/presentation';
import { validateThemePageLayout } from '../../../../shared/theme-layout';
import { updatePresentation, usePresentation } from '../settings/presentation-api';
import { savePanelLayout, usePanelLayouts } from '../settings/panel-layouts-api';
import { useAiData } from '../ai/api';
import { useFleet, useOverview } from '../useConsoleData';
import { IconTile } from '../components/IconTile';
import { themesApi } from './api';
import { LayoutBlocksPanel } from './LayoutBlocksPanel';
import { ThemeColorOption } from './ThemeColorOption';
import { ThemeSandbox } from './ThemePreviewFrame';
import { normalizeThemePageLayout, themeLayoutViews } from './theme-layout-helpers';
import type { InstalledTheme, ThemeDefinition, ThemeOption, ThemePreview } from './types';

type Viewport = 'desktop' | 'tablet' | 'mobile';

const VIEWPORT_WIDTH: Record<Viewport, number | null> = { desktop: null, tablet: 820, mobile: 390 };
const BUILTIN_GROUPS: Array<{ key: 'appearance' | 'layout' | 'display'; match: (key: string) => boolean }> = [
  { key: 'appearance', match: (key) => ['title', 'description', 'accent', 'radius', 'width'].includes(key) },
  { key: 'layout', match: (key) => ['layout', 'density', 'columns'].includes(key) },
  { key: 'display', match: (key) => key.startsWith('show') },
];

function sameTheme(a: PageTheme | null, b: PageTheme | null) {
  return a?.short === b?.short && a?.version === b?.version && a?.theme === b?.theme;
}

function stripPageLayout(options: Record<string, unknown>): Record<string, unknown> {
  const next = { ...options };
  delete next.pageLayout;
  return next;
}

// 左侧整合主题编辑与可视化积木编排，右侧实时预览前后台页面；未保存的更改只作用于预览。
// Unified theme & visual page layout editor on the left with a live preview on the right.
export function ThemeEditor({
  kind: initialKind,
  page: initialPage,
  definition: initialDefinition,
  themes,
  initialTarget,
  onClose,
}: {
  kind?: PageKind;
  page?: PageSettings;
  definition?: ThemeDefinition;
  themes?: InstalledTheme[];
  initialTarget?: LayoutTargetKey;
  onClose: () => void;
}) {
  const t = useTranslations('admin.themes');
  const p = useTranslations('admin.presentation');
  const message = useApiErrorMessage();
  const presentation = usePresentation();
  const panelLayouts = usePanelLayouts();
  const fleet = useFleet(true);
  const overview = useOverview(true);
  const aiData = useAiData(presentation.data?.config?.aiEnabled === true, 0);

  const [activeTarget, setActiveTarget] = useState<LayoutTargetKey>(
    initialTarget ?? initialKind ?? 'agent',
  );
  const [activeView, setActiveView] = useState<LayoutViewKey>('list');
  const [layoutSectionOpen, setLayoutSectionOpen] = useState(true);
  const [selectedBlockId, setSelectedBlockId] = useState<string | null>(null);
  const [hoveredBlockId, setHoveredBlockId] = useState<string | null>(null);
  const [viewport, setViewport] = useState<Viewport>('desktop');

  const isAdminPanel = isAdminPanelTarget(activeTarget);
  const publicKind: PageKind = isAdminPanel ? 'agent' : (activeTarget as PageKind);

  const availableTargets = useMemo<LayoutTargetKey[]>(() => {
    const cfg = presentation.data?.config;
    const list: LayoutTargetKey[] = ['monitor'];
    if (!cfg || cfg.agentEnabled || initialKind === 'agent' || initialTarget === 'agent') list.push('agent');
    if (cfg?.aiEnabled || initialKind === 'ai' || initialTarget === 'ai') list.push('ai');
    list.push('admin_monitors', 'admin_agents', 'admin_agent_detail');
    if (cfg?.aiEnabled || initialTarget === 'admin_ai') list.push('admin_ai');
    return list;
  }, [presentation.data?.config, initialKind, initialTarget]);

  const currentPage: PageSettings = useMemo(() => {
    if (!isAdminPanel && presentation.data?.config?.pages[publicKind]) {
      return presentation.data.config.pages[publicKind];
    }
    if (!isAdminPanel && initialKind === publicKind && initialPage) {
      return initialPage;
    }
    return { theme: null, themeOptions: {} };
  }, [isAdminPanel, presentation.data?.config, publicKind, initialKind, initialPage]);

  const builtin = isAdminPanel || currentPage.theme === null;

  const definition: ThemeDefinition = useMemo(() => {
    if (!isAdminPanel && !builtin) {
      if (initialKind === publicKind && initialDefinition) {
        return initialDefinition;
      }
      const selected = currentPage.theme;
      if (selected && themes) {
        const pkg = themes.find((item) => item.short === selected.short);
        const ver = pkg?.versions.find((item) => item.versionKey === selected.version);
        const found = ver?.themes.find((item) => item.id === selected.theme && item.target === publicKind);
        if (found) return found;
      }
    }
    return {
      id: publicKind,
      name: p('builtIn'),
      target: publicKind,
      entry: '',
      capabilities: [],
      available: true,
      options: builtinThemeOptions(publicKind).map((option) => ({
        ...option,
        label: t(`builtinOptions.${option.key}`),
        choiceLabels: option.choices
          ? Object.fromEntries(option.choices.map((choice) => [choice, t(`builtinChoices.${choice}`)]))
          : undefined,
      })),
    };
  }, [isAdminPanel, builtin, initialKind, publicKind, initialDefinition, currentPage.theme, themes, p, t]);

  const thirdPartyLayout = !isAdminPanel && !builtin ? definition.layout : undefined;
  const hasVisualLayout = isAdminPanel || builtin || Boolean(thirdPartyLayout);

  const [values, setValues] = useState<Record<string, unknown>>(() => stripPageLayout(currentPage.themeOptions));
  const [headCode, setHeadCode] = useState(currentPage.headCode ?? '');
  const [contentHtml, setContentHtml] = useState(currentPage.contentHtml ?? '');
  const [pageLayout, setPageLayout] = useState<PageLayoutConfig>(() =>
    thirdPartyLayout
      ? normalizeThemePageLayout(thirdPartyLayout, currentPage.themeOptions.pageLayout)
      : normalizePageLayout(
          activeTarget,
          isAdminPanel
            ? panelLayouts.data?.layouts?.[activeTarget]
            : extractPageLayoutFromThemeOptions(currentPage.themeOptions),
        ),
  );
  const [savedSnapshot, setSavedSnapshot] = useState<string>('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [success, setSuccess] = useState(false);

  const currentSnapshot = `${activeTarget}:${JSON.stringify(values)}:${headCode}:${contentHtml}:${hasVisualLayout ? JSON.stringify(pageLayout) : ''}`;
  const dirty = savedSnapshot !== '' && currentSnapshot !== savedSnapshot;
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;

  // Sync draft state when switching targets or when fresh remote data arrives without clobbering local edits.
  const syncedKey = useRef<string>('');
  useEffect(() => {
    const normalizedLayout = thirdPartyLayout
      ? normalizeThemePageLayout(thirdPartyLayout, currentPage.themeOptions.pageLayout)
      : normalizePageLayout(
          activeTarget,
          isAdminPanel
            ? panelLayouts.data?.layouts?.[activeTarget]
            : extractPageLayoutFromThemeOptions(currentPage.themeOptions),
        );
    const nextValues = isAdminPanel ? {} : stripPageLayout(currentPage.themeOptions);
    const nextHead = isAdminPanel ? '' : (currentPage.headCode ?? '');
    const nextHtml = isAdminPanel ? '' : (currentPage.contentHtml ?? '');
    const key = `${activeTarget}:${JSON.stringify(nextValues)}:${nextHead}:${nextHtml}:${hasVisualLayout ? JSON.stringify(normalizedLayout) : ''}`;
    if (syncedKey.current === key) return;
    if (syncedKey.current.startsWith(`${activeTarget}:`) && dirtyRef.current) return;
    syncedKey.current = key;
    setValues(nextValues);
    setHeadCode(nextHead);
    setContentHtml(nextHtml);
    setPageLayout(normalizedLayout);
    setSavedSnapshot(key);
    setSelectedBlockId(null);
    setHoveredBlockId(null);
    setError(null);
    setSuccess(false);
    const nextViews = thirdPartyLayout
      ? themeLayoutViews(thirdPartyLayout)
      : hasVisualLayout
        ? targetViews(activeTarget)
        : [];
    if (nextViews.length > 0 && !nextViews.includes(activeView)) setActiveView(nextViews[0]);
  }, [activeTarget, isAdminPanel, currentPage, panelLayouts.data?.layouts, thirdPartyLayout, hasVisualLayout]);
  const contentValid = isAdminPanel || (utf8Length(headCode) <= HEAD_CODE_MAX_BYTES && utf8Length(contentHtml) <= CONTENT_HTML_MAX_BYTES);
  const layoutValid = isAdminPanel || builtin
    ? validatePageLayout(pageLayout, activeTarget)
    : thirdPartyLayout
      ? validateThemePageLayout(pageLayout, thirdPartyLayout)
      : true;
  const optionsValid = isAdminPanel
    ? layoutValid
    : layoutValid && (builtin
      ? validateBuiltinThemeOptions(publicKind, values)
      : definition.options.every((option) => {
          const value = values[option.key];
          if (value === undefined) return true;
          if (option.type === 'color') return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);
          return option.type !== 'number' || (typeof value === 'number' && Number.isFinite(value) && (option.min === undefined || value >= option.min) && (option.max === undefined || value <= option.max));
        }));

  function switchTarget(nextTarget: LayoutTargetKey) {
    if (nextTarget === activeTarget) return;
    syncedKey.current = '';
    setSavedSnapshot('');
    setActiveTarget(nextTarget);
  }

  function change(key: string, value: unknown) {
    setValues((current) => {
      const next = { ...current, [key]: value };
      if (value === undefined) delete next[key];
      return next;
    });
    setSuccess(false);
  }

  async function save() {
    if (saving || !dirty || !contentValid || !optionsValid) return;
    setSaving(true);
    setError(null);
    try {
      if (isAdminPanel) {
        const result = await savePanelLayout(activeTarget, pageLayout);
        const savedLayout = normalizePageLayout(activeTarget, result.layouts[activeTarget] ?? pageLayout);
        const snap = `${activeTarget}:${JSON.stringify({})}:${''}:${''}:${JSON.stringify(savedLayout)}`;
        syncedKey.current = snap;
        setPageLayout(savedLayout);
        setSavedSnapshot(snap);
        setSuccess(true);
      } else {
        const mergedOptions: Record<string, unknown> = builtin || thirdPartyLayout
          ? { ...values, pageLayout }
          : { ...values };
        const result = await updatePresentation((config) => {
          if (!sameTheme(config.pages[publicKind].theme, currentPage.theme)) {
            throw new ApiError('presentation_conflict', 409);
          }
          return {
            ...config,
            pages: {
              ...config.pages,
              [publicKind]: {
                ...config.pages[publicKind],
                themeOptions: mergedOptions,
                headCode,
                contentHtml,
              },
            },
          };
        });
        const next = result.config.pages[publicKind];
        const nextVals = stripPageLayout(next.themeOptions);
        const nextLayout = thirdPartyLayout
          ? normalizeThemePageLayout(thirdPartyLayout, next.themeOptions.pageLayout)
          : normalizePageLayout(publicKind, extractPageLayoutFromThemeOptions(next.themeOptions));
        const snap = `${activeTarget}:${JSON.stringify(nextVals)}:${next.headCode ?? ''}:${next.contentHtml ?? ''}:${hasVisualLayout ? JSON.stringify(nextLayout) : ''}`;
        syncedKey.current = snap;
        setSavedSnapshot(snap);
        setSuccess(true);
      }
    } catch (reason) {
      setError(reason);
    } finally {
      setSaving(false);
    }
  }

  const lastValid = useRef<{
    values: Record<string, unknown>;
    headCode: string;
    contentHtml: string;
    pageLayout: PageLayoutConfig;
  } | null>(null);
  if (optionsValid && contentValid) {
    lastValid.current = { values, headCode, contentHtml, pageLayout };
  }
  const draft = lastValid.current ?? { values, headCode, contentHtml, pageLayout };

  const sampleServerId = useMemo(() => {
    const list = fleet.data?.agents ?? [];
    const pub = list.find((item) => item.is_public === 1 && item.active) ?? list[0];
    return pub?.id ?? null;
  }, [fleet.data?.agents]);

  const sampleMonitorId = useMemo(() => {
    const list = overview.data?.monitors ?? [];
    const pub = list.find((item) => item.is_public === 1 && item.active === 1) ?? list[0];
    return pub ? String(pub.num_id) : null;
  }, [overview.data?.monitors]);

  const sampleAiModelId = useMemo(() => {
    const list = aiData.data?.models ?? [];
    const pub = list.find((item) => item.isPublic && item.enabled) ?? list[0];
    return pub?.id ?? null;
  }, [aiData.data?.models]);

  const previewUrl = appPath(useMemo(() => {
    if (activeTarget === 'admin_agents') return '/admin/agents?preview=admin_agents';
    if (activeTarget === 'admin_agent_detail') {
      const firstId = fleet.data?.agents?.[0]?.id;
      return firstId
        ? `/admin/agents/${encodeURIComponent(firstId)}?preview=admin_agent_detail`
        : '/admin/agents?preview=admin_agent_detail';
    }
    if (activeTarget === 'admin_monitors') return '/admin?preview=admin_monitors';
    if (activeTarget === 'admin_ai') return '/admin/ai?preview=admin_ai';
    if (activeTarget === 'agent') {
      if (activeView === 'detail' && sampleServerId) {
        return `/server/${encodeURIComponent(sampleServerId)}?preview=agent`;
      }
      return '/servers?preview=agent';
    }
    if (activeTarget === 'ai') {
      if (activeView === 'detail' && sampleAiModelId) {
        return `/ai/${encodeURIComponent(sampleAiModelId)}?preview=ai`;
      }
      return '/ai?preview=ai';
    }
    if (activeView === 'detail' && sampleMonitorId) {
      return `/monitor/${encodeURIComponent(sampleMonitorId)}?preview=monitor`;
    }
    return '/?preview=monitor';
  }, [activeTarget, activeView, fleet.data?.agents, sampleServerId, sampleMonitorId, sampleAiModelId]));

  const targetLabel = (target: LayoutTargetKey) => {
    if (target === 'monitor') return t('monitorBoard');
    if (target === 'agent') return t('serverBoard');
    if (target === 'ai') return t('aiBoard');
    if (target === 'admin_monitors') return t('layoutEditor.targetAdminMonitors');
    if (target === 'admin_agent_detail') return t('layoutEditor.targetAdminAgentDetail');
    if (target === 'admin_ai') return t('layoutEditor.targetAdminAi');
    return t('layoutEditor.targetAdminAgents');
  };

  const PageIcon = activeTarget === 'monitor'
    ? Monitor
    : activeTarget === 'ai'
      ? Bot
      : isAdminPanelTarget(activeTarget)
        ? LayoutDashboard
        : Server;

  const width = VIEWPORT_WIDTH[viewport];
  const groups = builtin
    ? BUILTIN_GROUPS.map((group) => ({ key: group.key, options: definition.options.filter((option) => group.match(option.key)) }))
    : [{ key: 'options' as const, options: definition.options }];
  const layoutMode = values.layout ?? definition.options.find((option) => option.key === 'layout')?.default;
  const views = thirdPartyLayout
    ? themeLayoutViews(thirdPartyLayout)
    : hasVisualLayout
      ? targetViews(activeTarget)
      : [];

  const handleSelectBlockFromPreview = useCallback((blockId: string) => {
    setSelectedBlockId(blockId);
    setLayoutSectionOpen(true);
  }, []);

  const appearanceOptions = useMemo(() => {
    if (!builtin) return [];
    return groups
      .filter((group) => group.key === 'appearance' || group.key === 'layout')
      .flatMap((group) => group.options)
      .filter((option) => !(option.key === 'columns' && layoutMode === 'list'));
  }, [builtin, groups, layoutMode]);

  const displayOptions = useMemo(() => {
    if (!builtin) return definition.options;
    return groups.find((group) => group.key === 'display')?.options ?? [];
  }, [builtin, groups, definition.options]);

  const hasCustomCode = Boolean(headCode.trim() || contentHtml.trim());

  return (
    <Modal isOpen size="full" hideCloseButton onClose={onClose} isDismissable={false} isKeyboardDismissDisabled={dirty || saving} classNames={{ base: 'm-0 rounded-none bg-[var(--polaris-canvas)]' }}>
      <ModalContent>
        <div className="flex h-dvh min-h-0 flex-col">
          <header className="flex flex-wrap items-center gap-3 border-b border-[var(--polaris-line)] bg-[var(--polaris-card)] px-4 py-2.5 sm:px-5">
            <IconTile icon={<PageIcon />} size="sm" />
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
              <div className="min-w-0">
                <h2 className="truncate text-[15px] font-semibold text-[var(--polaris-ink)]">
                  {t('layoutEditor.unifiedTitle')}
                </h2>
                <p className="truncate text-[12px] text-[var(--polaris-ink-3)]">
                  {targetLabel(activeTarget)}{!isAdminPanel ? ` · ${definition.name}` : ''}
                </p>
              </div>
              <div className="ml-1 flex flex-wrap items-center gap-2">
                <Select
                  aria-label={t('layoutEditor.targetSelect')}
                  size="sm"
                  className="w-44"
                  selectedKeys={[activeTarget]}
                  onSelectionChange={(keys) => {
                    const picked = [...keys][0] as LayoutTargetKey | undefined;
                    if (picked) switchTarget(picked);
                  }}
                >
                  {availableTargets.map((target) => (
                    <SelectItem key={target} textValue={targetLabel(target)}>
                      {targetLabel(target)}
                    </SelectItem>
                  ))}
                </Select>
                {views.length > 1 ? (
                  <Segmented
                    label={t('layoutEditor.viewLabel')}
                    value={activeView}
                    onChange={(next) => {
                      setActiveView(next as LayoutViewKey);
                      setSelectedBlockId(null);
                    }}
                    options={[
                      { value: 'list', label: t('layoutEditor.viewList') },
                      { value: 'detail', label: t('layoutEditor.viewDetail') },
                    ]}
                  />
                ) : null}
              </div>
            </div>
            <Segmented
              className="order-last w-full justify-center sm:order-none sm:w-auto"
              label={t('viewportLabel')}
              value={viewport}
              onChange={setViewport}
              options={[
                { value: 'desktop', label: t('viewport.desktop') },
                { value: 'tablet', label: t('viewport.tablet') },
                { value: 'mobile', label: t('viewport.mobile') },
              ]}
            />
            <div className="flex items-center gap-2">
              <span role="status" className={clsx('hidden items-center gap-1.5 text-[12px] md:inline-flex', dirty ? 'text-warning-700' : 'text-[var(--polaris-ink-3)]')}>
                <span className={clsx('h-1.5 w-1.5 rounded-full', dirty ? 'bg-warning' : success ? 'bg-success' : 'bg-transparent')} />
                {dirty ? t('settingsUnsaved') : success ? t('settingsSaved') : null}
              </span>
              <Button size="sm" variant="light" isDisabled={saving} onPress={onClose}>{dirty ? t('discardSettings') : t('closeSettings')}</Button>
              <Button size="sm" color="primary" isLoading={saving} isDisabled={!dirty || !contentValid || !optionsValid} onPress={() => void save()}>{t('saveSettings')}</Button>
            </div>
          </header>

          <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
            <aside className="max-h-[48dvh] shrink-0 overflow-y-auto border-b border-[var(--polaris-line)] bg-[var(--polaris-canvas)] lg:max-h-none lg:w-[420px] lg:border-b-0 lg:border-r" style={{ scrollbarGutter: 'stable' }}>
              <fieldset disabled={saving} className="flex flex-col gap-4 px-5 py-4">
                {error ? <p role="alert" className="rounded-lg bg-danger-50 px-3 py-2 text-small text-danger">{message(error)}</p> : null}
                {!optionsValid ? <p role="alert" className="rounded-lg bg-danger-50 px-3 py-2 text-small text-danger">{t('optionInvalid')}</p> : null}

                {isAdminPanel ? (
                  <CollapsibleEditorSection
                    title={t('layoutEditor.tabLayout')}
                    open={layoutSectionOpen}
                    onOpenChange={setLayoutSectionOpen}
                  >
                    <LayoutBlocksPanel
                      target={activeTarget}
                      view={activeView}
                      layout={pageLayout}
                      selectedBlockId={selectedBlockId}
                      onSelectBlock={setSelectedBlockId}
                      onHoverBlock={setHoveredBlockId}
                      onChange={(next) => {
                        setPageLayout(next);
                        setSuccess(false);
                      }}
                    />
                  </CollapsibleEditorSection>
                ) : (
                  <>
                    <p className="text-[12px] leading-5 text-[var(--polaris-ink-3)]">{t('settingsScope')}</p>

                    {builtin || thirdPartyLayout ? (
                      <CollapsibleEditorSection
                        title={t('layoutEditor.tabLayout')}
                        open={layoutSectionOpen}
                        onOpenChange={setLayoutSectionOpen}
                      >
                        <LayoutBlocksPanel
                          target={activeTarget}
                          view={activeView}
                          layout={pageLayout}
                          themeLayout={thirdPartyLayout}
                          selectedBlockId={selectedBlockId}
                          onSelectBlock={setSelectedBlockId}
                          onHoverBlock={setHoveredBlockId}
                          onChange={(next) => {
                            setPageLayout(next);
                            setSuccess(false);
                          }}
                        />
                      </CollapsibleEditorSection>
                    ) : null}

                    {builtin && appearanceOptions.length > 0 ? (
                      <CollapsibleEditorSection title={t('editorSections.appearance')} defaultOpen>
                        <div className="divide-y divide-[var(--polaris-line-soft)] rounded-xl border border-[var(--polaris-line)] bg-[var(--polaris-card)] shadow-[var(--polaris-shadow-card)]">
                          {appearanceOptions.map((option) => (
                            <OptionRow
                              key={option.key}
                              option={option}
                              value={values[option.key]}
                              onChange={(value) => change(option.key, value)}
                            />
                          ))}
                        </div>
                      </CollapsibleEditorSection>
                    ) : null}

                    {displayOptions.length > 0 ? (
                      <CollapsibleEditorSection
                        title={builtin ? t('editorSections.display') : t('editorSections.options')}
                        defaultOpen={!builtin}
                      >
                        <div className="divide-y divide-[var(--polaris-line-soft)] rounded-xl border border-[var(--polaris-line)] bg-[var(--polaris-card)] shadow-[var(--polaris-shadow-card)]">
                          {displayOptions.map((option) => (
                            <OptionRow
                              key={option.key}
                              option={option}
                              value={values[option.key]}
                              onChange={(value) => change(option.key, value)}
                            />
                          ))}
                        </div>
                      </CollapsibleEditorSection>
                    ) : null}

                    <CollapsibleEditorSection
                      title={t('editorSections.code')}
                      defaultOpen={false}
                      indicator={hasCustomCode}
                    >
                      <div className="flex flex-col gap-4">
                        <p className="flex gap-2 rounded-lg bg-warning-50 px-3 py-2 text-[12px] leading-5 text-warning-800 dark:bg-warning-50/10 dark:text-warning-500">
                          <AlertTriangle size={14} className="mt-0.5 shrink-0" />
                          {t('customCodeWarning')}
                        </p>
                        <CodeField label={t('headCodeLabel')} help={t('headCodeHelp')} value={headCode} limit={HEAD_CODE_MAX_BYTES} bytes={t('bytes')} placeholder="<style>…</style>" onChange={(next) => { setHeadCode(next); setSuccess(false); }} />
                        <CodeField label={t('contentHtmlLabel')} help={t('contentHtmlHelp')} value={contentHtml} limit={CONTENT_HTML_MAX_BYTES} bytes={t('bytes')} placeholder="<p>…</p>" onChange={(next) => { setContentHtml(next); setSuccess(false); }} />
                      </div>
                    </CollapsibleEditorSection>
                  </>
                )}
              </fieldset>
            </aside>

            <section aria-label={t('livePreview')} className="flex min-h-[320px] min-w-0 flex-1 flex-col bg-[var(--polaris-well)]">
              <div className="flex items-center justify-between gap-3 px-5 pt-3 text-[12px] text-[var(--polaris-ink-3)]">
                <span>{t('livePreviewHint')}</span>
                {builtin ? (
                  <Button as="a" size="sm" variant="light" href={previewUrl} target="_blank" rel="noopener noreferrer" startContent={<ExternalLink size={13} />} className="h-7 min-w-0 px-2 text-[12px]">
                    {t('openInNewTab')}
                  </Button>
                ) : null}
              </div>
              <div className="flex min-h-0 flex-1 justify-center overflow-auto p-4 sm:p-5">
                <div
                  className={clsx('flex h-full min-h-[280px] overflow-hidden border border-[var(--polaris-line)] bg-white shadow-[0_1px_3px_rgb(0_0_0/0.06),0_8px_24px_-12px_rgb(0_0_0/0.12)] transition-[width] duration-300 ease-out', viewport === 'desktop' ? 'w-full rounded-xl' : 'rounded-[22px]')}
                  style={width ? { width, maxWidth: '100%' } : undefined}
                >
                  {builtin ? (
                    <BuiltinPreview
                      target={activeTarget}
                      previewUrl={previewUrl}
                      page={currentPage}
                      values={draft.values}
                      headCode={draft.headCode}
                      contentHtml={draft.contentHtml}
                      pageLayout={draft.pageLayout}
                      selectedBlockId={selectedBlockId}
                      hoveredBlockId={hoveredBlockId}
                      onSelectBlock={handleSelectBlockFromPreview}
                    />
                  ) : (
                    <InstalledPreview
                      page={currentPage}
                      definition={definition}
                      values={draft.values}
                      pageLayout={thirdPartyLayout ? draft.pageLayout : undefined}
                      headCode={draft.headCode}
                      contentHtml={draft.contentHtml}
                    />
                  )}
                </div>
              </div>
            </section>
          </div>
        </div>
      </ModalContent>
    </Modal>
  );
}

function CollapsibleEditorSection({
  title,
  defaultOpen = true,
  open: controlledOpen,
  onOpenChange,
  indicator = false,
  children,
}: {
  title: string;
  defaultOpen?: boolean;
  open?: boolean;
  onOpenChange?: (next: boolean) => void;
  indicator?: boolean;
  children: ReactNode;
}) {
  const [internalOpen, setInternalOpen] = useState(defaultOpen);
  const open = controlledOpen ?? internalOpen;
  const toggle = () => {
    const next = !open;
    if (onOpenChange) onOpenChange(next);
    else setInternalOpen(next);
  };
  return (
    <section className="flex flex-col gap-2.5 border-b border-[var(--polaris-line-soft)] pb-4 last:border-b-0 last:pb-0">
      <button
        type="button"
        aria-expanded={open}
        onClick={toggle}
        className="flex w-full items-center justify-between gap-2 rounded-lg py-0.5 text-left transition-colors hover:text-[var(--polaris-ink)]"
      >
        <span className="inline-flex items-center gap-2 text-[12.5px] font-semibold tracking-wide text-[var(--polaris-ink-2)]">
          <span>{title}</span>
          {indicator ? <span className="h-1.5 w-1.5 rounded-full bg-primary" /> : null}
        </span>
        <ChevronDown
          size={14}
          className={clsx(
            'shrink-0 text-[var(--polaris-ink-4)] transition-transform duration-200',
            open ? 'rotate-0' : '-rotate-90',
          )}
        />
      </button>
      {open ? <div>{children}</div> : null}
    </section>
  );
}

function ResetButton({ visible, onPress }: { visible: boolean; onPress: () => void }) {
  const settings = useTranslations('admin.settings');
  if (!visible) return null;
  return (
    <Tooltip content={settings('resetToDefault')} delay={300} closeDelay={0}>
      <Button isIconOnly size="sm" variant="light" aria-label={settings('resetToDefault')} onPress={onPress} className="h-6 w-6 min-w-6 text-[var(--polaris-ink-3)]">
        <RotateCcw size={13} />
      </Button>
    </Tooltip>
  );
}

function OptionRow({ option, value, onChange }: { option: ThemeOption; value: unknown; onChange: (value: unknown) => void }) {
  const t = useTranslations('admin.presentation'),
    themes = useTranslations('admin.themes'),
    message = useApiErrorMessage();
  const current = value ?? option.default;
  const customized = value !== undefined && value !== null;
  const monitors = useOverview(option.type === 'monitor');
  const agents = useFleet(option.type === 'agent');
  const label = (
    <span className="min-w-0">
      <span className="block text-[13px] font-medium text-[var(--polaris-ink)]">{option.label}</span>
      {option.description ? <span className="mt-0.5 block text-[12px] leading-5 text-[var(--polaris-ink-3)]">{option.description}</span> : null}
    </span>
  );
  const reset = <ResetButton visible={customized} onPress={() => onChange(undefined)} />;

  if (option.type === 'boolean')
    return (
      <div className="flex items-center gap-3 px-3.5 py-2.5">
        <div className="min-w-0 flex-1">{label}</div>
        {reset}
        <Switch size="sm" aria-label={option.label} isSelected={current === true} onValueChange={(next) => onChange(next)} />
      </div>
    );

  if (option.type === 'color')
    return (
      <div className="flex items-center gap-3 px-3.5 py-2.5">
        <div className="min-w-0 flex-1">{label}</div>
        {reset}
        <ThemeColorOption compact option={option} value={value} onChange={onChange} />
      </div>
    );

  if (option.type === 'select' && (option.choices?.length ?? 0) <= 4)
    return (
      <div className="flex items-center gap-3 px-3.5 py-2.5">
        <div className="min-w-0 flex-1">{label}</div>
        {reset}
        <Segmented
          label={option.label}
          value={String(current ?? '')}
          onChange={(next) => onChange(next)}
          options={(option.choices ?? []).map((choice) => ({ value: choice, label: option.choiceLabels?.[choice] ?? choice }))}
        />
      </div>
    );

  if (option.type === 'number' && option.min !== undefined && option.max !== undefined) {
    const step = option.step ?? 1;
    const number = typeof current === 'number' ? current : option.min;
    if (step === 1 && option.max - option.min <= 5)
      return (
        <div className="flex items-center gap-3 px-3.5 py-2.5">
          <div className="min-w-0 flex-1">{label}</div>
          {reset}
          <Segmented
            label={option.label}
            value={String(number)}
            onChange={(next) => onChange(Number(next))}
            options={Array.from({ length: option.max - option.min + 1 }, (_, index) => String(option.min! + index)).map((choice) => ({ value: choice, label: choice }))}
          />
        </div>
      );
    return (
      <div className="flex flex-col gap-2 px-3.5 py-3">
        <div className="flex items-center gap-3">
          <div className="min-w-0 flex-1">{label}</div>
          {reset}
          <NumberField option={option} value={value} onChange={onChange} />
        </div>
        <Slider
          aria-label={option.label}
          size="sm"
          minValue={option.min}
          maxValue={option.max}
          step={step}
          value={Math.min(option.max, Math.max(option.min, number))}
          onChange={(next) => onChange(Array.isArray(next) ? next[0] : next)}
          classNames={{ track: 'cursor-pointer' }}
        />
      </div>
    );
  }

  if (option.type === 'number')
    return (
      <div className="flex items-center gap-3 px-3.5 py-2.5">
        <div className="min-w-0 flex-1">{label}</div>
        {reset}
        <NumberField option={option} value={value} onChange={onChange} />
      </div>
    );

  if (option.type === 'select' || option.type === 'monitor' || option.type === 'agent') {
    const source = option.type === 'monitor' ? monitors : option.type === 'agent' ? agents : null;
    const items = option.type === 'monitor'
      ? (monitors.data?.monitors.filter((item) => Boolean(item.is_public) && Boolean(item.active)).map((item) => ({ key: item.id, label: item.name })) ?? [])
      : option.type === 'agent'
        ? (agents.data?.agents.filter((item) => Boolean(item.is_public) && Boolean(item.active)).map((item) => ({ key: item.id, label: item.name })) ?? [])
        : (option.choices ?? []).map((item) => ({ key: item, label: option.choiceLabels?.[item] ?? item }));
    const error = source?.error ?? null;
    return (
      <div className="flex flex-col gap-2 px-3.5 py-3">
        <div className="flex items-center gap-3">
          <div className="min-w-0 flex-1">{label}</div>
          {reset}
        </div>
        <Select
          aria-label={option.label}
          size="sm"
          selectedKeys={typeof current === 'string' && items.some((item) => item.key === current) ? [current] : []}
          isLoading={source?.isLoading ?? false}
          isDisabled={!!error}
          onChange={(event) => onChange(event.target.value || undefined)}
        >
          {items.map((item) => <SelectItem key={item.key}>{item.label}</SelectItem>)}
        </Select>
        {source && typeof current === 'string' && !error && source.data && !items.some((item) => item.key === current) ? <p className="text-[12px] text-warning-700">{themes('referenceNotPublic')}</p> : null}
        {error ? (
          <p role="alert" className="flex items-center gap-1 text-[12px] text-danger">
            {message(error)}
            <Button size="sm" variant="light" className="h-6 min-w-0 px-2" onPress={() => void source?.mutate()}>{t('retry')}</Button>
          </p>
        ) : null}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2 px-3.5 py-3">
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">{label}</div>
        {reset}
      </div>
      {option.type === 'textarea'
        ? <Textarea aria-label={option.label} size="sm" minRows={3} value={String(current ?? '')} maxLength={16000} onValueChange={(next) => onChange(next)} />
        : <Input aria-label={option.label} size="sm" type="text" maxLength={2048} value={String(current ?? '')} onValueChange={(next) => onChange(next)} />}
    </div>
  );
}

function NumberField({ option, value, onChange }: { option: ThemeOption; value: unknown; onChange: (value: number | undefined) => void }) {
  const [draft, setDraft] = useState(String(value ?? option.default ?? ''));
  useEffect(() => setDraft(String(value ?? option.default ?? '')), [value, option.default]);
  return (
    <Input
      aria-label={option.label}
      type="number"
      size="sm"
      min={option.min}
      max={option.max}
      step={option.step}
      value={draft}
      classNames={{ base: 'w-[5.5rem]', input: 'text-right tabular-nums' }}
      onValueChange={(next) => {
        setDraft(next);
        onChange(next === '' ? undefined : Number(next));
      }}
    />
  );
}

function CodeField({ label, help, value, limit, bytes, placeholder, onChange }: {
  label: string; help: string; value: string; limit: number; bytes: string; placeholder: string; onChange: (value: string) => void;
}) {
  const size = utf8Length(value);
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-[13px] font-medium text-[var(--polaris-ink)]">{label}</span>
        <span className={clsx('text-[11px] tabular-nums', size > limit ? 'text-danger' : 'text-[var(--polaris-ink-4)]')}>{size} / {limit} {bytes}</span>
      </div>
      <Textarea
        aria-label={label}
        value={value}
        minRows={4}
        maxRows={14}
        placeholder={placeholder}
        spellCheck="false"
        isInvalid={size > limit}
        onValueChange={onChange}
        classNames={{ input: 'font-mono text-[12px] leading-5' }}
      />
      <span className="text-[12px] leading-5 text-[var(--polaris-ink-3)]">{help}</span>
    </div>
  );
}

// 内置公开页与后台面板共用同一套同源 postMessage 预览协议，120ms 防抖推送草稿，支持双向高亮联动。
// Unified same-origin preview frame for both public pages and admin panels with bidirectional block selection.
function BuiltinPreview({
  target,
  previewUrl,
  page,
  values,
  headCode,
  contentHtml,
  pageLayout,
  selectedBlockId,
  hoveredBlockId,
  onSelectBlock,
}: {
  target: LayoutTargetKey;
  previewUrl: string;
  page: PageSettings;
  values: Record<string, unknown>;
  headCode: string;
  contentHtml: string;
  pageLayout: PageLayoutConfig;
  selectedBlockId: string | null;
  hoveredBlockId: string | null;
  onSelectBlock: (blockId: string) => void;
}) {
  const t = useTranslations('admin.themes');
  const frame = useRef<HTMLIFrameElement>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    setReady(false);
  }, [previewUrl]);

  const draftMessage = useMemo<PreviewDraft>(() => {
    if (isAdminPanelTarget(target)) {
      return {
        kind: target,
        pageLayout,
        selectedBlockId,
        hoveredBlockId,
      };
    }
    const kind = target as PageKind;
    let view;
    try { view = resolveBuiltinPageView(kind, { ...page, themeOptions: values }); }
    catch { view = resolveBuiltinPageView(kind, { ...page, themeOptions: {} }); }
    return {
      kind,
      view: {
        accent: view.accent, radius: view.radius, width: view.width, density: view.density, layout: view.layout, columns: view.columns,
        showHistory: view.showHistory, showLatency: view.showLatency, showAvailability: view.showAvailability, showExpiry: view.showExpiry, showCountry: view.showCountry,
      },
      headCode,
      contentHtml,
      pageLayout,
      selectedBlockId,
      hoveredBlockId,
    };
  }, [target, page, values, headCode, contentHtml, pageLayout, selectedBlockId, hoveredBlockId]);

  const latest = useRef(draftMessage);
  latest.current = draftMessage;

  const postDraft = useCallback(() => {
    frame.current?.contentWindow?.postMessage(
      { type: PREVIEW_DRAFT_MESSAGE, ...latest.current },
      window.location.origin,
    );
  }, []);

  useEffect(() => {
    function handle(event: MessageEvent) {
      if (event.source !== frame.current?.contentWindow || event.origin !== window.location.origin) return;
      if (event.data?.type === PREVIEW_READY_MESSAGE) {
        postDraft();
        setReady(true);
        return;
      }
      if (event.data?.type === PREVIEW_SELECT_BLOCK_MESSAGE && typeof event.data.blockId === 'string') {
        onSelectBlock(event.data.blockId);
      }
    }
    window.addEventListener('message', handle);
    return () => window.removeEventListener('message', handle);
  }, [postDraft, onSelectBlock]);

  useEffect(() => {
    if (!ready) return;
    const timer = window.setTimeout(postDraft, 120);
    return () => window.clearTimeout(timer);
  }, [draftMessage, ready, postDraft]);

  // Immediate hover/selection sync without 120ms debounce for responsive canvas highlight.
  useEffect(() => {
    if (!ready) return;
    frame.current?.contentWindow?.postMessage(
      { type: PREVIEW_HOVER_BLOCK_MESSAGE, selectedBlockId, hoveredBlockId },
      window.location.origin,
    );
  }, [ready, selectedBlockId, hoveredBlockId]);

  return (
    <div className="relative flex min-h-0 w-full flex-1">
      {!ready ? <div className="absolute inset-0 flex items-center justify-center text-small text-default-500">{t('previewLoading')}</div> : null}
      <iframe
        key={previewUrl}
        ref={frame}
        title={t('livePreview')}
        src={previewUrl}
        onLoad={() => {
          postDraft();
          setReady(true);
        }}
        className={clsx('h-full w-full border-0 bg-white transition-opacity duration-200', ready ? 'opacity-100' : 'opacity-0')}
      />
    </div>
  );
}

// 安装主题运行在沙箱里，草稿变化后稍等再重载，避免拖动滑块时连续刷新。
// Installed themes run sandboxed and reload after a short pause so dragging a slider does not thrash.
function InstalledPreview({ page, definition, values, pageLayout, headCode, contentHtml }: {
  page: PageSettings; definition: ThemeDefinition; values: Record<string, unknown>; pageLayout?: PageLayoutConfig; headCode: string; contentHtml: string;
}) {
  const t = useTranslations('admin.themes');
  const message = useApiErrorMessage();
  const [base, setBase] = useState<ThemePreview | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [settled, setSettled] = useState({ values, pageLayout, headCode, contentHtml });
  const theme = page.theme!;

  useEffect(() => {
    let cancelled = false;
    setError(null);
    themesApi.preview(theme.short, theme.version, theme.theme).then((result) => { if (!cancelled) setBase(result); }, (reason: unknown) => { if (!cancelled) setError(reason); });
    return () => { cancelled = true; };
  }, [theme.short, theme.version, theme.theme]);

  useEffect(() => {
    const timer = window.setTimeout(() => setSettled({ values, pageLayout, headCode, contentHtml }), 450);
    return () => window.clearTimeout(timer);
  }, [values, pageLayout, headCode, contentHtml]);

  const preview = useMemo<ThemePreview | null>(() => base && {
    ...base,
    values: {
      ...Object.fromEntries(definition.options.map((option) => [option.key, settled.values[option.key] ?? option.default ?? null])),
      ...(settled.pageLayout ? { pageLayout: settled.pageLayout } : {}),
    },
    headCode: settled.headCode,
    contentHtml: settled.contentHtml,
  }, [base, definition.options, settled]);

  if (error) return <p role="alert" className="m-4 text-small text-danger">{message(error)}</p>;
  if (!preview) return <div className="flex w-full items-center justify-center text-small text-default-500">{t('previewLoading')}</div>;
  return <ThemeSandbox preview={preview} className="h-full w-full" />;
}
