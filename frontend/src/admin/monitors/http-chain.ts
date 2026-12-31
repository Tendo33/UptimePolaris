import {
  HTTP_CHAIN_LIMITS,
  httpChainOptionsError,
  type HttpChainExtract,
  type HttpChainOptions,
  type HttpChainStep,
} from '../../../../shared/http-chain';
import { pickMonitorAlertOptions } from './alert-policy';
import { parseOptions } from './options';

export const HTTP_CHAIN_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'] as const;
export type HttpChainMethod = typeof HTTP_CHAIN_METHODS[number];
export const HTTP_CHAIN_MIN_STEPS = 2;
export const HTTP_CHAIN_MAX_STEPS = HTTP_CHAIN_LIMITS.steps;

const BODY_METHODS = new Set<HttpChainMethod>(['POST', 'PUT', 'PATCH', 'DELETE']);
const VALID_VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

let draftIdCounter = 0;
function nextDraftId(prefix: string): string {
  draftIdCounter += 1;
  return `${prefix}-${draftIdCounter}`;
}

export function methodSupportsBody(method: HttpChainMethod): boolean {
  return BODY_METHODS.has(method);
}

export interface HttpChainHeaderRow {
  id: string;
  name: string;
  value: string;
}

export interface HttpChainExtractRow {
  id: string;
  name: string;
  source: 'json' | 'header';
  path: string;
  secret: boolean;
}

export interface HttpChainStepDraft {
  id: string;
  name: string;
  method: HttpChainMethod;
  url: string;
  headers: HttpChainHeaderRow[];
  body: string;
  expected_status: string;
  keyword: string;
  extract: HttpChainExtractRow[];
}

export interface HttpChainDraft {
  steps: HttpChainStepDraft[];
  stepTimeoutMs: string;
  maxLatencyMs: string;
}

export interface AvailableChainVariable {
  name: string;
  secret: boolean;
  stepIndex: number;
}

export interface HttpChainStepSummary {
  index: number;
  name?: string;
  method: HttpChainMethod;
  url: string;
  extractCount: number;
}

export interface HttpChainSummary {
  steps: HttpChainStepSummary[];
  stepTimeoutMs?: number;
  maxLatencyMs?: number;
}

export function createEmptyHeaderRow(): HttpChainHeaderRow {
  return { id: nextDraftId('hdr'), name: '', value: '' };
}

export function createEmptyExtractRow(): HttpChainExtractRow {
  return { id: nextDraftId('ext'), name: '', source: 'json', path: '', secret: false };
}

export function createEmptyStepDraft(): HttpChainStepDraft {
  return {
    id: nextDraftId('step'),
    name: '',
    method: 'GET',
    url: '',
    headers: [],
    body: '',
    expected_status: '',
    keyword: '',
    extract: [],
  };
}

export function createDefaultHttpChainDraft(): HttpChainDraft {
  return {
    steps: [createEmptyStepDraft(), createEmptyStepDraft()],
    stepTimeoutMs: '',
    maxLatencyMs: '',
  };
}

function isHttpChainMethod(value: unknown): value is HttpChainMethod {
  return typeof value === 'string' && (HTTP_CHAIN_METHODS as readonly string[]).includes(value);
}

/** Parse options_json into an editable step-chain draft, padding to at least 2 steps. / 将 options_json 解析为可编辑的链路草稿，不足 2 步时自动补齐。 */
export function parseHttpChainDraft(optionsJson: string | null | undefined): HttpChainDraft {
  const raw = parseOptions<Partial<HttpChainOptions>>(optionsJson);
  const rawSteps = Array.isArray(raw.steps) ? raw.steps : [];
  const steps: HttpChainStepDraft[] = rawSteps
    .slice(0, HTTP_CHAIN_MAX_STEPS)
    .map((entry) => {
      const step = entry && typeof entry === 'object' ? (entry as Partial<HttpChainStep>) : {};
      const headers: HttpChainHeaderRow[] =
        step.headers && typeof step.headers === 'object' && !Array.isArray(step.headers)
          ? Object.entries(step.headers).map(([name, value]) => ({
              id: nextDraftId('hdr'),
              name,
              value: typeof value === 'string' ? value : String(value ?? ''),
            }))
          : [];
      const extract: HttpChainExtractRow[] = Array.isArray(step.extract)
        ? step.extract
            .filter((item): item is HttpChainExtract => Boolean(item && typeof item === 'object'))
            .map((item) => ({
              id: nextDraftId('ext'),
              name: typeof item.name === 'string' ? item.name : '',
              source: item.source === 'header' ? 'header' : 'json',
              path: typeof item.path === 'string' ? item.path : '',
              secret: Boolean(item.secret),
            }))
        : [];
      return {
        id: nextDraftId('step'),
        name: typeof step.name === 'string' ? step.name : '',
        method: isHttpChainMethod(step.method) ? step.method : 'GET',
        url: typeof step.url === 'string' ? step.url : '',
        headers,
        body: typeof step.body === 'string' ? step.body : '',
        expected_status:
          typeof step.expected_status === 'number'
            ? String(step.expected_status)
            : typeof step.expected_status === 'string'
              ? step.expected_status
              : '',
        keyword: typeof step.keyword === 'string' ? step.keyword : '',
        extract,
      };
    });

  while (steps.length < HTTP_CHAIN_MIN_STEPS) {
    steps.push(createEmptyStepDraft());
  }

  return {
    steps,
    stepTimeoutMs: typeof raw.stepTimeoutMs === 'number' && Number.isFinite(raw.stepTimeoutMs) ? String(raw.stepTimeoutMs) : '',
    maxLatencyMs: typeof raw.maxLatencyMs === 'number' && Number.isFinite(raw.maxLatencyMs) ? String(raw.maxLatencyMs) : '',
  };
}

/** Collect variables defined by earlier steps for read-only reference pills. / 收集前序步骤定义的变量，供只读标签展示。 */
export function availableVariablesBeforeStep(
  steps: readonly HttpChainStepDraft[],
  stepIndex: number,
): AvailableChainVariable[] {
  const seen = new Set<string>();
  const out: AvailableChainVariable[] = [];
  for (let i = 0; i < Math.min(stepIndex, steps.length); i += 1) {
    for (const rule of steps[i].extract) {
      const name = rule.name.trim();
      if (!name || !VALID_VAR_NAME.test(name) || seen.has(name)) continue;
      seen.add(name);
      out.push({ name, secret: rule.secret, stepIndex: i });
    }
  }
  return out;
}

export function addStepDraft(steps: readonly HttpChainStepDraft[]): HttpChainStepDraft[] {
  if (steps.length >= HTTP_CHAIN_MAX_STEPS) return [...steps];
  return [...steps, createEmptyStepDraft()];
}

export function removeStepDraft(steps: readonly HttpChainStepDraft[], index: number): HttpChainStepDraft[] {
  if (steps.length <= HTTP_CHAIN_MIN_STEPS || index < 0 || index >= steps.length) return [...steps];
  return steps.filter((_, i) => i !== index);
}

export function moveStepDraft(
  steps: readonly HttpChainStepDraft[],
  index: number,
  direction: -1 | 1,
): HttpChainStepDraft[] {
  const nextIndex = index + direction;
  if (index < 0 || index >= steps.length || nextIndex < 0 || nextIndex >= steps.length) return [...steps];
  const copy = [...steps];
  const [moved] = copy.splice(index, 1);
  copy.splice(nextIndex, 0, moved);
  return copy;
}

export interface SerializedHttpChain {
  options: Record<string, unknown>;
  firstUrl: string;
  error: string | null;
}

/** Serialize draft into clean options_json payload and validate against shared/http-chain.ts. / 将草稿序列化为干净的 options_json 并按 shared/http-chain.ts 校验。 */
export function serializeHttpChainOptions(
  draft: HttpChainDraft,
  existingOptionsJson: string | null | undefined,
  localSource?: 'server' | 'worker',
): SerializedHttpChain {
  const existing = parseOptions<Record<string, unknown>>(existingOptionsJson);
  const options: Record<string, unknown> = {
    ...pickMonitorAlertOptions(existing),
  };
  if (typeof existing.notificationEnabled === 'boolean') {
    options.notificationEnabled = existing.notificationEnabled;
  }
  if (Array.isArray(existing.notificationChannelIds)) {
    options.notificationChannelIds = existing.notificationChannelIds;
  }
  if (Array.isArray(existing.check_sources)) {
    options.check_sources = existing.check_sources;
    if (typeof existing.check_consensus === 'string') {
      options.check_consensus = existing.check_consensus;
    }
  } else if (existing.check_source && typeof existing.check_source === 'object' && !Array.isArray(existing.check_source)) {
    options.check_source = existing.check_source;
  } else if (localSource) {
    options.check_source = { type: localSource };
  }

  let duplicateHeaderError: string | null = null;
  const steps: HttpChainStep[] = draft.steps.map((step) => {
    const out: HttpChainStep = {
      method: step.method,
      url: step.url.trim(),
    };
    const trimmedName = step.name.trim();
    if (trimmedName) out.name = trimmedName;

    const nonEmptyHeaders = step.headers.filter((row) => row.name.trim() !== '' || row.value.trim() !== '');
    if (nonEmptyHeaders.length > 0) {
      const headers: Record<string, string> = {};
      const seenLower = new Set<string>();
      for (const row of nonEmptyHeaders) {
        const key = row.name.trim();
        const lower = key.toLowerCase();
        if (seenLower.has(lower)) {
          duplicateHeaderError = 'http_chain_headers_invalid';
        }
        seenLower.add(lower);
        headers[key] = row.value;
      }
      out.headers = headers;
    }

    if (methodSupportsBody(step.method) && step.body.length > 0) {
      out.body = step.body;
    }

    const expected = step.expected_status.trim();
    if (expected) {
      out.expected_status = expected;
    }

    if (step.keyword.length > 0) {
      out.keyword = step.keyword;
    }

    const nonEmptyExtracts = step.extract.filter((row) => row.name.trim() !== '' || row.path.trim() !== '');
    if (nonEmptyExtracts.length > 0) {
      out.extract = nonEmptyExtracts.map((row) => ({
        name: row.name.trim(),
        source: row.source,
        path: row.path.trim(),
        ...(row.secret ? { secret: true } : {}),
      }));
    }

    return out;
  });

  options.steps = steps;

  const stepTimeoutText = draft.stepTimeoutMs.trim();
  if (stepTimeoutText !== '') {
    options.stepTimeoutMs = Number(stepTimeoutText);
  }
  const maxLatencyText = draft.maxLatencyMs.trim();
  if (maxLatencyText !== '') {
    options.maxLatencyMs = Number(maxLatencyText);
  }

  const error = duplicateHeaderError ?? httpChainOptionsError(options, localSource ?? 'server');
  return {
    options,
    firstUrl: steps[0]?.url ?? '',
    error,
  };
}

/** Extract non-sensitive step summary for MonitorQuickView without leaking headers or body. / 为速览抽屉提取不含敏感请求头与请求体的步骤摘要。 */
export function parseHttpChainSummary(optionsJson: string | null | undefined): HttpChainSummary | null {
  const raw = parseOptions<Partial<HttpChainOptions>>(optionsJson);
  if (!Array.isArray(raw.steps) || raw.steps.length === 0) return null;
  const steps: HttpChainStepSummary[] = raw.steps
    .slice(0, HTTP_CHAIN_MAX_STEPS)
    .map((entry, index) => {
      const step = entry && typeof entry === 'object' ? (entry as Partial<HttpChainStep>) : {};
      return {
        index,
        name: typeof step.name === 'string' && step.name.trim() ? step.name.trim() : undefined,
        method: isHttpChainMethod(step.method) ? step.method : 'GET',
        url: typeof step.url === 'string' ? step.url : '',
        extractCount: Array.isArray(step.extract) ? step.extract.length : 0,
      };
    });
  return {
    steps,
    stepTimeoutMs: typeof raw.stepTimeoutMs === 'number' && Number.isFinite(raw.stepTimeoutMs) ? raw.stepTimeoutMs : undefined,
    maxLatencyMs: typeof raw.maxLatencyMs === 'number' && Number.isFinite(raw.maxLatencyMs) ? raw.maxLatencyMs : undefined,
  };
}
