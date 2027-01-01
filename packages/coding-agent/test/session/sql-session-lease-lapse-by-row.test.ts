/**
 * Whether a claim lapsed is the lease row's to say, on the database clock, and not the clock of a JS thread that
 * may have been blocked.
 *
 * A claimed session's write whose lease check is answered while the JS thread is blocked. The answer reaches the
 * client on time, but the store handles it only after the block, when its own clock says the claim's validity
 * (the last answered heartbeat, plus one expiry, less one heartbeat) has passed. The lease row still names this
 * store the whole time, and no other holder exists, so the write must land.
 *
 * - "fresh": the block ends while the row is still fresh on the database clock (younger than one expiry).
 * - "stale": the block ends past one expiry on the database clock (the heartbeat in the store is stale), and
 *   still no other store takes the session. The row also tells each write's outcome apart: landed, refused (an
 *   error the caller sees) or lost with no refusal (resolved, but its bytes are not in the store).
 * - Control: another store takes the session over in the same window, before the lease check runs. The write is
 *   refused as a lost claim and writes nothing.
 *
 * A write without a claim on a stale row, with the store's timer heartbeats held as a starved thread's are:
 * - a held write opened on a fresh row and kept open past the row's expiry: a write without a claim that comes
 *   then must not land while the held write is open;
 * - an older build's write without a claim, let through on the expired row and still open: a held write must not
 *   be stored while it is open (it waits for it, confirming its claim, and lands after it);
 * - PostgreSQL: the same, with one heartbeat answered on the expired row just before the held write's fence. The
 *   heartbeat must not refresh the row while that write without a claim can still be open.
 * - PostgreSQL, heartbeat interval 100 ms: a heartbeat's update that tested the row just short of its lapse and then
 *   waits for the row's lock past the expiry holds the session's lock, so an older build's write without a claim
 *   waits for it and is not let through; in a batch, a row the update changed first stays so until it commits.
 * - A row ahead of the database clock (the clock went back) is lapsed: an older build's write without a claim let
 *   through while it was more than one expiry ahead keeps a held write out after it comes back within one expiry.
 * - PostgreSQL: the database clock steps back once after the row expired, so the unchanged row is fresh again while
 *   an older build's write without a claim, let through on the expired row, is open: this process has seen no refresh
 *   of the row within the expiry less one interval, so the held write confirms the claim first and waits for it.
 * - A write's confirmation commits, but the store gets its answer only after the row expired again; an older build's
 *   write without a claim is let through on it, and the database clock steps back so the row reads fresh (on MySQL
 *   and MariaDB the store's sessions set `timestamp`: that write's share lock keeps the row itself from moving). The
 *   write that runs again takes the session's lock exclusively, so it waits for that write and lands after it.
 * - PostgreSQL: a move between two claimed sessions, past the confirmation of both claims, takes their exclusive locks
 *   in the order of their keys whichever way it goes, so two such moves in opposite directions wait at the first lock.
 * - PostgreSQL: a move past the confirmation of its destination's claim, and a move without a claim between the same two
 *   sessions that locked the source's expired row while that confirmation's answer was on its way, end with no
 *   deadlock and no lock timeout: every advisory lock goes before any row's lock, so the move with the claim waits for
 *   the other at the destination's lock, and the other is refused by the destination's fresh row.
 * - PostgreSQL: two moves without a claim in opposite directions between two sessions whose rows expired lock the rows
 *   in session-id order, so both land with no deadlock.
 * - Only this process's clock asks for a confirmation, on a fresh row, while an older build's write without a claim
 *   that found the row fresh holds the session's lock past the bound: the write is refused for now, as a claim with
 *   no answer, after asking the database, and the same write lands once that write ends.
 * - PostgreSQL: a write without a claim reads another holder's row once its row lock is granted, so a row that came
 *   back within one expiry ahead during the wait refuses it. A write without a claim whose row lock another such write
 *   holds past the bound is refused for now (`lock-wait`), on every engine.
 * - two stores' writes without a claim of one session whose lease expired, sent at once, 20 times: every one lands
 *   (the row lock each takes after its check must not make them refuse each other).
 *
 * The reason a lease check's refusal gives: `lock-wait` for a fence that waited past its bound for another
 * transaction's lock (the claim is kept, on every dialect), `claim-unanswered` for a claim statement still
 * unanswered behind a lock of the store's own lease row.
 *
 * PostgreSQL and MySQL/MariaDB when `OMP_TEST_SQL_POSTGRES_URL` / `OMP_TEST_SQL_MYSQL_URL` name a server.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { SessionManager, type SessionPersistenceNotice } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	SessionLeaseFenceTimeoutError,
	SessionLeaseLostError,
	type SessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type {
	SqlSessionStorage,
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";
import {
	DB_NOW,
	type GatedClient,
	gatedClient,
	type LeaseDb,
	openLeaseDb,
	POSTGRES_TRANSACTION_POOLER,
	ROW_LEASE_BACKENDS,
	rejection,
	reserveWrapped,
	STILL,
	transcript,
	until,
	userTurn,
} from "./sql-session-lease-fixture";

/** Two canonical session ids, made once per run; `ID_B` orders after `ID`. */
const [ID, ID_B] = [Bun.randomUUIDv7(), Bun.randomUUIDv7()].sort() as [string, string];
const LEASE = { expiryMs: 4000, heartbeatMs: 1000 };

/** Busy-wait: nothing else runs on the JS thread, no timer and no answer, until `ms` has passed. */
function block(ms: number): void {
	const end = performance.now() + ms;
	while (performance.now() < end) {}
}

function sessionFile(db: LeaseDb): string {
	return path.join(db.dir.path(), "sessions", "-project-", `2027-01-01T00-00-00-000Z_${ID}.jsonl`);
}

/** What happened to a write: it resolved, or the caller got an error. */
function outcomeOf(write: Promise<unknown>): Promise<string> {
	return write.then(
		() => "written",
		(error: unknown) => {
			if (error instanceof SessionLeaseFenceTimeoutError) {
				const cause = error.cause instanceof Error ? error.cause.message : String(error.cause);
				return `refused: SessionLeaseFenceTimeoutError (${cause})`;
			}
			if (error instanceof SessionLeaseLostError) return "refused: SessionLeaseLostError";
			return `failed: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`;
		},
	);
}

interface Write {
	name: string;
	text: string;
	run(storage: SessionStorage, file: string): Promise<void>;
}

const WRITES: readonly Write[] = [
	{
		name: "an append",
		text: '{"type":"appended while blocked"}\n',
		async run(storage, file) {
			const writer = storage.openWriter(file);
			try {
				await writer.append(this.text);
			} finally {
				await writer.close().catch(() => undefined);
			}
		},
	},
	{
		name: "a full write",
		text: transcript(ID, "written while blocked"),
		run(storage, file) {
			return storage.writeText(file, this.text);
		},
	},
];

/** How the starver treats the next lease check of the held claim. */
interface Plan {
	/** Runs before the lease check is sent, the JS thread free meanwhile. */
	beforeSend?: () => Promise<void>;
	/** Runs on the check's own connection once it has answered, before the store gets the answer. */
	afterAnswer?: (connection: SqlSessionStorageTransaction) => Promise<void>;
	/** How long to block the thread once the check has answered; `ageMs` is the lease row's age then. */
	blockMs?(ageMs: number): number;
}

/** What the starver did to the lease check it caught. */
interface Starved {
	/** The lease row's age on the database clock when the check answered. */
	ageMs: number;
	blockMs: number;
	/** The row's age on the database clock when the block ended and the store got the answer. */
	ageAtEndMs: number;
}

/**
 * A client whose next lease check of a held claim (the fence's `SELECT holder ... AND holder = ... FOR SHARE`,
 * alone or in the append's first simple query) is caught: `beforeSend` runs first, then the check goes out, and
 * once it answers `afterAnswer` runs on its connection and the thread is blocked for the plan's time before the
 * store gets the answer. A check that fails (a `NOWAIT` read refused by a heartbeat's lock, which the store sends
 * again) leaves the plan, less its `beforeSend`, for the next one. `holdBeats` holds every heartbeat the store's
 * timer sends until `releaseBeats`: PostgreSQL's in its transaction, MySQL's on the client, in no transaction.
 * `afterConfirmation` runs its hook once, after the next confirmation of a claim commits and before the store gets
 * the commit's answer. `sent` lists every statement the store sent. `stepClock` sends a statement that sets the
 * database clock (MySQL's and MariaDB's `SET timestamp`) first in each of the store's transactions from then on.
 */
function starver(db: LeaseDb) {
	const fence = new RegExp(
		`SELECT holder\\b[^;]*? FROM \\S*${db.leaseTable}\\S* WHERE session_id = \\S+ AND holder = \\S+ (FOR SHARE|LOCK IN SHARE MODE)`,
	);
	const beat = new RegExp(`UPDATE \\S*${db.leaseTable}\\S* SET heartbeat_at = `);
	let plan: Plan | undefined;
	let starved: Starved | undefined;
	let confirmationHook: (() => Promise<void>) | undefined;
	let clock: string | undefined;
	const sent: Array<{ query: string; values: readonly unknown[] }> = [];
	let beatsHeld: PromiseWithResolvers<void> | undefined;
	let beatsInFlight = 0;
	let beatsAnswered = 0;
	const age = async (): Promise<number> => {
		const [row] = await db.sql(
			`SELECT ${DB_NOW[db.adapter]} - heartbeat_at AS age FROM ${db.leaseTable} WHERE session_id = @1`,
			[ID],
		);
		return Number(row?.age ?? Number.NaN);
	};
	const afterConfirmation = async (): Promise<void> => {
		const hook = confirmationHook;
		confirmationHook = undefined;
		await hook?.();
	};
	// The heartbeat a timer sends: PostgreSQL's one simple query, with nothing bound, and MySQL's update on the
	// client, in no transaction. A write's confirmation of its claim updates the row too, in its own transaction with
	// its values bound: that one runs, as the write runs. `confirming` says so for the transaction of a `client`
	// callback, which its driver commits; a reserved PostgreSQL connection sends its own `COMMIT`.
	const watch = (
		connection: SqlSessionStorageTransaction,
		client = false,
		confirming?: () => void,
	): SqlSessionStorageTransaction => {
		let confirmed = false;
		let clocked: string | undefined;
		return {
			async unsafe(query, values) {
				if (!client && clock !== undefined && clocked !== clock) {
					clocked = clock;
					await connection.unsafe(clock);
				}
				if (confirmationHook && !client && beat.test(query) && values?.length) {
					if (confirming) confirming();
					else confirmed = true;
				}
				if (confirmed && query === "COMMIT") {
					sent.push({ query, values: values ?? [] });
					confirmed = false;
					const answer = await connection.unsafe(query, values);
					await afterConfirmation();
					return answer;
				}
				if (beat.test(query) && (client || !values?.length)) {
					if (beatsHeld) await beatsHeld.promise;
					sent.push({ query, values: values ?? [] });
					beatsInFlight++;
					try {
						const answer = await connection.unsafe(query, values);
						beatsAnswered++;
						return answer;
					} finally {
						beatsInFlight--;
					}
				}
				sent.push({ query, values: values ?? [] });
				const caught = plan && fence.test(query) ? plan : undefined;
				if (!caught) return connection.unsafe(query, values);
				plan = undefined;
				await caught.beforeSend?.();
				let answer: Awaited<ReturnType<SqlSessionStorageTransaction["unsafe"]>>;
				try {
					answer = await connection.unsafe(query, values);
				} catch (error) {
					plan ??= { ...caught, beforeSend: undefined };
					throw error;
				}
				await caught.afterAnswer?.(connection);
				const readAt = performance.now();
				const ageMs = await age();
				const blockMs = Math.max(0, (caught.blockMs?.(ageMs) ?? 0) - (performance.now() - readAt));
				block(blockMs);
				starved = { ageMs, blockMs, ageAtEndMs: ageMs + (performance.now() - readAt) };
				return answer;
			},
		};
	};
	return {
		wrap: (client: SqlSessionStorageClient): SqlSessionStorageClient => ({
			options: client.options,
			unsafe: (query, values) => watch({ unsafe: (q, v) => client.unsafe(q, v) }, true).unsafe(query, values),
			async transaction(callback) {
				let confirmed = false;
				const result = await client.transaction(connection =>
					callback(
						watch(connection, false, () => {
							confirmed = true;
						}),
					),
				);
				if (confirmed) await afterConfirmation();
				return result;
			},
			end: () => client.end?.() ?? Promise.resolve(),
			...reserveWrapped(client, connection => watch(connection)),
		}),
		arm(next: Plan): void {
			plan = next;
			starved = undefined;
		},
		starved: (): Starved | undefined => starved,
		/** Run `hook` once, after the next confirmation of a claim commits, before the store gets the answer. */
		afterConfirmation(hook: () => Promise<void>): void {
			confirmationHook = hook;
		},
		/** Send `statement`, which sets the database clock, first in each of the store's transactions from now on. */
		stepClock(statement: string): void {
			clock = statement;
		},
		/** The statements the store has sent that match `pattern`. */
		sent: (pattern: RegExp): string[] => sent.filter(({ query }) => pattern.test(query)).map(({ query }) => query),
		/** The statements the store has sent that match `pattern`, with their bound values. */
		sentWith: (pattern: RegExp): Array<{ query: string; values: readonly unknown[] }> =>
			sent.filter(({ query }) => pattern.test(query)),
		/** How many statements that set a heartbeat have been answered. */
		beatsAnswered: (): number => beatsAnswered,
		async holdBeats(): Promise<void> {
			beatsHeld ??= Promise.withResolvers<void>();
			await until(() => beatsInFlight === 0, 10_000, { what: "the heartbeats in flight to answer", pollMs: 5 });
		},
		releaseBeats(): void {
			beatsHeld?.resolve();
			beatsHeld = undefined;
		},
	};
}

/**
 * How long an older build's write without a claim stays open. A real delay: the rows measure how the store's lease
 * check meets another client's transaction on the database server, which no fake clock can hold open.
 */
const OLDER_OPEN_MS = 1500;

/**
 * PostgreSQL: the transaction ids of the backends that wait for a row's lock while they hold `mode` on `db`'s lease
 * table: `RowExclusiveLock` for an update (a heartbeat), `RowShareLock` for a locking read (a write's fence). A backend
 * that has changed no row yet has no transaction id, and gives an empty one.
 */
async function rowLockWaiters(db: LeaseDb, mode: "RowExclusiveLock" | "RowShareLock"): Promise<string[]> {
	const rows = await db.sql(
		"SELECT coalesce(a.backend_xid::text, '') AS xid FROM pg_catalog.pg_stat_activity a " +
			"WHERE a.wait_event_type = 'Lock' AND a.wait_event IN ('transactionid', 'tuple') AND EXISTS (SELECT 1 " +
			"FROM pg_catalog.pg_locks l WHERE l.pid = a.pid AND l.locktype = 'relation' AND l.granted " +
			"AND l.mode = @2 AND l.relation = pg_catalog.to_regclass(@1))",
		[`"public".${db.leaseTable}`, mode],
	);
	return rows.map(row => String(row.xid));
}

/** PostgreSQL: the transaction ids of the heartbeat updates of `db`'s lease table that wait for a row's lock now. */
function heartbeatsWaiting(db: LeaseDb): Promise<string[]> {
	return rowLockWaiters(db, "RowExclusiveLock");
}

/** PostgreSQL: how many requests for the store's lock of session `id` (class 0x6f6d70) wait now. */
async function sessionLockWaits(db: LeaseDb, id = ID): Promise<number> {
	const [row] = await db.sql(
		"SELECT count(*) AS n FROM pg_catalog.pg_locks WHERE locktype = 'advisory' AND NOT granted " +
			`AND classid = ${0x6f6d70} AND objid::bigint = ` +
			"(pg_catalog.hashtext(pg_catalog.textcat(@1, @2))::bigint + 4294967296) % 4294967296",
		[`"public".${db.leaseTable}:`, id],
	);
	return Number(row?.n ?? 0);
}

/** PostgreSQL: `ids` in the order of the keys of the store's session locks (class 0x6f6d70), as a write takes them. */
async function inKeyOrder(db: LeaseDb, ids: readonly string[]): Promise<string[]> {
	const keyed: Array<{ id: string; key: number }> = [];
	for (const id of ids) {
		const [row] = await db.sql("SELECT pg_catalog.hashtext(pg_catalog.textcat(@1, @2)) AS k", [
			`"public".${db.leaseTable}:`,
			id,
		]);
		keyed.push({ id, key: Number(row?.k) });
	}
	return keyed.sort((a, b) => a.key - b.key).map(({ id }) => id);
}

/** `client`, which adds each failed statement's error (its SQLSTATE, then its message) to `errors` before it throws. */
function recordingErrors(client: SqlSessionStorageClient, errors: string[]): SqlSessionStorageClient {
	const recording = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			try {
				return await executor.unsafe(query, values);
			} catch (error) {
				const errno = error instanceof Error && "errno" in error ? String(error.errno) : "";
				errors.push(`${errno} ${error instanceof Error ? error.message : String(error)}`);
				throw error;
			}
		},
	});
	return {
		options: client.options,
		unsafe: (query, values) => recording({ unsafe: (q, v) => client.unsafe(q, v) }).unsafe(query, values),
		transaction: callback => client.transaction(transaction => callback(recording(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, recording),
	};
}

/** The errors in `errors` of a deadlock (40P01) or of a lock wait past its bound (55P03). */
function lockErrors(errors: readonly string[]): string[] {
	return errors.filter(error => /^(40P01|55P03) /.test(error) || /deadlock detected|lock timeout/.test(error));
}

/** A write's refusal reason, or `written`, or the error's name when it has no reason. */
function reasonOf(write: Promise<unknown>): Promise<string> {
	return write.then(
		() => "written",
		(error: unknown) =>
			error instanceof SessionLeaseFenceTimeoutError
				? `SessionLeaseFenceTimeoutError ${error.reason ?? "(no reason)"}`
				: error instanceof Error
					? error.name
					: String(error),
	);
}

/**
 * An older build's write without a claim, as release 4's store fences it, in a transaction of its own connection
 * that stays open until `end`: on PostgreSQL the session's shared advisory lock (class 0x6f6d70, keyed by the store's
 * lease table as PostgreSQL resolves it, then the session id) and a plain read of another holder's fresh row; on MySQL
 * and MariaDB that read share-locked (`NOWAIT`). `letThrough` says the read found no fresh row, so that build writes.
 * `end` commits and answers when its answer arrived. `beforeLock`, when given, runs once the transaction is open, before
 * the lock and the read go out, so a caller can send those at a moment of its choosing. `id` is the session's id.
 */
async function olderWriteWithoutClaim(
	db: LeaseDb,
	expiryMs = LEASE.expiryMs,
	beforeLock?: () => Promise<void>,
	id = ID,
): Promise<{ letThrough: boolean; end(): Promise<number> }> {
	const older = new SQL(db.dsn, { max: 1 });
	const connection = await older.reserve();
	const close = async (): Promise<void> => {
		connection.release();
		await older.end();
	};
	try {
		const now = DB_NOW[db.adapter];
		const stale = `(heartbeat_at < ${now} - ${expiryMs} OR heartbeat_at > ${now} + ${expiryMs})`;
		const table = db.adapter === "postgres" ? `"public".${db.leaseTable}` : db.leaseTable;
		const read = `SELECT holder FROM ${table} WHERE session_id = '${id}' AND holder <> '${"0".repeat(32)}' AND NOT ${stale}`;
		await connection.unsafe("BEGIN");
		await beforeLock?.();
		let found: unknown[];
		if (db.adapter === "postgres") {
			await connection.unsafe(
				`SELECT pg_catalog.pg_advisory_xact_lock_shared(${0x6f6d70}, ` +
					`pg_catalog.hashtext(pg_catalog.textcat('${table}:', '${id}')))`,
			);
			found = await connection.unsafe(read);
		} else {
			found = await connection.unsafe(
				`${read} ${db.server === "mariadb" ? "LOCK IN SHARE MODE NOWAIT" : "FOR SHARE NOWAIT"}`,
			);
		}
		return {
			letThrough: found.length === 0,
			async end() {
				try {
					await connection.unsafe("COMMIT");
					return performance.now();
				} finally {
					await close();
				}
			},
		};
	} catch (error) {
		await close();
		throw error;
	}
}

/**
 * MySQL and MariaDB: the age of session `id`'s lease row on a connection whose clock `setClock` (`SET timestamp = …`)
 * set, as the store's connections read it once the starver steps their clock.
 */
async function ageUnderClock(db: LeaseDb, setClock: string, id = ID): Promise<number> {
	const client = new SQL(db.dsn, { max: 1 });
	const connection = await client.reserve();
	try {
		await connection.unsafe(setClock);
		const [row] = await connection.unsafe(
			`SELECT ${DB_NOW[db.adapter]} - heartbeat_at AS age FROM ${db.leaseTable} WHERE session_id = '${id}'`,
		);
		return Number(row?.age ?? Number.NaN);
	} finally {
		connection.release();
		await client.end();
	}
}

const WINDOWS = [
	{
		name: "fresh",
		what: "while the row is still fresh on the database clock",
		// Half a heartbeat under one expiry: past the claim's validity on the store's clock, not past the row's.
		blockMs: (ageMs: number) => LEASE.expiryMs - LEASE.heartbeatMs / 2 - ageMs,
		stale: false,
	},
	{
		name: "stale",
		what: "past one expiry on the database clock, with no other holder",
		blockMs: (ageMs: number) => LEASE.expiryMs + LEASE.heartbeatMs / 2 - ageMs,
		stale: true,
	},
] as const;

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	// A transaction-mode pooler hands the store's reserved connections to others between transactions; the
	// starver catches statements on the store's own connections only.
	const skip = !url || (adapter === "postgres" && POSTGRES_TRANSACTION_POOLER);
	describe.skipIf(skip)(`${adapter}: a write whose lease check is answered while the JS thread is blocked`, () => {
		for (const window of WINDOWS) {
			for (const write of WRITES) {
				it(`lands ${write.name} whose check is handled ${window.what}`, async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const starve = starver(db);
					const storage = await db.open({ lease: LEASE, wrap: starve.wrap });
					const file = sessionFile(db);
					const release = await storage.acquireSessionClaim?.(ID, file);
					expect(release).toBeTruthy();
					await storage.writeText(file, transcript(ID, "before"));
					await storage.drain();
					const before = (await db.row(file))?.content ?? "";
					const [{ holder } = { holder: "" }] = await db.leases(ID);
					starve.arm({ blockMs: window.blockMs });
					const outcome = await outcomeOf(write.run(storage, file));
					await storage.drain().catch(() => undefined);
					const starved = starve.starved();
					const stored = (await db.row(file))?.content ?? "";
					const landed = write.name === "an append" ? stored === before + write.text : stored === write.text;
					expect({
						caught: starved !== undefined,
						staleAtEnd: starved ? starved.ageAtEndMs > LEASE.expiryMs : undefined,
						outcome,
						// A write that resolved while its bytes are missing is lost with no refusal.
						lostWithNoRefusal: outcome === "written" && !landed,
						landed,
						lost: storage.sessionClaimLost?.(ID),
						holders: (await db.leases(ID)).map(row => row.holder),
					}).toEqual({
						caught: true,
						staleAtEnd: window.stale,
						outcome: "written",
						lostWithNoRefusal: false,
						landed: true,
						lost: false,
						holders: [holder],
					});
					release?.();
				}, 40_000);
			}
		}

		it("stores a session's entry once when its write's check is handled past one expiry, with no notice", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const starve = starver(db);
			const storage = await db.open({ lease: LEASE, wrap: starve.wrap });
			const file = sessionFile(db);
			await storage.writeText(file, transcript(ID, "before"));
			const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
			const notices: SessionPersistenceNotice[] = [];
			manager.onPersistenceNotice(notice => notices.push(notice));
			await manager.claimOpenedSession({});
			await manager.flush();
			const [{ holder } = { holder: "" }] = await db.leases(ID);
			const stored = async () => ((await db.row(file))?.content ?? "").split("appended while blocked").length - 1;
			starve.arm({ blockMs: WINDOWS[1].blockMs });
			manager.appendMessage(userTurn("appended while blocked"));
			await manager.flush().catch(() => undefined);
			await until(async () => (await stored()) > 0, 15_000).catch(() => undefined);
			const starved = starve.starved();
			expect({
				caught: starved !== undefined,
				staleAtEnd: starved ? starved.ageAtEndMs > LEASE.expiryMs : undefined,
				stored: await stored(),
				notices,
				lost: storage.sessionClaimLost?.(ID),
				holders: (await db.leases(ID)).map(row => row.holder),
			}).toEqual({ caught: true, staleAtEnd: true, stored: 1, notices: [], lost: false, holders: [holder] });
			await manager.close();
		}, 40_000);

		for (const write of WRITES) {
			it(`refuses ${write.name} as a lost claim when another store takes the session in the same window`, async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const starve = starver(db);
				const storage = await db.open({ lease: LEASE, wrap: starve.wrap });
				const other = await db.open({ lease: LEASE });
				const file = sessionFile(db);
				const release = await storage.acquireSessionClaim?.(ID, file);
				expect(release).toBeTruthy();
				await storage.writeText(file, transcript(ID, "before"));
				await storage.drain();
				const before = (await db.row(file))?.content ?? "";
				const [{ holder } = { holder: "" }] = await db.leases(ID);
				let taken: (() => void) | null | undefined;
				starve.arm({
					// The thread is free here, but this store's heartbeats wait; the row ages past one expiry, and the
					// other store takes the session before the lease check is sent.
					async beforeSend() {
						await starve.holdBeats();
						await db.ageLease(ID, LEASE.expiryMs + 1000);
						taken = await other.acquireSessionClaim?.(ID, file);
					},
					blockMs: () => LEASE.expiryMs,
				});
				const outcome = await outcomeOf(write.run(storage, file));
				starve.releaseBeats();
				await storage.drain().catch(() => undefined);
				const holders = (await db.leases(ID)).map(row => row.holder);
				expect({
					caught: starve.starved() !== undefined,
					taken: !!taken,
					outcome,
					stored: (await db.row(file))?.content,
					lost: storage.sessionClaimLost?.(ID),
					takenFromUs: holders.length === 1 && holders[0] !== holder,
				}).toEqual({
					caught: true,
					taken: true,
					outcome: "refused: SessionLeaseLostError",
					stored: before,
					lost: true,
					takenFromUs: true,
				});
				taken?.();
				release?.();
			}, 40_000);
		}
	});

	describe.skipIf(skip)(`${adapter}: a write without a claim on a stale row`, () => {
		it("lands no write without a claim while a held write that stays open past the row's expiry is open", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const starve = starver(db);
			const storage = await db.open({ lease: LEASE, wrap: starve.wrap });
			const unclaimed = await db.open({ lease: LEASE });
			const file = sessionFile(db);
			// Another path of the same session (its lease is the session's), so that no row of the write itself
			// serializes the two writes: only the lease check can.
			const other = path.join(file.slice(0, -".jsonl".length), "subagent.jsonl");
			const release = await storage.acquireSessionClaim?.(ID, file);
			expect(release).toBeTruthy();
			await storage.writeText(file, transcript(ID, "before"));
			await storage.drain();
			// The thread that would send this store's heartbeats is starved too: no heartbeat waits for the row lock
			// of the held write, so nothing but the lease check stands between the two writes.
			await starve.holdBeats();
			const holdMs = LEASE.expiryMs + 500;
			let heldUntil = Number.NaN;
			starve.arm({
				// The held write's transaction stays open and busy on the server after its lease check, for longer
				// than one expiry, while the row it holds goes stale.
				async afterAnswer(connection) {
					await connection.unsafe(
						adapter === "postgres"
							? `SELECT pg_catalog.pg_sleep(${holdMs / 1000})`
							: `DO SLEEP(${holdMs / 1000})`,
					);
					heldUntil = performance.now();
				},
			});
			const held = outcomeOf(WRITES[0].run(storage, file));
			await until(async () => ((await db.leases(ID))[0]?.ageMs ?? 0) > LEASE.expiryMs, holdMs, {
				what: "the held row to go stale",
			});
			let unclaimedAt = Number.NaN;
			const outcome = await outcomeOf(unclaimed.writeText(other, transcript(ID, "without a claim")));
			unclaimedAt = performance.now();
			const heldOutcome = await held;
			starve.releaseBeats();
			await storage.drain().catch(() => undefined);
			// Refused or written after the held write: either keeps the two apart.
			expect(outcome).not.toStartWith("failed");
			expect({
				caught: starve.starved() !== undefined,
				heldOutcome,
				unclaimedLandedWhileHeldOpen: outcome === "written" && !(unclaimedAt >= heldUntil),
				heldLanded: (await db.row(file))?.content === `${transcript(ID, "before")}${WRITES[0].text}`,
			}).toEqual({ caught: true, heldOutcome: "written", unclaimedLandedWhileHeldOpen: false, heldLanded: true });
			release?.();
		}, 40_000);

		it("stores no held write while an older build's write without a claim, let through on the expired row, is open", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const starve = starver(db);
			const storage = await db.open({ lease: LEASE, wrap: starve.wrap });
			const file = sessionFile(db);
			const release = await storage.acquireSessionClaim?.(ID, file);
			expect(release).toBeTruthy();
			await storage.writeText(file, transcript(ID, "before"));
			await storage.drain();
			// The thread is starved: no heartbeat of this store reaches the row, which expires on the database clock.
			await starve.holdBeats();
			await until(async () => ((await db.leases(ID))[0]?.ageMs ?? 0) > LEASE.expiryMs + 200, 10_000, {
				what: "the row to expire",
			});
			const older = await olderWriteWithoutClaim(db);
			const ended = Bun.sleep(OLDER_OPEN_MS).then(() => older.end());
			const outcome = await outcomeOf(WRITES[0].run(storage, file));
			const heldAt = performance.now();
			const endedAt = await ended;
			starve.releaseBeats();
			await storage.drain().catch(() => undefined);
			expect({
				olderLetThrough: older.letThrough,
				outcome,
				storedWhileOlderOpen: outcome === "written" && heldAt < endedAt,
			}).toEqual({ olderLetThrough: true, outcome: "written", storedWhileOlderOpen: false });
			release?.();
		}, 40_000);

		it.skipIf(adapter !== "postgres")(
			"stores no held write after a heartbeat lands on the expired row while an older build's write without a claim is open",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const starve = starver(db);
				const storage = await db.open({ lease: LEASE, wrap: starve.wrap });
				const file = sessionFile(db);
				const release = await storage.acquireSessionClaim?.(ID, file);
				expect(release).toBeTruthy();
				await storage.writeText(file, transcript(ID, "before"));
				await storage.drain();
				await starve.holdBeats();
				await until(async () => ((await db.leases(ID))[0]?.ageMs ?? 0) > LEASE.expiryMs + 200, 10_000, {
					what: "the row to expire",
				});
				const older = await olderWriteWithoutClaim(db);
				const ended = Bun.sleep(OLDER_OPEN_MS).then(() => older.end());
				// The thread wakes: a heartbeat is answered before the write's fence is sent. A heartbeat that renewed
				// the expired row here would hide from the fence that the older write can still be open.
				const answered = starve.beatsAnswered();
				starve.releaseBeats();
				await until(() => starve.beatsAnswered() > answered, 5000, {
					what: "a heartbeat to be answered",
					pollMs: 5,
				});
				const outcome = await outcomeOf(WRITES[0].run(storage, file));
				const heldAt = performance.now();
				const endedAt = await ended;
				await storage.drain().catch(() => undefined);
				expect({
					olderLetThrough: older.letThrough,
					outcome,
					storedWhileOlderOpen: outcome === "written" && heldAt < endedAt,
				}).toEqual({ olderLetThrough: true, outcome: "written", storedWhileOlderOpen: false });
				release?.();
			},
			40_000,
		);

		it.skipIf(adapter !== "postgres")(
			"keeps an older build's write without a claim out while a heartbeat that tested the row before its lapse waits for the row's lock past the expiry, and stores no held write beside it",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				// A heartbeat interval under the update's 500 ms lock bound: the row can pass its expiry while the update
				// waits for the row's lock, after it tested the row.
				const lease = { expiryMs: 1500, heartbeatMs: 100 };
				let gate: GatedClient | undefined;
				const storage = await db.open({
					lease,
					wrap: client => {
						// The heartbeat's second pass, which waits for a locked row (the first skips it), held before it goes.
						gate = gatedClient(
							client,
							new RegExp(
								`^(?![\\s\\S]*SKIP LOCKED)[\\s\\S]*UPDATE \\S*${db.leaseTable}\\S* SET heartbeat_at = `,
							),
							"before",
						);
						return gate.client;
					},
				});
				if (!gate) throw new Error("the claiming store's client was not gated");
				const file = sessionFile(db);
				const release = await storage.acquireSessionClaim?.(ID, file);
				expect(release).toBeTruthy();
				await storage.writeText(file, transcript(ID, "before"));
				await storage.drain();
				const age = async (): Promise<number> => (await db.leases(ID))[0]?.ageMs ?? Number.NaN;
				await until(async () => (await age()) < 200, 5000, { what: "a heartbeat to refresh the row" });
				// The older write's transaction is open before the heartbeat goes: its lock goes out at once when sent.
				const ready = Promise.withResolvers<void>();
				const go = Promise.withResolvers<void>();
				const admitted = olderWriteWithoutClaim(db, lease.expiryMs, async () => {
					ready.resolve();
					await go.promise;
				});
				await ready.promise;
				gate.close();
				const unlock = await db.lockLeaseRow(ID);
				let sentAtAge = Number.NaN;
				let olderAtAge = Number.NaN;
				let beatWaited = false;
				let olderWaited = false;
				let beatStillWaiting = false;
				try {
					await gate.paused();
					// Tested about 150 ms short of the lapse (expiry less one interval), it waits past the expiry for the
					// lock, well within its 500 ms lock bound.
					await until(async () => (await age()) >= lease.expiryMs - lease.heartbeatMs - 150, 5000, {
						what: "the row to near its lapse",
						pollMs: 5,
					});
					sentAtAge = await age();
					gate.open();
					beatWaited = await until(async () => (await heartbeatsWaiting(db)).length > 0, 400, {
						what: "the heartbeat to wait for the row's lock",
						pollMs: 5,
					}).then(
						() => true,
						() => false,
					);
					await until(async () => (await age()) > lease.expiryMs + 20, 5000, {
						what: "the row to expire",
						pollMs: 5,
					});
					olderAtAge = await age();
					go.resolve();
					// The older write asks for the session's lock shared; the heartbeat holds it until it commits.
					olderWaited = await Promise.race([
						admitted.then(() => false),
						until(async () => (await sessionLockWaits(db)) > 0, 300, { pollMs: 5 }).then(
							() => true,
							() => false,
						),
					]);
					beatStillWaiting = (await heartbeatsWaiting(db)).length > 0;
				} finally {
					go.resolve();
					gate.open();
					await unlock();
				}
				const older = await admitted;
				const ended = Bun.sleep(OLDER_OPEN_MS).then(() => older.end());
				const outcome = await outcomeOf(storage.writeText(file, transcript(ID, "held")));
				const heldAt = performance.now();
				const endedAt = await ended;
				expect({
					sentBeforeTheLapse: sentAtAge < lease.expiryMs - lease.heartbeatMs,
					beatWaited,
					olderSentPastTheExpiry: olderAtAge > lease.expiryMs,
					olderWaited,
					beatStillWaiting,
					olderLetThrough: older.letThrough,
					outcome,
					storedWhileOlderOpen: older.letThrough && outcome === "written" && heldAt < endedAt,
				}).toEqual({
					sentBeforeTheLapse: true,
					beatWaited: true,
					olderSentPastTheExpiry: true,
					olderWaited: true,
					beatStillWaiting: true,
					olderLetThrough: false,
					outcome: "written",
					storedWhileOlderOpen: false,
				});
				release?.();
			},
			40_000,
		);

		it.skipIf(adapter !== "postgres")(
			"keeps an older build's write without a claim of a row a heartbeat updated out until the heartbeat commits, while it waits for a later row's lock",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const OTHER = `${ID.slice(0, -1)}b`;
				let gate: GatedClient | undefined;
				const storage = await db.open({
					lease: { expiryMs: 60_000, heartbeatMs: 200 },
					wrap: client => {
						gate = gatedClient(
							client,
							new RegExp(
								`^(?![\\s\\S]*SKIP LOCKED)[\\s\\S]*UPDATE \\S*${db.leaseTable}\\S* SET heartbeat_at = `,
							),
							"before",
						);
						return gate.client;
					},
				});
				if (!gate) throw new Error("the claiming store's client was not gated");
				const files = [ID, OTHER].map(id =>
					path.join(path.dirname(sessionFile(db)), `2027-01-01T00-00-00-000Z_${id}.jsonl`),
				);
				const releases = [];
				for (const [index, id] of [ID, OTHER].entries()) {
					releases.push(await storage.acquireSessionClaim?.(id, files[index] ?? ""));
					await storage.writeText(files[index] ?? "", transcript(id, "before"));
				}
				await storage.drain();
				const xmax = async (id: string): Promise<string> =>
					String((await db.sql(`SELECT xmax::text AS x FROM ${db.leaseTable} WHERE session_id = @1`, [id]))[0]?.x);
				// The update visits the rows in an order of the server's choosing: each round lets one row go and keeps
				// the other locked, and counts once the update changed the row it let go and waits for the other.
				let checked: { olderWaited: boolean; olderLetThrough: boolean } | undefined;
				for (let round = 0; round < 6 && !checked; round++) {
					const [early, late] = round % 2 === 0 ? [ID, OTHER] : [OTHER, ID];
					const unlockEarly = await db.lockLeaseRow(early);
					const unlockLate = await db.lockLeaseRow(late);
					gate.close();
					try {
						await gate.paused();
						await unlockEarly();
						const lockedBy = await xmax(early);
						gate.open();
						await until(async () => (await heartbeatsWaiting(db)).length > 0, 400, {
							what: "the heartbeat to wait for a row's lock",
							pollMs: 5,
						});
						// Only the heartbeat changes `early` now: a new `xmax` (its transaction's, or its subtransaction's) says
						// it updated the row, and, still waiting, it waits for `late`.
						if ((await xmax(early)) === lockedBy) continue;
						// The heartbeat changed `early` and waits for `late`: its change of `early` is not seen yet. The older
						// write's wait is read from outside its transaction, once its lock request went out.
						const admitted = olderWriteWithoutClaim(db, 60_000, undefined, early);
						const olderWaited = await Promise.race([
							admitted.then(() => false),
							until(async () => (await sessionLockWaits(db, early)) > 0, 300, { pollMs: 5 }).then(
								() => true,
								() => false,
							),
						]);
						await unlockLate();
						const older = await admitted;
						await older.end();
						checked = { olderWaited, olderLetThrough: older.letThrough };
					} finally {
						gate.open();
						await unlockEarly();
						await unlockLate();
					}
				}
				expect(checked).toEqual({ olderWaited: true, olderLetThrough: false });
				for (const release of releases) release?.();
			},
			60_000,
		);

		it("stores no held write on a row ahead of the database clock, back within one expiry, while an older build's write without a claim let through when it was further ahead is open", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const starve = starver(db);
			const storage = await db.open({ lease: LEASE, wrap: starve.wrap });
			const file = sessionFile(db);
			const release = await storage.acquireSessionClaim?.(ID, file);
			expect(release).toBeTruthy();
			await storage.writeText(file, transcript(ID, "before"));
			await storage.drain();
			await starve.holdBeats();
			// The database clock went back: the row is more than one expiry ahead of it, expired to every other store.
			await db.ageLease(ID, -(LEASE.expiryMs + 600));
			const older = await olderWriteWithoutClaim(db);
			// The row comes back within one expiry ahead, where no other store finds it expired, and is still ahead.
			await until(async () => ((await db.leases(ID))[0]?.ageMs ?? 0) > -LEASE.expiryMs + 100, 5000, {
				what: "the row to come back within one expiry ahead",
				pollMs: 10,
			});
			const aheadAtWrite = ((await db.leases(ID))[0]?.ageMs ?? 0) < 0;
			const ended = Bun.sleep(OLDER_OPEN_MS).then(() => older.end());
			const outcome = await outcomeOf(WRITES[0].run(storage, file));
			const heldAt = performance.now();
			const endedAt = await ended;
			starve.releaseBeats();
			await storage.drain().catch(() => undefined);
			expect({
				olderLetThrough: older.letThrough,
				aheadAtWrite,
				outcome,
				storedWhileOlderOpen: outcome === "written" && heldAt < endedAt,
			}).toEqual({ olderLetThrough: true, aheadAtWrite: true, outcome: "written", storedWhileOlderOpen: false });
			release?.();
		}, 40_000);

		it.skipIf(adapter !== "postgres")(
			"stores no held write on a row the database clock stepped back to within its lapse, while an older build's write without a claim let through on the expired row is open",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const starve = starver(db);
				const storage = await db.open({ lease: LEASE, wrap: starve.wrap });
				const file = sessionFile(db);
				const release = await storage.acquireSessionClaim?.(ID, file);
				expect(release).toBeTruthy();
				await storage.writeText(file, transcript(ID, "before"));
				await storage.drain();
				// No heartbeat of this store reaches the row, which expires on the database clock as time passes.
				await starve.holdBeats();
				await until(async () => ((await db.leases(ID))[0]?.ageMs ?? 0) > LEASE.expiryMs + 200, 10_000, {
					what: "the row to expire",
				});
				const older = await olderWriteWithoutClaim(db);
				// The database clock steps back once, to 1 s after the row's heartbeat: the row, unchanged as the clock
				// reads it, is fresh again. Moving the heartbeat forward by the step shows the fence the same age.
				const age = (await db.leases(ID))[0]?.ageMs ?? 0;
				await db.ageLease(ID, -(age - 1000));
				const freshAtWrite = ((await db.leases(ID))[0]?.ageMs ?? Number.NaN) < LEASE.expiryMs - LEASE.heartbeatMs;
				const ended = Bun.sleep(OLDER_OPEN_MS).then(() => older.end());
				const outcome = await outcomeOf(WRITES[0].run(storage, file));
				const heldAt = performance.now();
				const endedAt = await ended;
				starve.releaseBeats();
				await storage.drain().catch(() => undefined);
				expect({
					olderLetThrough: older.letThrough,
					freshAtWrite,
					outcome,
					storedWhileOlderOpen: outcome === "written" && heldAt < endedAt,
				}).toEqual({ olderLetThrough: true, freshAtWrite: true, outcome: "written", storedWhileOlderOpen: false });
				release?.();
			},
			40_000,
		);

		for (const write of WRITES) {
			it(`lands ${write.name} whose claim's confirmation is answered past one expiry only after an older build's write without a claim, let through on the row expired since, ends, though the database clock stepped back so the row reads fresh`, async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const starve = starver(db);
				const storage = await db.open({ lease: LEASE, wrap: starve.wrap });
				const file = sessionFile(db);
				const release = await storage.acquireSessionClaim?.(ID, file);
				expect(release).toBeTruthy();
				await storage.writeText(file, transcript(ID, "before"));
				await storage.drain();
				const ageOf = async (): Promise<number> => (await db.leases(ID))[0]?.ageMs ?? Number.NaN;
				// No heartbeat of this store reaches the row: the write's fence finds it lapsed and confirms the claim.
				await starve.holdBeats();
				await until(async () => (await ageOf()) > LEASE.expiryMs - LEASE.heartbeatMs + 200, 10_000, {
					what: "the row to lapse",
				});
				const seen: { older?: Awaited<ReturnType<typeof olderWriteWithoutClaim>>; ended?: Promise<number> } = {};
				let freshAtRetry = false;
				starve.afterConfirmation(async () => {
					// The confirmation refreshed the row and committed; the store gets its answer only once the row has
					// expired again. An older build's write without a claim is let through on it, and then the database
					// clock steps back to 200 ms after the confirmation's refresh, so the unchanged row reads fresh, and
					// stays so while the write that runs again waits for that write.
					await until(async () => (await ageOf()) > LEASE.expiryMs + 200, 10_000, {
						what: "the confirmed row to expire",
					});
					const older = await olderWriteWithoutClaim(db);
					seen.older = older;
					if (adapter === "postgres") {
						// Moving the heartbeat forward by the step shows the fence the same age as the step would.
						await db.ageLease(ID, -((await ageOf()) - 200));
						freshAtRetry = (await ageOf()) < LEASE.expiryMs - LEASE.heartbeatMs;
					} else {
						// The older write's share lock keeps the row from being written, so the step is the clock's own:
						// the store's transactions set their session's `timestamp`, which NOW() reads from then on.
						const [row] = await db.sql(`SELECT heartbeat_at FROM ${db.leaseTable} WHERE session_id = @1`, [ID]);
						const setClock = `SET timestamp = ${(Number(row?.heartbeat_at) + 200) / 1000}`;
						starve.stepClock(setClock);
						freshAtRetry = (await ageUnderClock(db, setClock)) < LEASE.expiryMs - LEASE.heartbeatMs;
					}
					seen.ended = Bun.sleep(OLDER_OPEN_MS).then(() => older.end());
				});
				const outcome = await outcomeOf(write.run(storage, file));
				const heldAt = performance.now();
				const endedAt = await seen.ended;
				starve.releaseBeats();
				await storage.drain().catch(() => undefined);
				expect({
					answeredLate: seen.older !== undefined,
					olderLetThrough: seen.older?.letThrough,
					freshAtRetry,
					outcome,
					storedWhileOlderOpen: outcome === "written" && !(endedAt !== undefined && heldAt >= endedAt),
				}).toEqual({
					answeredLate: true,
					olderLetThrough: true,
					freshAtRetry: true,
					outcome: "written",
					storedWhileOlderOpen: false,
				});
				release?.();
			}, 40_000);
		}

		it.skipIf(adapter !== "postgres")(
			"takes the session locks of a move past the confirmation of both its claims in the order of their keys, either way, so two such moves in opposite directions wait at the first lock",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const starve = starver(db);
				const storage = await db.open({ lease: LEASE, wrap: starve.wrap });
				const stemOf = (id: string): string =>
					path.join(db.dir.path(), "sessions", "-project-", `2027-01-01T00-00-00-000Z_${id}`);
				const artifact = (id: string, name: string): string => path.join(stemOf(id), `${name}.jsonl`);
				const releases = [
					await storage.acquireSessionClaim?.(ID, `${stemOf(ID)}.jsonl`),
					await storage.acquireSessionClaim?.(ID_B, `${stemOf(ID_B)}.jsonl`),
				];
				expect(releases.every(Boolean)).toBe(true);
				await storage.writeText(artifact(ID, "one"), transcript(ID, "one"));
				await storage.writeText(artifact(ID_B, "two"), transcript(ID_B, "two"));
				await storage.drain();
				// No heartbeat reaches either row: each move's fences find both lapsed and confirm both claims, one after
				// the other, and the move runs a last time under both sessions' exclusive locks.
				await starve.holdBeats();
				const exclusive = /^SELECT pg_catalog\.pg_advisory_xact_lock\(/;
				const lockOrderOf = async (move: () => Promise<void>): Promise<string[]> => {
					await until(
						async () => {
							const ages = [(await db.leases(ID))[0]?.ageMs ?? 0, (await db.leases(ID_B))[0]?.ageMs ?? 0];
							return ages.every(age => age > LEASE.expiryMs - LEASE.heartbeatMs + 200);
						},
						10_000,
						{ what: "both rows to lapse" },
					);
					const from = starve.sentWith(exclusive).length;
					await move();
					return starve
						.sentWith(exclusive)
						.slice(from)
						.map(({ values }) => String(values.find(value => value === ID || value === ID_B)));
				};
				// A move's fences come in its paths' order: the source's session, then the destination's.
				const forward = await lockOrderOf(() => storage.rename(artifact(ID, "one"), artifact(ID_B, "one")));
				const backward = await lockOrderOf(() => storage.rename(artifact(ID_B, "two"), artifact(ID, "two")));
				starve.releaseBeats();
				await storage.drain().catch(() => undefined);
				const keyOrder = await inKeyOrder(db, [ID, ID_B]);
				expect({
					forward: forward.slice(-2),
					backward: backward.slice(-2),
					moved: [(await db.row(artifact(ID_B, "one")))?.content, (await db.row(artifact(ID, "two")))?.content],
				}).toEqual({
					forward: keyOrder,
					backward: keyOrder,
					moved: [transcript(ID, "one"), transcript(ID_B, "two")],
				});
				for (const release of releases) release?.();
			},
			40_000,
		);

		it.skipIf(adapter !== "postgres")(
			"lands a move past the confirmation of its destination's claim, and refuses by that fresh row a move without a claim between the same two sessions that locked the source's expired row while the confirmation's answer was on its way, with no deadlock and no lock timeout",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const stemOf = (id: string): string =>
					path.join(db.dir.path(), "sessions", "-project-", `2027-01-01T00-00-00-000Z_${id}`);
				const artifact = (id: string, name: string): string => path.join(stemOf(id), `${name}.jsonl`);
				// The source session's lease row is another holder's, expired: each move locks it in its fence.
				const holder = await db.open({ lease: STILL });
				const releaseSource = await holder.acquireSessionClaim?.(ID, `${stemOf(ID)}.jsonl`);
				expect(releaseSource).toBeTruthy();
				await holder.writeText(artifact(ID, "one"), transcript(ID, "one"));
				await holder.writeText(artifact(ID, "two"), transcript(ID, "two"));
				await holder.drain();
				await db.ageLease(ID, STILL.expiryMs + 60_000);
				const errors: string[] = [];
				const starve = starver(db);
				const owner = await db.open({ lease: LEASE, wrap: client => recordingErrors(starve.wrap(client), errors) });
				const releaseDestination = await owner.acquireSessionClaim?.(ID_B, `${stemOf(ID_B)}.jsonl`);
				expect(releaseDestination).toBeTruthy();
				let gate: GatedClient | undefined;
				const unclaimed = await db.open({
					lease: LEASE,
					wrap: client => {
						// Held once it has locked the source's lease row, before its fence of the destination.
						gate = gatedClient(recordingErrors(client, errors), / AS refuses FROM /, "after", ID);
						return gate.client;
					},
				});
				if (!gate) throw new Error("the unclaimed store's client was not gated");
				const paused = gate;
				// No heartbeat reaches the destination's row: the owner's move finds it lapsed and confirms the claim.
				await starve.holdBeats();
				await until(
					async () => ((await db.leases(ID_B))[0]?.ageMs ?? 0) > LEASE.expiryMs - LEASE.heartbeatMs + 200,
					10_000,
					{ what: "the destination's row to lapse" },
				);
				let other: Promise<string> = Promise.resolve("not sent");
				starve.afterConfirmation(async () => {
					// The confirmation committed; before the owner gets its answer, the move without a claim locks the
					// source's row, and waits there.
					paused.close();
					other = outcomeOf(unclaimed.rename(artifact(ID, "two"), artifact(ID_B, "two")));
					await paused.paused();
				});
				let settled = false;
				const moved = outcomeOf(owner.rename(artifact(ID, "one"), artifact(ID_B, "one"))).finally(() => {
					settled = true;
				});
				let ownerWaited = false;
				try {
					// The owner's move runs again and waits for a lock the other move holds: the destination's advisory
					// lock, or the source's row.
					await until(
						async () => {
							ownerWaited =
								(await sessionLockWaits(db, ID_B)) > 0 || (await rowLockWaiters(db, "RowShareLock")).length > 0;
							return ownerWaited || settled;
						},
						20_000,
						{ what: "the owner's move to wait for a lock or to end", pollMs: 5 },
					);
				} finally {
					paused.open();
				}
				const outcomes = { owner: await moved, other: await other };
				starve.releaseBeats();
				await owner.drain().catch(() => undefined);
				expect({
					ownerWaited,
					...outcomes,
					moved: (await db.row(artifact(ID_B, "one")))?.content,
					kept: (await db.row(artifact(ID, "two")))?.content,
					lockErrors: lockErrors(errors),
				}).toEqual({
					ownerWaited: true,
					owner: "written",
					other: "refused: SessionLeaseLostError",
					moved: transcript(ID, "one"),
					kept: transcript(ID, "two"),
					lockErrors: [],
				});
				releaseDestination?.();
				releaseSource?.();
			},
			40_000,
		);

		it.skipIf(adapter !== "postgres")(
			"lands two moves without a claim in opposite directions between two sessions whose lease rows expired, each locking the rows in session-id order, with no deadlock",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const stemOf = (id: string): string =>
					path.join(db.dir.path(), "sessions", "-project-", `2027-01-01T00-00-00-000Z_${id}`);
				const artifact = (id: string, name: string): string => path.join(stemOf(id), `${name}.jsonl`);
				const holder = await db.open({ lease: STILL });
				const releases = [
					await holder.acquireSessionClaim?.(ID, `${stemOf(ID)}.jsonl`),
					await holder.acquireSessionClaim?.(ID_B, `${stemOf(ID_B)}.jsonl`),
				];
				expect(releases.every(Boolean)).toBe(true);
				await holder.writeText(artifact(ID, "one"), transcript(ID, "one"));
				await holder.writeText(artifact(ID_B, "two"), transcript(ID_B, "two"));
				await holder.drain();
				await db.ageLease(ID, STILL.expiryMs + 60_000);
				await db.ageLease(ID_B, STILL.expiryMs + 60_000);
				const errors: string[] = [];
				// Each move is held once it has locked a row: the forward one at the first session's, the backward one
				// at the second session's, which it locks first only out of session-id order.
				const gated = async (id: string): Promise<{ store: SqlSessionStorage; gate: GatedClient }> => {
					let gate: GatedClient | undefined;
					const store = await db.open({
						lease: LEASE,
						wrap: client => {
							gate = gatedClient(recordingErrors(client, errors), / AS refuses FROM /, "after", id);
							return gate.client;
						},
					});
					if (!gate) throw new Error("the store's client was not gated");
					return { store, gate };
				};
				const forward = await gated(ID);
				const backward = await gated(ID_B);
				forward.gate.close();
				backward.gate.close();
				let backwardPaused = false;
				void backward.gate.paused().then(() => {
					backwardPaused = true;
				});
				const outcomes: Promise<string>[] = [];
				try {
					outcomes.push(outcomeOf(forward.store.rename(artifact(ID, "one"), artifact(ID_B, "one"))));
					await forward.gate.paused();
					outcomes.push(outcomeOf(backward.store.rename(artifact(ID_B, "two"), artifact(ID, "two"))));
					// In session-id order the backward move waits for the first session's row; out of it, it locks the
					// second session's row and stops at its gate.
					await until(
						async () => backwardPaused || (await rowLockWaiters(db, "RowShareLock")).length > 0,
						10_000,
						{ what: "the backward move to wait for a row's lock or to lock one", pollMs: 5 },
					);
				} finally {
					forward.gate.open();
					backward.gate.open();
				}
				expect({
					outcomes: await Promise.all(outcomes),
					moved: [(await db.row(artifact(ID_B, "one")))?.content, (await db.row(artifact(ID, "two")))?.content],
					lockErrors: lockErrors(errors),
				}).toEqual({
					outcomes: ["written", "written"],
					moved: [transcript(ID, "one"), transcript(ID_B, "two")],
					lockErrors: [],
				});
				for (const release of releases) release?.();
			},
			40_000,
		);

		it("refuses a write for now as a claim with no answer when only this process's clock asks for a confirmation on a fresh row and an older build's write without a claim holds the session's lock past the bound, and lands it once that write ends", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const starve = starver(db);
			const storage = await db.open({ lease: LEASE, wrap: starve.wrap });
			const file = sessionFile(db);
			const release = await storage.acquireSessionClaim?.(ID, file);
			expect(release).toBeTruthy();
			await storage.writeText(file, transcript(ID, "before"));
			await storage.drain();
			const ageOf = async (): Promise<number> => (await db.leases(ID))[0]?.ageMs ?? Number.NaN;
			// This process sees no refresh of the row for longer than the expiry less one interval, while the row is
			// fresh on the database clock: a heartbeat that committed, whose answer never reached the store.
			await starve.holdBeats();
			await until(async () => (await ageOf()) > LEASE.expiryMs - LEASE.heartbeatMs + 200, 10_000, {
				what: "the claim's validity to pass",
			});
			await db.ageLease(ID, -((await ageOf()) - 200));
			const freshAtWrite = (await ageOf()) < LEASE.expiryMs - LEASE.heartbeatMs;
			// An older build's write without a claim that found the row fresh, so it will refuse its own write, and is
			// still open: it holds the session's lock shared (PostgreSQL) or the row's share lock (MySQL, MariaDB).
			const older = await olderWriteWithoutClaim(db);
			const confirmation =
				adapter === "postgres"
					? /pg_try_advisory_xact_lock\(.* AS locked/
					: /END AS stale FROM \S+ WHERE session_id = \S+ FOR UPDATE NOWAIT/;
			const askedBefore = starve.sent(confirmation).length;
			const first = await reasonOf(WRITES[0].run(storage, file));
			const askedDatabase = starve.sent(confirmation).length > askedBefore;
			const storedAfterRefusal = (await db.row(file))?.content;
			await older.end();
			const second = await reasonOf(WRITES[0].run(storage, file));
			starve.releaseBeats();
			await storage.drain().catch(() => undefined);
			expect({
				freshAtWrite,
				olderLetThrough: older.letThrough,
				first,
				askedDatabase,
				storedAfterRefusal,
				lost: storage.sessionClaimLost?.(ID),
				second,
				stored: (await db.row(file))?.content,
			}).toEqual({
				freshAtWrite: true,
				olderLetThrough: false,
				first: "SessionLeaseFenceTimeoutError claim-unanswered",
				askedDatabase: true,
				storedAfterRefusal: transcript(ID, "before"),
				lost: false,
				second: "written",
				stored: `${transcript(ID, "before")}${WRITES[0].text}`,
			});
			release?.();
		}, 40_000);

		for (const write of WRITES) {
			it.skipIf(adapter !== "postgres")(
				`refuses ${write.name} without a claim whose row lock waited while another holder's row came back within one expiry ahead`,
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const file = sessionFile(db);
					const holder = await db.open({ lease: STILL });
					const release = await holder.acquireSessionClaim?.(ID, file);
					expect(release).toBeTruthy();
					await holder.writeText(file, transcript(ID, "before"));
					await holder.drain();
					const unclaimed = await db.open({ lease: STILL });
					const age = async (): Promise<number> => (await db.leases(ID))[0]?.ageMs ?? Number.NaN;
					// Another holder's row, more than one expiry ahead of a clock that went back: expired to this check
					// for 1.2 s more. A transaction that locked the row and changes nothing holds the write's row lock.
					await db.ageLease(ID, -(STILL.expiryMs + 1200));
					const unlock = await db.lockLeaseRow(ID);
					let ageAtWait = Number.NaN;
					let outcome: Promise<string> = Promise.resolve("not sent");
					try {
						outcome = outcomeOf(write.run(unclaimed, file));
						// The write's locking read waits for the row's lock while the row is still expired to it.
						await until(async () => (await rowLockWaiters(db, "RowShareLock")).length > 0, 1000, {
							what: "the write's fence to wait for the row's lock",
							pollMs: 5,
						});
						ageAtWait = await age();
						// The row comes back within one expiry ahead before the lock is let go, within the fence's 2 s bound.
						await until(async () => (await age()) > -STILL.expiryMs + 50, 2000, {
							what: "the row to come back within one expiry ahead",
							pollMs: 5,
						});
					} finally {
						await unlock();
					}
					expect({
						waitedWhileExpired: ageAtWait < -STILL.expiryMs,
						outcome: await outcome,
						stored: (await db.row(file))?.content,
					}).toEqual({
						waitedWhileExpired: true,
						outcome: "refused: SessionLeaseLostError",
						stored: transcript(ID, "before"),
					});
					release?.();
				},
				40_000,
			);
		}

		it("refuses for now, as lock-wait, a write without a claim whose row lock another write without a claim holds past the bound", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const file = sessionFile(db);
			const other = path.join(file.slice(0, -".jsonl".length), "subagent.jsonl");
			const holder = await db.open({ lease: STILL });
			const release = await holder.acquireSessionClaim?.(ID, file);
			expect(release).toBeTruthy();
			await holder.writeText(file, transcript(ID, "before"));
			await holder.drain();
			await db.ageLease(ID, STILL.expiryMs + 60_000);
			let gate: GatedClient | undefined;
			const first = await db.open({
				lease: STILL,
				wrap: client => {
					// Held once its row lock is taken, before it writes.
					gate = gatedClient(client, / AS refuses FROM /);
					return gate.client;
				},
			});
			if (!gate) throw new Error("the first store's client was not gated");
			const second = await db.open({ lease: STILL });
			gate.close();
			const firstWrite = reasonOf(first.writeText(file, transcript(ID, "first without a claim")));
			let secondOutcome: string;
			try {
				await gate.paused();
				secondOutcome = await reasonOf(second.writeText(other, transcript(ID, "second without a claim")));
			} finally {
				gate.open();
			}
			expect({ first: await firstWrite, second: secondOutcome, other: (await db.row(other))?.content }).toEqual({
				first: "written",
				second: "SessionLeaseFenceTimeoutError lock-wait",
				other: undefined,
			});
			release?.();
		}, 40_000);

		it("lands two stores' writes without a claim of one session whose lease expired, sent at once", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const file = sessionFile(db);
			const holder = await db.open({ lease: STILL });
			const release = await holder.acquireSessionClaim?.(ID, file);
			expect(release).toBeTruthy();
			await holder.writeText(file, transcript(ID, "before"));
			await db.ageLease(ID, STILL.expiryMs + 60_000);
			const stores = [await db.open({ lease: STILL }), await db.open({ lease: STILL })];
			// Each write locks the expired row after its check: the two wait for each other, and neither is refused.
			const outcomes: Record<string, number> = {};
			for (let round = 0; round < 20; round++) {
				const writes = stores.map((store, index) => store.writeText(file, transcript(ID, `${index} ${round}`)));
				for (const outcome of await Promise.all(writes.map(outcomeOf))) {
					outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
				}
			}
			expect(outcomes).toEqual({ written: 40 });
			release?.();
		}, 60_000);
	});

	describe.skipIf(skip)(`${adapter}: the reason a lease check's refusal gives`, () => {
		it("refuses a held write whose lease check waits past its bound for another transaction's lock as lock-wait, and keeps the claim", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const storage = await db.open({ lease: STILL });
			const file = sessionFile(db);
			const release = await storage.acquireSessionClaim?.(ID, file);
			expect(release).toBeTruthy();
			await storage.writeText(file, transcript(ID, "before"));
			await storage.drain();
			const unlock = await db.lockLeaseRow(ID);
			let error: unknown;
			try {
				error = await rejection(WRITES[0].run(storage, file));
			} finally {
				await unlock();
			}
			const after = await outcomeOf(WRITES[1].run(storage, file));
			expect({
				error: error instanceof Error ? error.name : String(error),
				reason: error instanceof Error && "reason" in error ? error.reason : undefined,
				lost: storage.sessionClaimLost?.(ID),
				after,
				stored: (await db.row(file))?.content === WRITES[1].text,
			}).toEqual({
				error: "SessionLeaseFenceTimeoutError",
				reason: "lock-wait",
				lost: false,
				after: "written",
				stored: true,
			});
			release?.();
		}, 40_000);

		it("refuses a write whose claim statement waits past its bound behind a lock of its own lease row as claim-unanswered", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const storage = await db.open({ lease: STILL });
			const file = sessionFile(db);
			const first = await storage.acquireSessionClaim?.(ID, file);
			expect(first).toBeTruthy();
			await storage.writeText(file, transcript(ID, "before"));
			await storage.drain();
			// The release gives up behind the lock and leaves this store's row; the next claim's statement waits for
			// that lock until its bound.
			const unlock = await db.lockLeaseRow(ID);
			let error: unknown;
			try {
				first?.();
				await storage.drain().catch(() => undefined);
				const again = storage.claimSession?.(ID, file);
				expect(again).toBeTruthy();
				error = await rejection(WRITES[1].run(storage, file));
				again?.();
			} finally {
				await unlock();
			}
			expect({
				error: error instanceof Error ? error.name : String(error),
				reason: error instanceof Error && "reason" in error ? error.reason : undefined,
				stored: (await db.row(file))?.content,
			}).toEqual({
				error: "SessionLeaseFenceTimeoutError",
				reason: "claim-unanswered",
				stored: transcript(ID, "before"),
			});
		}, 40_000);
	});
}
