import { registrationSnapshot, type RegistrationSnapshot } from './registration';
import type { HttpChainStepResult } from './http-chain';

export interface ProbeResultDetails {
  steps?: HttpChainStepResult[];
  daysLeft?: number;
  registration?: RegistrationSnapshot;
  records?: string[];
}

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const finite = (value: unknown, min: number, max: number): value is number => typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
const text = (value: unknown, limit: number): value is string => typeof value === 'string' && new TextEncoder().encode(value).length <= limit;

export function parseProbeResultDetails(type: string, input: Record<string, unknown>, stepCount: number): ProbeResultDetails | null {
  const result: ProbeResultDetails = {};
  if (Object.hasOwn(input, 'steps')) {
    if (type !== 'http_chain' || !Array.isArray(input.steps) || input.steps.length > Math.min(5, stepCount)) return null;
    const steps: HttpChainStepResult[] = [];
    for (const [index, step] of input.steps.entries()) {
      if (!record(step) || Object.keys(step).length !== 6 || step.index !== index + 1 ||
          !text(step.name, 1024) || typeof step.ok !== 'boolean' || !Number.isInteger(step.statusCode) ||
          !finite(step.statusCode, 0, 999) || !finite(step.latencyMs, 0, 3_600_000) || !text(step.message, 512)) return null;
      steps.push({ index: index + 1, name: step.name, ok: step.ok, statusCode: step.statusCode, latencyMs: step.latencyMs, message: step.message });
    }
    result.steps = steps;
  }
  if (Object.hasOwn(input, 'days_left')) {
    if ((type !== 'tls' && type !== 'rdap') || !finite(input.days_left, -365000, 365000)) return null;
    result.daysLeft = input.days_left;
  }
  if (Object.hasOwn(input, 'registration')) {
    const value = input.registration;
    if (type !== 'rdap' || result.daysLeft === undefined || input.status_code !== 200 || !record(value) || Object.keys(value).length !== 2) return null;
    const registration = registrationSnapshot(value.registrar, value.statuses);
    if (!registration) return null;
    result.registration = registration;
  }
  if (Object.hasOwn(input, 'records')) {
    if (type !== 'dns' || !Array.isArray(input.records) || input.records.length > 64 || !input.records.every(value => text(value, 4096))) return null;
    result.records = input.records;
  }
  return result;
}
