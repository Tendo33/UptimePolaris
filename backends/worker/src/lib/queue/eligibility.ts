import { WORKER_NATIVE_TYPES } from '../../../../../shared/backend-capabilities';
import { parseOptions, type Monitor, type ProbeSource } from '../../types';

export function queueEligible(monitor: Monitor): boolean {
  if (!monitor.active || !WORKER_NATIVE_TYPES.includes(monitor.type)) return false;
  const options = parseOptions<{ check_source?: ProbeSource; check_sources?: ProbeSource[] }>(monitor.options_json);
  return !options.check_sources && options.check_source?.type !== 'agent';
}
