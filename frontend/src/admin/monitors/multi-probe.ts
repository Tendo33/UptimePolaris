import {
  CHECK_CONSENSUS,
  MAX_CHECK_SOURCES,
  checkNodeId,
  multiProbeOptionsError,
  type CheckConsensus,
  type CheckNode,
} from '../../../../shared/monitor-consensus';
import { isActiveProbeType, requiresAgentProbe } from '../../../../shared/probe-capabilities';
import { parseOptions } from './options';
import type { MonitorType } from './types';

export { CHECK_CONSENSUS, MAX_CHECK_SOURCES, checkNodeId, multiProbeOptionsError };
export type { CheckConsensus, CheckNode };

export const supportsAgentProbe = isActiveProbeType;

export type ProbeMode = 'single' | 'multi';

export interface ParsedMultiProbe {
  mode: ProbeMode;
  sources: CheckNode[];
  consensus: CheckConsensus;
}

export function isMultiProbeOptions(options: Record<string, unknown>): boolean {
  return Array.isArray(options.check_sources);
}

export function parseMultiProbeOptions(optionsJson: string | null | undefined): ParsedMultiProbe {
  const options = parseOptions<Record<string, unknown>>(optionsJson);
  const rawSources = Array.isArray(options.check_sources) ? options.check_sources : [];
  const sources: CheckNode[] = [];
  const seen = new Set<string>();
  for (const item of rawSources) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const node = item as Record<string, unknown>;
    let parsed: CheckNode | null = null;
    if (node.type === 'server' || node.type === 'worker') {
      parsed = { type: node.type };
    } else if (node.type === 'agent' && typeof node.agent_id === 'string' && node.agent_id.trim()) {
      parsed = { type: 'agent', agent_id: node.agent_id.trim() };
    }
    if (!parsed) continue;
    const id = checkNodeId(parsed);
    if (seen.has(id)) continue;
    seen.add(id);
    sources.push(parsed);
  }
  const consensus: CheckConsensus = (CHECK_CONSENSUS as readonly unknown[]).includes(options.check_consensus)
    ? (options.check_consensus as CheckConsensus)
    : 'majority';
  return {
    mode: isMultiProbeOptions(options) ? 'multi' : 'single',
    sources,
    consensus,
  };
}

export function toggleMultiProbeNode(sources: CheckNode[], node: CheckNode): CheckNode[] {
  const targetId = checkNodeId(node);
  const exists = sources.some((item) => checkNodeId(item) === targetId);
  if (exists) {
    return sources.filter((item) => checkNodeId(item) !== targetId);
  }
  if (sources.length >= MAX_CHECK_SOURCES) return sources;
  return [...sources, node];
}

export function switchToSingleProbe(
  optionsJson: string | null | undefined,
  fallbackSource?: CheckNode,
): string {
  const current = { ...parseOptions<Record<string, unknown>>(optionsJson) };
  delete current.check_sources;
  delete current.check_consensus;
  if (fallbackSource) {
    current.check_source = fallbackSource;
  } else {
    delete current.check_source;
  }
  return JSON.stringify(current);
}

export function switchToMultiProbe(
  optionsJson: string | null | undefined,
  initialSources: CheckNode[],
  consensus: CheckConsensus = 'majority',
): string {
  const current = { ...parseOptions<Record<string, unknown>>(optionsJson) };
  delete current.check_source;
  const deduped: CheckNode[] = [];
  const seen = new Set<string>();
  for (const node of initialSources) {
    const id = checkNodeId(node);
    if (seen.has(id)) continue;
    seen.add(id);
    deduped.push(node);
    if (deduped.length >= MAX_CHECK_SOURCES) break;
  }
  current.check_sources = deduped;
  current.check_consensus = (CHECK_CONSENSUS as readonly unknown[]).includes(consensus) ? consensus : 'majority';
  return JSON.stringify(current);
}

export function updateMultiProbeOptions(
  optionsJson: string | null | undefined,
  patch: { check_sources?: CheckNode[]; check_consensus?: CheckConsensus },
): string {
  const current = { ...parseOptions<Record<string, unknown>>(optionsJson) };
  delete current.check_source;
  if (patch.check_sources !== undefined) current.check_sources = patch.check_sources;
  if (patch.check_consensus !== undefined) current.check_consensus = patch.check_consensus;
  return JSON.stringify(current);
}

export function stripMultiProbeOptions(optionsJson: string | null | undefined): string {
  const current = { ...parseOptions<Record<string, unknown>>(optionsJson) };
  delete current.check_sources;
  delete current.check_consensus;
  return JSON.stringify(current);
}

export function normalizeMultiProbeForType(
  optionsJson: string | null | undefined,
  type: MonitorType,
  local: 'worker' | 'server' = 'server',
): string {
  const current = { ...parseOptions<Record<string, unknown>>(optionsJson) };
  if (!supportsAgentProbe(type)) {
    delete current.check_sources;
    delete current.check_consensus;
    return JSON.stringify(current);
  }
  if (!Array.isArray(current.check_sources)) return JSON.stringify(current);
  if (requiresAgentProbe(type, local)) {
    current.check_sources = (current.check_sources as CheckNode[]).filter((node) => node?.type === 'agent');
  }
  return JSON.stringify(current);
}

export function validateMultiProbeSelection(
  type: MonitorType,
  optionsJson: string | null | undefined,
  localSource: 'server' | 'worker',
): string | null {
  const options = parseOptions<Record<string, unknown>>(optionsJson);
  return multiProbeOptionsError(type, options, localSource);
}
