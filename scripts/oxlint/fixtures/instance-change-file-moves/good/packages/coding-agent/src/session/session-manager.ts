// The census's session manager: each listed member assigns the session file, each listed entry reaches a move to
// another conversation's file, and each listed static member reaches one through a manager of its own.
export class SessionManager {
	#sessionFile: string | undefined;

	getSessionFile(): string | undefined {
		return this.#sessionFile;
	}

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

	#nameMovedJournal(dir: string): void {
		this.#sessionFile = `${dir}/moved`;
	}

	#moveOffSessionFile(): void {
		this.#sessionFile = "own";
	}

	#runParentMoveFollow(dir: string): void {
		this.#sessionFile = `${dir}/followed`;
	}

	restoreState(snapshot: { sessionFile: string | undefined }): void {
		this.#sessionFile = snapshot.sessionFile;
	}

	#setSessionFile(file: string): void {
		this.#loadSessionFile(file);
	}

	#reloadIfWrittenElsewhere(): void {
		if (this.#sessionFile) this.#setSessionFile(this.#sessionFile);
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

	async persistCopy(): Promise<void> {
		this.#resetToNewSession();
	}

	async setSessionFile(file: string): Promise<void> {
		this.#setSessionFile(file);
	}

	// Keeps the conversation: a move.
	async moveTo(dir: string): Promise<void> {
		this.#nameMovedJournal(dir);
		this.#moveOffSessionFile();
		this.#runParentMoveFollow(dir);
	}

	// Another manager's file and calls: the clone's.
	cloneCurrentSession(): SessionManager {
		const clone = new SessionManager();
		clone.#sessionFile = undefined;
		clone.restoreState({ sessionFile: this.#sessionFile });
		void clone.fork();
		return clone;
	}

	// A static member makes a manager of its own: an instance member's walk does not follow it.
	appendCustomEntriesToSession(file: string): SessionManager {
		return SessionManager.appendCustomEntriesToFile(file);
	}

	static #open(file: string): SessionManager {
		const manager = new SessionManager();
		manager.#setSessionFile(file);
		return manager;
	}

	static open(file: string): SessionManager {
		return SessionManager.#open(file);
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

	static inMemory(): SessionManager {
		const manager = new SessionManager();
		manager.#resetToNewSession();
		return manager;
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
