/**
 * A claim's bound leaves out this process's stalls (see `LeaseReplyBound`), so a claim's answer can be read long after
 * the server gave it. These rows cover what that must not do.
 *
 * A claim whose answer is read only once the claim's validity ended (its expiry less one heartbeat interval, counted
 * from before its write went out) is not held on that answer: its row may have expired on the database clock, and
 * another process taken the session over, while this process stalled. Store A (this process) acquires a session
 * whose claim's `COMMIT` the server commits during a stall of A: on PostgreSQL a deferred trigger holds the commit
 * for `COMMIT_DELAY_MS`; on MySQL and MariaDB a sleep the plant sends with the `COMMIT`, in one batch, does. Store B,
 * another process, asks for the session from that `COMMIT` on, waiting for A's lease. Each row checks its plant on the
 * server's clock: the `COMMIT` committed during A's stall, and where B took the session over, it did so during A's
 * stall too, before A read its answer.
 *
 * - Takeover: A's stall outlasts its validity and its row's expiry, and B takes the session over meanwhile. A's
 *   acquire is refused (PostgreSQL confirms the claim, finds B's row and marks it lost; MySQL refuses a late answer),
 *   and B's lease row is left as it is.
 * - Control: a stall within A's validity. A holds the session, and B, which waits a while, is refused.
 * - No takeover: A's stall outlasts its validity, and nobody asks for the session. PostgreSQL confirms the claim, which
 *   renews its row; MySQL refuses it, and the acquire's release deletes the row A committed.
 * - PostgreSQL's confirmation itself: A reads the answer of the confirmation's `COMMIT` only after the validity it
 *   renewed, and B took the session over meanwhile; or the confirmation finds the session's lock held (shared, as a
 *   write without a claim holds it) until its bound ends. A's acquire is refused either way (the "no takeover" row is
 *   the control: a confirmation answered at once holds the claim).
 *
 * And on MySQL and MariaDB a claim's lock wait stays on the wall clock: a stall that the claim's bound leaves out does
 * not lengthen the server's wait of the claim's `INSERT` for a gap lock another transaction holds (`#mysqlClaimWork`).
 * After a stall past the acquire's wait, the `INSERT` waits one second (the server's least), and the claim is refused
 * as lock contention; the plant's control frees the lock within that second, and the claim lands.
 */
import { expect, it } from "bun:test";
import { SQL } from "bun";
import * as path from "node:path";
import {
	LEASE_REPLY_BOUND_MS,
	type SqlSessionStorage,
	type SqlSessionStorageClient,
	type SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	type LeaseDb,
	LeaseProcess,
	openLeaseDb,
	ROW_LEASE_BACKENDS,
	reserveWrapped,
	STILL,
} from "./sql-session-lease-fixture";

/** A's and B's lease: A's claim is valid for 1.5 s from before its write went out, and its row expires 2 s after it. */
const LEASE = { expiryMs: 2_000, heartbeatMs: 500 };
/** How long the server holds A's claim's `COMMIT`. */
const COMMIT_DELAY_MS = 250;
/** How long after A issued its claim's `COMMIT` A stalls. */
const STALL_AFTER_MS = 50;
/**
 * A stall past A's validity and its row's expiry, which leaves B, which reads the lease once a second, time to take
 * the session over before it ends.
 */
const LATE_STALL_MS = LEASE.expiryMs + 3_000;
/** A stall within A's validity, and within the bound of an acquire that does not wait (1 s): an older store's too. */
const SHORT_STALL_MS = 500;
/** How far apart this process's clock and the server's may read one moment for a plant check. */
const CLOCK_SLACK_MS = 150;

const SERVER_NOW = {
	postgres: "SELECT extract(epoch from clock_timestamp()) * 1000 AS at_ms",
	mysql: "SELECT UNIX_TIMESTAMP(SYSDATE(6)) * 1000 AS at_ms",
};

/** A synchronous stall of this process, `performance.now()` times. */
function stallFor(ms: number): { from: number; to: number } {
	const from = performance.now();
	Bun.sleepSync(ms);
	return { from, to: performance.now() };
}

const onServerClock = (at: number) => performance.timeOrigin + at;

/** The `at_ms` of the first row of a statement's answer, `NaN` when it has none. */
function firstAtMs(rows: unknown): number {
	const [row] = Array.isArray(rows) ? rows : [];
	return row && typeof row === "object" && "at_ms" in row ? Number(row.at_ms) : Number.NaN;
}

/**
 * On PostgreSQL: hold the first commit of a transaction that wrote a lease row naming this process for
 * `COMMIT_DELAY_MS`, and record the server's clock at that commit in `<lease table>_plant`. Returns what drops it.
 */
async function plantCommitDelay(db: LeaseDb): Promise<() => Promise<void>> {
	const lease = db.leaseTable;
	await db.sql(`CREATE TABLE ${lease}_plant (at_ms float8 NOT NULL)`);
	// The store's statements run under a search_path of their own: the function names the fixture's schema itself.
	const [schema] = await db.sql("SELECT current_schema() AS name");
	await db.sql(
		`CREATE FUNCTION ${lease}_plant() RETURNS trigger LANGUAGE plpgsql ` +
			`SET search_path = "${String(schema?.name)}", pg_catalog AS $$ BEGIN ` +
			`IF NOT EXISTS (SELECT 1 FROM ${lease}_plant) THEN PERFORM pg_sleep(${COMMIT_DELAY_MS / 1_000}); ` +
			`INSERT INTO ${lease}_plant (at_ms) VALUES (extract(epoch from clock_timestamp()) * 1000); END IF; ` +
			"RETURN NULL; END $$",
	);
	await db.sql(
		`CREATE CONSTRAINT TRIGGER ${lease}_plant AFTER INSERT OR UPDATE ON ${lease} ` +
			`DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.pid = ${process.pid}) EXECUTE FUNCTION ${lease}_plant()`,
	);
	return async () => {
		await db.sql(`DROP FUNCTION IF EXISTS ${lease}_plant() CASCADE`);
		await db.sql(`DROP TABLE IF EXISTS ${lease}_plant`);
	};
}

/** A's client: its claim's `COMMIT` planted as the module describes, once armed. */
class CommitPlant {
	armed = false;
	/** This process's stall. */
	stalled: { from: number; to: number } | undefined;
	/** On MySQL: the server's clock once the sleep sent with the `COMMIT` ended, and right after the `COMMIT`. */
	mysqlCommit: Promise<{ after: number; before: number }> | undefined;
	/** When A issued its claim's `COMMIT`. */
	commitIssuedAt: number | undefined;
	/** PostgreSQL: the claim's try of the session's advisory lock, as A sent it. */
	claimLock: { query: string; values: unknown[] | undefined } | undefined;
	/**
	 * PostgreSQL, set by a case: run once the `COMMIT` of A's confirmation of its claim answered, before A reads that
	 * answer.
	 */
	onConfirmationCommit: (() => Promise<void>) | undefined;
	/** When the `COMMIT` of A's confirmation answered, and when A read that answer. */
	confirmation: { committedAt: number; readAt?: number } | undefined;
	/** How often A's tries of the session's advisory lock after its stall found it busy. */
	busyTries = 0;
	#claimConnection: SqlSessionStorageTransaction | undefined;
	#confirmationConnection: SqlSessionStorageTransaction | undefined;

	constructor(
		readonly db: LeaseDb,
		readonly stallMs: number,
		/** Called once A issued its claim's `COMMIT`, before the stall. */
		readonly onCommit: () => void,
	) {}

	/** After A's stall: its confirmation's lock tries and `COMMIT`, as the case plants them. */
	async #afterStall(target: SqlSessionStorageTransaction, query: string, values: unknown[] | undefined) {
		if (/pg_try_advisory_xact_lock\(/.test(query)) {
			const rows = await target.unsafe(query, values);
			const [row] = rows;
			if (row && typeof row === "object" && "locked" in row && row.locked === false) this.busyTries++;
			return rows;
		}
		if (query.includes(this.db.leaseTable) && /^UPDATE\b/.test(query)) this.#confirmationConnection = target;
		if (target !== this.#confirmationConnection || !/^COMMIT\b/.test(query) || this.confirmation) {
			return target.unsafe(query, values);
		}
		const answer = await target.unsafe(query, values);
		const confirmation: { committedAt: number; readAt?: number } = { committedAt: performance.now() };
		this.confirmation = confirmation;
		await this.onConfirmationCommit?.();
		confirmation.readAt = performance.now();
		return answer;
	}

	executor(target: SqlSessionStorageTransaction): SqlSessionStorageTransaction {
		return {
			unsafe: async (query, values) => {
				if (!this.armed) return target.unsafe(query, values);
				if (this.stalled) return this.#afterStall(target, query, values);
				if (this.commitIssuedAt !== undefined) return target.unsafe(query, values);
				if (!this.claimLock && /pg_try_advisory_xact_lock\(/.test(query)) this.claimLock = { query, values };
				if (query.includes(this.db.leaseTable) && /\bINSERT INTO\b/.test(query)) this.#claimConnection = target;
				if (target !== this.#claimConnection || !/^COMMIT\b/.test(query)) return target.unsafe(query, values);
				this.commitIssuedAt = performance.now();
				let answer: ReturnType<SqlSessionStorageTransaction["unsafe"]>;
				if (this.db.adapter === "postgres") {
					answer = Promise.resolve(target.unsafe(query, values));
				} else {
					// One batch: the driver sends a text statement without waiting for the answer to the one before it.
					const slept = Promise.resolve(
						target.unsafe(
							`SELECT SLEEP(${COMMIT_DELAY_MS / 1_000}) AS slept, UNIX_TIMESTAMP(SYSDATE(6)) * 1000 AS at_ms`,
						),
					);
					answer = Promise.resolve(target.unsafe(query, values));
					const after = Promise.resolve(target.unsafe(SERVER_NOW.mysql));
					this.mysqlCommit = Promise.all([slept, after]).then(([one, two]) => ({
						after: firstAtMs(one),
						before: firstAtMs(two),
					}));
				}
				this.onCommit();
				setTimeout(() => {
					this.stalled = stallFor(this.stallMs);
				}, STALL_AFTER_MS);
				return answer;
			},
		};
	}

	wrap(client: SqlSessionStorageClient): SqlSessionStorageClient {
		const exec = (connection: SqlSessionStorageTransaction) => this.executor(connection);
		return {
			options: client.options,
			unsafe: (query, values) => exec(client).unsafe(query, values),
			transaction: work => client.transaction(transaction => work(exec(transaction))),
			...reserveWrapped(client, exec),
			end: () => client.end?.() ?? Promise.resolve(),
		};
	}

	/** When the server committed A's claim, on its clock: a range that holds the commit. */
	async committed(): Promise<{ after: number; before: number } | undefined> {
		if (this.db.adapter !== "postgres") return this.mysqlCommit?.catch(() => undefined);
		const [row] = await this.db.sql(`SELECT at_ms FROM ${this.db.leaseTable}_plant`);
		const at = Number(row?.at_ms);
		return row === undefined ? undefined : { after: at - CLOCK_SLACK_MS, before: at };
	}
}

/** The lease row of `sessionId`: its holder's pid and its times, on the database clock. */
async function leaseRow(db: LeaseDb, sessionId: string) {
	const rows = await db.sql(
		`SELECT holder, pid, acquired_at, heartbeat_at FROM ${db.leaseTable} WHERE session_id = @1`,
		[sessionId],
	);
	return rows.map(row => ({
		holder: String(row.holder),
		pid: Number(row.pid),
		acquiredAt: Number(row.acquired_at),
		heartbeatAt: Number(row.heartbeat_at),
	}));
}

type Case = "takeover" | "control" | "no takeover";

const NAMES: Record<Case, string> = {
	takeover:
		"refuses a claim whose answer it read after the claim's validity ended, while another process took the session over, and leaves that process's lease as it is",
	control:
		"control: holds a claim whose answer it read after a stall within the claim's validity, and another process that waits for the session is refused",
	"no takeover":
		"a claim whose answer it read after the claim's validity ended, with nobody else asking: confirmed and held on PostgreSQL, refused with its row released on MySQL",
};

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	const dialect = adapter as "postgres" | "mysql";
	for (const kind of Object.keys(NAMES) as Case[]) {
		it.skipIf(!url)(
			`${NAMES[kind]} (${adapter})`,
			async () => {
				// If this regresses, a store that stalled past its claim's lease takes an answer the server gave before
				// the stall, and an exclusive open goes ahead in a session another process holds.
				await using cleanup = new AsyncDisposableStack();
				const db = await openLeaseDb(dialect, url ?? "");
				cleanup.defer(() => db[Symbol.asyncDispose]());
				const home = TempDir.createSync("@omp-claim-late-answer-");
				cleanup.defer(() => home.removeSync());
				const sessionId = crypto.randomUUID();
				const file = path.join(db.dir.path(), "sessions", "-late-", `2026-12-31T00-00-00-000Z_${sessionId}.jsonl`);
				let b: LeaseProcess | undefined;
				if (kind !== "no takeover") {
					b = await LeaseProcess.start(
						{ dsn: db.dsn, table: db.table, leaseTable: db.leaseTable, lease: LEASE },
						home.path(),
					);
					cleanup.defer(async () => {
						await b?.[Symbol.asyncDispose]();
					});
				}
				let bClaim: Promise<{ held?: boolean; error?: string }> | undefined;
				const plant = new CommitPlant(db, kind === "control" ? SHORT_STALL_MS : LATE_STALL_MS, () => {
					// B asks from A's COMMIT on: A's transaction holds the session's lock (PostgreSQL) or the new row's
					// (MySQL) until then, and B, finding A's lease, waits for it.
					bClaim = b?.run({
						op: "claim",
						sessionId,
						path: file,
						waitMs: kind === "control" ? 1_500 : LATE_STALL_MS + 3_000,
					});
				});
				const a: SqlSessionStorage = await db.open({ lease: LEASE, wrap: client => plant.wrap(client) });
				if (dialect === "postgres") {
					const drop = await plantCommitDelay(db);
					cleanup.defer(() => drop().catch(() => undefined));
				}
				plant.armed = true;
				const release = await a.acquireSessionClaim?.(sessionId, file, { waitMs: 0 });
				const settledAt = performance.now();
				const bAnswer = await bClaim;
				// What A's answer left once A's release (where it was refused) and B's heartbeats ran.
				await a.drain();
				const afterA = await leaseRow(db, sessionId);
				await Bun.sleep(2 * LEASE.heartbeatMs);
				const later = await leaseRow(db, sessionId);

				const stalled = plant.stalled;
				if (!stalled || plant.commitIssuedAt === undefined)
					throw new Error("UNKNOWN: A's claim's COMMIT was not planted");
				const committed = await plant.committed();
				if (!committed || !Number.isFinite(committed.after) || !Number.isFinite(committed.before)) {
					throw new Error("UNKNOWN: the server's clock at A's COMMIT was not read");
				}
				const from = onServerClock(stalled.from);
				const to = onServerClock(stalled.to);
				const read = (at: number) =>
					`${Math.round(at - from)} ms from the stall's start (0..${Math.round(to - from)})`;
				if (committed.after < from - CLOCK_SLACK_MS || committed.before > to - CLOCK_SLACK_MS) {
					throw new Error(
						`UNKNOWN: A's COMMIT did not commit during its stall: ${read(committed.after)}..${read(committed.before)}`,
					);
				}
				if (settledAt < stalled.to) throw new Error("UNKNOWN: A's acquire settled before its stall ended");
				console.log(
					`claim-late-answer ${adapter} ${kind}: A ${release ? "held" : "refused"}, B ${JSON.stringify(bAnswer ?? null)}; ` +
						`ms from A's stall start: COMMIT committed ${Math.round(committed.after - from)}..${Math.round(committed.before - from)}, ` +
						`stall ended ${Math.round(to - from)}, A settled ${Math.round(onServerClock(settledAt) - from)}, ` +
						`rows after A ${JSON.stringify(afterA.map(row => ({ pid: row.pid, acquired: Math.round(row.acquiredAt - from), beat: Math.round(row.heartbeatAt - from) })))}`,
				);

				if (kind === "takeover") {
					const [taken] = afterA;
					if (bAnswer?.held !== true || !taken) {
						throw new Error(`UNKNOWN: B did not take the session over: ${JSON.stringify(bAnswer)}`);
					}
					if (taken.acquiredAt > to - CLOCK_SLACK_MS) {
						throw new Error(
							`UNKNOWN: B took the session over only at ${read(taken.acquiredAt)}, after A's stall`,
						);
					}
					expect({
						a: release ? "held" : "refused",
						rows: afterA.map(row => (row.pid === b?.pid ? "B's" : "another's")),
						bLeaseLeftAsItIs:
							later.length === 1 &&
							later[0]?.holder === taken.holder &&
							later[0]?.acquiredAt === taken.acquiredAt,
					}).toEqual({ a: "refused", rows: ["B's"], bLeaseLeftAsItIs: true });
					return;
				}
				if (kind === "control") {
					expect({
						a: release ? "held" : "refused",
						b: bAnswer?.held === true ? "held" : "refused",
						rows: later.map(row => (row.pid === process.pid ? "A's" : "another's")),
					}).toEqual({ a: "held", b: "refused", rows: ["A's"] });
					release?.();
					return;
				}
				if (dialect === "postgres") {
					// Confirmed: the row still names A, and the confirmation renewed it after the stall.
					expect({
						a: release ? "held" : "refused",
						rows: afterA.map(row => (row.pid === process.pid ? "A's" : "another's")),
						renewedAfterTheStall: (afterA[0]?.heartbeatAt ?? 0) > to - CLOCK_SLACK_MS,
					}).toEqual({ a: "held", rows: ["A's"], renewedAfterTheStall: true });
					release?.();
					return;
				}
				// Refused: the acquire's release deleted the row A committed, by A's lease token.
				expect({ a: release ? "held" : "refused", rows: afterA.length }).toEqual({ a: "refused", rows: 0 });
			},
			60_000,
		);
	}
}

/**
 * PostgreSQL's confirmation of a late-answered claim. "late reply": the confirmation's `COMMIT` lands, and its answer is
 * held on this side until B took the session over after the renewed row expired, within the confirmation's strict
 * bound (3 s from after A's stall). A and B hold {@link CONFIRMATION_LEASE}, so that row expires 1 s after the
 * `COMMIT`, and B asks just after that: its first look at the lease finds the row expired and takes it over at once.
 * "busy lock": a transaction of another connection holds the session's advisory lock shared (as a write without a
 * claim does) from A's claim's `COMMIT` on, so the confirmation finds it busy until its bound ends.
 */
const CONFIRMATION = {
	"late reply":
		"refuses a claim whose confirmation of its late answer answered only after the validity it renewed, while another process took the session over",
	"busy lock":
		"refuses a claim whose confirmation of its late answer found the session's lock busy, and hands over no claim",
} as const;
/**
 * A's and B's lease in the "late reply" row: the renewed row expires 1 s after the confirmation's `COMMIT`, and the
 * validity it renews ends 0.75 s after. B's takeover then has from {@link B_ASK_AFTER_MS} to
 * {@link CONFIRMATION_REPLY_CAP_MS} (1.6 s) to settle. With {@link LEASE} it had from its second look at the lease,
 * a poll (1 s) after it asked at 1.2 s, to that cap: 0.5 s, and a loaded runner's B settled 0.6 s too late.
 */
const CONFIRMATION_LEASE = { expiryMs: 1_000, heartbeatMs: 250 };
/** How long after the confirmation's `COMMIT` answered B asks for the session: once the renewed row expired. */
const B_ASK_AFTER_MS = CONFIRMATION_LEASE.expiryMs + 100;
/** How long after the confirmation's `COMMIT` answered A reads that answer at the latest, B's takeover or not. */
const CONFIRMATION_REPLY_CAP_MS = 2_700;

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	if (adapter !== "postgres") continue;
	for (const [kind, name] of Object.entries(CONFIRMATION)) {
		it.skipIf(!url)(
			`${name} (postgres)`,
			async () => {
				// If this regresses, the confirmation of a late answer hands an acquire a claim nothing proved: one whose
				// row another process took over while the confirmation's answer was on its way, or one the confirmation
				// never reached, and an exclusive open goes ahead in a session another process may hold.
				await using cleanup = new AsyncDisposableStack();
				const db = await openLeaseDb("postgres", url ?? "");
				cleanup.defer(() => db[Symbol.asyncDispose]());
				const home = TempDir.createSync("@omp-claim-late-confirmation-");
				cleanup.defer(() => home.removeSync());
				const sessionId = crypto.randomUUID();
				const file = path.join(db.dir.path(), "sessions", "-late-", `2026-12-31T00-00-00-000Z_${sessionId}.jsonl`);
				const lease = kind === "late reply" ? CONFIRMATION_LEASE : LEASE;
				let b: LeaseProcess | undefined;
				if (kind === "late reply") {
					b = await LeaseProcess.start(
						{ dsn: db.dsn, table: db.table, leaseTable: db.leaseTable, lease },
						home.path(),
					);
					cleanup.defer(async () => {
						await b?.[Symbol.asyncDispose]();
					});
				}
				// "busy lock": another connection's transaction that holds the session's advisory lock shared.
				const locker = new SQL(db.dsn, { max: 1 });
				cleanup.defer(() => locker.close());
				const unlock = Promise.withResolvers<void>();
				cleanup.defer(() => unlock.resolve());
				let lockedAt: number | undefined;
				let holding: Promise<unknown> | undefined;
				let bClaim: Promise<{ held?: boolean; error?: string }> | undefined;
				let bSettledAt: number | undefined;
				const plant = new CommitPlant(db, LATE_STALL_MS, () => {
					const claimLock = plant.claimLock;
					if (kind !== "busy lock" || !claimLock) return;
					// Waits for A's claim to commit, which frees the lock, and then holds it shared.
					const shared = claimLock.query.replace("pg_try_advisory_xact_lock(", "pg_advisory_xact_lock_shared(");
					holding = locker.begin(async transaction => {
						await transaction.unsafe(shared, claimLock.values ?? []);
						lockedAt = performance.now();
						await unlock.promise;
					});
				});
				if (kind === "late reply") {
					plant.onConfirmationCommit = async () => {
						await Bun.sleep(B_ASK_AFTER_MS);
						bClaim = b?.run({ op: "claim", sessionId, path: file, waitMs: 3_000 });
						const settled = () => {
							bSettledAt = performance.now();
						};
						void bClaim?.then(settled, settled);
						await Promise.race([bClaim, Bun.sleep(CONFIRMATION_REPLY_CAP_MS - B_ASK_AFTER_MS)]);
					};
				}
				const a: SqlSessionStorage = await db.open({ lease, wrap: client => plant.wrap(client) });
				const drop = await plantCommitDelay(db);
				cleanup.defer(() => drop().catch(() => undefined));
				plant.armed = true;
				const release = await a.acquireSessionClaim?.(sessionId, file, { waitMs: 0 });
				const settledAt = performance.now();
				unlock.resolve();
				await holding?.catch(() => undefined);
				const bAnswer = await bClaim;
				await a.drain();
				const afterA = await leaseRow(db, sessionId);
				await Bun.sleep(2 * lease.heartbeatMs);
				const later = await leaseRow(db, sessionId);

				const stalled = plant.stalled;
				if (!stalled || plant.commitIssuedAt === undefined) {
					throw new Error("UNKNOWN: A's claim's COMMIT was not planted");
				}
				const committed = await plant.committed();
				const from = onServerClock(stalled.from);
				const to = onServerClock(stalled.to);
				if (!committed || committed.after < from - CLOCK_SLACK_MS || committed.before > to - CLOCK_SLACK_MS) {
					throw new Error("UNKNOWN: A's claim's COMMIT did not commit during its stall");
				}
				const confirmation = plant.confirmation;
				console.log(
					`claim-late-confirmation ${kind}: A ${release ? "held" : "refused"}, B ${JSON.stringify(bAnswer ?? null)}; ` +
						`ms from A's stall end: confirmation committed ${confirmation ? Math.round(confirmation.committedAt - stalled.to) : "-"}, ` +
						`B settled ${bSettledAt === undefined ? "-" : Math.round(bSettledAt - stalled.to)}, ` +
						`read ${confirmation?.readAt === undefined ? "-" : Math.round(confirmation.readAt - stalled.to)}, ` +
						`lock held shared from ${lockedAt === undefined ? "-" : Math.round(lockedAt - stalled.to)}, busy tries ${plant.busyTries}, ` +
						`A settled ${Math.round(settledAt - stalled.to)}; rows after A ${JSON.stringify(afterA.map(row => ({ pid: row.pid, acquired: Math.round(row.acquiredAt - to) })))}`,
				);
				if (kind === "busy lock") {
					// The confirmation met the lock held shared: A's tries after its stall found it busy. (This process
					// stalled, so `lockedAt` is when it read that the lock was held, not when the server granted it.)
					if (lockedAt === undefined) throw new Error("UNKNOWN: the session's lock was never held shared");
					if (plant.busyTries === 0) throw new Error("UNKNOWN: A's confirmation did not find the lock busy");
					// Refused: the acquire's release deleted the row A committed.
					expect({ a: release ? "held" : "refused", rows: afterA.length }).toEqual({ a: "refused", rows: 0 });
					release?.();
					return;
				}
				// B took the session over before A read its confirmation's answer, past the validity it renewed.
				const [taken] = afterA;
				if (confirmation?.readAt === undefined) throw new Error("UNKNOWN: A's claim was not confirmed");
				if (bAnswer?.held !== true || !taken || taken.pid !== b?.pid) {
					throw new Error(`UNKNOWN: B did not take the session over: ${JSON.stringify(bAnswer)}`);
				}
				if (bSettledAt === undefined || bSettledAt > confirmation.readAt) {
					throw new Error("UNKNOWN: B took the session over only after A read its confirmation's answer");
				}
				if (confirmation.readAt - confirmation.committedAt < lease.expiryMs - lease.heartbeatMs) {
					throw new Error("UNKNOWN: A read its confirmation's answer within the validity it renewed");
				}
				// The confirmation's bound started after A's stall: an answer read before that bound could end makes the
				// refusal the renewed validity's, not the bound's give-up.
				if (confirmation.readAt >= stalled.to + LEASE_REPLY_BOUND_MS) {
					throw new Error("UNKNOWN: A read its confirmation's answer only once its bound could have ended");
				}
				expect({
					a: release ? "held" : "refused",
					rows: afterA.map(row => (row.pid === b?.pid ? "B's" : "another's")),
					bLeaseLeftAsItIs:
						later.length === 1 && later[0]?.holder === taken.holder && later[0]?.acquiredAt === taken.acquiredAt,
				}).toEqual({ a: "refused", rows: ["B's"], bLeaseLeftAsItIs: true });
				release?.();
			},
			60_000,
		);
	}
}

/** The gap-lock cases: when the lock is freed, after A's stall ended. */
const GAP = {
	"waits no longer than the wall clock allows": { unlockAfterMs: 2_500 },
	"control: lands once the lock is freed within the server's least wait": { unlockAfterMs: 300 },
} as const;
/** A's wait for another holder, which a stall right after its claim's locking read outlasts. */
const GAP_WAIT_MS = 3_000;
const GAP_STALL_MS = 6_500;

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	if (adapter !== "mysql") continue;
	for (const [name, { unlockAfterMs }] of Object.entries(GAP)) {
		it.skipIf(!url)(
			`a MySQL claim's INSERT behind a gap lock ${name}, after a stall past its wait (mysql)`,
			async () => {
				// If this regresses, a stall that the claim's bound leaves out lengthens the server's lock wait of its
				// INSERT past the caller's wait, and an acquire that asked to wait 3 s takes a session seconds later.
				await using cleanup = new AsyncDisposableStack();
				const db = await openLeaseDb("mysql", url ?? "");
				cleanup.defer(() => db[Symbol.asyncDispose]());
				const sessionId = crypto.randomUUID();
				const file = path.join(db.dir.path(), "sessions", "-gap-", `2026-12-31T00-00-00-000Z_${sessionId}.jsonl`);
				let armed = false;
				let readRows: number | undefined;
				let stalled: { from: number; to: number } | undefined;
				const stallEnded = Promise.withResolvers<void>();
				/** The claim's `INSERT`, once armed: when it went out and ended, and the server's error number if any. */
				const seen: { insert?: { issuedAt: number; settledAt?: number; error?: string } } = {};
				const exec = (target: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
					unsafe: async (query, values) => {
						if (
							armed &&
							stalled === undefined &&
							/FOR UPDATE NOWAIT/.test(query) &&
							query.includes(db.leaseTable)
						) {
							const rows = await target.unsafe(query, values);
							readRows = rows.length;
							stalled = stallFor(GAP_STALL_MS);
							stallEnded.resolve();
							return rows;
						}
						if (armed && !seen.insert && query.includes(db.leaseTable) && /\bINSERT INTO\b/.test(query)) {
							const sent: { issuedAt: number; settledAt?: number; error?: string } = {
								issuedAt: performance.now(),
							};
							seen.insert = sent;
							try {
								return await target.unsafe(query, values);
							} catch (err) {
								sent.error = err && typeof err === "object" && "errno" in err ? String(err.errno) : String(err);
								throw err;
							} finally {
								sent.settledAt = performance.now();
							}
						}
						return target.unsafe(query, values);
					},
				});
				const a = await db.open({
					lease: STILL,
					wrap: (client): SqlSessionStorageClient => ({
						options: client.options,
						unsafe: (query, values) => exec(client).unsafe(query, values),
						transaction: work => client.transaction(transaction => work(exec(transaction))),
						...reserveWrapped(client, exec),
						end: () => client.end?.() ?? Promise.resolve(),
					}),
				});
				// Another transaction locks the session's missing lease row: a gap lock, which the claim's locking read
				// shares, and its INSERT waits for.
				const unlock = await db.lockLeaseRow(sessionId);
				let unlocked = false;
				cleanup.defer(async () => {
					if (!unlocked) await unlock().catch(() => undefined);
				});
				armed = true;
				const acquired = a.acquireSessionClaim?.(sessionId, file, { waitMs: GAP_WAIT_MS });
				await stallEnded.promise;
				await Bun.sleep(unlockAfterMs);
				const unlockedAt = performance.now();
				unlocked = true;
				await unlock();
				const release = await acquired;
				if (readRows !== 0)
					throw new Error(`UNKNOWN: the claim's locking read found ${readRows} rows, not the missing one`);
				const sent = seen.insert;
				if (sent && sent.issuedAt > unlockedAt)
					throw new Error("UNKNOWN: the claim's INSERT went out after the lock was freed");
				const waited = sent?.settledAt === undefined ? undefined : sent.settledAt - sent.issuedAt;
				const fromStall = (at: number | undefined) =>
					at === undefined || stalled === undefined ? "-" : `${Math.round(at - stalled.to)}`;
				console.log(
					`claim-gap-lock ${db.server} unlock ${unlockAfterMs}: A ${release ? "held" : "refused"}; ms from the stall's end: ` +
						`INSERT issued ${fromStall(sent?.issuedAt)}, ended ${fromStall(sent?.settledAt)} (${sent?.error ?? "answered"}), ` +
						`lock freed ${fromStall(unlockedAt)}`,
				);
				if (unlockAfterMs > 1_000) {
					// The INSERT, when one went out, waited the server's least wait and was refused as lock contention.
					expect({
						a: release ? "held" : "refused",
						insert:
							sent === undefined
								? "not sent"
								: waited !== undefined && waited < 2_000 && sent.error === "1205"
									? "refused within the server's least wait"
									: `${sent.error ?? "answered"} after ${Math.round(waited ?? -1)} ms`,
					}).toEqual({
						a: "refused",
						insert: sent === undefined ? "not sent" : "refused within the server's least wait",
					});
					return;
				}
				expect({
					a: release ? "held" : "refused",
					insertAnswered: sent !== undefined && sent.error === undefined,
				}).toEqual({
					a: "held",
					insertAnswered: true,
				});
				release?.();
			},
			60_000,
		);
	}
}
