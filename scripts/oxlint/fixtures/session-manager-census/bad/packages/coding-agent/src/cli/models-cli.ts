import { SessionManager } from "../session/session-manager";

// One static call more than the census counts here.
export async function runModelsListing(): Promise<void> {
	const first = SessionManager.inMemory();
	const second = SessionManager.inMemory();
	void [first, second];
}
