/** GitHub 镜像/代理前缀校验与 URL 重写（仅限官方 GitHub 白名单域名）。 / GitHub mirror/proxy prefix validation and URL rewriting (restricted to official GitHub allowlisted hosts). */

export const GITHUB_MIRROR_MAX_LENGTH = 512;

export const GITHUB_MIRROR_HOSTS = new Set<string>([
  'github.com',
  'raw.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'objects.githubusercontent.com',
  'api.github.com',
]);

const UNSAFE_MIRROR_CHARS = /[^\x21-\x7e]|\\|%(?![0-9a-f]{2})/i;
const ENCODED_TRAVERSAL_OR_SEP = /%2e|%2f|%5c/i;
const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const NUMERIC_OR_HEX_TLD = /(^|\.)(?:\d+|0x[0-9a-f]+)$/;
const RESERVED_HOSTS = /(^|\.)(localhost|local|localdomain|internal|home|arpa|invalid|test|example)$/;

/** 规范化并校验 GitHub 镜像前缀；空字符串表示直连 GitHub，非法值返回 null。 / Normalize and validate a GitHub mirror prefix; empty string means direct GitHub, invalid values return null. */
export function normalizeGitHubMirror(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '') return '';
  if (trimmed.length > GITHUB_MIRROR_MAX_LENGTH) return null;
  if (UNSAFE_MIRROR_CHARS.test(trimmed) || ENCODED_TRAVERSAL_OR_SEP.test(trimmed)) return null;
  if (!/^https:\/\//i.test(trimmed)) return null;
  if (trimmed.includes('?') || trimmed.includes('#')) return null;

  const afterScheme = trimmed.slice(8);
  const slashIndex = afterScheme.indexOf('/');
  const authority = slashIndex === -1 ? afterScheme : afterScheme.slice(0, slashIndex);
  const rawPath = slashIndex === -1 ? '' : afterScheme.slice(slashIndex);

  if (!authority || !/^[a-z0-9.-]+$/i.test(authority)) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port || parsed.search || parsed.hash) {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  if (
    !host.includes('.') ||
    host.length > 253 ||
    host.startsWith('.') ||
    host.endsWith('.') ||
    host.includes('..') ||
    !host.split('.').every((label) => HOST_LABEL.test(label)) ||
    NUMERIC_OR_HEX_TLD.test(host) ||
    RESERVED_HOSTS.test(host)
  ) {
    return null;
  }

  if (rawPath) {
    const trimmedPath = rawPath.replace(/\/+$/, '');
    if (trimmedPath.includes('//')) return null;
    const segments = trimmedPath.split('/');
    for (const seg of segments) {
      if (seg === '.' || seg === '..') return null;
    }
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  const normalized = `https://${host}${cleanPath}`;
  return normalized.length <= GITHUB_MIRROR_MAX_LENGTH ? normalized : null;
}

/** 判断 URL 是否属于允许走 GitHub 镜像的官方 HTTPS 目标。 / Check whether a URL targets an allowlisted official GitHub HTTPS host. */
export function isGitHubMirrorTarget(input: string | URL): boolean {
  let url: URL;
  try {
    url = input instanceof URL ? input : new URL(input);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) return false;
  if (url.port && url.port !== '443') return false;
  return GITHUB_MIRROR_HOSTS.has(url.hostname.toLowerCase());
}

/** 对白名单 GitHub URL 应用镜像前缀；非白名单 URL 或未配置镜像时原样返回。 / Apply the mirror prefix to allowlisted GitHub URLs; return non-allowlisted URLs or direct mode unchanged. */
export function rewriteGitHubUrl(target: string, mirror?: string | null): string {
  const normalized = normalizeGitHubMirror(mirror ?? '');
  if (!normalized) return target;
  if (!isGitHubMirrorTarget(target)) return target;
  const canonical = new URL(target).href;
  return `${normalized}/${canonical}`;
}

export interface UnwrappedGitHubUrl {
  canonical: string;
  viaMirror: boolean;
}

/** 将请求 URL 或重定向目标还原为官方 GitHub canonical URL；非法或越权目标返回 null。 / Unwrap a request URL or redirect target back to an official GitHub canonical URL; return null if disallowed. */
export function unwrapGitHubMirrorUrl(rawUrl: string, mirror?: string | null): UnwrappedGitHubUrl | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.hash) return null;
  if (parsed.port && parsed.port !== '443') return null;

  const normalizedMirror = normalizeGitHubMirror(mirror ?? '');
  if (normalizedMirror) {
    const mirrorUrl = new URL(normalizedMirror);
    const mirrorPrefix = `${mirrorUrl.origin}${mirrorUrl.pathname.replace(/\/+$/, '')}/`;
    const href = parsed.href;
    if (parsed.origin === mirrorUrl.origin) {
      if (!href.startsWith(mirrorPrefix)) return null;
      const inner = href.slice(mirrorPrefix.length);
      if (!/^https:\/\//i.test(inner)) return null;
      if (!isGitHubMirrorTarget(inner)) return null;
      return { canonical: new URL(inner).href, viaMirror: true };
    }
  }

  if (isGitHubMirrorTarget(parsed)) {
    return { canonical: parsed.href, viaMirror: false };
  }
  return null;
}
