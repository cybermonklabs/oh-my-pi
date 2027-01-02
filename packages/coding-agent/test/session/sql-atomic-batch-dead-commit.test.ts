/**
 * An atomic entry batch (`appendEntriesAtomically`) whose COMMIT answer is lost while the server still runs that
 * transaction. SQL storage learns the batch's outcome only once the transaction has ended: before any read of the
 * session after the lost answer, it waits for the lost transaction's lock of the session row, within its bound. So
 * no read-back holds the state from before the COMMIT, and the batch settles as the server settled it. A
 * transaction that outlasts the bound leaves the outcome unknown: the batch fails as indeterminate, and the manager
 * never takes the batch's records in as another writer's when they appear in the store; its next write replaces them.
 *
 * PostgreSQL holds the COMMIT itself: a deferred constraint trigger on the session table waits for an advisory lock
 * the test holds, in the one transaction whose COMMIT the test holds (a transaction-local setting, set just before
 * that COMMIT, arms the trigger), so no other write of the table waits for the test's lock. MySQL and MariaDB have
 * no deferred trigger: there the server keeps the transaction open, with its locks, after the store hears that its
 * COMMIT answer was lost, and commits it when the hold ends.
 *
 * A held COMMIT that outlasts the store's bound runs with the server's lock wait defaults, and with a 2 s default
 * (a deployment's `lock_timeout` or `innodb_lock_wait_timeout`), shorter than the held COMMIT. A held COMMIT that
 * ends within the bound runs with the 2 s default alone. With the server's defaults, the store's removal of the
 * write's staging parts, after the lost answer, waits for the held transaction with no bound of its own: the batch
 * would then settle as the server settled it without the store's wait for that transaction, and the row would not
 * show that wait works. The test ends a hold from this process, so a stall can end a hold meant to end inside the
 * store's wait after it: such a run is run again (see `deadCommit`).
 *
 * The store's bound covers its wait for a connection too: in the `full` pool rows, every other connection of the
 * store's pool is taken from the lost answer until past the bound, and the batch still fails within it.
 *
 * The batch's own write is the one held: a rewrite of the session's row, which the session's first write made in
 * the batch's opening. The session's first write, the insert of its row, is held in rows of its own: the store waits
 * for that transaction as it waits for a rewrite, though a plain lock of the row cannot see a row not yet committed.
 * When that insert outlasts the store's bound, the batch fails as indeterminate within the bound too: no repair waits
 * for the insert's lock first. The next write then finds the session's file there, takes it in as this manager's own
 * first write, and lands; on a store that claims sessions and on one that does not.
 *
 * A reload of the session after its rolled-back batch landed late does not take the batch's records in either: the
 * whole transcript replaces them before the reload reads the journal.
 *
 * SQLite has one connection per database in a process, and the store's own ROLLBACK is the next statement on it
 * after a failed COMMIT: no COMMIT can land after a read-back, which its rows show.
 *
 * Runs on SQLite always, on PostgreSQL when `OMP_TEST_SQL_POSTGRES_URL` names a throwaway database, and on MySQL or
 * MariaDB when `OMP_TEST_SQL_MYSQL_URL` does.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SESSION_SQL_POOL_MAX } from "@oh-my-pi/pi-coding-agent/session/session-storage-config";
import type {
	SqlSessionStorage,
	SqlSessionStorageClient,
	SqlSessionStorageReservedConnection,
	SqlSessionStorageResult,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { useAgentDir } from "../helpers/settings-test-state";
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb, STILL, until, userTurn } from "./sql-session-lease-fixture";

const TIMEOUT = 120_000;
/** The lock wait default the `short` cases give the store's connections: shorter than {@link HELD_MS}. */
const SHORT_LOCK_WAIT_SECONDS = 2;
/** A held COMMIT that ends inside the store's wait for it ({@link STORE_WAIT_MS}). */
const HELD_MS = 3_000;
/** A held COMMIT that outlasts the store's wait for it. */
const OUTLASTING_MS = 8_000;
/** The store's wait for a lost write's transaction (`LEASE_CLAIM_LOCK_BOUND_MS`), from when it heard the loss. */
const STORE_WAIT_MS = 5_000;
/** How long past {@link STORE_WAIT_MS} a batch may take to settle once the store stopped waiting. */
const SETTLE_SLACK_MS = 1_500;
/**
 * The latest end of a hold meant to end inside the store's wait, after the store heard its COMMIT answer was lost,
 * that counts as inside it: half a second short of {@link STORE_WAIT_MS}, for the store's last read and the COMMIT's
 * answer, which this process sees a little after the server committed.
 */
const HELD_END_MAX_MS = STORE_WAIT_MS - 500;
/** How many times a case runs whose hold, meant to end inside the store's wait, a stall ended past it. */
const HELD_ATTEMPTS = 3;
/** The first key of the PostgreSQL advisory lock the held COMMIT waits for. */
const HOLD_CLASS = 0x0bad;
/** The PostgreSQL setting that arms the hold's trigger, set `on` for the held transaction alone. */
const HOLD_SETTING = "omp_test.hold_commit";

type LockWait = "default" | "short";

/**
 * Which write's COMMIT is held: `rewrite`, the batch's write of the session's row (its size check, `SELECT byte_len
 * … FOR UPDATE`); `create`, the session's first write, the insert of its row (`INSERT IGNORE` on MySQL, `ON CONFLICT
 * (path) DO NOTHING` on PostgreSQL), which the batch's opening makes.
 */
type HoldTarget = "rewrite" | "create";

/** The size check's row lock, or the revision check's (a write whose owner pins the revision the row holds). */
const ROW_LOCK = /^SELECT byte_len(?:, .+? AS tag)? FROM /;

/**
 * Whether `query` writes rows: a row lock after it in the same transaction is no check (see `marksTarget`). A write of
 * the receipt table is not one: the delete of released receipts goes first in a journal write's transaction, before
 * its checks (r6 section 4b).
 */
function writesRows(query: string): boolean {
	return /^\s*(?:INSERT|UPDATE|DELETE)\b/i.test(query) && !/_reqs\b/.test(query);
}

/**
 * A control of the check of the reads (see {@link CommitHold}):
 * - `read-before-end`: a read of the session's row sent like the store's after the lost answer and before the hold
 *   ends, which the server answers with the state from before the held COMMIT;
 * - `full-read-before-end`: a read of the whole transcript in the shape of the store's `readFull`, sent so;
 * - `full-read-in-release`: the same read, sent once this process began to end the hold and before the server can
 *   commit;
 * - `late-answer`: the held COMMIT's answer reaching this process {@link LATE_ANSWER_MS} after the server committed,
 *   so the store's reads after the commit are answered before it.
 */
type Control = "read-before-end" | "full-read-before-end" | "full-read-in-release" | "late-answer";
/**
 * The store's connection pool while the store waits for the lost transaction: `full`, every other connection taken
 * from the lost answer until past the store's bound (see {@link CommitHold.occupyPool}); `normal`, as it is.
 */
type Pool = "normal" | "full";
/** How late the held COMMIT's answer reaches this process in the `late-answer` control. */
const LATE_ANSWER_MS = 1_000;

/** What a promise settled as: its value, or the error it rejected with. */
type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown };

function outcome<T>(promise: Promise<T>): Promise<Outcome<T>> {
	return promise.then(
		value => ({ ok: true, value }),
		(error: unknown) => ({ ok: false, error }),
	);
}

function described(result: Outcome<unknown>): string {
	if (result.ok) return "resolved";
	return result.error instanceof Error ? result.error.name : String(result.error);
}

/** How many of a batch's ids a place holds, or `no batch` where the batch made none (it never ran: nothing to judge). */
type IdsHeld = "all" | "none" | "some" | "no batch";

/** Whether `content` holds every id of `ids` (`all`), none of them (`none`), or some. */
function idsIn(content: string, ids: readonly string[]): IdsHeld {
	if (ids.length === 0) return "no batch";
	const found = ids.filter(id => content.includes(`"id":${JSON.stringify(id)}`)).length;
	return found === ids.length ? "all" : found === 0 ? "none" : "some";
}

async function storedIds(db: LeaseDb, file: string, ids: readonly string[]): Promise<IdsHeld> {
	return idsIn((await db.row(file))?.content ?? "", ids);
}

function memoryIds(manager: SessionManager, ids: readonly string[]): IdsHeld {
	if (ids.length === 0) return "no batch";
	const held = new Set(manager.getEntries().map(entry => entry.id));
	const found = ids.filter(id => held.has(id)).length;
	return found === ids.length ? "all" : found === 0 ? "none" : "some";
}

/**
 * A plain read of the session's rows (its row, its parts; a full read or a window) the store's client sent after the
 * store heard that its COMMIT answer was lost, as the check judged it (see {@link CommitHold}).
 */
interface RowRead {
	/** Sent while the server certainly held the COMMIT: before this process let the held transaction go on. */
	sentWhileHeld: boolean;
	/**
	 * What its rows show: `write`, the held write (the session's row or a part of it, which only the held insert makes;
	 * the size the held rewrite gave the row); `before`, the state from before it (no row of the session before the held
	 * insert; the size from before the held rewrite); `unknown`, neither (rows with no size, such as a page of parts
	 * after the held rewrite, or a count).
	 */
	shows: "write" | "before" | "unknown";
	/** Answered before this process saw the answer of the held COMMIT. */
	beforeAnswer: boolean;
}

/**
 * Once armed, the COMMIT of the next write transaction that runs the statement its {@link HoldTarget} names is held
 * on the server, and the store hears that its answer was lost; `release()` ends the hold and the transaction
 * commits. Each plain read of the session's rows by the store's client after the lost answer, a full read or a
 * window, is judged by what the server returned and by the server's state when it ran (see {@link RowRead}), never by
 * when this process began to end the hold or saw the COMMIT's answer. A read whose rows show the state from before the
 * held write is a read while held, whenever it was sent; a read whose rows show the held write is not. A read whose
 * rows cannot tell is a read while held when the server certainly held the COMMIT as it was sent (this process had not
 * let the held transaction go on), and no read while held when the server had certainly committed then (the COMMIT
 * answered, or an earlier read showed the write); between the two it is recorded as UNKNOWN. A locking read is not
 * judged: it waits for the held transaction's locks, or skips them.
 */
abstract class CommitHold {
	readonly readsWhileHeld: string[] = [];
	readonly rowReads: RowRead[] = [];
	/** How long the store's client waits, after the held COMMIT ended, before it gives that COMMIT's answer. */
	answerDelayMs = 0;
	/** Take every other connection of the store's pool once the COMMIT's answer is lost (see {@link occupyPool}). */
	fillPool = false;
	/** How many connections {@link occupyPool} took. */
	poolTaken = 0;
	/**
	 * How many statements naming the session, or the store's receipts (a settle's, r6 section 4), the store's client sent
	 * after the lost answer, while held.
	 */
	storeSentWhileHeld = 0;
	/** Those statements, each with when it was sent, in ms after the lost answer. */
	readonly sentWhileHeldQueries: string[] = [];
	/** Each statement the store's client got an answer to after the lost answer while held, up to its first `;`. */
	readonly observedSql: string[] = [];
	/** How long {@link occupyPool} keeps the pool's connections, from when it took them. */
	poolHoldMs = STORE_WAIT_MS + SETTLE_SLACK_MS + 1_000;
	/** When {@link occupyPool} gave the pool's connections back, in ms after the lost answer. */
	poolFreedAtMs: number | undefined;
	/**
	 * How long the answer of the first read that shows the held write waits before the store's client gets it. On a
	 * receipt store that read is the settle's read of the request's receipt: the settle decides the lost write within its
	 * deadline (r6 sections 3 and 4), and no read of the session's bytes decides it (r6 section 6).
	 */
	readbackDelayMs = 0;
	/** How many reads showed the held write: reads of the session's rows, and settle reads that found its receipt. */
	readbacks = 0;
	/** The session's file, once armed: the reads of its rows are the ones recorded. */
	protected file = "";
	#armed = false;
	/** This process let the held transaction go on: the server may commit from now on. */
	#letGo = false;
	/** The server committed the held write: its COMMIT answered, or a read showed the write. */
	#serverCommitted = false;
	#poolFreed: Promise<void> | undefined;
	/** The session row's size before the held rewrite, as the rewrite's transaction read it under its lock. */
	#sizeBefore: number | undefined;
	#lost = Promise.withResolvers<void>();
	#heldSince: number | undefined;
	#commit: Promise<unknown> | undefined;
	#committed = false;
	#endedMs: number | undefined;

	constructor(
		protected readonly db: LeaseDb,
		readonly target: HoldTarget,
	) {}

	/** The store's client, its statements recorded and the held transaction's COMMIT intercepted. */
	abstract wrap(client: SqlSessionStorageClient): SqlSessionStorageClient;
	/** Make the server able to hold a COMMIT (PostgreSQL's trigger); before the batch, after the store made its tables. */
	async install(): Promise<void> {}
	/** Let the held transaction go on to commit. */
	protected abstract endHold(): Promise<void>;
	/** Take the hold away from the server (the trigger); after the case. */
	async dispose(): Promise<void> {}

	/** Hold the COMMIT of the next full write of `file`. */
	async arm(file: string): Promise<void> {
		this.file = file;
		this.#armed = true;
	}

	get lost(): Promise<void> {
		return this.#lost.promise;
	}

	/** Milliseconds since the store heard its COMMIT answer was lost. */
	sinceLost(): number {
		return this.#heldSince === undefined ? 0 : performance.now() - this.#heldSince;
	}

	/** Milliseconds from the lost answer to the end of the held COMMIT, as this process saw it; once it ended. */
	get endedMs(): number | undefined {
		return this.#endedMs;
	}

	/**
	 * Whether the store heard its COMMIT answer was lost and this process has not seen that COMMIT end: the server may
	 * have committed already.
	 */
	held(): boolean {
		return this.#heldSince !== undefined && !this.#committed;
	}

	/**
	 * End the hold; resolves once the held transaction committed, and fails when it did not. `beforeEnd` runs first:
	 * this process began to end the hold, and the server cannot commit yet.
	 */
	async release(beforeEnd?: () => Promise<unknown>): Promise<void> {
		await beforeEnd?.();
		this.#letGo = true;
		await this.endHold();
		await this.#commit;
	}

	/** Resolves once the connections {@link occupyPool} took went back to the pool. */
	get poolFreed(): Promise<void> {
		return this.#poolFreed ?? Promise.resolve();
	}

	/**
	 * With {@link fillPool}, take every other connection of the store's pool with `reserve`, the store's own client's,
	 * until past the store's bound: the held transaction keeps one of the pool's `SESSION_SQL_POOL_MAX + 1`, these the
	 * rest. Run when the COMMIT's answer is lost, before the store hears it.
	 */
	protected async occupyPool(reserve: () => Promise<SqlSessionStorageReservedConnection>): Promise<void> {
		if (!this.fillPool) return;
		const taken = await Promise.all(Array.from({ length: SESSION_SQL_POOL_MAX }, () => reserve()));
		await Promise.all(taken.map(connection => connection.unsafe("SELECT 1")));
		this.poolTaken = taken.length;
		this.#poolFreed = Bun.sleep(this.poolHoldMs).then(async () => {
			this.poolFreedAtMs = this.sinceLost();
			await Promise.all(taken.map(connection => connection.release()));
		});
	}

	/** A control's read of the session's row, sent as the store's client sends one and judged the same way. */
	async readRow(): Promise<void> {
		const executor = { unsafe: (query: string, values?: unknown[]) => this.db.sql(query, values) };
		await this.recorded(executor, `SELECT byte_len FROM ${this.db.table} WHERE path = @1`, [this.file]);
	}

	/**
	 * A control's read of the whole transcript, in the shape of the store's `readFull`, judged as the store's reads
	 * are; how many rows it returned.
	 */
	async readFull(): Promise<number> {
		const executor = { unsafe: (query: string, values?: unknown[]) => this.db.sql(query, values) };
		const table = this.db.table;
		const rows = await this.recorded(
			executor,
			`SELECT 0 AS kind, 0 AS start_offset, content, title, title_source, title_updated_at, byte_len FROM ${table} ` +
				`WHERE path = @1 UNION ALL SELECT 1, start_offset, content, NULL, NULL, NULL, NULL FROM ${table}_parts ` +
				"WHERE path = @2",
			[this.file, this.file],
		);
		return rows.length;
	}

	/** Whether the transaction that ran `query` is the one to hold: it ran the statement of {@link target}. */
	protected takesRowLock(query: string): boolean {
		if (!this.#armed) return false;
		const table = new RegExp(`\\b${this.db.table}\\b`);
		if (this.target === "create") {
			return (
				/^INSERT (?:IGNORE )?INTO \S+ \(/.test(query) &&
				table.test(query.slice(0, query.indexOf(" ("))) &&
				(query.startsWith("INSERT IGNORE ") || query.endsWith(" ON CONFLICT (path) DO NOTHING RETURNING path"))
			);
		}
		// The size check's row lock, or the revision check's (a write whose owner pins the revision the row holds).
		return ROW_LOCK.test(query) && table.test(query) && query.endsWith(" FOR UPDATE");
	}

	/**
	 * Whether `query` marks the transaction to hold, where `wrote` says whether that transaction wrote a row before
	 * it: the statement of {@link target}, and a row lock only before the transaction's first write, where a write's
	 * own check takes it. A write whose owner pins the row's revision reads that lock again after its statements (the
	 * revision it leaves; a create-only write reads only that one), which is no check.
	 */
	protected marksTarget(query: string, wrote: boolean): boolean {
		return this.takesRowLock(query) && (this.target === "create" || !wrote);
	}

	/**
	 * Whether each executor's transaction wrote a row yet (see {@link marksTarget}); a `BEGIN` or `START TRANSACTION`
	 * starts it again.
	 */
	readonly #wroteIn = new WeakMap<SqlSessionStorageTransaction, boolean>();

	/** The store heard its COMMIT answer was lost while the server holds the transaction, whose COMMIT is `commit`. */
	protected lose(commit: Promise<unknown>): void {
		this.#armed = false;
		const since = performance.now();
		this.#heldSince = since;
		// The server committed once the COMMIT answered, however late this process is told so.
		commit.then(
			() => {
				this.#serverCommitted = true;
			},
			() => undefined,
		);
		this.#commit = this.answered(commit).finally(() => {
			this.#committed = true;
			this.#endedMs = performance.now() - since;
		});
		this.#commit.catch(() => undefined);
		this.#lost.resolve();
	}

	/**
	 * `commit`, answered {@link answerDelayMs} after the held COMMIT ended: a COMMIT answer that reaches this process
	 * late, as under load. A real delay: the server commits on its own clock, and the store's reads go to it meanwhile.
	 */
	protected answered<T>(commit: Promise<T>): Promise<T> {
		const delay = this.answerDelayMs;
		if (delay === 0) return commit;
		return commit.then(async value => {
			await Bun.sleep(delay);
			return value;
		});
	}

	/**
	 * Run `query` through `executor`, and judge it when it is a plain read of the session's rows after the lost answer
	 * (see {@link CommitHold}): record it in {@link readsWhileHeld} when it is a read while held, or UNKNOWN.
	 */
	protected async recorded(
		executor: SqlSessionStorageTransaction,
		query: string,
		values: unknown[] | undefined,
	): Promise<SqlSessionStorageResult> {
		const afterLoss = this.#heldSince !== undefined;
		const sentWhileHeld = afterLoss && !this.#letGo;
		const committedWhenSent = this.#serverCommitted;
		if (sentWhileHeld && (this.#namesSession(query, values) || this.#namesReceipts(query))) {
			this.storeSentWhileHeld++;
			this.sentWhileHeldQueries.push(`${Math.round(this.sinceLost())} ms: ${query.slice(0, 90)}`);
		}
		if (/^\s*(?:BEGIN|START TRANSACTION)\b/i.test(query)) this.#wroteIn.set(executor, false);
		const rowLock = this.target === "rewrite" && this.marksTarget(query, this.#wroteIn.get(executor) ?? false);
		if (writesRows(query)) this.#wroteIn.set(executor, true);
		const result = await executor.unsafe(query, values);
		if (afterLoss && this.held()) this.observedSql.push(query.split(";", 1)[0] ?? query);
		if (rowLock) this.#sizeBefore = Number((result[0] as { byte_len?: unknown } | undefined)?.byte_len);
		if (afterLoss && this.#readsReceipt(query, result)) {
			// A settle found the held write's receipt: the server committed it.
			this.#serverCommitted = true;
			await this.#showedWrite();
			return result;
		}
		if (!afterLoss || !this.#readsSession(query, values)) return result;
		const shows = this.#shows(query, result);
		// A later read runs after the server committed: commits do not go back.
		if (shows === "write") {
			this.#serverCommitted = true;
			await this.#showedWrite();
		}
		this.rowReads.push({ sentWhileHeld, shows, beforeAnswer: this.held() });
		if (shows === "before" || (shows === "unknown" && sentWhileHeld)) {
			this.readsWhileHeld.push(query.slice(0, 160));
		} else if (shows === "unknown" && !committedWhenSent) {
			this.readsWhileHeld.push(
				`UNKNOWN: a read whose rows cannot show the held write, sent after the server could commit and before it was seen to: ${query.slice(0, 100)}`,
			);
		}
		return result;
	}

	/** What `result`, the rows a read of the session returned, shows of the held write (see {@link RowRead.shows}). */
	#shows(query: string, result: SqlSessionStorageResult): RowRead["shows"] {
		const rows = result as unknown as Array<Record<string, unknown>>;
		// The session's row: the one of kind 0 where a read unites the row with its parts, else a row with a size.
		const sessionRow = rows.find(row => ("kind" in row ? Number(row.kind) === 0 : "byte_len" in row));
		if (this.target === "create") {
			// No row of the session, nor any part of it, is there before the held insert commits. A read of the
			// session's row then returns none; a read of the parts alone returns none before the commit and may return
			// none after it.
			if (rows.length === 0) return new RegExp(`\\bFROM ${this.db.table}\\b`).test(query) ? "before" : "unknown";
			return sessionRow || rows.some(row => "start_offset" in row) ? "write" : "unknown";
		}
		if (!sessionRow || !("byte_len" in sessionRow) || !Number.isFinite(this.#sizeBefore)) return "unknown";
		return Number(sessionRow.byte_len) === this.#sizeBefore ? "before" : "write";
	}

	/** Whether `query` reads or writes the session's rows (its row, its parts), whatever it locks. */
	#namesSession(query: string, values: unknown[] | undefined): boolean {
		const table = new RegExp(`\\b${this.db.table}(?:_parts)?\\b`);
		return table.test(query) && ((values ?? []).includes(this.file) || query.includes(this.file));
	}

	/** A read showed the held write: the first such read's answer waits {@link readbackDelayMs}. */
	async #showedWrite(): Promise<void> {
		if (this.readbacks++ === 0 && this.readbackDelayMs) await Bun.sleep(this.readbackDelayMs);
	}

	/** Whether `query`, answered with `result`, is a read of the store's receipts that found a `done` receipt. */
	#readsReceipt(query: string, result: SqlSessionStorageResult): boolean {
		if (!/^\s*SELECT\b/i.test(query) || !this.#namesReceipts(query)) return false;
		const rows = result as unknown as Array<{ state?: unknown }>;
		return rows.some(row => row.state === "done");
	}

	/**
	 * Whether `query` names the store's receipt table. A settle of the lost write names its request's receipt and that
	 * request's id, not the session's path: its per-id lock, its insert and its read (r6 section 4).
	 */
	#namesReceipts(query: string): boolean {
		return new RegExp(`\\b${this.db.table}_reqs\\b`).test(query);
	}

	#readsSession(query: string, values: unknown[] | undefined): boolean {
		const writes = new RegExp(`\\b(?:INSERT INTO|UPDATE|DELETE FROM)\\s+\\S*\\b${this.db.table}(?:_parts)?\\b`, "i");
		const locks = /\b(?:FOR SHARE|FOR UPDATE|LOCK IN SHARE MODE)\b/i.test(query);
		return /\bSELECT\b/i.test(query) && this.#namesSession(query, values) && !writes.test(query) && !locks;
	}
}

/**
 * PostgreSQL: a deferred constraint trigger holds the COMMIT on the server until the test's advisory lock goes, in
 * the transaction that set {@link HOLD_SETTING} on: the held one alone.
 */
class PostgresHold extends CommitHold {
	readonly #key = Math.floor(Math.random() * 0x7fff_ffff);
	readonly #fn: string;

	constructor(db: LeaseDb, target: HoldTarget) {
		super(db, target);
		this.#fn = `${db.table}_hold`;
	}

	override async install(): Promise<void> {
		// Only a transaction that set the hold's setting waits, so no other write of the table (the session's first
		// write in the batch's opening, a repair) is held by a COMMIT nothing reports lost. The trigger sets its own
		// lock bound off: a `short` case's 2 s default would otherwise end the held COMMIT.
		await this.db.sql(
			`CREATE FUNCTION ${this.#fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ` +
				`IF pg_catalog.current_setting('${HOLD_SETTING}', true) = 'on' THEN ` +
				"PERFORM pg_catalog.set_config('lock_timeout', '0', true); " +
				`PERFORM pg_catalog.pg_advisory_xact_lock_shared(${HOLD_CLASS}, ${this.#key}); END IF; RETURN NULL; END $$`,
		);
		await this.db.sql(
			`CREATE CONSTRAINT TRIGGER ${this.#fn} AFTER INSERT OR UPDATE ON ${this.db.table} ` +
				`DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${this.#fn}()`,
		);
	}

	/** From now on the COMMIT of a transaction that set {@link HOLD_SETTING} on waits for the advisory lock this takes. */
	override async arm(file: string): Promise<void> {
		await this.db.sql(`SELECT pg_catalog.pg_advisory_lock(${HOLD_CLASS}, ${this.#key})`);
		await super.arm(file);
	}

	override async dispose(): Promise<void> {
		await this.db.sql("SELECT pg_catalog.pg_advisory_unlock_all()").catch(() => undefined);
		await this.db.sql(`DROP FUNCTION IF EXISTS ${this.#fn}() CASCADE`);
	}

	protected override async endHold(): Promise<void> {
		await this.db.sql(`SELECT pg_catalog.pg_advisory_unlock(${HOLD_CLASS}, ${this.#key})`);
	}

	/** Whether the server waits for the hold's lock: a COMMIT ran the trigger. */
	async #serverHolds(): Promise<boolean> {
		const [row] = await this.db.sql(
			"SELECT count(*)::int AS waiting FROM pg_catalog.pg_locks WHERE locktype = 'advisory' AND NOT granted " +
				`AND classid = ${HOLD_CLASS} AND objid = ${this.#key} AND objsubid = 2`,
		);
		return Number(row?.waiting) > 0;
	}

	override wrap(client: SqlSessionStorageClient): SqlSessionStorageClient {
		const reserve = client.reserve?.bind(client);
		if (!reserve) throw new Error("the PostgreSQL client has no reserve()");
		return {
			options: client.options,
			unsafe: (query, values) => this.recorded(client, query, values),
			transaction: callback =>
				client.transaction(transaction =>
					callback({ unsafe: (query, values) => this.recorded(transaction, query, values) }),
				),
			end: () => client.end?.() ?? Promise.resolve(),
			reserve: async () => {
				const connection = await reserve();
				let target = false;
				let wrote = false;
				// The held COMMIT's connection closes once that COMMIT has ended: the store's close() of it does not
				// wait, as a close of a connection that is gone does not.
				let closeAfter: Promise<unknown> | undefined;
				return {
					unsafe: async (query, values) => {
						if (/^\s*BEGIN\b/i.test(query)) {
							target = false;
							wrote = false;
						}
						if (this.marksTarget(query, wrote)) target = true;
						if (writesRows(query)) wrote = true;
						if (target && query === "COMMIT") {
							target = false;
							// Arms the trigger for this transaction's COMMIT alone (see install()).
							await connection.unsafe(`SELECT pg_catalog.set_config('${HOLD_SETTING}', 'on', true)`);
							const commit = Promise.resolve(connection.unsafe(query, values));
							closeAfter = commit.catch(() => undefined);
							await until(() => this.#serverHolds(), 20_000, { what: "the server to hold the COMMIT" });
							await this.occupyPool(reserve);
							this.lose(commit);
							throw Object.assign(new Error("Connection closed: the COMMIT answer was lost"), {
								code: "ERR_POSTGRES_CONNECTION_CLOSED",
							});
						}
						return this.recorded(connection, query, values);
					},
					release: () => connection.release(),
					close: async () => {
						if (!closeAfter) return connection.close();
						void closeAfter.then(() => connection.close());
					},
				};
			},
		};
	}
}

/**
 * MySQL and MariaDB: the server keeps the held transaction open, with its locks, after the store hears that its
<<<<<<< HEAD
 * COMMIT answer was lost; it commits when the hold ends. The store runs every journal write on a reserved connection,
 * its `START TRANSACTION` and `COMMIT` sent by the store (r6 section 4).
=======
 * COMMIT answer was lost; it commits when the hold ends. The store runs a write through `transaction()`, or, for a
 * guarded rewrite on a client that reserves connections, on a reserved connection of its own: there the COMMIT the
 * store sends is held the same way, and that connection closes only once the held COMMIT has ended (the store's
 * close() of it returns at once, as a close of a connection that is gone does).
>>>>>>> a4f6785f90c4e8aacdc1ae79bb49de95f599fa5f
 */
class MysqlHold extends CommitHold {
	#gate = Promise.withResolvers<void>();

	protected override async endHold(): Promise<void> {
		this.#gate.resolve();
	}

	override wrap(client: SqlSessionStorageClient): SqlSessionStorageClient {
		const reserve = client.reserve?.bind(client);
		if (!reserve) throw new Error("the MySQL client has no reserve()");
		return {
			options: client.options,
			unsafe: (query, values) => this.recorded(client, query, values),
			transaction: callback =>
				client.transaction(transaction =>
					callback({ unsafe: (query, values) => this.recorded(transaction, query, values) }),
				),
			end: () => client.end?.() ?? Promise.resolve(),
<<<<<<< HEAD
			reserve: async () => {
				const connection = await reserve();
				let target = false;
				let wrote = false;
				// The held transaction's connection goes back, or closes, once its COMMIT has ended: until then the
				// server keeps the transaction open with its locks, as under a COMMIT that outlasts the store's wait.
				let after: Promise<unknown> | undefined;
				const later = (end: () => Promise<void> | void): Promise<void> => {
					if (!after) return Promise.resolve(end());
					void after.then(() => end());
					return Promise.resolve();
				};
				return {
					unsafe: async (query, values) => {
						if (/^\s*(?:BEGIN|START TRANSACTION)\b/i.test(query)) {
							target = false;
							wrote = false;
						}
						if (this.marksTarget(query, wrote)) target = true;
						if (writesRows(query)) wrote = true;
						if (target && query === "COMMIT") {
							target = false;
							const commit = this.#gate.promise.then(() => connection.unsafe(query, values));
							after = commit.catch(() => undefined);
							await this.occupyPool(reserve);
							this.lose(commit);
							throw Object.assign(new Error("Connection closed: the COMMIT answer was lost"), {
								code: "ERR_MYSQL_CONNECTION_CLOSED",
							});
						}
						return this.recorded(connection, query, values);
					},
					release: () => later(() => connection.release()),
					close: () => later(() => connection.close()),
				};
			},
=======
			reserve: reserve
				? async () => {
						const connection = await reserve();
						let target = false;
						// The held COMMIT's connection closes once that COMMIT has ended: the store's close() of it does not
						// wait, as a close of a connection that is gone does not.
						let closeAfter: Promise<unknown> | undefined;
						return {
							unsafe: async (query, values) => {
								if (/^\s*START TRANSACTION\b/i.test(query)) target = false;
								if (this.takesRowLock(query)) target = true;
								if (target && query === "COMMIT") {
									target = false;
									// The transaction stays open on the server, its locks held, until the hold ends; then it commits.
									const commit = this.#gate.promise.then(() => connection.unsafe(query, values));
									closeAfter = commit.catch(() => undefined);
									if (this.fillPool) await this.occupyPool(reserve);
									this.lose(commit);
									throw Object.assign(new Error("Connection closed: the COMMIT answer was lost"), {
										code: "ERR_MYSQL_CONNECTION_CLOSED",
									});
								}
								return this.recorded(connection, query, values);
							},
							release: () => connection.release(),
							close: async () => {
								if (!closeAfter) return connection.close();
								void closeAfter.then(() => connection.close());
							},
						};
					}
				: undefined,
>>>>>>> a4f6785f90c4e8aacdc1ae79bb49de95f599fa5f
		};
	}
}

/**
 * Give the store's connections opened from now on a lock wait default of {@link SHORT_LOCK_WAIT_SECONDS}, as a
 * deployment may; returns what puts the server's default back.
 */
async function shortenLockWaits(db: LeaseDb): Promise<() => Promise<void>> {
	if (db.adapter === "postgres") {
		const [row] = await db.sql("SELECT current_database() AS name");
		const name = String(row?.name);
		await db.sql(`ALTER DATABASE "${name}" SET lock_timeout = '${SHORT_LOCK_WAIT_SECONDS}s'`);
		return async () => {
			await db.sql(`ALTER DATABASE "${name}" RESET lock_timeout`);
		};
	}
	const [row] = await db.sql("SELECT @@GLOBAL.innodb_lock_wait_timeout AS seconds");
	const seconds = Number(row?.seconds);
	await db.sql(`SET GLOBAL innodb_lock_wait_timeout = ${SHORT_LOCK_WAIT_SECONDS}`);
	return async () => {
		await db.sql(`SET GLOBAL innodb_lock_wait_timeout = ${seconds}`);
	};
}

interface DeadCommitRun {
	/** The batch's settlement: `resolved`, or the name of the error it rejected with. */
	batch: string;
	/** Whether the batch settled before the hold ended. */
	settledWhileHeld: boolean;
	/**
	 * When the batch settled: `the store's bound` when it took at most {@link STORE_WAIT_MS} and
	 * {@link SETTLE_SLACK_MS} from the store hearing that its COMMIT answer was lost, else how many milliseconds.
	 */
	settledWithin: string;
	/** Plain reads of the session's rows by the store's client that showed the state from before the held COMMIT. */
	readsWhileHeld: string[];
	/** The batch's ids in the store while the COMMIT was held, and once it ended. */
	storedWhileHeld: string;
	storedAfter: string;
	/** The batch's ids in memory once the batch settled. */
	inMemory: string;
	/** The flush of the next entry, after the hold ended, and the batch's ids in memory and in the store then. */
	nextWrite: string;
	inMemoryAfterNextWrite: string;
	storedAfterNextWrite: string;
	/** The names of the errors the manager reported to its persistence observers. */
	reported: string[];
	/**
	 * With `foreignAppend`, the record another writer appended after the batch landed, parented on the batch's last
	 * record: whether the manager holds it after the next write, which entry is its parent then, and whether the store
	 * holds it.
	 */
	foreign?: { inMemory: boolean; parent: string; stored: boolean };
	/**
	 * With the `create` target, the entry from before the batch, which the held insert writes: in the store while the
	 * COMMIT was held, and once it ended.
	 */
	created?: { whileHeld: string; after: string };
	/**
	 * With the `create` target, after the next write: how many entries the batch's callback added (none, when the
	 * batch's opening write failed), how many times the store holds each of the session's entries (the one from before
	 * the batch, then the next write's), and whether memory holds both.
	 */
	afterNextWrite?: { batchEntries: number; storedTimes: number[]; inMemory: string };
	/** With a {@link Control}, each read of the session's rows the store's client sent after the lost answer. */
	rowReads?: RowRead[];
	/** With a full-read {@link Control}, how many rows the control's read returned. */
	controlRows?: number;
	/**
	 * With a {@link Pool}, how many connections the test took from the store's pool, and whether the store's client
	 * sent any statement naming the session after the lost answer while the server held the COMMIT.
	 */
	pool?: { taken: number; storeSentWhileHeld: boolean };
	/**
	 * With a pool hold of its own length: the statements naming the session the store's client sent while held, when
	 * the pool gave its connections back and when the hold ended, both in ms after the lost answer.
	 */
	late?: { sent: string[]; poolFreedAtMs: number | undefined; endedMs: number | undefined };
	/** With a read-back delay, how many reads showed the held write. */
	readbacks?: number;
	/**
	 * With `reload`, the reload of the session's own file once the hold ended, before the next write: how it settled,
	 * and the batch's ids in memory and in the store then.
	 */
	reloaded?: { result: string; inMemory: string; stored: string };
}

interface DeadCommitOptions {
	foreignAppend?: boolean;
	target?: HoldTarget;
	control?: Control;
	pool?: Pool;
	/** Keep the COMMIT held for all of `heldMs`, even once the batch settled. */
	holdFull?: boolean;
	/** How long the full pool keeps its connections, from when it took them (see {@link CommitHold.poolHoldMs}). */
	poolHoldMs?: number;
	/** How long the answer of the first read that shows the held write waits (see {@link CommitHold.readbackDelayMs}). */
	readbackDelay?: number;
	/** Reload the session's own file once the hold ended, before the next write (see {@link DeadCommitRun.reloaded}). */
	reload?: boolean;
	/** Whether the store claims sessions (it does by default). */
	claims?: boolean;
}

/** The id of the record {@link appendForeignChild} appends. */
const FOREIGN_ID = "f0e1d2c3";

/**
 * As an older build, which claims nothing, does: append a user turn with id {@link FOREIGN_ID}, parented on `parentId`,
 * to the session at `file`.
 */
async function appendForeignChild(db: LeaseDb, file: string, parentId: string): Promise<void> {
	const older = await db.open({ claims: false });
	const writer = older.openWriter(file);
	const message = userTurn("another writer's turn");
	await writer.append(
		`${JSON.stringify({ type: "message", id: FOREIGN_ID, parentId, timestamp: "2026-11-17T00:00:09.000Z", message })}\n`,
	);
	await writer.close();
	await older.drain();
}

/**
 * {@link deadCommitOnce}, run again when a hold meant to end inside the store's wait (`heldMs` shorter than
 * {@link STORE_WAIT_MS}) ended after {@link HELD_END_MAX_MS}. This process ends the hold, and the store's wait is
 * wall-clock time, so a stall of this process, or of the server's COMMIT, can end the hold after the store stopped
 * waiting. The store then rightly leaves the write's outcome unknown, and the run does not test its case. A case
 * fails when none of its {@link HELD_ATTEMPTS} runs ended the hold in time.
 */
async function deadCommit(
	adapter: "postgres" | "mysql",
	url: string,
	lockWait: LockWait,
	heldMs: number,
	options: DeadCommitOptions = {},
): Promise<DeadCommitRun> {
	const late: number[] = [];
	for (;;) {
		const { run, endedMs } = await deadCommitOnce(adapter, url, lockWait, heldMs, options);
		if (heldMs >= STORE_WAIT_MS || endedMs <= HELD_END_MAX_MS) return run;
		late.push(Math.round(endedMs));
		if (late.length === HELD_ATTEMPTS) {
			const ends = late.join(", ");
			throw new Error(`the hold ended past the store's wait in every run: ${ends} ms after the lost answer`);
		}
	}
}

async function deadCommitOnce(
	adapter: "postgres" | "mysql",
	url: string,
	lockWait: LockWait,
	heldMs: number,
	{
		foreignAppend = false,
		target = "rewrite",
		control,
		pool,
		holdFull = false,
		poolHoldMs,
		readbackDelay,
		reload = false,
		claims = true,
	}: DeadCommitOptions,
): Promise<{ run: DeadCommitRun; endedMs: number; settledMs: number }> {
	const temp = TempDir.createSync("@omp-batch-dead-commit-");
	await using cleanup = new AsyncDisposableStack();
	cleanup.defer(() => temp.removeSync());
	useAgentDir(cleanup, temp.join("agent"));
	const db = await openLeaseDb(adapter, url);
	cleanup.defer(() => db[Symbol.asyncDispose]());
	if (lockWait === "short") cleanup.defer(await shortenLockWaits(db));
	const hold = adapter === "postgres" ? new PostgresHold(db, target) : new MysqlHold(db, target);
	if (control === "late-answer") hold.answerDelayMs = LATE_ANSWER_MS;
	hold.readbackDelayMs = readbackDelay ?? 0;
	if (pool === "full") {
		hold.fillPool = true;
		if (poolHoldMs !== undefined) hold.poolHoldMs = poolHoldMs;
		cleanup.defer(() => hold.poolFreed);
	}
	// One connection wider than deployed: the held transaction keeps its connection until it commits, where a lost
	// connection would have left the store's pool.
	const storage: SqlSessionStorage = await db.open({
		claims,
		lease: STILL,
		wrap: client => hold.wrap(client),
		poolMax: SESSION_SQL_POOL_MAX + 1,
	});
	cleanup.defer(() => hold.dispose());
	await hold.install();
	const cwd = temp.join("project");
	fs.mkdirSync(cwd, { recursive: true });
	const manager = SessionManager.create(cwd, SessionManager.getDefaultSessionDir(cwd, undefined, storage), storage, {
		suppressBreadcrumb: true,
	});
	cleanup.defer(() => manager.close().catch(() => undefined));
	const reported: string[] = [];
	manager.onPersistenceError(error => reported.push(error.name));
	manager.appendMessage(userTurn("before the batch"));
	await manager.flush();
	const file = manager.getSessionFile();
	if (!file) throw new Error("the session has no file");
	const preBatchLeaf = manager.getEntries().at(-1)?.id;

	await hold.arm(file);
	let ids: string[] = [];
	let settled = false;
	let settledMs = 0;
	const batch = outcome(
		manager.appendEntriesAtomically(() => {
			ids = [manager.appendMessage(userTurn("batch one")), manager.appendMessage(userTurn("batch two"))];
		}),
	).finally(() => {
		settled = true;
		settledMs = hold.sinceLost();
	});
	await Promise.race([
		hold.lost,
		batch.then(result => {
			throw new Error(`the batch settled (${described(result)}) before its COMMIT was held`);
		}),
	]);
	let controlRows: number | undefined;
	if (control === "read-before-end") await hold.readRow();
	if (control === "full-read-before-end") controlRows = await hold.readFull();
	await until(() => (settled && !holdFull) || hold.sinceLost() >= heldMs, heldMs + 5_000, { pollMs: 10 });
	const settledWhileHeld = settled;
	const storedWhileHeld = await storedIds(db, file, ids);
	const preBatch = preBatchLeaf === undefined ? [] : [preBatchLeaf];
	const createdWhileHeld = await storedIds(db, file, preBatch);
	await hold.release(async () => {
		if (control === "full-read-in-release") controlRows = await hold.readFull();
	});
	const storedAfter = await storedIds(db, file, ids);
	const createdAfter = await storedIds(db, file, preBatch);
	const result = await batch;
	// The hold has done its work. A store refuses to start on a table that carries a trigger, so PostgreSQL's trigger
	// goes before another store (the older writer's) opens the table.
	await hold.dispose();
	const inMemory = memoryIds(manager, ids);
	let reloaded: DeadCommitRun["reloaded"];
	if (reload) {
		const settledAs = described(await outcome(manager.setSessionFile(file)));
		reloaded = { result: settledAs, inMemory: memoryIds(manager, ids), stored: await storedIds(db, file, ids) };
	}
	if (foreignAppend) await appendForeignChild(db, file, ids[1] ?? "");
	const nextId = manager.appendMessage(userTurn("after the batch"));
	const nextWrite = described(await outcome(manager.flush()));
	const run: DeadCommitRun = {
		batch: described(result),
		settledWhileHeld,
		settledWithin: settledMs <= STORE_WAIT_MS + SETTLE_SLACK_MS ? "the store's bound" : `${Math.round(settledMs)} ms`,
		readsWhileHeld: hold.readsWhileHeld,
		storedWhileHeld,
		storedAfter,
		inMemory,
		nextWrite,
		inMemoryAfterNextWrite: memoryIds(manager, ids),
		storedAfterNextWrite: await storedIds(db, file, ids),
		reported,
	};
	if (control) run.rowReads = hold.rowReads;
	if (controlRows !== undefined) run.controlRows = controlRows;
	if (pool) run.pool = { taken: hold.poolTaken, storeSentWhileHeld: hold.storeSentWhileHeld > 0 };
	if (poolHoldMs !== undefined) {
		run.late = { sent: hold.sentWhileHeldQueries, poolFreedAtMs: hold.poolFreedAtMs, endedMs: hold.endedMs };
	}
	if (readbackDelay !== undefined) run.readbacks = hold.readbacks;
	if (reloaded) run.reloaded = reloaded;
	if (target === "create") {
		run.created = { whileHeld: createdWhileHeld, after: createdAfter };
		const content = (await db.row(file))?.content ?? "";
		const own = [...preBatch, nextId];
		run.afterNextWrite = {
			batchEntries: ids.length,
			storedTimes: own.map(id => content.split(`"id":${JSON.stringify(id)}`).length - 1),
			inMemory: memoryIds(manager, own),
		};
	}
	if (foreignAppend) {
		const kept = manager.getEntries().find(entry => entry.id === FOREIGN_ID);
		const parent = kept?.parentId;
		run.foreign = {
			inMemory: kept !== undefined,
			parent:
				parent === preBatchLeaf
					? "the entry before the batch"
					: ids.includes(parent ?? "")
						? "a batch record"
						: String(parent),
			stored: (await storedIds(db, file, [FOREIGN_ID])) === "all",
		};
	}
	return { run, endedMs: hold.endedMs ?? Number.POSITIVE_INFINITY, settledMs };
}

/** How long the held COMMIT of {@link deadCommitOnce}'s read-back rows lasts: it ends inside the store's wait. */
const READBACK_HELD_MS = 1_500;
/** How long the answer of the read-back waits in its row: past the store's deadline. */
const READBACK_DELAY_MS = 6_500;
/** How long the statements of {@link lateConnectionStatements} are collected once the pool gave its connections back. */
const LATE_WATCH_MS = 350;
/** How long {@link lateConnectionStatements}'s control keeps the pool full: the store's wait gets a connection in time. */
const IN_TIME_POOL_MS = 1_000;

/**
 * The statements the store sends once the batch's first write lost its COMMIT's answer while the server holds the
 * COMMIT. Every other connection of the store's pool is taken, and the list holds what was sent after the pool gave
 * them back: on PostgreSQL what the store's client sent, on MySQL each transaction opening, version read and ROLLBACK
 * the server's general log shows. With `full` the pool gives them back past the store's deadline; without it, after
 * {@link IN_TIME_POOL_MS}, in time for the store's wait, so the control sees the wait's statements after the general
 * log's baseline, whenever the server logs them.
 */
async function lateConnectionStatements(
	adapter: "postgres" | "mysql",
	url: string,
	{ full, claims }: { full: boolean; claims: boolean },
): Promise<string[]> {
	await using cleanup = new AsyncDisposableStack();
	const temp = TempDir.createSync("@omp-batch-late-connection-");
	cleanup.defer(() => temp.removeSync());
	useAgentDir(cleanup, temp.join("agent"));
	const db = await openLeaseDb(adapter, url);
	cleanup.defer(() => db[Symbol.asyncDispose]());
	const hold = adapter === "postgres" ? new PostgresHold(db, "create") : new MysqlHold(db, "create");
	hold.fillPool = true;
	if (!full) hold.poolHoldMs = IN_TIME_POOL_MS;
	const storage = await db.open({
		claims,
		lease: STILL,
		wrap: client => hold.wrap(client),
		poolMax: SESSION_SQL_POOL_MAX + 1,
	});
	await hold.install();
	cleanup.defer(() => hold.dispose());
	const cwd = temp.join("project");
	fs.mkdirSync(cwd, { recursive: true });
	const manager = SessionManager.create(cwd, SessionManager.getDefaultSessionDir(cwd, undefined, storage), storage, {
		suppressBreadcrumb: true,
	});
	cleanup.defer(() => manager.close().catch(() => undefined));
	manager.appendMessage(userTurn("before the batch"));
	await manager.flush();
	const file = manager.getSessionFile();
	if (!file) throw new Error("UNKNOWN: the session has no file");
	await hold.arm(file);
	if (adapter === "mysql") {
		await db.sql("SET GLOBAL log_output = 'TABLE'");
		await db.sql("SET GLOBAL general_log = ON");
		cleanup.defer(async () => {
			await db.sql("SET GLOBAL general_log = OFF");
		});
	}
	const logged = async (): Promise<string[]> =>
		(
			await db.sql(
				"SELECT argument FROM mysql.general_log WHERE CONVERT(argument USING utf8mb4) REGEXP " +
					"'^(BEGIN|START TRANSACTION|SELECT VERSION[(][)] AS version|ROLLBACK)( |$)' ORDER BY event_time",
			)
		).map(row => String(row.argument));
	const batch = outcome(
		manager.appendEntriesAtomically(() => {
			manager.appendMessage(userTurn("batch one"));
			manager.appendMessage(userTurn("batch two"));
		}),
	);
	await Promise.race([
		hold.lost,
		batch.then(result => {
			throw new Error(`UNKNOWN: the batch settled (${described(result)}) before its COMMIT was held`);
		}),
	]);
	try {
		const baseline = adapter === "mysql" ? (await logged()).length : 0;
		let before = 0;
		if (!full) {
			if (hold.poolTaken !== SESSION_SQL_POOL_MAX) {
				throw new Error(`UNKNOWN: the pool was not full (${hold.poolTaken} taken)`);
			}
			await hold.poolFreed;
		} else {
			const first = await Promise.race([
				batch.then(described),
				hold.poolFreed.then(() => "the pool came back first"),
			]);
			if (first !== "SessionPersistenceIndeterminateError" || hold.poolTaken !== SESSION_SQL_POOL_MAX) {
				throw new Error(`UNKNOWN: the batch did not fail with the pool full (${first}, ${hold.poolTaken} taken)`);
			}
			before = hold.observedSql.length;
			await hold.poolFreed;
		}
		await Bun.sleep(LATE_WATCH_MS);
		return adapter === "mysql" ? (await logged()).slice(baseline) : hold.observedSql.slice(before);
	} finally {
		await hold.release();
		await batch;
	}
}

for (const { adapter, url } of LEASE_BACKENDS) {
	if (adapter === "sqlite") continue;
	describe.skipIf(!url)(`an atomic batch whose COMMIT answer is lost while the server runs it (${adapter})`, () => {
		// A COMMIT that ends within the store's bound: with the short lock waits alone (see the header).
		it(
			"settles as the server settled it, with no read before the COMMIT ended (short lock waits)",
			async () => {
				// If this regresses, the store reads the session back while the lost transaction still holds its
				// COMMIT, finds none of the batch, and fails the batch; the batch then lands, and the next recovery
				// takes its records in: the API reported a failure for a batch that is stored.
				const run = await deadCommit(adapter, url ?? "", "short", HELD_MS);
				expect(run).toEqual({
					batch: "resolved",
					settledWhileHeld: false,
					settledWithin: "the store's bound",
					readsWhileHeld: [],
					storedWhileHeld: "none",
					storedAfter: "all",
					inMemory: "all",
					nextWrite: "resolved",
					inMemoryAfterNextWrite: "all",
					storedAfterNextWrite: "all",
					reported: [],
				});
			},
			TIMEOUT,
		);

		it(
			"settles a lost COMMIT of the session's first write as the server settled it, with no read before it ended (short lock waits)",
			async () => {
				// If this regresses, the store's wait for the lost transaction does not see the row that transaction
				// inserted, so it reads the session back while the insert's COMMIT is still held, finds no row, and
				// fails the write that then lands; the batch fails with it.
				const run = await deadCommit(adapter, url ?? "", "short", HELD_MS, { target: "create" });
				expect({
					batch: run.batch,
					settledWhileHeld: run.settledWhileHeld,
					readsWhileHeld: run.readsWhileHeld,
					created: run.created,
					inMemory: run.inMemory,
					nextWrite: run.nextWrite,
					inMemoryAfterNextWrite: run.inMemoryAfterNextWrite,
					storedAfterNextWrite: run.storedAfterNextWrite,
					reported: run.reported,
				}).toEqual({
					batch: "resolved",
					settledWhileHeld: false,
					readsWhileHeld: [],
					created: { whileHeld: "none", after: "all" },
					inMemory: "all",
					nextWrite: "resolved",
					inMemoryAfterNextWrite: "all",
					storedAfterNextWrite: "all",
					reported: [],
				});
			},
			TIMEOUT,
		);

		// A COMMIT that outlasts the store's bound: with the server's lock waits, and with the short ones.
		for (const lockWait of ["short", "default"] as const) {
			it(
				`fails as indeterminate within the store's bound, and never takes the batch in, when the COMMIT outlasts it (${lockWait} lock waits)`,
				async () => {
					// If this regresses, the batch waits as long as the lost COMMIT does, or reads the session back
					// before it ended and decides from that read; or, once the batch appears, the next write's recovery
					// takes its records in as another writer's.
					const run = await deadCommit(adapter, url ?? "", lockWait, OUTLASTING_MS);
					expect(run).toEqual({
						batch: "SessionPersistenceIndeterminateError",
						settledWhileHeld: true,
						settledWithin: "the store's bound",
						readsWhileHeld: [],
						storedWhileHeld: "none",
						storedAfter: "all",
						inMemory: "none",
						nextWrite: "resolved",
						inMemoryAfterNextWrite: "none",
						storedAfterNextWrite: "none",
						reported: ["SessionWriteOutcomeUnknownError"],
					});
				},
				TIMEOUT,
			);

			it(
				`fails as indeterminate within the store's bound when the COMMIT of the session's first write outlasts it, and its next write lands (${lockWait} lock waits)`,
				async () => {
					// If this regresses, the batch's opening repairs the session at once: that write waits for the held
					// insert's lock past the store's bound, up to the server's lock wait. Or the next write, which
					// expects no file, finds the landed insert and fails, every time: the session saves nothing more.
					const run = await deadCommit(adapter, url ?? "", lockWait, OUTLASTING_MS, { target: "create" });
					expect({
						batch: run.batch,
						settledWhileHeld: run.settledWhileHeld,
						settledWithin: run.settledWithin,
						readsWhileHeld: run.readsWhileHeld,
						created: run.created,
						reported: run.reported,
						nextWrite: run.nextWrite,
						afterNextWrite: run.afterNextWrite,
					}).toEqual({
						batch: "SessionPersistenceIndeterminateError",
						settledWhileHeld: true,
						settledWithin: "the store's bound",
						readsWhileHeld: [],
						created: { whileHeld: "none", after: "all" },
						reported: ["SessionWriteOutcomeUnknownError"],
						nextWrite: "resolved",
						afterNextWrite: { batchEntries: 0, storedTimes: [1, 1], inMemory: "all" },
					});
				},
				TIMEOUT,
			);
		}

		it(
			"fails as indeterminate within the store's bound when the COMMIT of the session's first write outlasts it, and its next write lands, on a store that does not claim sessions",
			async () => {
				// If this regresses, the manager keeps no record of what its unanswered first write sent where the store
				// claims no session: the next write, which expects no file, finds the landed insert and fails, every
				// time, and the session saves nothing more.
				const run = await deadCommit(adapter, url ?? "", "short", OUTLASTING_MS, {
					target: "create",
					claims: false,
				});
				expect({
					batch: run.batch,
					settledWithin: run.settledWithin,
					readsWhileHeld: run.readsWhileHeld,
					created: run.created,
					nextWrite: run.nextWrite,
					afterNextWrite: run.afterNextWrite,
				}).toEqual({
					batch: "SessionPersistenceIndeterminateError",
					settledWithin: "the store's bound",
					readsWhileHeld: [],
					created: { whileHeld: "none", after: "all" },
					nextWrite: "resolved",
					afterNextWrite: { batchEntries: 0, storedTimes: [1, 1], inMemory: "all" },
				});
			},
			TIMEOUT,
		);

		// The store's bound covers its wait for a connection: a full pool does not hold the batch past it.
		for (const pool of ["normal", "full"] as const) {
			it(
				`fails as indeterminate within the store's bound when the COMMIT of the session's first write outlasts it, with a ${pool} connection pool`,
				async () => {
					// If this regresses, the store's wait for the lost transaction first waits for a connection of a full
					// pool, outside its bound, and the batch settles only once a connection comes back.
					const run = await deadCommit(adapter, url ?? "", "short", OUTLASTING_MS, { target: "create", pool });
					expect({
						batch: run.batch,
						settledWhileHeld: run.settledWhileHeld,
						settledWithin: run.settledWithin,
						readsWhileHeld: run.readsWhileHeld,
						created: run.created,
						reported: run.reported,
						nextWrite: run.nextWrite,
						pool: run.pool,
					}).toEqual({
						batch: "SessionPersistenceIndeterminateError",
						settledWhileHeld: true,
						settledWithin: "the store's bound",
						readsWhileHeld: [],
						created: { whileHeld: "none", after: "all" },
						reported: ["SessionWriteOutcomeUnknownError"],
						nextWrite: "resolved",
						// With every other connection taken, the store's wait got none while the server held the COMMIT:
						// it sent nothing then. With a normal pool, its wait ran on the server then.
						pool:
							pool === "full"
								? { taken: SESSION_SQL_POOL_MAX, storeSentWhileHeld: false }
								: { taken: 0, storeSentWhileHeld: true },
					});
				},
				TIMEOUT,
			);
		}

		it(
			"sends nothing on a connection the full pool gives back past the store's deadline, while the server still holds the COMMIT",
			async () => {
				// If this regresses, the store's wait for the lost transaction, once its connection comes back past its
				// deadline, still sends its statements on the session while the server holds the COMMIT.
				const run = await deadCommit(adapter, url ?? "", "short", OUTLASTING_MS, {
					target: "create",
					pool: "full",
					poolHoldMs: STORE_WAIT_MS + 1_000,
					holdFull: true,
				});
				const freed = run.late?.poolFreedAtMs;
				const ended = run.late?.endedMs;
				if (freed === undefined || ended === undefined || !(freed > STORE_WAIT_MS && freed < ended)) {
					throw new Error(
						`UNKNOWN: the pool did not come back past the deadline and before the hold ended (${JSON.stringify(run.late)})`,
					);
				}
				expect({
					batch: run.batch,
					settledWithin: run.settledWithin,
					pool: run.pool,
					sent: run.late?.sent,
				}).toEqual({
					batch: "SessionPersistenceIndeterminateError",
					settledWithin: "the store's bound",
					pool: { taken: SESSION_SQL_POOL_MAX, storeSentWhileHeld: false },
					sent: [],
				});
			},
			TIMEOUT,
		);

		// One deadline covers the store's wait and the caller's read-back after it.
		for (const readbackDelay of [0, READBACK_DELAY_MS]) {
			it(
				readbackDelay === 0
					? "control: a COMMIT that ends inside the store's wait, read back at once, settles as the server settled it"
					: "fails as indeterminate at the store's deadline when the read-back after its wait does not answer by then",
				async () => {
					// If this regresses, the caller's read-back after the store's wait runs outside that wait's deadline:
					// the batch settles only when the read-back answers, past the store's bound.
					const observed = await deadCommitOnce(adapter, url ?? "", "short", READBACK_HELD_MS, {
						target: "create",
						readbackDelay,
					});
					if (observed.endedMs > HELD_END_MAX_MS) {
						throw new Error(`UNKNOWN: the hold ended past the store's wait (${Math.round(observed.endedMs)} ms)`);
					}
					if (!observed.run.readbacks) throw new Error("UNKNOWN: no read showed the held write");
					expect({
						batch: observed.run.batch,
						settledWithin: observed.run.settledWithin,
						readsWhileHeld: observed.run.readsWhileHeld,
					}).toEqual({
						batch: readbackDelay === 0 ? "resolved" : "SessionPersistenceIndeterminateError",
						settledWithin: "the store's bound",
						readsWhileHeld: [],
					});
				},
				TIMEOUT,
			);
		}

		// A connection the full pool gives back past the deadline sends no statement at all, not even a transaction's
		// opening, a settings or version read, or a ROLLBACK; for a store that claims sessions and for one that does not.
		for (const claims of adapter === "mysql" ? [true, false] : [true]) {
			const kind = claims ? "a store that claims sessions" : "a store that does not claim sessions";
			it(
				`control: sees the store's wait open a transaction on a connection it gets in time (${kind})`,
				async () => {
					// If this regresses, the check below cannot see a transaction's opening: its empty list proves nothing.
					const sql = await lateConnectionStatements(adapter, url ?? "", { full: false, claims });
					expect(sql.some(statement => /^(BEGIN|START TRANSACTION)/i.test(statement))).toBe(true);
				},
				TIMEOUT,
			);
			it(
				`sends no statement on a connection the full pool gives back past the lost write's deadline (${kind})`,
				async () => {
					// If this regresses, the store's wait still opens a transaction, or reads the server's version, on a
					// connection it got after it stopped waiting.
					expect(await lateConnectionStatements(adapter, url ?? "", { full: true, claims })).toEqual([]);
				},
				TIMEOUT,
			);
		}

		it(
			"never takes a rolled-back batch's landed records in, and re-parents another writer's record on them past them",
			async () => {
				// If this regresses, the recovery of the next write takes the batch's records in as another writer's
				// (memory and store hold them again after the API reported the batch failed), or keeps the other
				// writer's record parented on a record that is gone.
				const run = await deadCommit(adapter, url ?? "", "default", OUTLASTING_MS, { foreignAppend: true });
				expect({
					batch: run.batch,
					nextWrite: run.nextWrite,
					inMemoryAfterNextWrite: run.inMemoryAfterNextWrite,
					storedAfterNextWrite: run.storedAfterNextWrite,
					foreign: run.foreign,
				}).toEqual({
					batch: "SessionPersistenceIndeterminateError",
					nextWrite: "resolved",
					inMemoryAfterNextWrite: "none",
					storedAfterNextWrite: "none",
					foreign: { inMemory: true, parent: "the entry before the batch", stored: true },
				});
			},
			TIMEOUT,
		);

		it(
			"a reload of the session after its rolled-back batch landed takes none of the batch's records in",
			async () => {
				// If this regresses, the reload reads the journal the late COMMIT wrote and makes the batch's records
				// live again, in memory and then in the store, after the API reported the batch failed.
				const run = await deadCommit(adapter, url ?? "", "short", OUTLASTING_MS, { reload: true });
				if (run.storedAfter !== "all") {
					throw new Error(`UNKNOWN: the batch did not land once the hold ended (${run.storedAfter})`);
				}
				expect({
					batch: run.batch,
					reloaded: run.reloaded,
					nextWrite: run.nextWrite,
					inMemoryAfterNextWrite: run.inMemoryAfterNextWrite,
					storedAfterNextWrite: run.storedAfterNextWrite,
				}).toEqual({
					batch: "SessionPersistenceIndeterminateError",
					reloaded: { result: "resolved", inMemory: "none", stored: "none" },
					nextWrite: "resolved",
					inMemoryAfterNextWrite: "none",
					storedAfterNextWrite: "none",
				});
			},
			TIMEOUT,
		);

		// Controls of the check of the reads: it judges each read by what the server returned and by the server's state
		// when it ran, so it sees a read sent while the server holds the COMMIT, a full read too, also once this process
		// began to end the hold; and it does not count a read after the commit whose answer came first.
		it(
			"control: a read of the session's row sent before the hold ended shows no row, and counts as a read while held",
			async () => {
				// If this regresses, the check cannot see a read of the session sent while the server holds the
				// COMMIT: it would pass a store that reads the session back before the write it lost committed.
				const run = await deadCommit(adapter, url ?? "", "short", HELD_MS, {
					target: "create",
					control: "read-before-end",
				});
				expect({
					batch: run.batch,
					readsWhileHeld: run.readsWhileHeld,
					sentWhileHeld: run.rowReads?.filter(read => read.sentWhileHeld),
				}).toEqual({
					batch: "resolved",
					readsWhileHeld: [expect.stringMatching(/^SELECT byte_len FROM \S+ WHERE path = @1$/)],
					sentWhileHeld: [{ sentWhileHeld: true, shows: "before", beforeAnswer: true }],
				});
			},
			TIMEOUT,
		);

		it.each(["full-read-before-end", "full-read-in-release"] as const)(
			"control: a read of the whole transcript before the server can commit shows no row, and counts as a read while held (%s)",
			async control => {
				// If this regresses, the check judges a full read by when this process began to end the hold, not by
				// what the server returned: it would pass a store that reads the whole transcript back while the server
				// still holds the COMMIT of the session's first write.
				const run = await deadCommit(adapter, url ?? "", "short", HELD_MS, { target: "create", control });
				expect({
					batch: run.batch,
					created: run.created,
					controlRows: run.controlRows,
					readsWhileHeld: run.readsWhileHeld,
				}).toEqual({
					batch: "resolved",
					created: { whileHeld: "none", after: "all" },
					controlRows: 0,
					readsWhileHeld: [expect.stringMatching(/^SELECT 0 AS kind, 0 AS start_offset, content, /)],
				});
			},
			TIMEOUT,
		);

		it(
			"control: a read that shows the committed write before this process gets the COMMIT's answer is no read while held",
			async () => {
				// If this regresses, the check counts the store's read after the server committed as a read while held
				// whenever the COMMIT's answer reaches this process late, as under load: a false failure.
				const run = await deadCommit(adapter, url ?? "", "short", HELD_MS, {
					target: "create",
					control: "late-answer",
				});
				const beforeAnswer = run.rowReads?.filter(read => read.beforeAnswer) ?? [];
				if (!beforeAnswer.some(read => read.shows === "write")) {
					throw new Error(
						`UNKNOWN: the store answered no read that shows the write before the late COMMIT answer (${JSON.stringify(beforeAnswer)})`,
					);
				}
				expect({
					batch: run.batch,
					readsWhileHeld: run.readsWhileHeld,
					sentWhileHeld: beforeAnswer.filter(read => read.sentWhileHeld),
				}).toEqual({
					batch: "resolved",
					readsWhileHeld: [],
					sentWhileHeld: [],
				});
			},
			TIMEOUT,
		);
	});
}

// MySQL 5.7, where the store claims no session: its wait for a lost write reads the server's version first.
const legacyUrl = process.env.OMP_TEST_SQL_MYSQL57_URL;
describe.skipIf(!legacyUrl)("a lost COMMIT on MySQL 5.7, with a store that does not claim sessions", () => {
	it(
		"control: sees the store's wait open a transaction on a connection it gets in time",
		async () => {
			const sql = await lateConnectionStatements("mysql", legacyUrl ?? "", { full: false, claims: false });
			expect(sql.some(statement => /^(BEGIN|START TRANSACTION)/i.test(statement))).toBe(true);
		},
		TIMEOUT,
	);
	it(
		"sends no statement on a connection the full pool gives back past the lost write's deadline",
		async () => {
			// If this regresses, the store's wait reads the server's version, or opens a transaction, on a connection it
			// got after it stopped waiting.
			expect(await lateConnectionStatements("mysql", legacyUrl ?? "", { full: true, claims: false })).toEqual([]);
		},
		TIMEOUT,
	);
});

// A client without reserve() is refused at start-up on MySQL and MariaDB: every journal write runs on a reserved
// connection, its COMMIT handed over by the store (r6 section 4). The refusal's row is in
// sql-session-postgres-transaction.test.ts ("a MySQL or MariaDB client must provide reserve()").

describe("an atomic batch whose COMMIT answer is lost (sqlite)", () => {
	for (const landed of [true, false]) {
		it(
			`the store's ROLLBACK is the next statement on the transaction's connection, so no COMMIT lands after a read-back (COMMIT ${landed ? "ran" : "never ran"})`,
			async () => {
				// If this regresses, a SQLite batch can be read back before its COMMIT ends, as on a server.
				const temp = TempDir.createSync("@omp-batch-dead-commit-sqlite-");
				await using cleanup = new AsyncDisposableStack();
				cleanup.defer(() => temp.removeSync());
				useAgentDir(cleanup, temp.join("agent"));
				const db = await openLeaseDb("sqlite", "sqlite");
				cleanup.defer(() => db[Symbol.asyncDispose]());
				let file: string | undefined;
				let open = false;
				let target = false;
				// Whether the open transaction wrote a row yet: a row lock after that is the read of the revision the
				// write leaves, no check (see `marksTarget`).
				let wrote = false;
				let lost = false;
				let next: string | undefined;
				let connection: SqlSessionStorageClient | undefined;
				const storage = await db.open({
					lease: STILL,
					wrap: client => {
						connection = client;
						return {
							options: client.options,
							transaction: callback => client.transaction(callback),
							end: () => client.end?.() ?? Promise.resolve(),
							unsafe: async (query, values) => {
								if (lost && next === undefined) next = query;
								if (query === "BEGIN IMMEDIATE") {
									open = true;
									target = false;
									wrote = false;
								} else if (open && writesRows(query)) {
									wrote = true;
								} else if (open && !wrote && file && ROW_LOCK.test(query) && query.includes(db.table)) {
									target = (values ?? []).includes(file);
								} else if (open && (query === "COMMIT" || query === "ROLLBACK")) {
									open = false;
									if (query === "COMMIT" && target) {
										file = undefined;
										if (landed) await client.unsafe(query, values);
										lost = true;
										throw new Error("the COMMIT answer was lost");
									}
								}
								return client.unsafe(query, values);
							},
						};
					},
				});
				const raw = connection;
				if (!raw) throw new Error("the store opened no client");
				const cwd = temp.join("project");
				fs.mkdirSync(cwd, { recursive: true });
				const manager = SessionManager.create(
					cwd,
					SessionManager.getDefaultSessionDir(cwd, undefined, storage),
					storage,
					{ suppressBreadcrumb: true },
				);
				cleanup.defer(() => manager.close().catch(() => undefined));
				manager.appendMessage(userTurn("before the batch"));
				await manager.flush();
				const sessionFile = manager.getSessionFile();
				if (!sessionFile) throw new Error("the session has no file");
				file = sessionFile;
				let ids: string[] = [];
				const result = await outcome(
					manager.appendEntriesAtomically(() => {
						ids = [manager.appendMessage(userTurn("batch one")), manager.appendMessage(userTurn("batch two"))];
					}),
				);
				// A COMMIT that never ran, sent once the batch settled: the transaction is no longer there to commit.
				const late = landed ? undefined : await outcome(Promise.resolve(raw.unsafe("COMMIT")));
				const lateCommit = late === undefined ? "not sent" : late.ok ? "committed" : "refused";
				expect({
					lost,
					next,
					lateCommit,
					// Whether the batch rejected, not with what: the class of the lost COMMIT's error is the client's
					// (a store may give it back as it came, or wrapped).
					batch: result.ok ? "resolved" : "rejected",
					stored: await storedIds(db, sessionFile, ids),
					inMemory: memoryIds(manager, ids),
				}).toEqual({
					lost: true,
					next: "ROLLBACK",
					lateCommit: landed ? "not sent" : "refused",
					batch: landed ? "resolved" : "rejected",
					stored: landed ? "all" : "none",
					inMemory: landed ? "all" : "none",
				});
			},
			TIMEOUT,
		);
	}
});
