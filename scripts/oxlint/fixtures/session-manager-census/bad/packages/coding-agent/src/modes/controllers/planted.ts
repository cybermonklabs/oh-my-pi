import { createSessionManager } from "../../main";
import { SessionManager } from "../../index";
import { SessionManager as Journal } from "../../session/session-manager";
import * as managers from "../../session/session-manager";
import { ClaudeSessionStore } from "../../session/claude-session-store";
import { placeSession } from "../../session/session-transfer";

export { SessionManager } from "../../session/session-manager";
export { placeSession as place } from "../../session/session-transfer";

// Holders of the full session manager, and callers of its producers, that the census does not list; and the forms
// that hand it on under another name.
export async function plantedHolders(path: string, register: (open: unknown) => void): Promise<unknown[]> {
	const held: SessionManager = SessionManager.open(path);
	const reopen = SessionManager.open;
	const { inMemory } = SessionManager;
	register(placeSession);
	const store = new ClaudeSessionStore();
	const loaded = await import("../../session/session-manager");
	return [held, reopen, inMemory, store, loaded, createSessionManager(), Journal, managers];
}

export type ManagerModule = typeof import("../../session/session-manager");

export type Held = import("../../session/session-manager").SessionManager;
