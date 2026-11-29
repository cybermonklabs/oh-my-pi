import type { SessionObserverRegistry } from "@oh-my-pi/pi-tui/overlays/session-observer-registry";
import type { AgentRef, AgentRegistryApi } from "../registry/agent-registry";

/**
 * Drop an agent's observer row once the agent has ended; its record keeps what the row showed (`recordRunSummary`).
 * An agent has ended when it parks, or when it is set `aborted` with no session file (a worker's exit ends such an
 * agent `aborted` where a normal park sets `parked`; a killed agent with a session file can still resume, so it keeps
 * its row). Its row leaves then, and when it leaves `agentRegistry`.
 *
 * A frame can reach the observer after that (a late end frame, or the last frames of a `keepAlive: false` run, which
 * `agentRegistry` already let go). A frame other than `started` loses the row it made or changed when the agent has
 * ended, and the row it made when `agentRegistry` does not hold the agent: a collaboration guest's registry learns of
 * a host agent after that agent's frames, so a row that already exists stays. A `started` frame always keeps its row,
 * as a revive's turn starts with one.
 *
 * `hasSessionFile` says whether an agent has a session file (a guest's refs carry none of the host's). `beforeRemove`
 * runs first, while the row is still there, for work its run's end scheduled on the row. Returns the unsubscribe
 * function.
 */
export function bindObserverRowsToParks(
	agentRegistry: Pick<AgentRegistryApi, "onChange" | "get">,
	observers: Pick<SessionObserverRegistry, "getSession" | "removeSession" | "onFrame">,
	hasSessionFile: (ref: AgentRef) => boolean,
	beforeRemove: () => void,
): () => void {
	const ended = (ref: AgentRef): boolean =>
		ref.status === "parked" || (ref.status === "aborted" && !hasSessionFile(ref));
	const remove = (id: string): void => {
		if (observers.getSession(id) === undefined) return;
		beforeRemove();
		observers.removeSession(id);
	};
	const unsubscribeRegistry = agentRegistry.onChange(event => {
		if (event.type === "removed" || (event.type === "status_changed" && ended(event.ref))) remove(event.ref.id);
	});
	const unsubscribeFrames = observers.onFrame(frame => {
		if (frame.started) return;
		const ref = agentRegistry.get(frame.id);
		if (ref) {
			// The agent has ended: whatever the frame did to the row, it goes.
			if (ended(ref)) remove(frame.id);
		} else if (frame.made) {
			// The registry does not hold the agent: only a row this frame made goes.
			remove(frame.id);
		}
	});
	return () => {
		unsubscribeRegistry();
		unsubscribeFrames();
	};
}
