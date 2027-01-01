import { basePath } from '../../lib/base-path';
import { useApiErrorMessage } from '@/api/useApiErrorMessage';
import { Segmented } from '@/components/ui/Segmented';
import { toast } from '@/components/ui/toast';
import {
  BADGE_LABEL_MAX,
  buildBadgeSnippets,
  buildFeedUrls,
  validateBadgeLabel,
  type BadgeMetric,
  type BadgeStyle,
} from '@/lib/status-operations';
import { Button, Input } from '@heroui/react';
import { Check, Code2, Copy, ExternalLink, FileCode2, Link2, Rss, Shield } from 'lucide-react';
import { useId, useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';

export function StatusBadgeEmbed({
  monitorNumId,
  defaultAlt,
  linkPath = '/',
  showFeeds = false,
  compact = false,
}: {
  monitorNumId?: number;
  defaultAlt?: string;
  linkPath?: string;
  showFeeds?: boolean;
  compact?: boolean;
}) {
  const t = useTranslations('admin');
  const apiErrorMessage = useApiErrorMessage();
  const labelInputId = useId();

  const [metric, setMetric] = useState<BadgeMetric>('status');
  const [style, setStyle] = useState<BadgeStyle>('flat');
  const [label, setLabel] = useState('');
  const [copied, setCopied] = useState<string | null>(null);

  const origin = typeof window !== 'undefined' ? window.location.origin + basePath : '';
  const labelInvalid = validateBadgeLabel(label) === 'invalid';

  const snippets = useMemo(
    () =>
      buildBadgeSnippets(
        origin,
        {
          monitorNumId,
          metric,
          style,
          label: labelInvalid ? '' : label,
        },
        label.trim() || defaultAlt || t('badges.defaultAlt'),
        linkPath,
      ),
    [origin, monitorNumId, metric, style, label, labelInvalid, defaultAlt, linkPath, t],
  );

  const feeds = useMemo(() => buildFeedUrls(origin), [origin]);

  async function copy(text: string, key: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(key);
      toast.success(t('badges.copied'));
      setTimeout(() => setCopied((curr) => (curr === key ? null : curr)), 1600);
    } catch {
      toast.error(apiErrorMessage(new Error('clipboard_copy_failed')));
    }
  }

  return (
    <section className="polaris-card p-4">
      <div className="mb-3 flex items-start gap-2.5">
        <Shield size={15} className="mt-0.5 shrink-0 text-[var(--polaris-ink-4)]" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <h3 className="text-[13.5px] font-semibold text-[var(--polaris-ink)]">
            {t(showFeeds ? 'badges.titleWithFeeds' : 'badges.monitorTitle')}
          </h3>
          <p className="mt-0.5 text-[12px] leading-relaxed text-[var(--polaris-ink-3)]">
            {t(showFeeds ? 'badges.descWithFeeds' : 'badges.monitorDesc')}
          </p>
        </div>
      </div>

      <div className="polaris-well flex min-h-14 items-center justify-center rounded-xl px-4 py-3">
        <img
          src={snippets.svgUrl}
          alt={label.trim() || defaultAlt || t('badges.defaultAlt')}
          className="h-5 max-w-full"
        />
      </div>

      <div className={compact ? 'mt-3 flex flex-col gap-3' : 'mt-3.5 grid grid-cols-1 gap-3 sm:grid-cols-2'}>
        <div className="flex flex-col gap-1">
          <span className="text-[11.5px] font-medium text-[var(--polaris-ink-3)]">
            {t('badges.metricLabel')}
          </span>
          <Segmented<BadgeMetric>
            className="self-start"
            value={metric}
            onChange={setMetric}
            label={t('badges.metricLabel')}
            options={[
              { value: 'status', label: t('badges.metricStatus') },
              { value: 'uptime', label: t('badges.metricUptime') },
            ]}
          />
        </div>

        <div className="flex flex-col gap-1">
          <span className="text-[11.5px] font-medium text-[var(--polaris-ink-3)]">
            {t('badges.styleLabel')}
          </span>
          <Segmented<BadgeStyle>
            className="self-start"
            value={style}
            onChange={setStyle}
            label={t('badges.styleLabel')}
            options={[
              { value: 'flat', label: t('badges.styleFlat') },
              { value: 'flat-square', label: t('badges.styleFlatSquare') },
            ]}
          />
        </div>
      </div>

      <div className="mt-3 flex flex-col gap-1">
        <label htmlFor={labelInputId} className="text-[11.5px] font-medium text-[var(--polaris-ink-3)]">
          {t('badges.customLabel')}
        </label>
        <Input
          id={labelInputId}
          size="sm"
          variant="bordered"
          maxLength={BADGE_LABEL_MAX}
          placeholder={t('badges.customLabelPlaceholder')}
          value={label}
          onValueChange={setLabel}
          isInvalid={labelInvalid}
          errorMessage={labelInvalid ? t('error.invalid_badge_label') : undefined}
          classNames={{ inputWrapper: 'h-8 min-h-8', input: 'text-[12.5px]' }}
        />
      </div>

      <div className="mt-3.5 flex flex-wrap items-center gap-1.5">
        <Button
          size="sm"
          variant="bordered"
          className="h-8"
          isDisabled={labelInvalid}
          startContent={copied === 'md' ? <Check size={13} className="text-success" /> : <FileCode2 size={13} />}
          onPress={() => void copy(snippets.markdown, 'md')}
        >
          {t('badges.copyMarkdown')}
        </Button>
        <Button
          size="sm"
          variant="bordered"
          className="h-8"
          isDisabled={labelInvalid}
          startContent={copied === 'html' ? <Check size={13} className="text-success" /> : <Code2 size={13} />}
          onPress={() => void copy(snippets.html, 'html')}
        >
          {t('badges.copyHtml')}
        </Button>
        <Button
          size="sm"
          variant="bordered"
          className="h-8"
          isDisabled={labelInvalid}
          startContent={copied === 'url' ? <Check size={13} className="text-success" /> : <Link2 size={13} />}
          onPress={() => void copy(snippets.svgUrl, 'url')}
        >
          {t('badges.copySvgUrl')}
        </Button>
      </div>

      {showFeeds ? (
        <div className="mt-4 border-t border-[var(--polaris-line-soft)] pt-3.5">
          <div className="mb-2 flex items-center gap-1.5 text-[12px] font-medium text-[var(--polaris-ink-2)]">
            <Rss size={13} className="text-[var(--polaris-ink-4)]" aria-hidden="true" />
            <span>{t('badges.feedsTitle')}</span>
          </div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {([
              { key: 'rss', label: t('badges.rssFeed'), url: feeds.rss },
              { key: 'atom', label: t('badges.atomFeed'), url: feeds.atom },
            ] as const).map((feed) => (
              <div key={feed.key} className="polaris-well flex items-center gap-2 px-3 py-2">
                <div className="min-w-0 flex-1">
                  <p className="text-[11.5px] font-medium text-[var(--polaris-ink)]">{feed.label}</p>
                  <p className="truncate font-mono text-[11px] text-[var(--polaris-ink-4)]" title={feed.url}>
                    {feed.url}
                  </p>
                </div>
                <Button
                  size="sm"
                  variant="light"
                  isIconOnly
                  className="h-7 w-7 min-w-7 shrink-0"
                  aria-label={t('action.copy')}
                  onPress={() => void copy(feed.url, feed.key)}
                >
                  {copied === feed.key ? <Check size={13} className="text-success" /> : <Copy size={13} />}
                </Button>
                <Button
                  as="a"
                  href={feed.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  size="sm"
                  variant="light"
                  isIconOnly
                  className="h-7 w-7 min-w-7 shrink-0 text-[var(--polaris-ink-3)]"
                  aria-label={feed.label}
                >
                  <ExternalLink size={13} />
                </Button>
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </section>
  );
}
