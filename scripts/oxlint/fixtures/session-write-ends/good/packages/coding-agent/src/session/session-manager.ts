// The session manager's own file: its members end its writes.
export class SessionManager {
	seal(): void {}

	releaseRetainedEntries(): void {
		this.seal();
	}
}

export type SessionJournalView = Omit<SessionManager, "seal" | "releaseRetainedEntries">;
