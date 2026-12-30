import { SessionManager } from "../session/session-manager";

// The census's one static call here.
export async function completeSessions(): Promise<string[]> {
	return (await SessionManager.list()).map(info => info.path);
}
