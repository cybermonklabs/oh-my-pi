// The session manager's own file: the census reads no reference here.
export class SessionManager {
	static inMemory(): SessionManager {
		return new SessionManager();
	}

	static async list(): Promise<Array<{ path: string }>> {
		return [];
	}

	getLeafId(): string | null {
		return null;
	}
}

export type SessionJournalView = Pick<SessionManager, "getLeafId">;
