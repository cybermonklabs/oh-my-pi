import { type AgentHubRegistry, type AgentRecordLike, MAIN_AGENT_ID } from "./agent-hub-types";

export interface RunningSubagentRegistrySource<T extends AgentHubRegistry = AgentHubRegistry> {
	agentRegistry: T;
}

export function getRunningSubagentBadgeRegistry<T extends AgentHubRegistry>(
	collabGuest: RunningSubagentRegistrySource<T> | undefined,
	localRegistry: T,
): T {
	return collabGuest?.agentRegistry ?? localRegistry;
}

/**
 * Agents of this session, every registry ref but the main one, less the ones
 * `belongs` rejects. A filter is needed because the registry is
 * process-global: after a `/new` or a switch it still holds the agents of the
 * root left behind. The caller gives the rule its reader needs
 * (`agent-hub-runtime`): the hub's own roster rule for what can be inspected,
 * the narrower live-ownership rule for what runs here.
 */
export function getSubagentRosterRefs(
	registry: AgentHubRegistry,
	belongs?: (ref: AgentRecordLike) => boolean,
): AgentRecordLike[] {
	return registry.list().filter(ref => ref.id !== MAIN_AGENT_ID && (belongs?.(ref) ?? true));
}

/**
 * Subagents running in this session. `runsHere` is the live-ownership rule, not
 * the hub's roster rule: a worker whose history a fork copied here is
 * inspectable here, while the session holding the journal it writes owns its
 * run, so a source that starts it again is not this session's running work.
 */
export function getRunningSubagentBadgeAgentIds(
	registry: AgentHubRegistry,
	runsHere?: (ref: AgentRecordLike) => boolean,
): string[] {
	return getSubagentRosterRefs(registry, runsHere)
		.filter(ref => ref.kind === "sub" && ref.status === "running")
		.map(ref => ref.id);
}

/**
 * Agents of this session the Agent Hub roster can show, whatever their status:
 * finished, parked and killed subagents stay inspectable after the last one
 * stops running. `inSession` is the hub's own roster rule, so this count can
 * never name an agent the click into the hub cannot show.
 */
export function getInspectableSubagentCount(
	registry: AgentHubRegistry,
	inSession?: (ref: AgentRecordLike) => boolean,
): number {
	return getSubagentRosterRefs(registry, inSession).length;
}
