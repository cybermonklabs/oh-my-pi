import { SessionManager } from "../session/session-manager";

// The census's one static call here: a manager of its own, in memory, for a listing.
export async function runModelsListing(): Promise<void> {
	const manager = SessionManager.inMemory();
	void manager;
}
