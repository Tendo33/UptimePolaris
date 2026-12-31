export const DNS_ADVANCED_FIELDS = ['transport', 'exact', 'compareResolver', 'requireAD', 'expectedSet'] as const;

export function isHttpsDnsResolver(value: string): boolean {
  if (!/^https:\/\/[^/?#@\s]+(?:[/?]|$)/.test(value) || value.includes('#') || value.includes('\\')) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && Boolean(url.hostname) && !url.username && !url.password;
  } catch { return false; }
}
