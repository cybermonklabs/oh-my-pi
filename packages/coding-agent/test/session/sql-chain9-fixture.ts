/**
 * Shared parts of the rows of request identity and durable receipts: sessions, lines, a store whose client carries the
 * lost-reply fault, the answer of a call with its handle, and reads of the receipt table.
 */
import type { JournalOutcome } from "@oh-my-pi/pi-coding-agent/session/journal-revision";
import { type SessionWriteAnswer, SessionWriteHandle } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type {
	SqlSessionStorage,
	SqlSessionStorageAdapter,
	SqlSessionStorageClient,
	SqlSessionStorageResult,
	SqlSessionStorageTransaction,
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
 * receipts, which runs inside the next journal write's transaction, names earlier requests, so it is skipped: a
 * statement of its own (bound), or its part of a PostgreSQL opening (written in).
 */
export function requestIds(fault: LostReply, from = 0): string[] {
	const ids = new Set<string>();
	for (const { query, values } of fault.sent.slice(from)) {
		if (!query.includes("_reqs") || /^\s*DELETE\b/i.test(query)) continue;
		// The receipt lock's and read's ids, written in on PostgreSQL (the lease holder, also 32 hex digits, is not).
		const written = [...query.replace(RELEASED_DELETE, "").matchAll(/(?:request_id = |_reqs:', )'([0-9a-f]{32})'/g)];
		for (const value of [...values, ...written.map(match => match[1])]) {
			if (typeof value === "string" && /^[0-9a-f]{32}$/.test(value)) ids.add(value);
		}
	}
	return [...ids];
}

/**
 * The delete of released receipts, which runs inside the next journal write's transaction: a statement of its own, or
 * part of a PostgreSQL opening.
 */
export const RELEASED_DELETE = /DELETE FROM \S*_reqs\S* WHERE request_id IN \(([^)]*)\)/;

/** What one delete of released receipts named, and what its transaction did after it, as the store sent them. */
export interface ReleasedDelete {
	/** The ids it deletes. */
	readonly ids: string[];
	/** Whether a journal write of the file the caller names ran after it in its transaction. */
	readonly withWrite: boolean;
	/** The statement that ended its transaction as the store sent it, or "open" when none did. */
	readonly end: "COMMIT" | "ROLLBACK" | "open";
}

/**
 * Each delete of released receipts the recorder saw since `from` (the store sends it inside a journal write's
 * transaction), with what its transaction did after it. A fault that sends `ROLLBACK` in place of a `COMMIT` records
 * the `COMMIT` the store sent.
 */
export function releasedDeletes(fault: LostReply, file: string, from = 0): ReleasedDelete[] {
	const sent = fault.sent.slice(from);
	const writes = journalWrite(file);
	const found: ReleasedDelete[] = [];
	for (const [index, { query, values }] of sent.entries()) {
		const match = RELEASED_DELETE.exec(query);
		if (!match) continue;
		const written = [...(match[1] ?? "").matchAll(/'([0-9a-f]{32})'/g)].map(literal => literal[1] ?? "");
		const bound = values.filter(
			(value): value is string => typeof value === "string" && /^[0-9a-f]{32}$/.test(value),
		);
		let withWrite = false;
		let end: ReleasedDelete["end"] = "open";
		for (const later of sent.slice(index + 1)) {
			if (/^\s*COMMIT\b/i.test(later.query)) end = "COMMIT";
			else if (/^\s*ROLLBACK\b/i.test(later.query)) end = "ROLLBACK";
			else {
				if (writes(later.query, later.values)) withWrite = true;
				continue;
			}
			break;
		}
		found.push({ ids: written.length > 0 ? written : bound, withWrite, end });
	}
	return found;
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
 * Nothing in the store settles a quarantined request by itself (its settle runs only on a caller's retry with its
 * handle, the next write of its path, or an explicit settle), so one turn is enough to tell.
 */
export async function settledYet(promise: Promise<unknown>): Promise<"pending" | "settled"> {
	const settled = promise.then(
		() => "settled" as const,
		() => "settled" as const,
	);
	const turn = new Promise<"pending">(resolve => setImmediate(() => resolve("pending")));
	return Promise.race([settled, turn]);
}

/** What {@link droppingTag} did: whether it drops now, and the PostgreSQL append statements the row refused. */
export interface TagDrop {
	on: boolean;
	/** Append statements whose row came back refused (`byte_len` null): a size or tag the row no longer has. */
	refused: number;
}

/**
 * `client`, whose PostgreSQL append statement answers no `left_tag` while `drop.on`, as a client that drops a column
 * it does not know would: the append's result then names no revision, and the store answers such a conclusive result
 * with a pin of tag `NO_JOURNAL_TAG` in the owner's slot, which no row matches. It also counts the append statements
 * the row refused.
 */
export function droppingTag(client: SqlSessionStorageClient, drop: TagDrop): SqlSessionStorageClient {
	const wrap = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		unsafe: async (query, values) => {
			const rows = await executor.unsafe(query, values);
			if (!Array.isArray(rows) || !/^\s*WITH size AS MATERIALIZED\b/.test(query)) return rows;
			const answered: SqlSessionStorageResult = rows.map(row => {
				if (typeof row !== "object" || row === null) return row;
				if ("byte_len" in row && row.byte_len === null) drop.refused++;
				if (!drop.on || !("left_tag" in row)) return row;
				const { left_tag: _dropped, ...rest } = row;
				return rest;
			});
			return answered;
		},
	});
	const reserve = client.reserve?.bind(client);
	return {
		options: client.options,
		unsafe: wrap(client).unsafe,
		transaction: callback => client.transaction(transaction => callback(wrap(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...(reserve && {
			reserve: async () => {
				const connection = await reserve();
				return {
					unsafe: wrap(connection).unsafe,
					release: () => connection.release(),
					close: () => connection.close(),
				};
			},
		}),
	};
}

/** The largest part an append stores on MySQL, MariaDB and SQLite (sql-session-storage.ts `PART_BYTES`). */
export const PART_BYTES = 1024 * 1024;

/**
 * Set the MySQL or MariaDB server's `max_allowed_packet` to `bytes`, which the connections opened after it take; returns
 * what puts back the value read before. Open the store under test after it.
 */
export async function setPacket(db: LeaseDb, bytes: number): Promise<() => Promise<unknown>> {
	const [row] = await db.sql("SELECT @@GLOBAL.max_allowed_packet AS size");
	const size = Number(row?.size);
	if (!Number.isFinite(size) || size <= 0) throw new Error("UNKNOWN: the server answered no max_allowed_packet");
	await db.sql(`SET GLOBAL max_allowed_packet = ${bytes}`);
	return () => db.sql(`SET GLOBAL max_allowed_packet = ${size}`);
}

/**
 * A tool result line whose six text blocks are 500,000 ESC characters each, the most a persisted string keeps
 * (session-persistence.ts `MAX_PERSIST_CHARS`): JSON writes each ESC as `\u001b`, six bytes, so the line is about
 * 18 MB, past MariaDB's default `max_allowed_packet` of 16 MiB.
 */
export function controlLine(id: string): string {
	const content = Array.from({ length: 6 }, () => ({ type: "text", text: "\x1b".repeat(500_000) }));
	return `${JSON.stringify({ type: "message", id, parentId: null, timestamp: "2026-12-31T00:00:00.000Z", message: { role: "toolResult", toolCallId: "call-1", toolName: "bash", content, isError: false, timestamp: 0 } })}\n`;
}

/** Each part row of `file`, in order: where it starts, and its UTF-8 bytes. */
export async function partSizes(db: LeaseDb, file: string): Promise<Array<{ offset: number; bytes: number }>> {
	const rows = await db.sql(
		`SELECT start_offset, content FROM ${db.table}_parts WHERE path = @1 ORDER BY start_offset`,
		[file],
	);
	return rows.map(row => ({ offset: Number(row.start_offset), bytes: Buffer.byteLength(String(row.content)) }));
}

/** The error {@link refusingParts} throws for a part it refuses. */
export const PART_REFUSED = "refused by the test: a part of the append";

/** What {@link refusingParts} refuses: while `remaining` is above 0, the next part insert that carries `marker`. */
export interface PartRefusal {
	readonly marker: string;
	remaining: number;
	/** The part inserts it refused. */
	refused: number;
}

/**
 * `client`, which fails an insert into the session parts table whose bound values carry `refusal.marker`, before it is
 * sent, while `refusal.remaining` is above 0: a forced error on one part of an append, in its transaction.
 */
export function refusingParts(client: SqlSessionStorageClient, refusal: PartRefusal): SqlSessionStorageClient {
	const wrap = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		unsafe: async (query, values) => {
			const carries = (values ?? []).some(value => typeof value === "string" && value.includes(refusal.marker));
			if (refusal.remaining > 0 && /^\s*INSERT INTO \S*_parts\S* /.test(query) && carries) {
				refusal.remaining--;
				refusal.refused++;
				throw new Error(PART_REFUSED);
			}
			return executor.unsafe(query, values);
		},
	});
	const reserve = client.reserve?.bind(client);
	return {
		options: client.options,
		unsafe: wrap(client).unsafe,
		transaction: callback => client.transaction(transaction => callback(wrap(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...(reserve && {
			reserve: async () => {
				const connection = await reserve();
				return {
					unsafe: wrap(connection).unsafe,
					release: () => connection.release(),
					close: () => connection.close(),
				};
			},
		}),
	};
}
