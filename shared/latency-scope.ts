export interface LatencyScope {
  agent_ids: string[];
  group_ids: string[];
  excluded_agent_ids: string[];
}

export function latencyIncludes(scope: LatencyScope, id: string, groupId: string | null): boolean {
  return (!scope.agent_ids.length && !scope.group_ids.length) || scope.agent_ids.includes(id)
    || (groupId !== null && scope.group_ids.includes(groupId));
}

export function latencyAssigned(scope: LatencyScope, id: string, groupId: string | null): boolean {
  return !scope.excluded_agent_ids.includes(id) && latencyIncludes(scope, id, groupId);
}
