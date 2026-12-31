export interface ExpiryOptions {
  sslWarnDays?: number;
  domainWarnDays?: number;
}

export function addonWarnDays(options: ExpiryOptions, kind: 'ssl' | 'domain', fallback: number): number {
  return (kind === 'ssl' ? options.sslWarnDays : options.domainWarnDays) ?? fallback;
}
