// The implementation of the moves: the census does not read this file.
export class SessionManager {
	#leaf: string | null = null;

	branch(entryId: string): void {
		this.#leaf = entryId;
	}

	resetLeaf(): void {
		this.#leaf = null;
	}

	branchWithSummary(entryId: string | null, _summary: string): string {
		this.#leaf = entryId;
		return "summary";
	}

	appendEntryCopies(_entries: readonly unknown[]): void {}

	appendMessageToBranch(
		_message: unknown,
		_parentId: string | null,
		_options?: { preserveActiveLeaf?: boolean },
	): string {
		return "entry";
	}

	async discardEntryDurably(
		entryId: string,
		_kept: readonly unknown[],
		_options?: { recordErrorMessage?: boolean },
	): Promise<void> {
		this.branchWithSummary(entryId, "");
	}

	restoreState(_snapshot: unknown): void {}

	createBranchedSession(_leafId: string): string | undefined {
		return undefined;
	}

	async fork(): Promise<void> {}

	async rollbackMove(snapshot: unknown): Promise<void> {
		this.restoreState(snapshot);
	}

	static rollback(manager: SessionManager, leaf: string): void {
		manager.branch(leaf);
	}

	getLeafId(): string | null {
		return this.#leaf;
	}
}

/** The session manager without the members that move the leaf: what code outside this file holds. */
export type SessionJournalView = Omit<
	SessionManager,
	| "branch"
	| "resetLeaf"
	| "branchWithSummary"
	| "discardEntryDurably"
	| "restoreState"
	| "rollbackMove"
	| "appendEntryCopies"
	| "appendMessageToBranch"
	| "createBranchedSession"
	| "fork"
>;
