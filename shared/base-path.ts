// The Agent parses /agent/ and /push/ as transport delimiters, not mount segments.
// Agent 会把 /agent/ 和 /push/ 识别为传输端点分隔符，不能用作挂载路径段。
export function normalizeBasePath(value = ''): string | null {
  const base = value.replace(/\/$/, '');
  if (!base) return '';
  return /^(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)+$/.test(base) && !/\/(?:agent|push)(?:\/|$)/.test(base) ? base : null;
}
