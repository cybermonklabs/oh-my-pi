import type { SessionManager } from "./session-manager";

// One release more than ENDS counts here, and a listed release that is gone (placeSession).
export async function forkIfMovedAway(fork: SessionManager, other: SessionManager): Promise<SessionManager> {
	fork.releaseRetainedEntries();
	other.releaseRetainedEntries();
	return fork;
}
