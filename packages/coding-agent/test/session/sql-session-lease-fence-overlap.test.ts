/**
 * MySQL and MariaDB: a write to a session this store holds no claim on (a foreign write) and a write under
 * another store's claim of that session (a held write) are never admitted at once. A held write's fence
 * share-locks the session's lease row until the write ends. Two share locks do not conflict, so the foreign
 * fence locks the row exclusively, in the one statement that also reads whether another holder's lease is
 * fresh: otherwise a held write still open when its row aged past expiry and a foreign write that starts then
 * are both admitted, and so are a foreign write and a claim made between two statements of its fence.
 * Each case holds the other write open at a gate and asserts the foreign write's outcome before the gate opens,
 * so no timer decides which write ran first. The cases that depend on the isolation level run at REPEATABLE READ
 * and at READ COMMITTED: the store runs a MySQL write at the level of the login's session or the server, which
 * these cases set on each connection of the store ({@link openAtIsolation}). The server is the one `OMP_TEST_SQL_MYSQL_URL` names, MySQL or MariaDB, as the fixture reads it (`server`);
 * PostgreSQL's fence is not under test here.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import {
	SessionLeaseFenceTimeoutError,
	SessionLeaseLostError,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type {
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
	ROW_LEASE_BACKENDS,
	reserveWrapped,
	STILL,
	transcript,
	until,
} from "./sql-session-lease-fixture";

// These tests wait in real time on purpose: a lease row ages on the database clock, and a fence retries a refused
// lock for its bound, which no fake timer reaches.

/** The session most rows write: a canonical id, minted for the run, which the store writes into its statements. */
const ID = Bun.randomUUIDv7();
/** The session a rename's destination path names. */
const DST_ID = Bun.randomUUIDv7();
/** The foreign store's lease timings: its fence reads a row whose heartbeat is over one second old as expired. */
const FOREIGN = { expiryMs: 1000, heartbeatMs: 500 };
/** The fence's lock bound (`LEASE_FENCE_LOCK_BOUND_MS`). */
const FENCE_BOUND_MS = 2000;
/** How long past its start a write refused at the fence's bound may answer: the bound and a little room. */
const FENCE_SLACK_MS = 3500;
/** How long a claim behind a write's lock has to answer for the case to count it as not held up. */
const CLAIM_LOOK_MS = 2000;
/** How long a foreign fence meets a held write's row lock before the case locks the lease table for reading too. */
const SWITCH_AFTER_MS = 1000;
/**
 * How far past the fence's bound a write whose blocker changed may answer: under one 50 ms step of a bound
 * session id's rounded run-time bound, and the round trips of the last attempt and its rollback.
 */
const BOUND_MARGIN_MS = 300;
/** How far past the fence's bound the case holds back the opening of a write's next attempt. */
const LATE_OPENING_MS = 150;

function sessionFile(db: LeaseDb, dir = "-project-", id = ID): string {
	return path.join(db.dir.path(), "sessions", dir, `2026-12-31T00-00-00-000Z_${id}.jsonl`);
}

/** A store's read of `@sid`'s lease row: `=` its held fence, `<>` its foreign fence's decision. */
function leaseRead(db: LeaseDb, holder: "=" | "<>"): RegExp {
	return new RegExp(`FROM \\S*${db.leaseTable} WHERE session_id = .* AND holder ${holder} `);
}

/**
 * `"written"`, `"refused"` for a {@link SessionLeaseLostError}, `"timeout"` for a
 * {@link SessionLeaseFenceTimeoutError} (ownership unconfirmed, a claim kept), or any other error itself.
 */
function outcome(write: Promise<void>): Promise<unknown> {
	return write.then(
		() => "written",
		(err: unknown) =>
			err instanceof SessionLeaseLostError
				? "refused"
				: err instanceof SessionLeaseFenceTimeoutError
					? "timeout"
					: err,
	);
}

/** The `errno` of the server error that caused `err` (a fence's refusal names it as its cause), if any. */
function causeErrno(err: unknown): unknown {
	if (!(err instanceof Error) || !(err.cause instanceof Error) || !("errno" in err.cause)) return undefined;
	return err.cause.errno;
}

/** The isolation levels the level-dependent cases run at. */
type Isolation = "REPEATABLE READ" | "READ COMMITTED";

/**
 * A fixture at `isolation` whose stores run every transaction at that level. The fixture sets the level in the
 * client's `transaction()` alone, and a store that claims sessions runs each claim attempt and each fenced write on
 * a connection `reserve()` gives it (see `SqlSessionStorageClient.reserve`), at that connection's own level: so each
 * store's reserved connection gets the level for its session (`SET SESSION`), below the case's own `wrap`. A
 * transaction that sets its own level (a read's snapshot) still takes its own.
 */
async function openAtIsolation(adapter: LeaseDb["adapter"], url: string, isolation: Isolation): Promise<LeaseDb> {
	const db = await openLeaseDb(adapter, url, { isolation });
	const open = db.open;
	const leveled = (client: SqlSessionStorageClient): SqlSessionStorageClient => {
		const reserve = client.reserve?.bind(client);
		if (!reserve) return client;
		return {
			options: client.options,
			unsafe: (query, values) => client.unsafe(query, values),
			transaction: callback => client.transaction(callback),
			end: () => client.end?.() ?? Promise.resolve(),
			async reserve() {
				const connection = await reserve();
				await connection.unsafe(`SET SESSION TRANSACTION ISOLATION LEVEL ${isolation}`);
				return connection;
			},
		};
	};
	db.open = (options = {}) =>
		open({ ...options, wrap: client => (options.wrap ? options.wrap(leveled(client)) : leveled(client)) });
	return db;
}

/**
 * `client`, which notes in `admitted` when each `read` it sends admits a write: no row (no other holder's fresh
 * lease), or only rows whose `fresh` column is 0 (another holder's expired lease, locked).
 */
function admissionsOf(client: SqlSessionStorageClient, read: RegExp, admitted: number[]): SqlSessionStorageClient {
	const timed = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			const result = await executor.unsafe(query, values);
			const admits = result.every(
				row => typeof row === "object" && row !== null && "fresh" in row && Number(row.fresh) === 0,
			);
			if (read.test(query) && admits) admitted.push(performance.now());
			return result;
		},
	});
	return {
		options: client.options,
		unsafe: (query, values) => client.unsafe(query, values),
		transaction: callback => client.transaction(transaction => callback(timed(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, timed),
	};
}

/** Wait until `sessionId`'s lease row is older than {@link FOREIGN}'s expiry on the database clock. */
function expiredForForeign(db: LeaseDb, sessionId = ID): Promise<void> {
	return until(async () => ((await db.leases(sessionId))[0]?.ageMs ?? 0) > FOREIGN.expiryMs, 10_000, {
		what: `the lease row of ${sessionId} to be older than ${FOREIGN.expiryMs} ms`,
	});
}

/** A foreign fence read that a {@link fenceTraced} client sent: when, and the `errno` it was refused with, if any. */
interface FenceRead {
	readonly sentAt: number;
	errno: unknown;
}

/**
 * `client`, which notes in `reads` each `read` it sends, and runs `opening()`, when set, as each transaction opens
 * (after `START TRANSACTION` on a reserved connection), before the transaction's first statement.
 */
function fenceTraced(
	client: SqlSessionStorageClient,
	read: RegExp,
): { client: SqlSessionStorageClient; reads: FenceRead[]; setOpening(opening: () => Promise<void>): void } {
	const reads: FenceRead[] = [];
	let opening: (() => Promise<void>) | undefined;
	const traced = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			const entry: FenceRead | undefined = read.test(query)
				? { sentAt: performance.now(), errno: undefined }
				: undefined;
			if (entry) reads.push(entry);
			try {
				const result = await executor.unsafe(query, values);
				if (/^START TRANSACTION\b/i.test(query)) await opening?.();
				return result;
			} catch (err) {
				if (entry) entry.errno = err instanceof Error && "errno" in err ? err.errno : String(err);
				throw err;
			}
		},
	});
	return {
		client: {
			options: client.options,
			unsafe: (query, values) => client.unsafe(query, values),
			transaction: callback =>
				client.transaction(async transaction => {
					await opening?.();
					return callback(traced(transaction));
				}),
			end: () => client.end?.() ?? Promise.resolve(),
			...reserveWrapped(client, traced),
		},
		reads,
		setOpening(next) {
			opening = next;
		},
	};
}

/** The `errno` of a `NOWAIT` lock refusal on `db`'s server. */
function nowaitRefusal(db: LeaseDb): number {
	return db.server === "mariadb" ? 1205 : 3572;
}

/** A foreign fence read that a {@link deadlockTraced} client sent, and the session it named. */
interface NamedFenceRead extends FenceRead {
	readonly sessionId: string;
}

/**
 * `client`, which notes in `reads` each `read` it sends that names one of `sessionIds` (written in on MySQL, bound on
 * MariaDB), and fails the first such read of `deadlockAt` as a deadlock victim (errno 1213, injected: the read is not
 * sent) once `hold()` settles. The store runs the whole transaction again for a deadlock.
 */
function deadlockTraced(
	client: SqlSessionStorageClient,
	read: RegExp,
	sessionIds: readonly string[],
	deadlockAt: string,
	hold: () => Promise<void>,
): { client: SqlSessionStorageClient; reads: NamedFenceRead[]; deadlocks(): number } {
	const reads: NamedFenceRead[] = [];
	let deadlocks = 0;
	const traced = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			const sessionId = read.test(query)
				? sessionIds.find(id => query.includes(`'${id}'`) || (values ?? []).includes(id))
				: undefined;
			const entry: NamedFenceRead | undefined =
				sessionId === undefined ? undefined : { sessionId, sentAt: performance.now(), errno: undefined };
			if (entry) reads.push(entry);
			if (entry && sessionId === deadlockAt && deadlocks === 0) {
				deadlocks++;
				await hold();
				entry.errno = 1213;
				const deadlock = new Error("Deadlock found when trying to get lock; try restarting transaction (injected)");
				throw Object.assign(deadlock, { errno: 1213 });
			}
			try {
				return await executor.unsafe(query, values);
			} catch (err) {
				if (entry) entry.errno = err instanceof Error && "errno" in err ? err.errno : String(err);
				throw err;
			}
		},
	});
	return {
		client: {
			options: client.options,
			unsafe: (query, values) => client.unsafe(query, values),
			transaction: callback => client.transaction(transaction => callback(traced(transaction))),
			end: () => client.end?.() ?? Promise.resolve(),
			...reserveWrapped(client, traced),
		},
		reads,
		deadlocks: () => deadlocks,
	};
}

for (const { adapter, url } of ROW_LEASE_BACKENDS.filter(backend => backend.adapter === "mysql")) {
	describe.skipIf(!url)("SqlSessionStorage's fence for a write without a claim, MySQL or MariaDB", () => {
		for (const isolation of ["REPEATABLE READ", "READ COMMITTED"] as const) {
			it(`refuses it while a held write of the session is open after its row aged past expiry, and admits a later one, at ${isolation}`, async () => {
				await using db = await openAtIsolation(adapter, url ?? "", isolation);
				const file = sessionFile(db);
				let gate: GatedClient | undefined;
				const holder = await db.open({
					lease: STILL,
					wrap: client => {
						gate = gatedClient(client, leaseRead(db, "="));
						return gate.client;
					},
				});
				const admitted: number[] = [];
				const foreign = await db.open({
					lease: FOREIGN,
					wrap: client => admissionsOf(client, leaseRead(db, "<>"), admitted),
				});
				if (!gate) throw new Error("the holder's client was not gated");
				const release = await holder.acquireSessionClaim?.(ID, file);
				await holder.writeText(file, transcript(ID, "before"));
				await holder.drain();
				// A heartbeat of the holder's row now, on the database clock: fresh when the held write passes its fence.
				await db.sql(`UPDATE ${db.leaseTable} SET heartbeat_at = ${DB_NOW[adapter]} WHERE session_id = @1`, [ID]);
				gate.close();
				const held = outcome(holder.writeText(file, transcript(ID, "held")));
				try {
					// The held write passed its fence and stays open, its share lock of the row held, until the gate opens.
					await gate.paused();
					const [atHeldAdmission] = await db.leases(ID);
					await expiredForForeign(db);
					const [atForeignStart] = await db.leases(ID);
					const startedAt = performance.now();
					const whileHeldOpen = await outcome(foreign.writeText(file, transcript(ID, "foreign")));
					const answeredMs = performance.now() - startedAt;
					const admittedWhileHeldOpen = admitted.length;
					gate.open();
					const heldOutcome = await held;
					const later = await outcome(foreign.writeText(file, transcript(ID, "foreign, later")));
					console.log(
						`fence overlap on ${db.server} at ${isolation}: held write admitted (row age ` +
							`${atHeldAdmission?.ageMs} ms); foreign write started at row age ${atForeignStart?.ageMs} ms, ` +
							`answered after ${Math.round(answeredMs)} ms (${String(whileHeldOpen)}), admissions while the ` +
							`held write was open: ${admittedWhileHeldOpen}; held ${String(heldOutcome)}, later foreign ` +
							`write ${String(later)}`,
					);
					expect({
						heldAdmittedFresh: (atHeldAdmission?.ageMs ?? Number.POSITIVE_INFINITY) < FOREIGN.expiryMs,
						expiredWhenForeignStarted: (atForeignStart?.ageMs ?? 0) > FOREIGN.expiryMs,
						whileHeldOpen,
						admittedWhileHeldOpen,
						held: heldOutcome,
						later,
						stored: (await db.row(file))?.content,
					}).toEqual({
						heldAdmittedFresh: true,
						expiredWhenForeignStarted: true,
						whileHeldOpen: "refused",
						admittedWhileHeldOpen: 0,
						held: "written",
						later: "written",
						stored: transcript(ID, "foreign, later"),
					});
				} finally {
					gate.open();
					await held;
					release?.();
				}
			}, 60_000);

			it(`refuses it while another store's lease of the session is fresh, the holder idle or inside a write, at ${isolation}`, async () => {
				await using db = await openAtIsolation(adapter, url ?? "", isolation);
				const file = sessionFile(db);
				let gate: GatedClient | undefined;
				const holder = await db.open({
					lease: STILL,
					wrap: client => {
						gate = gatedClient(client, leaseRead(db, "="));
						return gate.client;
					},
				});
				const foreign = await db.open({ lease: STILL });
				if (!gate) throw new Error("the holder's client was not gated");
				const release = await holder.acquireSessionClaim?.(ID, file);
				await holder.writeText(file, transcript(ID, "held"));
				await holder.drain();
				const whileIdle = await outcome(foreign.writeText(file, transcript(ID, "foreign, holder idle")));
				gate.close();
				const held = outcome(holder.writeText(file, transcript(ID, "held again")));
				try {
					// The holder's write passed its fence and stays open until the gate opens.
					await gate.paused();
					const startedAt = performance.now();
					const whileInside = await outcome(foreign.writeText(file, transcript(ID, "foreign, holder inside")));
					const answeredMs = performance.now() - startedAt;
					gate.open();
					const heldOutcome = await held;
					const after = await outcome(holder.writeText(file, transcript(ID, "held after")));
					console.log(
						`fresh holder on ${db.server} at ${isolation}: refused beside a held write after ` +
							`${Math.round(answeredMs)} ms`,
					);
					expect({
						whileIdle,
						whileInside,
						held: heldOutcome,
						after,
						stored: (await db.row(file))?.content,
						leases: (await db.leases(ID)).length,
					}).toEqual({
						whileIdle: "refused",
						whileInside: "refused",
						held: "written",
						after: "written",
						stored: transcript(ID, "held after"),
						leases: 1,
					});
				} finally {
					gate.open();
					await held;
					release?.();
				}
			}, 60_000);

			// With no lease row the fence's lock finds no row: at REPEATABLE READ InnoDB locks only the gap where the
			// row would be, which blocks an insert alone (the claim's, until the first write ends), and at READ
			// COMMITTED it locks nothing (the claim is answered while the first write is open: a claim that starts
			// after a write without a claim was admitted on no row is not held up there).
			it(`takes no lock of a session with no lease row that another write without a claim waits for, and holds a claim behind it up only at REPEATABLE READ, at ${isolation}`, async () => {
				await using db = await openAtIsolation(adapter, url ?? "", isolation);
				let gate: GatedClient | undefined;
				const first = await db.open({
					lease: STILL,
					wrap: client => {
						gate = gatedClient(client, leaseRead(db, "<>"));
						return gate.client;
					},
				});
				const second = await db.open({ lease: STILL });
				const claimer = await db.open({ lease: STILL });
				if (!gate) throw new Error("the first writer's client was not gated");
				const file = sessionFile(db);
				gate.close();
				const firstWrite = outcome(first.writeText(file, transcript(ID, "first")));
				let claim: Promise<(() => void) | null | undefined> | undefined;
				try {
					// The first write found no lease row and stays open until the gate opens.
					await gate.paused();
					const rowsWhileOpen = (await db.leases(ID)).length;
					// Another file of the same session, from another store that holds no claim.
					const secondOutcome = await outcome(
						second.writeText(sessionFile(db, "-elsewhere-"), transcript(ID, "second")),
					);
					claim = claimer.acquireSessionClaim?.(ID, file, { waitMs: 10_000 }) ?? Promise.resolve(undefined);
					const claimAnsweredWhileFirstOpen = await Promise.race([
						claim.then(
							() => true,
							() => true,
						),
						Bun.sleep(CLAIM_LOOK_MS).then(() => false),
					]);
					gate.open();
					const firstOutcome = await firstWrite;
					const release = await claim;
					release?.();
					console.log(
						`no lease row on ${db.server} at ${isolation}: second write ${String(secondOutcome)} while the ` +
							`first was open; claim answered while it was open: ${claimAnsweredWhileFirstOpen}`,
					);
					expect({
						rowsWhileOpen,
						second: secondOutcome,
						claimAnsweredWhileFirstOpen,
						claimed: typeof release,
						first: firstOutcome,
					}).toEqual({
						rowsWhileOpen: 0,
						second: "written",
						claimAnsweredWhileFirstOpen: isolation === "READ COMMITTED",
						claimed: "function",
						first: "written",
					});
				} finally {
					gate.open();
					await firstWrite;
					(await claim?.catch(() => undefined))?.();
				}
			}, 60_000);

			it(`refuses it within the fence's bound behind another store's uncommitted claim insert, at ${isolation}`, async () => {
				await using db = await openAtIsolation(adapter, url ?? "", isolation);
				let gate: GatedClient | undefined;
				const claimer = await db.open({
					lease: STILL,
					wrap: client => {
						// The claim's insert of the row, the one lease row this store inserts (the claim writes the session
						// id in as a literal, so the statement binds no value to match).
						gate = gatedClient(client, new RegExp(`INSERT INTO \\S*${db.leaseTable} \\(`));
						return gate.client;
					},
				});
				const foreign = await db.open({ lease: STILL });
				if (!gate) throw new Error("the claimer's client was not gated");
				const file = sessionFile(db);
				gate.close();
				const claim = claimer.acquireSessionClaim?.(ID, file) ?? Promise.resolve(undefined);
				try {
					// The claim inserted the lease row and stays uncommitted until the gate opens.
					await gate.paused();
					const startedAt = performance.now();
					const foreignOutcome = await outcome(foreign.writeText(file, transcript(ID, "foreign")));
					const answeredMs = performance.now() - startedAt;
					gate.open();
					const release = await claim;
					release?.();
					console.log(
						`claim insert on ${db.server} at ${isolation}: write without a claim answered after ` +
							`${Math.round(answeredMs)} ms (${String(foreignOutcome)})`,
					);
					expect({ foreign: foreignOutcome, claimed: typeof release }).toEqual({
						foreign: "refused",
						claimed: "function",
					});
				} finally {
					gate.open();
					(await claim.catch(() => undefined))?.();
				}
			}, 60_000);
		}

		// At READ COMMITTED a lock of a missing row locks nothing, so a fence of two statements (a lock first, then the
		// read of another holder's fresh lease) leaves a moment between them in which a claim can insert its row,
		// commit and start a held write. When that row has aged past the foreign store's expiry, the read skips it.
		// The decision and the lock are one statement, so there is no such moment. At REPEATABLE READ the first
		// statement's gap lock keeps the claim's insert out instead, so this case runs at READ COMMITTED alone.
		it("refuses it when a claim inserted its row and started a held write after the write's transaction began, at READ COMMITTED", async () => {
			await using db = await openAtIsolation(adapter, url ?? "", "READ COMMITTED");
			const file = sessionFile(db);
			let foreignGate: GatedClient | undefined;
			const admitted: number[] = [];
			const foreign = await db.open({
				lease: FOREIGN,
				wrap: client => {
					foreignGate = gatedClient(
						admissionsOf(client, leaseRead(db, "<>"), admitted),
						leaseRead(db, "<>"),
						"before",
					);
					return foreignGate.client;
				},
			});
			let heldGate: GatedClient | undefined;
			const claimer = await db.open({
				lease: STILL,
				wrap: client => {
					heldGate = gatedClient(client, leaseRead(db, "="));
					return heldGate.client;
				},
			});
			if (!foreignGate || !heldGate) throw new Error("the stores' clients were not gated");
			foreignGate.close();
			const foreignWrite = outcome(foreign.writeText(file, transcript(ID, "foreign")));
			let held: Promise<unknown> | undefined;
			let release: (() => void) | null | undefined;
			try {
				// The foreign write's transaction is open, stopped right before the statement that decides its fence.
				await foreignGate.paused();
				const rowsAtPause = (await db.leases(ID)).length;
				release = await claimer.acquireSessionClaim?.(ID, file);
				await claimer.writeText(file, transcript(ID, "claimed"));
				await claimer.drain();
				heldGate.close();
				held = outcome(claimer.writeText(file, transcript(ID, "held")));
				// The held write passed its fence and stays open, its share lock of the new row held.
				await heldGate.paused();
				await expiredForForeign(db);
				foreignGate.open();
				const whileHeldOpen = await foreignWrite;
				const admittedWhileHeldOpen = admitted.length;
				heldGate.open();
				const heldOutcome = await held;
				const later = await outcome(foreign.writeText(file, transcript(ID, "foreign, later")));
				console.log(
					`claim between the fence's statements on ${db.server}: foreign write ${String(whileHeldOpen)} while ` +
						`the held write was open (admissions: ${admittedWhileHeldOpen}); held ${String(heldOutcome)}, ` +
						`later foreign write ${String(later)}`,
				);
				expect({
					rowsAtPause,
					claimed: typeof release,
					whileHeldOpen,
					admittedWhileHeldOpen,
					held: heldOutcome,
					later,
					stored: (await db.row(file))?.content,
				}).toEqual({
					rowsAtPause: 0,
					claimed: "function",
					whileHeldOpen: "refused",
					admittedWhileHeldOpen: 0,
					held: "written",
					later: "written",
					stored: transcript(ID, "foreign, later"),
				});
			} finally {
				foreignGate.open();
				heldGate.open();
				await foreignWrite;
				await held;
				release?.();
			}
		}, 60_000);

		// A write without a claim admitted on an expired row holds that row's exclusive lock until it ends. A held write
		// that meets the lock for the whole fence bound has not seen its row gone or taken: the row is still its own,
		// and fresh by its own lease. Its write is refused for now, as a timeout, and the claim is kept.
		it("keeps the claim of a held write refused at the fence's bound behind a write without a claim, and lands the next one", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const file = sessionFile(db);
			const holder = await db.open({ lease: STILL });
			let gate: GatedClient | undefined;
			const foreign = await db.open({
				lease: FOREIGN,
				wrap: client => {
					gate = gatedClient(client, leaseRead(db, "<>"));
					return gate.client;
				},
			});
			if (!gate) throw new Error("the foreign store's client was not gated");
			const release = await holder.acquireSessionClaim?.(ID, file);
			await holder.writeText(file, transcript(ID, "before"));
			await holder.drain();
			// Expired for the foreign store (one second), fresh for the holder's own lease.
			await db.ageLease(ID, FOREIGN.expiryMs * 2);
			gate.close();
			const foreignWrite = outcome(foreign.writeText(file, transcript(ID, "foreign")));
			let heldWrite: Promise<void> | undefined;
			try {
				// The foreign write was admitted on the expired row and stays open, holding the row's lock.
				await gate.paused();
				const startedAt = performance.now();
				heldWrite = holder.writeText(file, transcript(ID, "held"));
				const held = await outcome(heldWrite);
				const waitedMs = performance.now() - startedAt;
				const cause = await heldWrite.then(() => undefined, causeErrno);
				const lost = holder.sessionClaimLost?.(ID);
				gate.open();
				const foreignOutcome = await foreignWrite;
				const next = await outcome(holder.writeText(file, transcript(ID, "held, next")));
				console.log(
					`held write behind a write without a claim on ${db.server}: ${String(held)} after ` +
						`${Math.round(waitedMs)} ms, claim lost: ${String(lost)}; foreign ${String(foreignOutcome)}, next ` +
						`held write ${String(next)}`,
				);
				expect({
					held,
					cause,
					waitedTheBound: waitedMs >= FENCE_BOUND_MS - 100 && waitedMs < FENCE_SLACK_MS,
					lost,
					foreign: foreignOutcome,
					next,
					stored: (await db.row(file))?.content,
					holders: (await db.leases(ID)).length,
				}).toEqual({
					held: "timeout",
					// The refused row lock: MySQL 8's ER_LOCK_NOWAIT, MariaDB's ER_LOCK_WAIT_TIMEOUT.
					cause: db.server === "mariadb" ? 1205 : 3572,
					waitedTheBound: true,
					lost: false,
					foreign: "written",
					next: "written",
					stored: transcript(ID, "held, next"),
					holders: 1,
				});
			} finally {
				gate.open();
				await foreignWrite;
				await heldWrite?.catch(() => undefined);
				release?.();
			}
		}, 60_000);

		// MySQL's NOWAIT refuses a row lock at once, but an exclusive row lock also needs the table's metadata lock for
		// writing, which a `LOCK TABLES ... READ` of the lease table holds back; MySQL waits for it as long as the
		// session's `lock_wait_timeout` says (a year by default). The fence bounds that wait by what is left of its own
		// bound: the statement's run-time bound ends it (errno 3024), and the write is refused for now, as a timeout.
		// A session id the store cannot write into the statement as a literal (here, one with a space) is bound
		// instead, in a statement prepared on the connection behind the lock, its run-time bound still what is left.
		// MariaDB's NOWAIT refuses the metadata lock at once too: its fence retries and then refuses the write.
		for (const [kind, sessionId] of [
			["written in", ID],
			["bound", "01a1f000 bound id"],
		] as const) {
			it(`answers a write without a claim within the fence's bound while another connection holds the lease table locked for reading, its session id ${kind}`, async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const file = sessionFile(db, "-project-", sessionId);
				const foreign = await db.open({ lease: STILL });
				const locker = new SQL(db.dsn, { max: 1 });
				const connection = await locker.reserve();
				let write: Promise<void> | undefined;
				try {
					await connection.unsafe(`LOCK TABLES ${db.leaseTable} READ`);
					const startedAt = performance.now();
					write = foreign.writeText(file, transcript(sessionId, "foreign"));
					const answer = await Promise.race([outcome(write), Bun.sleep(10_000).then(() => "still waiting")]);
					const answeredMs = performance.now() - startedAt;
					const cause = answer === "still waiting" ? undefined : await write.then(() => undefined, causeErrno);
					console.log(
						`lease table locked for reading on ${db.server}, session id ${kind}: write without a claim ` +
							`answered after ${Math.round(answeredMs)} ms (${String(answer)}), cause errno ${String(cause)}`,
					);
					expect({
						answer,
						cause,
						withinTheBound: answeredMs < FENCE_SLACK_MS,
						stored: await db.row(file),
					}).toEqual({
						answer: db.server === "mariadb" ? "refused" : "timeout",
						cause: db.server === "mariadb" ? undefined : 3024,
						withinTheBound: true,
						stored: undefined,
					});
				} finally {
					await connection.unsafe("UNLOCK TABLES").catch(() => undefined);
					connection.release();
					await write?.catch(() => undefined);
					await locker.close();
				}
			}, 60_000);
		}

		// A fence whose blocker changes after its first refusals: a held write's share lock of the row refuses each
		// attempt at once (NOWAIT), then another connection locks the lease table for reading beside it, and the next
		// attempt waits for the table's metadata lock. On MySQL that attempt's run-time bound is what is left of the
		// fence's bound, whether the session id is written in or bound, so the write answers within the bound and a
		// stated margin (a fresh whole bound at that point would answer about one second later). MariaDB refuses the
		// metadata lock at once, and its fence refuses the write at the bound.
		for (const [kind, sessionId] of [
			["written in", ID],
			["bound", "01a1f000 bound id"],
		] as const) {
			it(`answers a write without a claim within the fence's bound when the lease table is locked for reading after a held write's row lock refused it, its session id ${kind}`, async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const file = sessionFile(db, "-project-", sessionId);
				let gate: GatedClient | undefined;
				const holder = await db.open({
					lease: STILL,
					wrap: client => {
						gate = gatedClient(client, leaseRead(db, "="));
						return gate.client;
					},
				});
				let trace: ReturnType<typeof fenceTraced> | undefined;
				const foreign = await db.open({
					lease: STILL,
					wrap: client => {
						trace = fenceTraced(client, leaseRead(db, "<>"));
						return trace.client;
					},
				});
				if (!gate || !trace) throw new Error("the stores' clients were not wrapped");
				const reads = trace.reads;
				const release = await holder.acquireSessionClaim?.(sessionId, file);
				await holder.writeText(file, transcript(sessionId, "before"));
				await holder.drain();
				gate.close();
				const held = outcome(holder.writeText(file, transcript(sessionId, "held")));
				const locker = new SQL(db.dsn, { max: 1 });
				const connection = await locker.reserve();
				let write: Promise<void> | undefined;
				try {
					// The held write passed its fence and stays open, its share lock of the row held, until the gate opens.
					await gate.paused();
					const startedAt = performance.now();
					write = foreign.writeText(file, transcript(sessionId, "foreign"));
					const answered = outcome(write);
					await until(
						() => reads.length > 0 && performance.now() - startedAt >= SWITCH_AFTER_MS,
						SWITCH_AFTER_MS + 5_000,
						{ what: "the foreign fence's first refusals" },
					);
					const refusalsFirst = reads.filter(entry => entry.errno === nowaitRefusal(db)).length;
					// Granted at once beside the share lock (a share lock of a row takes no metadata lock for writing).
					await connection.unsafe(`LOCK TABLES ${db.leaseTable} READ`);
					const switchedMs = performance.now() - startedAt;
					const answer = await Promise.race([answered, Bun.sleep(10_000).then(() => "still waiting")]);
					const answeredMs = performance.now() - startedAt;
					const cause = answer === "still waiting" ? undefined : await write.then(() => undefined, causeErrno);
					console.log(
						`blocker change on ${db.server}, session id ${kind}: ${refusalsFirst} row lock refusals, lease table ` +
							`locked for reading at ${Math.round(switchedMs)} ms; write without a claim answered after ` +
							`${Math.round(answeredMs)} ms (${String(answer)}), cause errno ${String(cause)}`,
					);
					expect({
						answer,
						cause,
						refusedByTheRowLockFirst: refusalsFirst > 0,
						withinTheBoundAndMargin: answeredMs <= FENCE_BOUND_MS + BOUND_MARGIN_MS,
					}).toEqual({
						answer: db.server === "mariadb" ? "refused" : "timeout",
						cause: db.server === "mariadb" ? undefined : 3024,
						refusedByTheRowLockFirst: true,
						withinTheBoundAndMargin: true,
					});
				} finally {
					await connection.unsafe("UNLOCK TABLES").catch(() => undefined);
					connection.release();
					gate.open();
					await held;
					await write?.catch(() => undefined);
					await locker.close();
					release?.();
				}
			}, 60_000);
		}

		// An attempt that reaches its fence with nothing left of the bound (here the case holds the attempt after the
		// first refusal back at its opening until after the bound) sends no fence statement. That fence's last refusal
		// answers as a refusal at the bound would: a foreign fence's refuses the write, a held fence's refuses it for
		// now, as a timeout, and keeps the claim.
		it("sends no fence statement in an attempt that opens after the fence's bound, and refuses the write as its last refusal says", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const file = sessionFile(db);
			let gate: GatedClient | undefined;
			const holder = await db.open({
				lease: STILL,
				wrap: client => {
					gate = gatedClient(client, leaseRead(db, "="));
					return gate.client;
				},
			});
			let trace: ReturnType<typeof fenceTraced> | undefined;
			const foreign = await db.open({
				lease: STILL,
				wrap: client => {
					trace = fenceTraced(client, leaseRead(db, "<>"));
					return trace.client;
				},
			});
			if (!gate || !trace) throw new Error("the stores' clients were not wrapped");
			const reads = trace.reads;
			const release = await holder.acquireSessionClaim?.(ID, file);
			await holder.writeText(file, transcript(ID, "before"));
			await holder.drain();
			gate.close();
			const held = outcome(holder.writeText(file, transcript(ID, "held")));
			let write: Promise<void> | undefined;
			try {
				// The held write's share lock of the row refuses the foreign write's first attempt.
				await gate.paused();
				let heldBack = false;
				trace.setOpening(async () => {
					const first = reads[0];
					if (heldBack || !first) return;
					heldBack = true;
					await Bun.sleep(Math.max(0, first.sentAt + FENCE_BOUND_MS + LATE_OPENING_MS - performance.now()));
				});
				write = foreign.writeText(file, transcript(ID, "foreign"));
				const answer = await Promise.race([outcome(write), Bun.sleep(10_000).then(() => "still waiting")]);
				const firstSentAt = reads[0]?.sentAt ?? Number.NaN;
				const sentPastTheBound = reads.filter(entry => entry.sentAt >= firstSentAt + FENCE_BOUND_MS).length;
				console.log(
					`late attempt of a write without a claim on ${db.server}: ${reads.length} fence reads, ` +
						`${sentPastTheBound} sent past the bound; ${String(answer)}`,
				);
				expect({ heldBack, answer, firstRefused: reads[0]?.errno, sentPastTheBound }).toEqual({
					heldBack: true,
					answer: "refused",
					firstRefused: nowaitRefusal(db),
					sentPastTheBound: 0,
				});
			} finally {
				gate.open();
				await held;
				await write?.catch(() => undefined);
				release?.();
			}
		}, 60_000);

		it("sends no fence statement in a held write's attempt that opens after the fence's bound, and keeps the claim", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const file = sessionFile(db);
			let trace: ReturnType<typeof fenceTraced> | undefined;
			const holder = await db.open({
				lease: STILL,
				wrap: client => {
					trace = fenceTraced(client, leaseRead(db, "="));
					return trace.client;
				},
			});
			let gate: GatedClient | undefined;
			const foreign = await db.open({
				lease: FOREIGN,
				wrap: client => {
					gate = gatedClient(client, leaseRead(db, "<>"));
					return gate.client;
				},
			});
			if (!gate || !trace) throw new Error("the stores' clients were not wrapped");
			const reads = trace.reads;
			const release = await holder.acquireSessionClaim?.(ID, file);
			await holder.writeText(file, transcript(ID, "before"));
			await holder.drain();
			await db.ageLease(ID, FOREIGN.expiryMs * 2);
			gate.close();
			const foreignWrite = outcome(foreign.writeText(file, transcript(ID, "foreign")));
			let heldWrite: Promise<void> | undefined;
			try {
				// The foreign write was admitted on the expired row and stays open, holding the row's lock, which
				// refuses the held write's first attempt.
				await gate.paused();
				const before = reads.length;
				let heldBack = false;
				trace.setOpening(async () => {
					const first = reads[before];
					if (heldBack || !first) return;
					heldBack = true;
					await Bun.sleep(Math.max(0, first.sentAt + FENCE_BOUND_MS + LATE_OPENING_MS - performance.now()));
				});
				heldWrite = holder.writeText(file, transcript(ID, "held"));
				const answer = await Promise.race([outcome(heldWrite), Bun.sleep(10_000).then(() => "still waiting")]);
				const cause = answer === "still waiting" ? undefined : await heldWrite.then(() => undefined, causeErrno);
				const attempts = reads.slice(before);
				const firstSentAt = attempts[0]?.sentAt ?? Number.NaN;
				const sentPastTheBound = attempts.filter(entry => entry.sentAt >= firstSentAt + FENCE_BOUND_MS).length;
				const lost = holder.sessionClaimLost?.(ID);
				console.log(
					`late attempt of a held write on ${db.server}: ${attempts.length} fence reads, ${sentPastTheBound} ` +
						`sent past the bound; ${String(answer)}, cause errno ${String(cause)}, claim lost: ${String(lost)}`,
				);
				expect({ heldBack, answer, cause, firstRefused: attempts[0]?.errno, sentPastTheBound, lost }).toEqual({
					heldBack: true,
					answer: "timeout",
					cause: nowaitRefusal(db),
					firstRefused: nowaitRefusal(db),
					sentPastTheBound: 0,
					lost: false,
				});
			} finally {
				gate.open();
				await foreignWrite;
				await heldWrite?.catch(() => undefined);
				release?.();
			}
		}, 60_000);

		// A refusal answers for its fence only until a later read of that fence answers. A rename fences its source
		// session, then its destination. Here another connection's lock of the source's lease row refuses the source
		// fence's first read; the lock goes, and a later attempt's read of the source answers (the row is expired for
		// the foreign store, so the fence admits the write); that attempt's destination read then fails as a deadlock
		// victim (errno 1213, injected), and the store runs the transaction again. Held back until past the fence's
		// bound, that deadlock leaves the attempt run again to reach the source fence with nothing left of the bound:
		// no refusal answers for the source, whose last read answered, and the write fails for now, as a timeout, with
		// no fence statement sent past the bound. Without the hold the rename lands.
		for (const late of [false, true]) {
			it(
				late
					? "times out a rename without a claim, rather than refuse it on its source fence's earlier refusal, when a deadlock at its destination fence runs it again past the fence's bound"
					: "lands a rename without a claim when a deadlock at its destination fence runs it again within the fence's bound, after a refusal of its source fence",
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const src = sessionFile(db);
					const dst = sessionFile(db, "-project-", DST_ID);
					const holder = await db.open({ lease: STILL });
					const release = await holder.acquireSessionClaim?.(ID, src);
					await holder.writeText(src, transcript(ID, "source"));
					await holder.drain();
					// Opened once the source is there, so the foreign store's index holds it.
					let trace: ReturnType<typeof deadlockTraced> | undefined;
					const foreign = await db.open({
						lease: FOREIGN,
						wrap: client => {
							trace = deadlockTraced(client, leaseRead(db, "<>"), [ID, DST_ID], DST_ID, async () => {
								const first = trace?.reads[0];
								if (!late || !first) return;
								await Bun.sleep(
									Math.max(0, first.sentAt + FENCE_BOUND_MS + LATE_OPENING_MS - performance.now()),
								);
							});
							return trace.client;
						},
					});
					if (!trace) throw new Error("the foreign store's client was not wrapped");
					const { reads } = trace;
					// Expired for the foreign store (one second), fresh for the holder's own lease.
					await db.ageLease(ID, FOREIGN.expiryMs * 2);
					const unlock = await db.lockLeaseRow(ID);
					let locked = true;
					let renamed: Promise<void> | undefined;
					try {
						renamed = foreign.rename(src, dst);
						const answered = outcome(renamed);
						await until(() => reads[0]?.errno !== undefined, 10_000, { what: "the source fence's first read" });
						locked = false;
						await unlock();
						const answer = await Promise.race([answered, Bun.sleep(10_000).then(() => "still waiting")]);
						const sources = reads.filter(entry => entry.sessionId === ID);
						const firstSentAt = sources[0]?.sentAt ?? Number.NaN;
						const sentPastTheBound = reads.filter(entry => entry.sentAt >= firstSentAt + FENCE_BOUND_MS).length;
						const lastSource = sources.at(-1);
						console.log(
							`rename run again for a deadlock ${late ? "past" : "within"} the bound on ${db.server}: ` +
								`${sources.length} source reads (${sources.map(entry => String(entry.errno ?? "answered")).join(", ")}), ` +
								`${reads.length - sources.length} destination reads, ${sentPastTheBound} sent past the bound; ${String(answer)}`,
						);
						expect({
							firstRefused: sources[0]?.errno,
							lastSourceAnswered: lastSource !== undefined && lastSource.errno === undefined,
							deadlocks: trace.deadlocks(),
							answer,
							sentPastTheBound,
							source: (await db.row(src))?.content,
							destination: (await db.row(dst))?.content,
						}).toEqual({
							firstRefused: nowaitRefusal(db),
							lastSourceAnswered: true,
							deadlocks: 1,
							answer: late ? "timeout" : "written",
							sentPastTheBound: 0,
							source: late ? transcript(ID, "source") : undefined,
							destination: late ? undefined : transcript(ID, "source"),
						});
					} finally {
						if (locked) await unlock();
						await renamed?.catch(() => undefined);
						release?.();
					}
				},
				60_000,
			);
		}
	});
}
