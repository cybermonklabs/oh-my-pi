import type { SessionManager } from "./session-manager";

// The listed releases: a manager the unpack opened, and the fork a failed resume made.
export async function placeSession(open: () => Promise<SessionManager>): Promise<void> {
	let manager: SessionManager | undefined;
	try {
		manager = await open();
	} catch {
		manager?.releaseRetainedEntries();
	}
}

export async function forkIfMovedAway(fork: SessionManager): Promise<SessionManager> {
	fork.releaseRetainedEntries();
	return fork;
}
