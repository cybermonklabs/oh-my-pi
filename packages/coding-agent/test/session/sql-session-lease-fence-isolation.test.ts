/**
 * A fenced write's lease check on MySQL and MariaDB, on a server whose connections run at READ COMMITTED or at
 * REPEATABLE READ. The check of a session no store holds reads its lease row with a share lock: an absent row's gap,
 * and another holder's stale row, must stay locked until the write commits, so another store's claim of the session
 * lands after the write, or is refused, and never while the write is open. A level the store sets for the write must
 * not outlast the write on the connection it gives back to the pool, nor may a transaction, and a write that committed
 * runs once, whatever giving that connection back answers.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { SessionLeaseLostError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type {
	SqlSessionStorage,
	SqlSessionStorageClient,
	SqlSessionStorageReservedConnection,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import type { MySqlTestIsolation } from "../helpers/sql-session-storage";
import {
	type GatedClient,
	gatedClient,
	type LeaseDb,
	openLeaseDb,
	ROW_LEASE_BACKENDS,
	STILL,
	transcript,
} from "./sql-session-lease-fixture";

// The bound on the wait for the claim to answer or to wait for a lock; past it the case fails.
const CLAIM_SETTLE_MS = 20_000;
// A claim's own bound on its lock waits and retries (the store's default).
const CLAIM_BOUND_MS = 5_000;

/**
 * Whether a statement on the server waits for a lock while it writes `db`'s lease table: a transaction the InnoDB
 * transaction list shows in `LOCK WAIT` on it (MariaDB shows the claim's insert there), or a statement on the table
 * that the process list shows running for a second or more. MySQL 8.4 lists the claim's waiting insert only in the
 * process list, and in these cases nothing else on the lease table runs that long but a wait for a lock. Columns are
 * named by alias, so the rows' keys do not depend on how the server spells the views' columns.
 */
async function claimWaits(db: LeaseDb): Promise<boolean> {
	const waits = await db.sql(
		"SELECT trx_query AS query FROM information_schema.INNODB_TRX WHERE trx_state = 'LOCK WAIT'",
	);
	const running = await db.sql(
		"SELECT INFO AS query FROM information_schema.PROCESSLIST WHERE COMMAND IN ('Query', 'Execute') AND TIME >= 1",
	);
	return [...waits, ...running].some(row => String(row.query ?? "").includes(db.leaseTable));
}

/** What the server's transactions and sessions do, for the message of a case whose claim never settled. */
async function serverActivity(db: LeaseDb): Promise<string> {
	const transactions = await db.sql(
		"SELECT trx_mysql_thread_id AS thread, trx_state AS state, trx_query AS query FROM information_schema.INNODB_TRX",
	);
	const sessions = await db.sql(
		"SELECT ID AS id, COMMAND AS command, TIME AS time, STATE AS state, INFO AS info " +
			"FROM information_schema.PROCESSLIST WHERE COMMAND <> 'Sleep'",
	);
	return JSON.stringify({ transactions, sessions });
}

/**
 * An error whose `message` throws a retryable error (MySQL's 1213) when read, as a client's wrapper can make it: the
 * store must give it, as the error of a connection's cleanup, no way out of that cleanup.
 */
function unreadableError(): Error {
	const error = new Error();
	Object.defineProperty(error, "message", {
		get(): string {
			throw Object.assign(new Error("the error's message could not be read"), { errno: 1213 });
		},
	});
	return Object.assign(error, { errno: 1213 });
}

/** Server and pool behaviours that cases give {@link atLevel}'s connections. */
interface Faults {
	/**
	 * Each connection ends a `COMMIT` or a `ROLLBACK` with a new transaction (`completion_type` CHAIN, as a server's
	 * or a login's default can set it). A connection that ran a lease check, as the store gives it back, inserts a
	 * row on its own, as the pool's next caller could, and `chain` gets whether another connection sees that row at
	 * once: it does only when no transaction was open.
	 */
	chain?: (autocommitted: boolean) => void;
	/**
	 * The first connection that ran a lease check is refused when the store gives it back, with a retryable error,
	 * and its `close()` then throws one too, before it returns a promise; reading either one's `message` throws a
	 * retryable error ({@link unreadableError}).
	 */
	refuseRelease?: boolean;
	/**
	 * On a connection that ran a lease check, `ROLLBACK` throws before it returns a promise, an error whose `message`
	 * throws when read ({@link unreadableError}).
	 */
	throwOnRollback?: boolean;
	/** Called at each `COMMIT` on a connection that ran a lease check. */
	committed?: () => void;
}

/**
 * `client` on a server whose connections run at `level`, as a server's or a login's default level would make them:
 * each connection it reserves, the one each of its transactions runs on included, gets `level` for its session
 * before anything else runs on it, so a level the store sets for one transaction applies to that transaction alone.
 * With `next`, a connection that ran a lease check (a share-locking read of `db`'s lease table) runs one more
 * transaction as the store gives it back, as the pool's next caller of that connection would: it reads an id row,
 * another connection changes that row and commits, and it reads the row again. `next` gets the two reads, which differ
 * at READ COMMITTED alone. `faults` adds the server and pool behaviours {@link Faults} names.
 */
function atLevel(
	db: LeaseDb,
	client: SqlSessionStorageClient,
	level: MySqlTestIsolation,
	next?: (reads: string[]) => void,
	faults: Faults = {},
): SqlSessionStorageClient {
	const reserve = client.reserve?.bind(client);
	if (!reserve) throw new Error("these cases need a client with reserve()");
	const isCheck = (query: string): boolean =>
		query.includes(db.leaseTable) && /\b(?:FOR SHARE|LOCK IN SHARE MODE)\b/.test(query);
	let refused = false;
	const levelled = async (): Promise<SqlSessionStorageReservedConnection> => {
		const connection = await reserve();
		try {
			await connection.unsafe(`SET SESSION TRANSACTION ISOLATION LEVEL ${level}`);
			if (faults.chain) await connection.unsafe("SET SESSION completion_type = 'CHAIN'");
		} catch (error) {
			await connection.close();
			throw error;
		}
		return connection;
	};
	const runNext = async (connection: SqlSessionStorageTransaction): Promise<void> => {
		if (!next) return;
		const row = `/isolation/${crypto.randomUUID()}`;
		const query = `SELECT session_id FROM ${db.table}_ids WHERE path = ?`;
		await db.sql(`INSERT INTO ${db.table}_ids (path, session_id) VALUES (@1, @2)`, [row, "before"]);
		const reads: string[] = [];
		try {
			await connection.unsafe("START TRANSACTION");
			const [first] = (await connection.unsafe(query, [row])) as Array<{ session_id: string }>;
			reads.push(first.session_id);
			await db.sql(`UPDATE ${db.table}_ids SET session_id = @1 WHERE path = @2`, ["after", row]);
			const [second] = (await connection.unsafe(query, [row])) as Array<{ session_id: string }>;
			reads.push(second.session_id);
			await connection.unsafe("COMMIT");
		} finally {
			await db.sql(`DELETE FROM ${db.table}_ids WHERE path = @1`, [row]);
		}
		next(reads);
	};
	const probeChain = async (
		connection: SqlSessionStorageTransaction,
		report: (seen: boolean) => void,
	): Promise<void> => {
		const row = `/chain/${crypto.randomUUID()}`;
		try {
			await connection.unsafe(`INSERT INTO ${db.table}_ids (path, session_id) VALUES (?, ?)`, [row, "chain"]);
			report((await db.sql(`SELECT path FROM ${db.table}_ids WHERE path = @1`, [row])).length === 1);
		} finally {
			// A transaction the store left open ends here, and the row with it.
			await connection.unsafe("ROLLBACK AND NO CHAIN");
			await db.sql(`DELETE FROM ${db.table}_ids WHERE path = @1`, [row]);
		}
	};
	return {
		options: client.options,
		unsafe: (query, values) => client.unsafe(query, values),
		end: () => client.end?.() ?? Promise.resolve(),
		async reserve() {
			const connection = await levelled();
			let checked = false;
			let closing = false;
			return {
				unsafe(query, values) {
					if (isCheck(query)) checked = true;
					if (checked && /^\s*COMMIT\b/i.test(query)) faults.committed?.();
					if (checked && faults.throwOnRollback && /^\s*ROLLBACK\b/i.test(query)) {
						throw unreadableError();
					}
					return connection.unsafe(query, values);
				},
				async release() {
					if (checked && faults.chain) await probeChain(connection, faults.chain);
					if (checked && faults.refuseRelease && !refused) {
						refused = true;
						closing = true;
						throw unreadableError();
					}
					if (checked) await runNext(connection);
					await connection.release();
				},
				close() {
					if (closing) {
						closing = false;
						void connection.close();
						throw unreadableError();
					}
					return connection.close();
				},
			};
		},
		async transaction(callback) {
			const connection = await levelled();
			let checked = false;
			let reusable = false;
			try {
				await connection.unsafe("START TRANSACTION");
				try {
					await callback({
						unsafe(query, values) {
							if (isCheck(query)) checked = true;
							return connection.unsafe(query, values);
						},
					});
				} catch (error) {
					await connection.unsafe("ROLLBACK").then(
						() => {
							reusable = true;
						},
						() => undefined,
					);
					throw error;
				}
				await connection.unsafe("COMMIT");
				reusable = true;
				if (checked) await runNext(connection);
			} finally {
				if (reusable) await connection.release();
				else await connection.close();
			}
		},
	};
}

/** What a claim made while a delete's transaction stood open, after its lease check, came to. */
interface ClaimDuringDelete {
	/** Whether the claim was held before the delete committed. */
	claimedWhileOpen: boolean;
	/** Whether the claim answered, held or refused, before the delete went on. */
	answeredWhileOpen: boolean;
	/** The delete's error's name, or `undefined` when it ran. */
	refused: unknown;
	/** The session paths left. */
	kept: string[];
	/** The claim: held, or refused. */
	claimed: string;
}

/**
 * Another store claims a session while a delete of it holds its transaction open after its lease check, just before
 * it locks the session's row; every store's connections run at `level`. With `stale`, a third store claimed the
 * session first and its lease row is stale, so the delete's check finds that row and the claim takes it over;
 * otherwise the check finds no row and the claim inserts one. The delete goes on once the claim answers or waits for
 * a lock, or, with `holdMs`, no sooner than `holdMs` after the claim started.
 */
async function claimDuringDelete(
	db: LeaseDb,
	level: MySqlTestIsolation,
	{ stale = false, holdMs = 0 }: { stale?: boolean; holdMs?: number } = {},
): Promise<ClaimDuringDelete> {
	const id = crypto.randomUUID();
	const session = path.join(db.dir.path(), "sessions", "-project-", `2026-11-17T00-00-00-000Z_${id}.jsonl`);
	const open = (wrap?: (client: SqlSessionStorageClient) => SqlSessionStorageClient): Promise<SqlSessionStorage> =>
		db.open({
			lease: STILL,
			wrap: client => {
				const levelled = atLevel(db, client, level);
				return wrap ? wrap(levelled) : levelled;
			},
		});
	let gate: GatedClient | undefined;
	// The delete's lock of the session's row, after its lease check.
	const deleter = await open(client => {
		gate = gatedClient(client, new RegExp(`^SELECT path FROM ${db.table} WHERE path IN .* FOR UPDATE$`), "before");
		return gate.client;
	});
	if (!gate) throw new Error("the deleting store's client was not gated");
	await deleter.writeText(session, transcript(id, "session"));
	await deleter.drain();
	if (stale) {
		const former = await open();
		expect(await former.acquireSessionClaim?.(id, session)).toBeFunction();
		await db.ageLease(id, STILL.expiryMs * 2);
	}
	const other = await open();

	gate.close();
	const deleting = deleter.deleteSessionWithArtifacts(session).then(
		() => undefined,
		(err: unknown) => err,
	);
	let claiming: Promise<(() => void) | null | undefined> | undefined;
	let answered: boolean | undefined;
	let answeredWhileOpen = false;
	let claimedWhileOpen = false;
	try {
		const reached = await Promise.race([gate.paused().then(() => true), deleting.then(() => false)]);
		expect(reached).toBe(true);
		// The delete's transaction has checked that no store holds the session, and waits before it locks the session's
		// row. Another store claims the session now.
		const claimedAt = performance.now();
		claiming = Promise.resolve(other.acquireSessionClaim?.(id, session));
		void claiming.then(release => {
			answered = typeof release === "function";
		});
		// Until the claim answers, or the server shows it waiting for a lock of the lease table (its insert, kept out by
		// the delete's check). The wait is for a real database lock, which no fake timer drives, so the case polls the
		// server.
		const settleBy = claimedAt + CLAIM_SETTLE_MS;
		while (answered === undefined && !(await claimWaits(db))) {
			if (performance.now() > settleBy) {
				throw new Error(`the claim neither answered nor waited for a lock: ${await serverActivity(db)}`);
			}
			await Bun.sleep(20);
		}
		while (answered === undefined && performance.now() < claimedAt + holdMs) await Bun.sleep(20);
		answeredWhileOpen = answered !== undefined;
		claimedWhileOpen = answered === true;
	} finally {
		gate.open();
	}
	const outcome = await deleting;
	const release = await claiming;
	if (typeof release === "function") release();
	return {
		claimedWhileOpen,
		answeredWhileOpen,
		refused: outcome instanceof SessionLeaseLostError ? outcome.name : outcome,
		kept: await db.paths(),
		claimed: typeof release === "function" ? "held" : release === null ? "refused" : typeof release,
	};
}

// PostgreSQL's check takes a shared advisory lock keyed by the session id, which a claim's exclusive lock of that
// key waits for whether or not a lease row exists, so these cases cover the MySQL-family check alone.
for (const { adapter, url } of ROW_LEASE_BACKENDS.filter(backend => backend.adapter === "mysql")) {
	for (const level of ["READ COMMITTED", "REPEATABLE READ"] satisfies MySqlTestIsolation[]) {
		describe.skipIf(!url)(`a fenced write on MySQL or MariaDB whose connections run at ${level}`, () => {
			it("keeps another store's claim of a session with no lease row out until the write commits", async () => {
				// If this regresses, a store deletes a session that another store claimed after the delete's lease check
				// found no lease row: the check locked no gap, and the claim's insert did not wait for the delete.
				await using db = await openLeaseDb(adapter, url ?? "");
				const race = await claimDuringDelete(db, level);
				// A claim kept out until the delete committed is held after it, or refused when its wait passed its
				// bound.
				expect({ ...race, answeredWhileOpen: undefined }).toEqual({
					claimedWhileOpen: false,
					answeredWhileOpen: undefined,
					refused: undefined,
					kept: [],
					claimed: race.claimed === "refused" ? "refused" : "held",
				});
			}, 60_000);

			it("keeps another store's takeover of a stale lease row out until the write commits", async () => {
				// If this regresses, a store deletes a session that another store took over after the delete's lease
				// check read the stale row of a third: the check let go of the row it read, and the takeover did not wait.
				await using db = await openLeaseDb(adapter, url ?? "");
				const race = await claimDuringDelete(db, level, { stale: true });
				expect({ ...race, answeredWhileOpen: undefined }).toEqual({
					claimedWhileOpen: false,
					answeredWhileOpen: undefined,
					refused: undefined,
					kept: [],
					claimed: race.claimed === "refused" ? "refused" : "held",
				});
			}, 60_000);

			it("answers a claim kept waiting past its bound by the write's lease check", async () => {
				// If this regresses, a claim of a session with no lease row lands while a write is open once the claim
				// waited past its bound, or the claim waits on MariaDB past that bound. MariaDB bounds the claim's insert
				// by what is left of the claim's bound; MySQL 8 has no bound for one statement's lock wait, so its claim
				// waits for the write (at most the server's innodb_lock_wait_timeout) and is held after it.
				await using db = await openLeaseDb(adapter, url ?? "");
				const race = await claimDuringDelete(db, level, { holdMs: CLAIM_BOUND_MS + 1_500 });
				expect(race).toEqual(
					db.server === "mariadb"
						? {
								claimedWhileOpen: false,
								answeredWhileOpen: true,
								refused: undefined,
								kept: [],
								claimed: "refused",
							}
						: {
								claimedWhileOpen: false,
								answeredWhileOpen: false,
								refused: undefined,
								kept: [],
								claimed: "held",
							},
				);
			}, 60_000);

			it("runs the next transaction on a checked write's connection at the connection's own level", async () => {
				// If this regresses, a level the store set for a fenced write stays on the connection it gave back, and
				// the pool's next caller of that connection runs at it.
				await using db = await openLeaseDb(adapter, url ?? "");
				const reads: string[][] = [];
				const store = await db.open({
					lease: STILL,
					wrap: client => atLevel(db, client, level, next => reads.push(next)),
				});
				const id = crypto.randomUUID();
				const session = path.join(db.dir.path(), "sessions", "-project-", `2026-11-17T00-00-00-000Z_${id}.jsonl`);
				await store.writeText(session, transcript(id, "session"));
				await store.drain();
				await store.deleteSessionWithArtifacts(session);
				// The write and the delete each checked the session's lease; each connection ran one more transaction.
				expect(reads.length).toBeGreaterThanOrEqual(2);
				const seen = level === "READ COMMITTED" ? ["before", "after"] : ["before", "before"];
				expect(reads).toEqual(reads.map(() => seen));
			}, 60_000);

			it("gives back a checked write's connection with no transaction open, where each COMMIT starts another", async () => {
				// If this regresses, on a server or a login whose `completion_type` is CHAIN, the store gives a fenced
				// write's connection back inside a new transaction, and what the pool's next caller of that connection
				// writes stays uncommitted.
				await using db = await openLeaseDb(adapter, url ?? "");
				const autocommitted: boolean[] = [];
				const store = await db.open({
					lease: STILL,
					wrap: client => atLevel(db, client, level, undefined, { chain: seen => autocommitted.push(seen) }),
				});
				const id = crypto.randomUUID();
				const session = path.join(db.dir.path(), "sessions", "-project-", `2026-11-17T00-00-00-000Z_${id}.jsonl`);
				await store.writeText(session, transcript(id, "session"));
				await store.drain();
				expect(autocommitted.length).toBeGreaterThanOrEqual(1);
				expect(autocommitted).toEqual(autocommitted.map(() => true));
			}, 60_000);

			it("commits a checked write once when the pool refuses its connection back and closing it throws, each error unreadable", async () => {
				// If this regresses, a retryable error from giving back a fenced write's connection after its COMMIT, or
				// from closing it then, thrown before a promise, or from reading either one's message to log it, runs the
				// committed write again.
				await using db = await openLeaseDb(adapter, url ?? "");
				let commits = 0;
				const store = await db.open({
					lease: STILL,
					wrap: client =>
						atLevel(db, client, level, undefined, { refuseRelease: true, committed: () => commits++ }),
				});
				const id = crypto.randomUUID();
				const session = path.join(db.dir.path(), "sessions", "-project-", `2026-11-17T00-00-00-000Z_${id}.jsonl`);
				let error: unknown;
				try {
					await store.writeText(session, transcript(id, "session"));
					await store.drain();
				} catch (err) {
					error = err;
				}
				expect({ error, commits, content: (await db.row(session))?.content }).toEqual({
					error: undefined,
					commits: 1,
					content: transcript(id, "session"),
				});
			}, 60_000);

			it("fails a checked delete with its own error when its ROLLBACK throws an unreadable error", async () => {
				// If this regresses, a fenced delete that another store's claim refuses fails with the error of its
				// ROLLBACK, thrown before a promise, or with the one reading that error's message to log it throws, in
				// place of SessionLeaseLostError, which its caller acts on.
				await using db = await openLeaseDb(adapter, url ?? "");
				const id = crypto.randomUUID();
				const session = path.join(db.dir.path(), "sessions", "-project-", `2026-11-17T00-00-00-000Z_${id}.jsonl`);
				const store = await db.open({
					lease: STILL,
					wrap: client => atLevel(db, client, level, undefined, { throwOnRollback: true }),
				});
				await store.writeText(session, transcript(id, "session"));
				await store.drain();
				const holder = await db.open({ lease: STILL });
				const release = await holder.acquireSessionClaim?.(id, session);
				expect(release).toBeFunction();
				let error: unknown;
				try {
					await store.deleteSessionWithArtifacts(session);
				} catch (err) {
					error = err;
				} finally {
					release?.();
				}
				expect({
					error: error instanceof Error ? error.name : error,
					content: (await db.row(session))?.content,
				}).toEqual({ error: "SessionLeaseLostError", content: transcript(id, "session") });
			}, 60_000);
		});
	}
}
