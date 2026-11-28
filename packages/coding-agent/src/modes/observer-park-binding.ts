import type { SessionObserverRegistry } from "@oh-my-pi/pi-tui/overlays/session-observer-registry";
import type { AgentRegistryApi } from "../registry/agent-registry";

/**
 * Drop an agent's observer row when the agent parks or leaves `agentRegistry`: its record keeps what the row showed
 * (`recordRunSummary`). `beforeRemove` runs first, while the row is still there, for work its run's end scheduled
 * on the row. Returns the unsubscribe function.
 */
export function bindObserverRowsToParks(
	agentRegistry: Pick<AgentRegistryApi, "onChange">,
	observers: Pick<SessionObserverRegistry, "getSession" | "removeSession">,
	beforeRemove: () => void,
): () => void {
	return agentRegistry.onChange(event => {
		const leaves = event.type === "removed" || (event.type === "status_changed" && event.ref.status === "parked");
		if (!leaves || observers.getSession(event.ref.id) === undefined) return;
		beforeRemove();
		observers.removeSession(event.ref.id);
	});
}
