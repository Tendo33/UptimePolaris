import { appPath } from './base-path';
/** 图标 URL 的版本号与后端和静态入口保持一致。 / Keep icon URL versions aligned with the backend and static entry. */

/** 与 backends/worker/src/lib/brand.ts 的 BRAND_ICON_VERSION 一致。 / Match BRAND_ICON_VERSION in backends/worker/src/lib/brand.ts. */
export const ICON_VERSION = 3;

/** 与 backends/worker/src/lib/brand.ts 的 BRAND_ICON_PATH 一致。 / Match BRAND_ICON_PATH in backends/worker/src/lib/brand.ts. */
export const ICON_PATH = '/api/public/icon';

/**
 * Build an icon URL for display.
 *
 * `tight` crops the mark to its ink, for use inline next to text where the
 * padded canvas would make it look undersized. Omit it for favicons.
 *
 * 构造展示图标 URL；`tight` 裁去留白，适合文字旁的图标，favicon 不使用此参数。
 */
export const buildIconProxyUrl = (pageId?: string, opts: { tight?: boolean } = {}): string => {
  const params = new URLSearchParams();
  // Version first, so URLs read consistently and two call sites are easy to diff. / 版本参数放在最前，保持 URL 一致并便于比较调用结果。
  params.set('v', String(ICON_VERSION));
  if (pageId) params.set('pageId', pageId);
  if (opts.tight) params.set('tight', '1');
  return appPath(`${ICON_PATH}?${params.toString()}`);
};

/** 优先使用非空的配置图标；内置图标路径重建版本参数，无配置时使用默认标记。 / Prefer a nonempty configured icon; rebuild version parameters for the built-in path and otherwise fall back to the default mark. */
export const resolveSiteIconUrl = (
  siteMeta: { icon?: string | null; iconCandidates?: Array<string | null | undefined> | null } | undefined,
  pageId?: string,
  opts: { tight?: boolean } = {},
): string => {
  const fallback = buildIconProxyUrl(pageId, opts);
  const mounted = appPath(ICON_PATH);
  const candidates = [siteMeta?.icon, ...(siteMeta?.iconCandidates ?? [])];
  for (const candidate of candidates) {
    const raw = typeof candidate === 'string' ? candidate.trim() : '';
    if (!raw) continue;
    if (raw === ICON_PATH || raw.startsWith(ICON_PATH + '?') || raw === mounted || raw.startsWith(mounted + '?')) {
      return fallback;
    }
    return raw;
  }
  return fallback;
};
