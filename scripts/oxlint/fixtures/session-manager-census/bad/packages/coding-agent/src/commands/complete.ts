import type { SessionJournalView } from "../session/session-manager";

// The census counts a static call here, which is gone.
export function completeSessions(view: SessionJournalView): string[] {
	return [view.getSessionFile() ?? ""];
}
