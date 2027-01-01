/**
 * Shared parts of the CHAIN9 rows (design r6, chain9-request-identity.r6.md): sessions, lines, a store whose client
 * carries the lost-reply fault, the answer of a call with its handle, and reads of the receipt table.
 */
import type { JournalOutcome } from "@oh-my-pi/pi-coding-agent/session/journal-revision";
import { type SessionWriteAnswer, SessionWriteHandle } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type {
	SqlSessionStorage,
	SqlSessionStorageAdapter,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { type LostReply, lostReplyClient, lostReplyFault, WRITES } from "./sql-lost-reply-fault";
import { type LeaseDb, transcript } from "./sql-session-lease-fixture";

/** The `n`th test session id, canonical, and the file named for it. */
export function session(n: number): { id: string; file: string } {
	const id = `01a1f900-0000-7000-8000-c${n.toString().padStart(11, "0")}`;
	return { id, file: `/sessions/--chain9--/2026-12-31T00-00-${n.toString().padStart(2, "0")}-000Z_${id}.jsonl` };
}

/** A message line of a session. */
export function line(id: string, body: string): string {
	return `${JSON.stringify({ type: "message", id, parentId: null, timestamp: "2026-12-31T00:00:00.000Z", message: { role: "user", content: body } })}\n`;
}

/** What a call answered: its outcome or its error's name, and the handle either carried. */
export interface Answer {
	readonly answer: string;
	readonly handle: SessionWriteHandle | undefined;
	readonly error?: unknown;
}

export async function answerOf(
	promise: Promise<JournalOutcome | SessionWriteAnswer | undefined | void>,
): Promise<Answer> {
	try {
		const answered = await promise;
		// A handle's own `outcome` answers a JournalOutcome, with no handle beside it.
		return {
			answer: answered ? answered.outcome : "ok",
			handle: answered && "handle" in answered ? answered.handle : undefined,
		};
	} catch (error) {
		const handle = error instanceof Error && "handle" in error ? error.handle : undefined;
		return {
			answer: error instanceof Error ? error.name : String(error),
			handle: handle instanceof SessionWriteHandle ? handle : undefined,
			error,
		};
	}
}

/** A write of the session table that names `file` (not a receipt statement). */
export function journalWrite(file: string): LostReply["match"] {
	return (query, values) => WRITES.test(query) && !query.includes("_reqs") && values.includes(file);
}

/** A store on `db` whose client carries `fault`, which watches journal writes of `file`. */
export async function faulted(db: LeaseDb, adapter: SqlSessionStorageAdapter, file: string) {
	const fault = lostReplyFault(adapter, journalWrite(file), { sqliteAfterCommit: true });
	const store = await db.open({ claims: false, wrap: client => lostReplyClient(client, adapter, fault) });
	return { store, fault };
}

/** A seeded session at `file`, written by another store of `db`. */
export async function seed(db: LeaseDb, file: string, id: string): Promise<string> {
	const peer = await db.open({ claims: false });
	const text = transcript(id, "the seed turn", db.dir.path());
	await peer.writeText(file, text);
	await peer.drain();
	return text;
}

/** The receipt rows of the table: each id with its state. */
export async function receipts(db: LeaseDb): Promise<Map<string, string>> {
	const rows = await db.sql(`SELECT request_id, state FROM ${db.table}_reqs`);
	return new Map(rows.map(row => [String(row.request_id), String(row.state)]));
}

/**
 * The request ids the recorder saw in receipt statements since `from`, in order, once each. The delete of released
 * receipts (CHAIN9 section 4b), which runs before the next journal write, names earlier requests, so it is skipped.
 */
export function requestIds(fault: LostReply, from = 0): string[] {
	const ids = new Set<string>();
	for (const { query, values } of fault.sent.slice(from)) {
		if (!query.includes("_reqs") || /^\s*DELETE\b/i.test(query)) continue;
		for (const value of [...values, ...(query.match(/'[0-9a-f]{32}'/g) ?? []).map(text => text.slice(1, -1))]) {
			if (typeof value === "string" && /^[0-9a-f]{32}$/.test(value)) ids.add(value);
		}
	}
	return [...ids];
}

/** How many journal writes of `file` the recorder saw since `from`. */
export function journalWrites(fault: LostReply, file: string, from: number): number {
	const matches = journalWrite(file);
	return fault.sent.slice(from).filter(({ query, values }) => matches(query, values)).length;
}

/** How many times `text` is in `content`. */
export function count(content: string | undefined, text: string): number {
	return content === undefined ? 0 : content.split(text).length - 1;
}

/** The index's size of `file`, or the error's name when it answers none. */
export function indexSize(store: SqlSessionStorage, file: string): number | string {
	try {
		return store.statSync(file).size;
	} catch (error) {
		return error instanceof Error ? error.name : String(error);
	}
}

/**
 * "pending" while `promise` has not settled after the queued microtasks and one event-loop turn ran, else "settled".
 * Nothing in the store settles a quarantined request by itself (CHAIN9 section 8), so one turn is enough to tell.
 */
export async function settledYet(promise: Promise<unknown>): Promise<"pending" | "settled"> {
	const settled = promise.then(
		() => "settled" as const,
		() => "settled" as const,
	);
	const turn = new Promise<"pending">(resolve => setImmediate(() => resolve("pending")));
	return Promise.race([settled, turn]);
}
