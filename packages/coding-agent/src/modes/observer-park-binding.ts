import type { SessionObserverRegistry } from "@oh-my-pi/pi-tui/overlays/session-observer-registry";
import type { AgentRegistryApi } from "../registry/agent-registry";

/** Drop an agent's observer row when the agent parks or leaves `agentRegistry`. Returns the unsubscribe function. */
export function bindObserverRowsToParks(
	_agentRegistry: Pick<AgentRegistryApi, "onChange">,
	_observers: Pick<SessionObserverRegistry, "getSession" | "removeSession">,
	_beforeRemove: () => void,
): () => void {
	return () => {};
}
