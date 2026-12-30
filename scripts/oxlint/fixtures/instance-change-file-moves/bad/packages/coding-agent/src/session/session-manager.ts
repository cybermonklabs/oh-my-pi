// The census's lists gone stale: #leaveJournal is gone, so its listing is reported at the class.
export class SessionManager {
	#sessionFile: string | undefined;
	#journalHolder = new JournalHolder();

	#resetToNewSession(): void {
		this.#sessionFile = "new";
	}

	#loadSessionFile(file: string): void {
		this.#sessionFile = file;
	}

	#endDroppedSessionFile(): void {
		this.#sessionFile = undefined;
	}

	createBranchedSession(_leafId: string): string | undefined {
		this.#sessionFile = "branch";
		return this.#sessionFile;
	}

	async fork(): Promise<void> {
		this.#sessionFile = "fork";
	}

	// Listed, and no longer sets the session file.
	#nameMovedJournal(_dir: string): void {}

	restoreState(snapshot: { sessionFile: string | undefined }): void {
		this.#sessionFile = snapshot.sessionFile;
	}

	// Assigns the session file, and is not listed.
	#adoptFile(file: string): void {
		this.#sessionFile = file;
	}

	#setSessionFile(file: string): void {
		this.#loadSessionFile(file);
	}

	#reloadIfWrittenElsewhere(): void {
		if (this.#sessionFile) this.#nameMovedJournal(this.#sessionFile);
	}

	async claimOpenedSession(): Promise<void> {
		this.#reloadIfWrittenElsewhere();
	}

	async dropSession(_file: string): Promise<void> {
		this.#endDroppedSessionFile();
	}

	async newSession(): Promise<void> {
		this.#resetToNewSession();
	}

	// Listed as an entry, and no longer reaches a move to another conversation's file.
	async persistCopy(): Promise<void> {
		this.#nameMovedJournal("copy");
	}

	async setSessionFile(file: string): Promise<void> {
		this.#setSessionFile(file);
	}

	// Reaches a move to another conversation's file, and is not listed as an entry.
	async adoptSession(file: string): Promise<void> {
		this.#loadSessionFile(file);
		this.#adoptFile(file);
	}

	async moveTo(dir: string): Promise<void> {
		this.#nameMovedJournal(dir);
		this.#takeHeldFile(dir);
	}

	// Sets the session file through the journal holder, and is not listed.
	#takeHeldFile(file: string): void {
		this.#journalHolder.firstOpen(file, "id");
	}

	static #open(file: string): SessionManager {
		const manager = new SessionManager();
		manager.#setSessionFile(file);
		return manager;
	}

	static #openFresh(file: string): SessionManager | undefined {
		if (!file) return undefined;
		const manager = new SessionManager();
		manager.#resetToNewSession();
		return manager;
	}

	static open(file: string): SessionManager {
		return SessionManager.#openFresh(file) ?? SessionManager.#open(file);
	}

	static openRelocated(file: string): SessionManager {
		return SessionManager.open(file);
	}

	static renameSessionTitle(file: string): void {
		SessionManager.open(file);
	}

	static appendCustomEntriesToFile(file: string): SessionManager {
		return SessionManager.#appendToFile(file);
	}

	// A static member reaching a file change, and not listed.
	static openForeign(file: string): SessionManager {
		return SessionManager.#open(file);
	}

	static create(): SessionManager {
		const manager = new SessionManager();
		manager.#resetToNewSession();
		return manager;
	}

	static createWithSessionId(): SessionManager {
		return this.create();
	}

	static continueRecent(): SessionManager {
		const manager = new SessionManager();
		manager.#resetToNewSession();
		return manager;
	}

	static forkFrom(): SessionManager {
		const manager = new SessionManager();
		manager.#resetToNewSession();
		return manager;
	}

	// Listed as a static member, and no longer reaches a file change.
	static inMemory(): SessionManager {
		return new SessionManager();
	}

	static #appendToFile(file: string): SessionManager {
		return SessionManager.#open(file);
	}
}

/** The session manager without its file changes and leaf moves: what code outside this file holds. */
export type SessionJournalView = Omit<
	SessionManager,
	| "claimOpenedSession"
	| "createBranchedSession"
	| "dropSession"
	| "fork"
	| "newSession"
	| "persistCopy"
	| "setSessionFile"
>;
