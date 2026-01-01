import type { SessionJournalView } from "../../session/session-manager";

// Code that holds the view: no reference to the full type, and no producer.
export function leafOf(session: { sessionManager: SessionJournalView }): string | null {
	return session.sessionManager.getLeafId();
}

// A name that is no producer, and a property of another object named like the class.
export function describe(registry: { SessionManagers: number }): number {
	return registry.SessionManagers;
}
