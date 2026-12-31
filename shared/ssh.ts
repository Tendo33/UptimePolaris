import { isMonitorHostname } from './monitor-hostname';

export interface SshOptions {
  host_key_fingerprint?: string;
}

/** OpenSSH fingerprints are unpadded Base64 encodings of exactly 32 bytes. */
export function isSshFingerprint(value: unknown): value is string {
  return typeof value === 'string' && value.length === 50 && /^SHA256:[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$/.test(value);
}

export function sshTarget(value: string): { host: string; port: number } | null {
  const match = /^(?:\[([0-9a-f:.]+)\]|([^:\[\]\s]+))(?::([0-9]{1,5}))?$/i.exec(value.trim());
  if (!match || (match[1] && !match[1].includes(':'))) return null;
  const host = match[1] || match[2];
  const port = Number(match[3] ?? 22);
  if (!isMonitorHostname(host) || port < 1 || port > 65535) return null;
  return { host, port };
}
