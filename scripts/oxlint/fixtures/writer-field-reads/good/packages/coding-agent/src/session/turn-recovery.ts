import type { SessionJournalView, SessionManager } from "./session-manager";

interface RecoveryHost {
	sessionManager: SessionJournalView;
	appendSessionMessage(message: object): void;
	withBashBranchTransition(operation: () => void): void;
}

interface JournalGuard {
	owns(): boolean;
}

declare function storedLastMessage(sessionManager: SessionJournalView): { entryId: string } | undefined;
declare function journalJudgmentUsage(sessionManager: SessionManager): (usage: object) => void;

// Each read of `#leafWriter` is in a listed member, as the object of a call, directly or in a callback a listed call
// runs at once, or as a listed handoff.
export class RecoveryJournal {
	readonly #host: RecoveryHost;
	readonly #leafWriter: SessionManager;

	constructor(host: RecoveryHost, leafWriter: SessionManager) {
		this.#host = host;
		this.#leafWriter = leafWriter;
	}

	branchEnd(): string | undefined {
		return storedLastMessage(this.#leafWriter)?.entryId;
	}

	#row(guard: JournalGuard, append: () => void): boolean {
		if (!guard.owns()) return false;
		append();
		return true;
	}

	appendTurnAt(guard: JournalGuard, message: object, after: string | undefined): boolean {
		return this.#row(guard, () => {
			const branch = this.#leafWriter.getLoadedBranch();
			const first = branch.findIndex(entry => entry.id === after);
			this.#moveLeaf(first > 0 ? branch[first - 1]!.id : null);
			this.#host.appendSessionMessage(message);
			this.#leafWriter.appendEntryCopies(branch.slice(first));
		});
	}

	appendMessage(guard: JournalGuard, message: never): boolean {
		return this.#row(guard, () => {
			this.#leafWriter.appendMessage(message);
		});
	}

	appendEntryCopies(guard: JournalGuard, entries: never[]): boolean {
		return this.#row(guard, () => this.#leafWriter.appendEntryCopies(entries));
	}

	appendCustomMessage(guard: JournalGuard, message: never): boolean {
		return this.#row(guard, () => {
			this.#leafWriter.appendCustomMessage(message);
		});
	}

	appendCustomMessageEntry(guard: JournalGuard, customType: string): boolean {
		return this.#row(guard, () => {
			this.#leafWriter.appendCustomMessageEntry(customType, "content", false);
		});
	}

	appendMark(owns: () => boolean, customType: string): boolean {
		if (!owns()) return false;
		this.#leafWriter.appendCustomEntry(customType, {});
		return true;
	}

	moveLeaf(parentId: string | null, end: string): boolean {
		const branch = this.#leafWriter.getLoadedBranch();
		const at = branch.findLastIndex(entry => entry.id === end);
		if (at < 0) return false;
		this.#moveLeaf(parentId);
		this.#leafWriter.appendEntryCopies(branch.slice(at + 1));
		return true;
	}

	#moveLeaf(parentId: string | null): void {
		this.#host.withBashBranchTransition(() => {
			if (parentId === null) this.#leafWriter.resetLeaf();
			else this.#leafWriter.branch(parentId);
		});
	}

	discardTurn(entryId: string, parentId: string | null, kept: never[], durably: boolean): void {
		this.#moveLeaf(parentId);
		if (durably) void this.#leafWriter.discardEntryDurably(entryId, kept, {});
		else if (kept.length > 0) this.#leafWriter.appendEntryCopies(kept);
	}

	async patch(patches: never[]): Promise<Error | undefined> {
		const before = this.#leafWriter.getPersistenceFailure?.();
		await this.#leafWriter.patchEntries(patches);
		const failure = this.#leafWriter.getPersistenceFailure?.();
		return failure && failure !== before ? failure : undefined;
	}

	judgmentUsage(): (usage: object) => void {
		return journalJudgmentUsage(this.#leafWriter);
	}
}

// The recovery holds the view through its host, and hands the writer it is given to its journal.
export class TurnRecovery {
	readonly #journal: RecoveryJournal;

	constructor(host: RecoveryHost, _options: object, leafWriter: SessionManager) {
		this.#journal = new RecoveryJournal(host, leafWriter);
	}

	storedBranchEnd(): string | undefined {
		return this.#journal.branchEnd();
	}
}
