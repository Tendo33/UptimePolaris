import { appPath } from '../../lib/base-path';
import { APP_VERSION as packageJsonVersion } from '@/lib/version';
import { PROJECT_NAME, PROJECT_REPOSITORY_URL } from '@/lib/project';
import type { SiteConfig } from '@/types/config';
import { Rss } from 'lucide-react';
import { useTranslations } from 'use-intl';

interface FooterProps {
  config?: Pick<SiteConfig, 'footerText'>;
}

/** The site's own footer text, feed links, and the credit line for the software behind the page. / 站点页脚文字、订阅链接及页面所用软件的署名。 */
export function Footer({ config }: FooterProps) {
  const t = useTranslations();
  const footerText = config?.footerText ?? '';

  const credit = 'text-[var(--polaris-ink-3)] underline-offset-2 transition-colors hover:text-[var(--polaris-ink)] hover:underline';

  return (
    <footer className="relative z-10 mt-16 border-t border-[var(--polaris-line)]">
      <div className="mx-auto flex w-full max-w-[var(--polaris-page-width,1120px)] flex-col gap-2 px-4 py-6 sm:flex-row sm:items-center sm:px-6">
        {footerText ? <div className="text-[13px] text-[var(--polaris-ink-3)]">{footerText}</div> : null}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-[var(--polaris-ink-4)] sm:ml-auto">
          <div className="inline-flex items-center gap-2.5">
            <a
              href={appPath('/api/public/feed.rss')}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-[var(--polaris-ink-3)] transition-colors hover:text-[var(--polaris-ink)]"
            >
              <Rss size={12} aria-hidden="true" />
              {t('statusPage.rssFeed')}
            </a>
            <span aria-hidden="true" className="text-[var(--polaris-line-strong)]">·</span>
            <a
              href={appPath('/api/public/feed.atom')}
              target="_blank"
              rel="noopener noreferrer"
              className="text-[var(--polaris-ink-3)] transition-colors hover:text-[var(--polaris-ink)]"
            >
              {t('statusPage.atomFeed')}
            </a>
          </div>
          <span aria-hidden="true" className="hidden text-[var(--polaris-line-strong)] sm:inline">|</span>
          <div className="flex items-center gap-1">
            {t.rich('statusPage.poweredBy', {
              project: (chunks) => <a href={PROJECT_REPOSITORY_URL} target="_blank" rel="noreferrer" className={credit}>{chunks}</a>,
              projectName: `${PROJECT_NAME} v${packageJsonVersion}`,
            })}
          </div>
        </div>
      </div>
    </footer>
  );
}
