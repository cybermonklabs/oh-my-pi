// Planted (createAgentSessionScoped's shape): closures over the full manager the scope made or was handed.
import { SessionManager } from "./session/session-manager";

export async function createScopedPlant(options: { sessionManager?: SessionManager; cwd: string }) {
	const sessionManager = options.sessionManager ?? SessionManager.create(options.cwd);
	const jumpBack = (entryId: string) => sessionManager.branch(entryId);
	const copy = () => sessionManager.fork();
	const restart = () => sessionManager.newSession();
	return { jumpBack, copy, restart, leaf: () => sessionManager.getLeafId() };
}
