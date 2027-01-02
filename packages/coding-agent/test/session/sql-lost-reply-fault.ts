/**
 * A fault on a SQL store's client for the store's own writes: the reply of a write that committed is lost.
 *
 * PostgreSQL, MySQL and MariaDB: once `armed`, the reply of the next `COMMIT` of a transaction that ran a write
 * `match` accepts is lost after the `COMMIT` ran (an autocommit write's own reply, where it ran outside a
 * transaction), as a connection that drops after the server committed loses it.
 *
 * SQLite cannot reach that state. Its client runs in the store's process: `COMMIT` returns after it committed, or
 * throws with the transaction still open (sql-session-storage.ts `#transaction`, the SQLite branch and the comment at
 * its catch), so no SQLite write commits and then loses its answer. A fake that throws after a real `COMMIT` leaves
 * no transaction open, the store's `ROLLBACK` then fails, and the store reads the pair as an unusable connection
 * (an `AggregateError`), a state no SQLite run reaches. So on SQLite the armed fault is the failure SQLite does have:
 * the `COMMIT` is refused busy (`SQLITE_BUSY`) before it runs, the transaction stays open, and the store rolls it
 * back. `committed` tells a row which one it got. With `sqliteAfterCommit` the SQLite fault is the post-commit loss too:
 * the `COMMIT` runs, then its answer is lost; the store's `ROLLBACK` then finds no transaction, which the store reads
 * as a `COMMIT` handed over with no answer (CHAIN9 r6 section 10 item 6: SQLite journal writes take receipts).
 *
 * The settle of a request (CHAIN9 section 4) is its `void` insert into `<table>_reqs` and the transaction around it:
 * `blockSettle` fails each one before it is sent (the settle cannot run), `loseSettleReply` loses the answer of the
 * next one's `COMMIT` after it ran, and `holdSettle` holds each one before it is sent. `rollBack` sends `ROLLBACK`
 * in place of the armed write's `COMMIT` and loses that answer: the server rolled the attempt back. `sent` records
 * every statement the store sent through the client.
 */
import type {
	SqlSessionStorageAdapter,
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";

const OPENS = /^\s*(?:BEGIN|START TRANSACTION)\b/i;
const COMMITS = /^\s*(?:COMMIT|END)\b/i;
const ROLLS_BACK = /^\s*ROLLBACK\b/i;
/** One message that is a whole transaction: it opens, and its last statement is `COMMIT` (PostgreSQL's one-shot). */
const ONE_MESSAGE_COMMIT = /;\s*(?:COMMIT|END)\s*;?\s*$/i;
/**
 * A statement that changes rows: plain, under `WITH`, or under MariaDB's `SET STATEMENT ... FOR` (its lease claim).
 * A beat's query carries its `UPDATE` inside, so matchers that need it test it.
 */
export const WRITES =
	/^\s*(?:INSERT|UPDATE|DELETE|REPLACE)\b|^\s*WITH\b[\s\S]*\b(?:INSERT|UPDATE|DELETE)\b|^\s*SET\s+STATEMENT\b[\s\S]*?\bFOR\s+(?:INSERT|UPDATE|DELETE|REPLACE)\b/i;

/** A settle's `void` insert into a receipt table, on every dialect (`INSERT`, `INSERT IGNORE`, `INSERT OR IGNORE`). */
export const SETTLE_VOID = /^\s*INSERT\b[^(]*_reqs"?`?\s*\(request_id, state\) VALUES \([^,]+, 'void'\)/i;

/** A read of a receipt table, a statement of its own (not part of a PostgreSQL opening). */
const RECEIPT_READ = /^\s*SELECT\b[^;]*\bFROM\s+\S*_reqs\b/i;

export interface LostReplyOptions {
	/** On SQLite too, the armed `COMMIT` runs and then its answer is lost (see the module comment). */
	readonly sqliteAfterCommit?: boolean;
}

export interface LostReply {
	armed: boolean;
	/** With `armed`: `ROLLBACK` goes in place of the matched transaction's `COMMIT`, and its answer is lost. */
	rollBack: boolean;
	/** While set, each settle's `void` insert fails before it is sent, as on a connection that ended. */
	blockSettle: boolean;
	/** The next settle's `COMMIT` runs, then its answer is lost; cleared when it fires. */
	loseSettleReply: boolean;
	/** While set, each settle's `void` insert waits for it before it is sent. */
	holdSettle: (() => Promise<void>) | undefined;
	/**
	 * Once: the next statement `match` accepts waits for it before it is sent (armed or not), so a row can change what
	 * the attempt's `admit()` reads at its `COMMIT` hand-off. Cleared when it fires.
	 */
	holdWrite: (() => Promise<void>) | undefined;
	/** While set, each read of a receipt table (a `SELECT` that names `<table>_reqs`) waits for it before it is sent. */
	holdRead: (() => Promise<void>) | undefined;
	/** Settle `void` inserts sent to the database. */
	settles: number;
	/** Settles `blockSettle` stopped. */
	blocked: number;
	/** Every statement the store sent through the client, in order, with its bound values. */
	readonly sent: Array<{ readonly query: string; readonly values: readonly unknown[] }>;
	/** Which statements the fault watches; a matcher accepts only statements that change rows. */
	match: (query: string, values: readonly unknown[]) => boolean;
	/** Faults that fired. */
	lost: number;
	/** Writes `match` accepted, armed or not. */
	matched: number;
	/** The last statement `match` accepted (for a row's diagnostics). */
	lastQuery?: string;
	/** Whether the write whose answer the fault took committed: true off SQLite, false on SQLite (busy). */
	readonly committed: boolean;
}

export function lostReplyFault(
	adapter: SqlSessionStorageAdapter,
	match: LostReply["match"],
	options: LostReplyOptions = {},
): LostReply {
	return {
		armed: false,
		rollBack: false,
		blockSettle: false,
		loseSettleReply: false,
		holdSettle: undefined,
		holdWrite: undefined,
		holdRead: undefined,
		settles: 0,
		blocked: 0,
		sent: [],
		match,
		lost: 0,
		matched: 0,
		committed: adapter !== "sqlite" || options.sqliteAfterCommit === true,
	};
}

function lostReplyError(adapter: SqlSessionStorageAdapter): Error {
	if (adapter === "sqlite") return Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
	const code = adapter === "postgres" ? "ERR_POSTGRES_CONNECTION_CLOSED" : "ERR_MYSQL_CONNECTION_CLOSED";
	return Object.assign(new Error("the reply of a committed write was lost"), { code });
}

/** `client` with `fault` on every path a store sends a statement on: the client, its transactions, reserved connections. */
export function lostReplyClient(
	client: SqlSessionStorageClient,
	adapter: SqlSessionStorageAdapter,
	fault: LostReply,
): SqlSessionStorageClient {
	const note = (query: string, values: readonly unknown[] | undefined): boolean => {
		if (!fault.match(query, values ?? [])) return false;
		fault.matched++;
		fault.lastQuery = query;
		return true;
	};
	const fire = (): never => {
		fault.armed = false;
		fault.rollBack = false;
		fault.lost++;
		throw lostReplyError(adapter);
	};
	/** Before a statement `match` accepts: held once, when the fault says so. */
	const holding = async (query: string, values: readonly unknown[] | undefined): Promise<void> => {
		const hold = fault.holdWrite;
		if (!hold || !fault.match(query, values ?? [])) return;
		fault.holdWrite = undefined;
		await hold();
	};
	/** Before a read of a receipt table: held while the fault says so. */
	const reading = async (query: string): Promise<void> => {
		if (fault.holdRead && RECEIPT_READ.test(query)) await fault.holdRead();
	};
	/** Before a settle's `void` insert: held, or stopped, as the fault says. */
	const settling = async (query: string): Promise<boolean> => {
		if (!SETTLE_VOID.test(query)) return false;
		if (fault.holdSettle) await fault.holdSettle();
		if (fault.blockSettle) {
			fault.blocked++;
			throw lostReplyError(adapter === "sqlite" ? "postgres" : adapter);
		}
		fault.settles++;
		return true;
	};
	/** An executor whose transactions open and end in statements it sends itself. */
	const ending = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => {
		let open = false;
		let wrote = false;
		let settled = false;
		return {
			unsafe: async (query, values) => {
				fault.sent.push({ query, values: values ?? [] });
				if (OPENS.test(query) && ONE_MESSAGE_COMMIT.test(query)) {
					// The whole transaction in one message: its reply is the COMMIT's.
					open = wrote = settled = false;
					const hit = note(query, values) && fault.armed;
					if (hit && fault.rollBack) {
						await executor.unsafe(query.replace(ONE_MESSAGE_COMMIT, "; ROLLBACK"), values);
						fire();
					}
					if (hit && !fault.committed) fire();
					const rows = await executor.unsafe(query, values);
					if (hit) fire();
					return rows;
				}
				if (OPENS.test(query)) {
					open = true;
					wrote = settled = false;
				}
				if (COMMITS.test(query)) {
					const hit = open && wrote && fault.armed;
					const settleLost = open && settled && fault.loseSettleReply;
					open = wrote = settled = false;
					if (hit && fault.rollBack) {
						await executor.unsafe("ROLLBACK");
						fire();
					}
					// SQLite: refused before it runs, the transaction left open for the store's ROLLBACK.
					if (hit && !fault.committed) fire();
					const rows = await executor.unsafe(query, values);
					if (hit) fire();
					if (settleLost) {
						fault.loseSettleReply = false;
						throw lostReplyError(adapter === "sqlite" ? "postgres" : adapter);
					}
					return rows;
				}
				if ((await settling(query)) && open) settled = true;
				await holding(query, values);
				await reading(query);
				const rows = await executor.unsafe(query, values);
				if (ROLLS_BACK.test(query)) {
					open = wrote = settled = false;
					return rows;
				}
				if (note(query, values)) {
					if (open) wrote = true;
					else if (fault.armed && fault.committed) fire();
				}
				return rows;
			},
		};
	};
	const reserve = client.reserve?.bind(client);
	return {
		options: client.options,
		unsafe: ending(client).unsafe,
		transaction: async callback => {
			let wrote = false;
			await client.transaction(async transaction => {
				await callback({
					unsafe: async (query, values) => {
						fault.sent.push({ query, values: values ?? [] });
						await settling(query);
						await holding(query, values);
						await reading(query);
						const rows = await transaction.unsafe(query, values);
						if (note(query, values)) wrote = true;
						return rows;
					},
				});
			});
			if (wrote && fault.armed) fire();
		},
		end: () => client.end?.() ?? Promise.resolve(),
		...(reserve && {
			reserve: async () => {
				const connection = await reserve();
				return {
					unsafe: ending(connection).unsafe,
					release: () => connection.release(),
					close: () => connection.close(),
				};
			},
		}),
	};
}
