import { AsyncLocalStorage } from "node:async_hooks";
import { isBunTestRuntime } from "@oh-my-pi/pi-utils";
import type { SessionStoreMask } from "../secrets/session-store-mask";
import type { StoredSessionLine } from "./session-entry-ranges";

/**
 * What the session knew of the held journal's bytes when it left it, for the entries its base takes as they are now
 * (no registered change): the line it last loaded or wrote for each, and the ids of the `entry_patch`,
 * `tool_result_prune` and `fork_conflict_resolved` records it knew naming each, in its own order.
 */
export interface KnownJournalLines {
	readonly lines: ReadonlyMap<string, StoredSessionLine>;
	readonly records: ReadonlyMap<string, readonly string[]>;
}

interface ForkDebtData {
	readonly source: { readonly file: string; readonly sessionId: string };
	readonly base: ReadonlyMap<string, string>;
	readonly known: KnownJournalLines;
	readonly mask: SessionStoreMask | undefined;
	readonly excludedIds: ReadonlySet<string>;
}

declare const openedForkDebtBrand: unique symbol;
export type OpenedForkDebt = ForkDebtData & { readonly [openedForkDebtBrand]: true };

declare const leaveTicketBrand: unique symbol;
export type LeaveTicket = {
	readonly [leaveTicketBrand]: true;
	readonly debt: OpenedForkDebt;
	readonly next: string;
	readonly sessionId: string;
	readonly mechanism: string;
};

const openedForkDebts = new WeakSet<OpenedForkDebt>();
const leaveTickets = new WeakSet<LeaveTicket>();

/** Call after capturing the held journal's base. The manager owns the captured map and exclusion set. */
export function openForkDebt(data: ForkDebtData): OpenedForkDebt {
	const debt = Object.freeze({ ...data, source: Object.freeze({ ...data.source }) }) as OpenedForkDebt;
	openedForkDebts.add(debt);
	return debt;
}

export function leaveTicket(debt: OpenedForkDebt, next: string, sessionId: string, mechanism: string): LeaveTicket {
	if (!openedForkDebts.has(debt)) throw new Error("Cannot issue a leave ticket without an opened fork debt");
	const ticket = Object.freeze({ debt, next, sessionId, mechanism }) as LeaveTicket;
	leaveTickets.add(ticket);
	return ticket;
}

const nothingToOweReasons = ["replaced", "unpublished-fresh", "dropped", "moved-with"] as const;
export type NothingToOwe = (typeof nothingToOweReasons)[number];

export interface JournalHolderSnapshot {
	readonly path: string | undefined;
	readonly sessionId: string;
	readonly debts: readonly OpenedForkDebt[];
}

interface JournalLocation {
	readonly path: string | undefined;
	readonly sessionId: string | undefined;
}

type JournalChangeCause =
	| { readonly method: "firstOpen" | "startSession" | "restore" }
	| { readonly method: "nothingToOwe"; readonly reason: NothingToOwe }
	| { readonly method: "leave"; readonly debt: OpenedForkDebt; readonly mechanism: string };

export type JournalHolderChange = JournalChangeCause & {
	readonly before: JournalLocation;
	readonly after: JournalLocation;
};

type RecordJournalChange = (change: JournalHolderChange) => void;
let journalHolderCensus: AsyncLocalStorage<RecordJournalChange> | undefined;

/** Observe journal changes made inside this test operation, including its awaited work. */
export function withJournalHolderCensusForTests<T>(record: RecordJournalChange, run: () => T): T {
	if (!isBunTestRuntime()) throw new Error("withJournalHolderCensusForTests is test-only");
	journalHolderCensus ??= new AsyncLocalStorage<RecordJournalChange>();
	return journalHolderCensus.run(record, run);
}

/** The active journal binding. SessionManager retains the debts across leaves and restores. */
export class JournalHolder {
	#path: string | undefined;
	#sessionId: string | undefined;

	get path(): string | undefined {
		return this.#path;
	}

	firstOpen(next: string, sessionId: string): void {
		if (this.#path !== undefined) throw new Error("firstOpen requires that no journal is held");
		this.#change(next, sessionId, { method: "firstOpen" });
	}

	startSession(next: string | undefined, sessionId: string): void {
		if (sessionId === this.#sessionId) throw new Error("startSession requires a different session id");
		this.#change(next, sessionId, { method: "startSession" });
	}

	nothingToOwe(next: string | undefined, reason: NothingToOwe, sessionId = this.#sessionId): void {
		if (!nothingToOweReasons.includes(reason)) throw new Error("Unrecognized reason to leave without a fork debt");
		this.#change(next, sessionId, { method: "nothingToOwe", reason });
	}

	restore(snapshot: JournalHolderSnapshot): void {
		if (snapshot.debts.some(debt => !openedForkDebts.has(debt))) {
			throw new Error("Cannot restore a snapshot with an invalid fork debt");
		}
		this.#change(snapshot.path, snapshot.sessionId, { method: "restore" });
	}

	leave(ticket: LeaveTicket): void {
		if (!leaveTickets.has(ticket)) throw new Error("Cannot leave without a valid leave ticket");
		const { debt, next, sessionId, mechanism } = ticket;
		if (debt.source.file !== this.#path || debt.source.sessionId !== this.#sessionId) {
			throw new Error("Leave debt does not name the held journal");
		}
		this.#change(next, sessionId, { method: "leave", debt, mechanism });
	}

	#change(next: string | undefined, sessionId: string | undefined, cause: JournalChangeCause): void {
		const previousPath = this.#path;
		const previousSessionId = this.#sessionId;
		this.#path = next;
		this.#sessionId = sessionId;
		if (previousPath === next && (next === undefined || previousSessionId === sessionId)) return;
		journalHolderCensus?.getStore()?.({
			...cause,
			before: { path: previousPath, sessionId: previousSessionId },
			after: { path: next, sessionId },
		});
	}
}
