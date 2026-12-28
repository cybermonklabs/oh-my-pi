/**
 * `SqlSessionStorage.sessionClaimConfirmed`: a claim is confirmed only while the database has answered that this store
 * holds its lease and the last heartbeat it answered still proves the claim; a pending, lapsed or released claim is not.
 * A reader answers from stored bytes it read earlier only while its claim is confirmed. Runs against SQLite always and
 * against PostgreSQL and MySQL when `OMP_TEST_SQL_POSTGRES_URL` / `OMP_TEST_SQL_MYSQL_URL` name a database.
 */
import { describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import type {
	SqlSessionStorage,
	SqlSessionStorageClient,
	SqlSessionStorageResult,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";
import {
	type GatedClient,
	gatedClient,
	LEASE_BACKENDS,
	type LeaseDb,
	openLeaseDb,
	reserveWrapped,
	ROW_LEASE_BACKENDS,
	STILL,
	TcpProxy,
	until,
	transcript,
	type WireRecord,
} from "./sql-session-lease-fixture";

// These tests wait in real time on purpose: a claim's validity runs on the store's own clock against the database's
// answers, which no fake timer reaches. The retry tests run the store's heartbeat interval and retry pauses themselves
// ({@link capturedHeartbeatTimers}), so the order of beats, retries and pauses is the test's, not the timers'.

const ID = "01a1f000-0000-7000-8000-0000000000c1";
const SECOND_ID = "01a1f000-0000-7000-8000-0000000000c2";
/** Short timings: a claim lapses 2.5 s after the send of the last heartbeat the database answered. */
const SHORT = { expiryMs: 3000, heartbeatMs: 500 };
/**
 * The default lease's proportions: a claim stays valid one interval past the time the next heartbeat is due. The
 * interval, and so the retry pause (a tenth of it), is a delay no other timer of the process uses.
 */
const RETRIED = { expiryMs: 3009, heartbeatMs: 1003 };
/** The default lease's proportions, on an interval long enough that a busy machine's delays stay well under half of it. */
const BUSY = { expiryMs: 9000, heartbeatMs: 3000 };
/** How long a test blocks the process's event loop: longer than the PostgreSQL heartbeat's 500 ms lock and idle bounds. */
const STALL_MS = 900;
const HEARTBEAT_FAILED = "SqlSessionStorage lease heartbeat failed";

function sessionFile(db: LeaseDb, id = ID): string {
	return path.join(db.dir.path(), "sessions", "-project-", `2026-11-17T00-00-00-000Z_${id}.jsonl`);
}

/** The heartbeat's update of `leaseTable`, alone (MySQL) or in the one simple query of its transaction (PostgreSQL). */
function heartbeatStatement(leaseTable: string): RegExp {
	return new RegExp(`(?:^|; )UPDATE (?:"[^"]+"\\.)?${leaseTable} SET heartbeat_at = `);
}

/** `client`, which calls `sending` with each statement just before it sends it. */
function watchedClient(client: SqlSessionStorageClient, sending: (query: string) => void): SqlSessionStorageClient {
	const watched = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		unsafe(query, values) {
			sending(query);
			return executor.unsafe(query, values);
		},
	});
	return {
		options: client.options,
		unsafe: watched(client).unsafe,
		transaction: callback => client.transaction(transaction => callback(watched(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, watched),
	};
}

/** The lease row's `heartbeat_at` of `sessionId`, on the database clock. */
async function heartbeatAt(db: LeaseDb, sessionId = ID): Promise<number> {
	const [row] = await db.sql(`SELECT heartbeat_at FROM ${db.leaseTable} WHERE session_id = @1`, [sessionId]);
	return Number(row?.heartbeat_at);
}

/**
 * Lock `file`'s session row from a connection of its own until the function this resolves with runs (PostgreSQL): a
 * write of it then waits for that row, active and never idle, so no server bound ends its transaction.
 */
async function lockSessionRow(db: LeaseDb, file: string): Promise<() => Promise<void>> {
	const locker = new SQL(db.dsn, { max: 1 });
	const locked = Promise.withResolvers<void>();
	const unlock = Promise.withResolvers<void>();
	const held = locker.begin(async transaction => {
		await transaction.unsafe(`SELECT path FROM ${db.table} WHERE path = $1 FOR UPDATE`, [file]);
		locked.resolve();
		await unlock.promise;
	});
	held.catch((err: unknown) => locked.reject(err));
	try {
		await locked.promise;
	} catch (err) {
		await locker.close();
		throw err;
	}
	return async () => {
		unlock.resolve();
		try {
			await held;
		} finally {
			await locker.close();
		}
	};
}

/** Collects the context of each failed heartbeat the store logs, until disposed. */
function heartbeatFailures(): { readonly failures: unknown[] } & Disposable {
	const failures: unknown[] = [];
	const logWarning = logger.warn.bind(logger);
	const warn = spyOn(logger, "warn").mockImplementation((message, context) => {
		if (message === HEARTBEAT_FAILED) failures.push(context);
		return logWarning(message, context);
	});
	return { failures, [Symbol.dispose]: () => warn.mockRestore() };
}

/**
 * `client` with a test's hooks: `reserving` before each reservation and `reserved` once one is granted, `heartbeat` in
 * place of sending each heartbeat statement (it calls `send` to send it), and, for each held fence (a write under a
 * claim), `fenceSent` as it is sent and `fenced` after its answer.
 */
function hookedClient(
	client: SqlSessionStorageClient,
	leaseTable: string,
	hooks: {
		reserving?: () => Promise<void>;
		reserved?: () => void;
		heartbeat?: (send: () => Promise<SqlSessionStorageResult>) => Promise<SqlSessionStorageResult>;
		fenceSent?: () => void;
		fenced?: () => Promise<void>;
	},
): SqlSessionStorageClient {
	const heartbeat = heartbeatStatement(leaseTable);
	const heldFence = new RegExp(
		`(?:^|; )SELECT holder FROM (?:"[^"]+"\\.)?${leaseTable} WHERE session_id = [^;]* AND holder = [^;]* (?:FOR SHARE|LOCK IN SHARE MODE)`,
	);
	const hooked = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			if (hooks.heartbeat && heartbeat.test(query)) return hooks.heartbeat(() => executor.unsafe(query, values));
			const fence = heldFence.test(query);
			if (fence) hooks.fenceSent?.();
			const result = await executor.unsafe(query, values);
			if (fence && hooks.fenced) await hooks.fenced();
			return result;
		},
	});
	const { reserve } = reserveWrapped(client, hooked);
	return {
		options: client.options,
		unsafe: hooked(client).unsafe,
		transaction: callback => client.transaction(transaction => callback(hooked(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...(reserve
			? {
					reserve: async () => {
						await hooks.reserving?.();
						const connection = await reserve();
						hooks.reserved?.();
						return connection;
					},
				}
			: {}),
	};
}

/**
 * Resolves once two more heartbeats than `sent()` counts now were sent. Attempts run one at a time, and a failed one
 * logs its warning before its retry is sent, so every attempt under way here has then ended and logged any failure; the
 * first send after here may be that attempt's own. `poke` runs at each poll (a test that runs the interval passes its
 * tick).
 */
async function afterHeartbeatInFlight(sent: () => number, poke?: () => void): Promise<void> {
	const seen = sent();
	await until(
		() => {
			poke?.();
			return sent() > seen + 1;
		},
		5000,
		{ what: "the heartbeat in flight to end" },
	);
}

/**
 * A `heartbeat` hook that sends the statement, waits until the recording proxy saw it (the proxy passes bytes on to
 * the server as it records them), and then blocks the process for {@link STALL_MS}.
 */
function stallOnWire(wire: WireRecord, heartbeat: RegExp) {
	return async (send: () => Promise<SqlSessionStorageResult>): Promise<SqlSessionStorageResult> => {
		const from = wire.statements.length;
		// Calling `then` sends a Bun query now.
		const answer = send().then(
			result => ({ result }),
			(error: unknown) => ({ error }),
		);
		await until(() => wire.statements.slice(from).some(statement => heartbeat.test(statement.sql)), 5000, {
			what: "the heartbeat on the wire",
			pollMs: 1,
		});
		Bun.sleepSync(STALL_MS);
		const outcome = await answer;
		if ("error" in outcome) throw outcome.error;
		return outcome.result;
	};
}

/** A heartbeat statement that waits until the test answers or refuses it ({@link HeldHeartbeats.next}). */
interface HeartbeatArrival {
	/** `performance.now()` when it arrived, after its beat took the send time the claim's validity counts from. */
	readonly at: number;
	/** Let it reach the database. */
	answer(): void;
	/** Throw before it reaches the database: a failed heartbeat. */
	refuse(): void;
}

/** A client whose heartbeat statements can be held or scripted before they reach the database ({@link heldHeartbeats}). */
interface HeldHeartbeats {
	readonly client: SqlSessionStorageClient;
	/** Hold every heartbeat from now on. */
	hold(): void;
	/** Resolves once a heartbeat waits. */
	waiting(): Promise<void>;
	/** Let the heartbeats go on. */
	release(): void;
	/** From now on each heartbeat waits for the test to answer or refuse it. */
	script(): void;
	/** Answer every heartbeat waiting and every later one, and end each wait for a next one: scripting ends. */
	unscript(): void;
	/** How many scripted heartbeats arrived that {@link next} has not taken. */
	pending(): number;
	/** The next scripted heartbeat that arrived. */
	next(): Promise<HeartbeatArrival>;
}

/**
 * `client`, whose heartbeat statements wait before they reach the database while held or scripted: on PostgreSQL a
 * heartbeat is one simple query of its whole transaction, on MySQL statements of their own, so both paths wait.
 */
function heldHeartbeats(client: SqlSessionStorageClient, leaseTable: string): HeldHeartbeats {
	const heartbeat = heartbeatStatement(leaseTable);
	let gate: PromiseWithResolvers<void> | undefined;
	let reached = Promise.withResolvers<void>();
	let scripted = false;
	const arrived: HeartbeatArrival[] = [];
	const takers: Array<PromiseWithResolvers<HeartbeatArrival>> = [];
	const undecided = new Set<HeartbeatArrival>();
	const held = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			if (!heartbeat.test(query)) return executor.unsafe(query, values);
			if (scripted) {
				const decision = Promise.withResolvers<boolean>();
				const arrival: HeartbeatArrival = {
					at: performance.now(),
					answer: () => {
						undecided.delete(arrival);
						decision.resolve(true);
					},
					refuse: () => {
						undecided.delete(arrival);
						decision.resolve(false);
					},
				};
				undecided.add(arrival);
				const taker = takers.shift();
				if (taker) taker.resolve(arrival);
				else arrived.push(arrival);
				if (!(await decision.promise)) throw new Error("heartbeat refused by the test");
			}
			if (gate) {
				reached.resolve();
				await gate.promise;
			}
			return executor.unsafe(query, values);
		},
	});
	return {
		client: {
			options: client.options,
			unsafe: held(client).unsafe,
			transaction: callback => client.transaction(transaction => callback(held(transaction))),
			end: () => client.end?.() ?? Promise.resolve(),
			...reserveWrapped(client, held),
		},
		hold() {
			gate = Promise.withResolvers<void>();
			reached = Promise.withResolvers<void>();
		},
		waiting: () => reached.promise,
		release() {
			gate?.resolve();
			gate = undefined;
		},
		script() {
			scripted = true;
		},
		unscript() {
			scripted = false;
			for (const arrival of undecided) arrival.answer();
			for (const taker of takers.splice(0)) taker.reject(new Error("heartbeat scripting ended"));
		},
		pending: () => arrived.length,
		next() {
			const arrival = arrived.shift();
			if (arrival) return Promise.resolve(arrival);
			const taker = Promise.withResolvers<HeartbeatArrival>();
			takers.push(taker);
			return taker.promise;
		},
	};
}

/**
 * Takes the store's heartbeat interval and its retry pauses from the timers, so the test runs each itself: `tick()`
 * runs the interval's beat, and `pause()` resolves with the function that ends the next retry pause. Other timers run
 * as they would. `restore()` clears the stand-in timers and ends each wait for a pause.
 */
function capturedHeartbeatTimers(heartbeatMs: number) {
	const realSetInterval = globalThis.setInterval;
	const realSetTimeout = globalThis.setTimeout;
	const realClearTimeout = globalThis.clearTimeout;
	const idles = new Set<ReturnType<typeof setTimeout>>();
	// A timer that never fires, which the store can unref and clear.
	const idle = () => {
		const timer = realSetTimeout(() => {}, 2_000_000_000).unref();
		idles.add(timer);
		return timer;
	};
	let beat: (() => void) | undefined;
	const pauses: Array<() => void> = [];
	const takers: Array<PromiseWithResolvers<() => void>> = [];
	const interval = spyOn(globalThis, "setInterval").mockImplementation(((
		handler: () => void,
		ms?: number,
		...args: unknown[]
	) => {
		if (ms !== heartbeatMs) return realSetInterval(handler, ms, ...args);
		beat = handler;
		return idle();
	}) as typeof globalThis.setInterval);
	const timeout = spyOn(globalThis, "setTimeout").mockImplementation(((
		handler: () => void,
		ms?: number,
		...args: unknown[]
	) => {
		if (ms !== heartbeatMs / 10) return realSetTimeout(handler, ms, ...args);
		const taker = takers.shift();
		if (taker) taker.resolve(handler);
		else pauses.push(handler);
		return idle();
	}) as typeof globalThis.setTimeout);
	return {
		tick() {
			if (!beat) throw new Error("the store started no heartbeat interval");
			beat();
		},
		pause(): Promise<() => void> {
			const end = pauses.shift();
			if (end) return Promise.resolve(end);
			const taker = Promise.withResolvers<() => void>();
			takers.push(taker);
			return taker.promise;
		},
		restore() {
			interval.mockRestore();
			timeout.mockRestore();
			for (const timer of idles) realClearTimeout(timer);
			idles.clear();
			for (const taker of takers.splice(0)) taker.reject(new Error("heartbeat timers restored"));
		},
	};
}

/**
 * A failed heartbeat as the store logged it: its attempt, and bounds on when its retries must end (`performance.now()`).
 * The store takes its own clock sample after the test refuses the update, and logs `retryForMs`, the time left from
 * that sample rounded up, before the warning reaches the test. So for a failure that retries the deadline is at or after
 * the test's sample before the refusal plus `retryForMs - 1`, and before the warning's sample plus `retryForMs + 1`,
 * however the run is scheduled.
 */
interface HeartbeatFailure {
	readonly attempt: number;
	readonly deadlineNotBefore: number;
	readonly deadlineNotAfter: number;
}

/**
 * Fails the test, which then cannot pass, once the retries `failure` started may be past their deadline. Called before
 * a retry's pause ends and again after the resumed retry reached its guard decision, it proves that decision came
 * before the deadline, so the deadline guard cannot be what stopped the retry.
 */
function retriesStillDue(failure: HeartbeatFailure): void {
	if (performance.now() >= failure.deadlineNotBefore)
		throw new Error("setup missed the retries' window: their deadline may have passed");
}

/**
 * A store whose heartbeats the test scripts, with its heartbeat interval and retry pauses taken from the timers.
 * `beat()` runs the interval until a heartbeat arrives, and fails the test if one fails while it waits: a heartbeat that
 * fails before its update would otherwise let the next interval's attempt stand in for it. `refuse(arrival)` refuses
 * it and resolves, once the store logged the failure, with what it logged. `failures()` lists the attempt of each
 * failure logged so far, in order.
 */
async function scriptedClaims(db: LeaseDb, lease: { expiryMs: number; heartbeatMs: number }) {
	const timers = capturedHeartbeatTimers(lease.heartbeatMs);
	const warnings: Array<{ attempt: number; retryForMs: number; at: number }> = [];
	const logWarning = logger.warn.bind(logger);
	const warn = spyOn(logger, "warn").mockImplementation((message, context) => {
		if (message === "SqlSessionStorage lease heartbeat failed") {
			const { attempt, retryForMs } = context as { attempt: number; retryForMs: number };
			warnings.push({ attempt, retryForMs, at: performance.now() });
		}
		return logWarning(message, context);
	});
	let wrapped: HeldHeartbeats | undefined;
	const releases = new Set<() => void>();
	const dispose = () => {
		wrapped?.unscript();
		for (const release of releases) release();
		warn.mockRestore();
		timers.restore();
	};
	try {
		const storage = await db.open({
			lease,
			wrap: client => {
				wrapped = heldHeartbeats(client, db.leaseTable);
				return wrapped.client;
			},
		});
		if (!wrapped) throw new Error("expected a client whose heartbeats can be scripted");
		const heartbeats = wrapped;
		heartbeats.script();
		return {
			heartbeats,
			timers,
			/** Claim `id`; the function it resolves with releases the claim. */
			async claim(id: string): Promise<() => void> {
				const acquired = await storage.acquireSessionClaim?.(id, sessionFile(db, id));
				if (!acquired) throw new Error("expected the claim");
				const release = () => {
					releases.delete(release);
					void acquired();
				};
				releases.add(release);
				return release;
			},
			confirmed: (id: string) => storage.sessionClaimConfirmed!(id, sessionFile(db, id)),
			async beat(): Promise<HeartbeatArrival> {
				const logged = warnings.length;
				await until(
					() => {
						if (warnings.length !== logged) throw new Error("a heartbeat failed while the test waited for one");
						if (heartbeats.pending() === 0) timers.tick();
						return heartbeats.pending() > 0;
					},
					10_000,
					{ what: "an interval heartbeat", pollMs: 5 },
				);
				return heartbeats.next();
			},
			failures: () => warnings.map(warning => warning.attempt),
			async refuse(arrival: HeartbeatArrival): Promise<HeartbeatFailure> {
				const logged = warnings.length;
				const refused = performance.now();
				arrival.refuse();
				await until(() => warnings.length > logged, 10_000, { what: "the refused heartbeat's warning", pollMs: 5 });
				const { attempt, retryForMs, at } = warnings[logged]!;
				return {
					attempt,
					deadlineNotBefore: refused + Math.max(0, retryForMs - 1),
					deadlineNotAfter: at + retryForMs + 1,
				};
			},
			[Symbol.dispose]: dispose,
		};
	} catch (err) {
		dispose();
		throw err;
	}
}

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`SqlSessionStorage confirmed claims (${adapter})`, () => {
		it("confirms a claim only once its statement answered that it holds the lease, and no longer once released", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			// A row lease's claim statement, held after it ran and before its transaction commits. MariaDB bounds the
			// insert's lock wait with a SET STATEMENT prefix.
			const claimStatement = new RegExp(
				"^(?:(?:SET STATEMENT innodb_lock_wait_timeout = \\d+ FOR )?" +
					`INSERT INTO (?:"[^"]+"\\.)?${db.leaseTable} |UPDATE (?:"[^"]+"\\.)?${db.leaseTable} SET acquired_at)`,
			);
			let gate: GatedClient | undefined;
			const storage = await db.open({
				lease: SHORT,
				wrap: client => {
					gate = gatedClient(client, claimStatement);
					return gate.client;
				},
			});
			if (!gate) throw new Error("expected a gated client");
			const file = sessionFile(db);
			const confirmed = () => storage.sessionClaimConfirmed!(ID, file);
			gate.close();
			const release = storage.claimSession!(ID, file);
			try {
				expect(release).not.toBeNull();
				// Claimed, and pending until its statement answers.
				expect(confirmed()).toBe(false);
				if (adapter !== "sqlite") {
					// The statement ran; its transaction has not answered: the claim is still pending.
					await gate.paused();
					expect(confirmed()).toBe(false);
				}
			} finally {
				gate.open();
			}
			await until(confirmed, 10_000, { what: "the claim to be confirmed" });
			release?.();
			expect(confirmed()).toBe(false);
		}, 30_000);
	});
}

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	describe.skipIf(!url)(`SqlSessionStorage lapsed claims (${adapter})`, () => {
		it("stops confirming a held claim once no heartbeat is answered for its validity, and confirms it again once one is", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			let heartbeats: HeldHeartbeats | undefined;
			const storage = await db.open({
				lease: SHORT,
				wrap: client => {
					heartbeats = heldHeartbeats(client, db.leaseTable);
					return heartbeats.client;
				},
			});
			if (!heartbeats) throw new Error("expected a client whose heartbeats can be held");
			const file = sessionFile(db);
			const confirmed = () => storage.sessionClaimConfirmed!(ID, file);
			const release = await storage.acquireSessionClaim?.(ID, file);
			expect(release).toBeDefined();
			expect(confirmed()).toBe(true);
			heartbeats.hold();
			try {
				await heartbeats.waiting();
				// Past the validity of the last answered heartbeat, the claim is lapsed: neither lost nor confirmed.
				await until(() => !confirmed(), SHORT.expiryMs * 2, { what: "the claim to lapse" });
				expect(storage.sessionClaimLost?.(ID)).toBe(false);
			} finally {
				heartbeats.release();
			}
			await until(confirmed, SHORT.expiryMs * 3, { what: "an answered heartbeat to confirm the claim again" });
			release?.();
		}, 30_000);

		it("keeps a held claim confirmed through a refused heartbeat and an interval that comes late", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			using store = await scriptedClaims(db, RETRIED);
			await store.claim(ID);
			const answered = await store.beat();
			answered.answer();
			// Well inside that heartbeat's validity, the next one is refused; the interval does not run again here.
			await Bun.sleep(Math.max(0, answered.at + 600 - performance.now()));
			const refused = await store.beat();
			const failure = await store.refuse(refused);
			expect(failure.attempt).toBe(1);
			// Not before the end of the claim's validity when the heartbeat failed, which a retry answered in time extends.
			const lapse = failure.deadlineNotAfter;
			const retry = await Promise.race([
				store.heartbeats.next(),
				Bun.sleep(Math.max(0, lapse - performance.now())).then(() => undefined),
			]);
			retry?.answer();
			// Between that validity's end and the end of the validity of a heartbeat sent after the refusal.
			await Bun.sleep(
				Math.max(0, (lapse + refused.at + RETRIED.expiryMs - RETRIED.heartbeatMs) / 2 - performance.now()),
			);
			expect(store.confirmed(ID)).toBe(true);
		}, 30_000);

		it("sends no further retry of a refused heartbeat once a later heartbeat has completed", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			using store = await scriptedClaims(db, RETRIED);
			await store.claim(ID);
			const answered = await store.beat();
			answered.answer();
			// A second claim, made well after that heartbeat, so the retries' deadline is its validity, not the first's.
			await Bun.sleep(Math.max(0, answered.at + 1200 - performance.now()));
			await store.claim(SECOND_ID);
			const first = await store.refuse(await store.beat());
			expect(first.attempt).toBe(1);
			expect((await store.refuse(await store.heartbeats.next())).attempt).toBe(2);
			const endPause = await store.timers.pause();
			// The interval's heartbeat runs while the retry waits. Once the first claim is confirmed past the validity of
			// the heartbeat answered before the refusal, it has completed.
			(await store.beat()).answer();
			await Bun.sleep(Math.max(0, answered.at + RETRIED.expiryMs - RETRIED.heartbeatMs + 50 - performance.now()));
			await until(() => store.confirmed(ID), 5000, { what: "the interval's heartbeat to complete" });
			// Only the later heartbeat may stop the retries: their deadline must still be ahead.
			retriesStillDue(first);
			const failed = store.failures().length;
			endPause();
			// The woken retry reaches its guard decision in the microtasks that run before this timer.
			await Bun.sleep(0);
			retriesStillDue(first);
			await store.refuse(await store.beat());
			// Every failure since the pause ended: the new interval's first attempt alone. A woken retry that ran shows
			// here, whether it reached its update or failed before it.
			expect(store.failures().slice(failed)).toEqual([1]);
		}, 30_000);

		it("sends no retry of a refused heartbeat once the confirmation it was refused in has passed", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			using store = await scriptedClaims(db, RETRIED);
			await store.claim(ID);
			(await store.beat()).answer();
			const first = await store.refuse(await store.beat());
			expect(first.attempt).toBe(1);
			expect((await store.refuse(await store.heartbeats.next())).attempt).toBe(2);
			const endPause = await store.timers.pause();
			// The pause ends after the deadline the first failure fixed.
			await Bun.sleep(Math.max(0, first.deadlineNotAfter + 20 - performance.now()));
			const failed = store.failures().length;
			endPause();
			// The woken retry reaches its guard decision in the microtasks that run before this timer.
			await Bun.sleep(0);
			await store.refuse(await store.beat());
			// Every failure since the pause ended: the new interval's first attempt alone. A woken retry that ran shows
			// here, whether it reached its update or failed before it.
			expect(store.failures().slice(failed)).toEqual([1]);
		}, 30_000);

		it("sends no retry of a refused heartbeat once its claim is released, though another claim and its replacement are held", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			using store = await scriptedClaims(db, RETRIED);
			const release = await store.claim(ID);
			(await store.beat()).answer();
			const first = await store.refuse(await store.beat());
			expect(first.attempt).toBe(1);
			expect((await store.refuse(await store.heartbeats.next())).attempt).toBe(2);
			const endPause = await store.timers.pause();
			// Released and its lease row deleted, so the store no longer holds the claim the retries were for; then
			// another session and the same session are claimed again, with no interval run.
			release();
			await until(async () => (await db.leases(ID)).length === 0, 5000, {
				what: "the released claim's lease row to go",
			});
			await store.claim(SECOND_ID);
			await store.claim(ID);
			// Only the release may stop the retries: their deadline must still be ahead.
			retriesStillDue(first);
			const failed = store.failures().length;
			endPause();
			// The woken retry reaches its guard decision in the microtasks that run before this timer.
			await Bun.sleep(0);
			retriesStillDue(first);
			await store.refuse(await store.beat());
			// Every failure since the pause ended: the new interval's first attempt alone. A woken retry that ran shows
			// here, whether it reached its update or failed before it.
			expect(store.failures().slice(failed)).toEqual([1]);
		}, 30_000);
	});
}

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	describe.skipIf(!url)(`SqlSessionStorage heartbeats beside the process's own work (${adapter})`, () => {
		it.skipIf(adapter !== "postgres")(
			"commits a heartbeat whose process blocks, once the heartbeat reached the proxy in front of the server, for longer than the heartbeat's bounds: that beat refreshed the lease row, no failure, the claim confirmed",
			async () => {
				const proxy = TcpProxy.for(url ?? "");
				const wire = proxy.recordPostgres();
				try {
					await using db = await openLeaseDb(adapter, url ?? "");
					using logged = heartbeatFailures();
					const stall = stallOnWire(wire, heartbeatStatement(db.leaseTable));
					let stallNext = false;
					let sends = 0;
					let before = 0;
					const stalled = Promise.withResolvers<{ send: number; refreshed: boolean }>();
					const storage = await db.open({
						dsn: proxy.urlFor(url ?? ""),
						lease: SHORT,
						wrap: client =>
							hookedClient(client, db.leaseTable, {
								async heartbeat(send) {
									const sent = ++sends;
									if (!stallNext) return send();
									stallNext = false;
									try {
										return await stall(send);
									} finally {
										// Read before the beat goes on: only this beat can have refreshed the row by now.
										stalled.resolve({ send: sent, refreshed: (await heartbeatAt(db)) > before });
									}
								},
							}),
					});
					const file = sessionFile(db);
					const release = await storage.acquireSessionClaim?.(ID, file);
					expect(release).toBeFunction();
					before = await heartbeatAt(db);
					stallNext = true;
					const { send, refreshed } = await stalled.promise;
					// The stalled beat has ended, its failure logged if it failed, once a later heartbeat is sent.
					await until(() => sends > send, 10_000, { what: "the heartbeat after the stalled one" });
					expect({
						refreshed,
						failures: logged.failures,
						confirmed: storage.sessionClaimConfirmed!(ID, file),
					}).toEqual({ refreshed: true, failures: [], confirmed: true });
					release?.();
				} finally {
					proxy.stop();
				}
			},
			30_000,
		);

		it("sends a heartbeat due while this store's own fenced write holds the lease row only once that write committed: no heartbeat sent meanwhile, no failure, the row refreshed after", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const heartbeat = heartbeatStatement(db.leaseTable);
			const sends: number[] = [];
			let gate: GatedClient | undefined;
			const storage = await db.open({
				lease: SHORT,
				wrap: client => {
					const watched = watchedClient(client, query => {
						if (heartbeat.test(query)) sends.push(performance.now());
					});
					// The append's fence read of its lease row, alone (MySQL) or in its first round trip (PostgreSQL).
					const fence = new RegExp(
						`(?:^|; )SELECT holder FROM (?:"[^"]+"\\.)?${db.leaseTable} WHERE session_id = `,
					);
					gate = gatedClient(watched, fence);
					return gate.client;
				},
			});
			if (!gate) throw new Error("expected a gated client");
			const file = sessionFile(db);
			const release = await storage.acquireSessionClaim?.(ID, file);
			await storage.writeText(file, transcript(ID, "before"));
			await storage.drain();
			using logged = heartbeatFailures();
			gate.close();
			const writer = storage.openWriter(file);
			const appended = writer.append(`${JSON.stringify({ type: "custom", customType: "held" })}\n`);
			let heldAt: number;
			let openedAt: number;
			try {
				// The append's fence read its lease row: the row stays share-locked until the append commits.
				await gate.paused();
				heldAt = performance.now();
				// Past the PostgreSQL heartbeat's 500 ms lock bound, with a heartbeat due every 500 ms.
				await Bun.sleep(1200);
				openedAt = performance.now();
			} finally {
				gate.open();
			}
			await appended;
			await writer.close();
			const atCommit = await heartbeatAt(db);
			await until(async () => (await heartbeatAt(db)) > atCommit, 10_000, {
				what: "a heartbeat after the append committed",
			});
			expect({
				sentWhileHeld: sends.filter(at => at > heldAt && at < openedAt),
				failures: logged.failures,
				confirmed: storage.sessionClaimConfirmed!(ID, file),
			}).toEqual({ sentWhileHeld: [], failures: [], confirmed: true });
			release?.();
		}, 30_000);

		it("keeps its interval, and its lease row younger than two, while the store's own short writes keep every connection of its pool busy", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			using logged = heartbeatFailures();
			let streaming = false;
			const answered: number[] = [];
			const storage = await db.open({
				lease: BUSY,
				wrap: client =>
					hookedClient(client, db.leaseTable, {
						async heartbeat(send) {
							const result = await send();
							answered.push(performance.now());
							return result;
						},
						fenced: () => (streaming ? Bun.sleep(100) : Promise.resolve()),
					}),
			});
			const file = sessionFile(db);
			const release = await storage.acquireSessionClaim?.(ID, file);
			await storage.writeText(file, transcript(ID, "parent"));
			// Transcripts of subagents, whose writes read the one lease row of their parent. A write waits longer for one of
			// the pool's connections than the 500 ms that a heartbeat holds it back, so one is always open.
			const files = Array.from({ length: 24 }, (_, index) =>
				path.join(file.replace(/\.jsonl$/, ""), `Worker${index}.jsonl`),
			);
			for (const worker of files) await storage.writeText(worker, transcript(ID, "worker"));
			await storage.drain();
			const writers = files.map(worker => storage.openWriter(worker));
			streaming = true;
			const start = performance.now();
			const chains = writers.map(async writer => {
				let appends = 0;
				for (; streaming; appends++) await writer.append(APPENDED_LINE);
				return appends;
			});
			let oldestRow = 0;
			while (performance.now() < start + 6 * BUSY.heartbeatMs) {
				oldestRow = Math.max(oldestRow, ...(await db.leases(ID)).map(row => row.ageMs));
				await Bun.sleep(20);
			}
			const end = performance.now();
			streaming = false;
			await Promise.all(chains);
			for (const writer of writers) await writer.close();
			const marks = [start, ...answered.filter(at => at > start && at < end), end];
			const longestGap = Math.max(...marks.slice(1).map((at, index) => at - marks[index]!));
			expect({
				longestGap: longestGap < 1.6 * BUSY.heartbeatMs ? "near the interval" : longestGap,
				oldestRow: oldestRow < 2 * BUSY.heartbeatMs ? "under two intervals" : oldestRow,
				failures: logged.failures,
				confirmed: storage.sessionClaimConfirmed!(ID, file),
			}).toEqual({
				longestGap: "near the interval",
				oldestRow: "under two intervals",
				failures: [],
				confirmed: true,
			});
			release?.();
		}, 60_000);

		it.skipIf(adapter !== "postgres")(
			"sends no heartbeat while this store's own write under the claim is open, until its claims' deadline, and sends one then though the write is still open",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const heartbeat = heartbeatStatement(db.leaseTable);
				const heldFence = new RegExp(
					`^SELECT holder FROM (?:"[^"]+"\\.)?${db.leaseTable} WHERE session_id = .* AND holder = .* FOR SHARE$`,
				);
				const file = sessionFile(db);
				let holding = false;
				let writeOpen = false;
				const sends: Array<{ confirmed: boolean; writeOpen: boolean }> = [];
				const storage: SqlSessionStorage = await db.open({
					lease: SHORT,
					wrap: client =>
						watchedClient(client, query => {
							// From its fence on, the held write's transaction is open.
							if (holding && heldFence.test(query)) writeOpen = true;
							// Heartbeats start only once a claim is held, after the store opened.
							if (!heartbeat.test(query)) return;
							sends.push({ confirmed: storage.sessionClaimConfirmed!(ID, file), writeOpen });
						}),
				});
				const release = await storage.acquireSessionClaim?.(ID, file);
				expect(release).toBeFunction();
				await storage.writeText(file, transcript(ID, "before"));
				await storage.drain();
				// The write passes its held fence, which share-locks the claim's lease row, then waits for the session row.
				const unlock = await lockSessionRow(db, file);
				holding = true;
				const written = storage.writeText(file, transcript(ID, "held"));
				const heldAt = performance.now();
				const atDeadline = () => sends.some(sent => sent.writeOpen && !sent.confirmed);
				try {
					// The claim's validity (2.5 s after the last answered heartbeat was sent) ends well inside this.
					await until(() => atDeadline() || performance.now() > heldAt + 4000, 6000, {
						what: "the claim's deadline to pass",
					});
					expect({
						writeOpen,
						sentWhileWriteOpenAndConfirmed: sends.some(sent => sent.writeOpen && sent.confirmed),
						sentAtDeadlineWhileWriteOpen: atDeadline(),
					}).toEqual({
						writeOpen: true,
						sentWhileWriteOpenAndConfirmed: false,
						sentAtDeadlineWhileWriteOpen: true,
					});
				} finally {
					holding = false;
					writeOpen = false;
					await unlock();
					await written;
				}
				release?.();
			},
			30_000,
		);

		it.skipIf(adapter !== "postgres")(
			"does not hold a heartbeat for this store's open write to a session it does not claim: a heartbeat is sent meanwhile, and the claim stays confirmed",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const heartbeat = heartbeatStatement(db.leaseTable);
				const foreignFence = new RegExp(
					`^SELECT holder FROM (?:"[^"]+"\\.)?${db.leaseTable} WHERE session_id = .* AND holder <> `,
				);
				const file = sessionFile(db);
				const other = sessionFile(db, SECOND_ID);
				let holding = false;
				let writeOpen = false;
				const sends: Array<{ confirmed: boolean; writeOpen: boolean }> = [];
				using logged = heartbeatFailures();
				const storage: SqlSessionStorage = await db.open({
					lease: SHORT,
					wrap: client =>
						watchedClient(client, query => {
							// From its fence on, the held write's transaction is open.
							if (holding && foreignFence.test(query)) writeOpen = true;
							// Heartbeats start only once a claim is held, after the store opened.
							if (!heartbeat.test(query)) return;
							sends.push({ confirmed: storage.sessionClaimConfirmed!(ID, file), writeOpen });
						}),
				});
				await storage.writeText(other, transcript(SECOND_ID, "another session's"));
				await storage.drain();
				const release = await storage.acquireSessionClaim?.(ID, file);
				expect(release).toBeFunction();
				// The write passes its foreign fence, which locks no lease row of this store, then waits for the session row.
				const unlock = await lockSessionRow(db, other);
				holding = true;
				const written = storage.writeText(other, transcript(SECOND_ID, "held"));
				let sentWhileWriteOpen: boolean;
				let confirmedAtEnd: boolean;
				try {
					// Three heartbeat intervals, inside the claim's 2.5 s validity.
					await Bun.sleep(1500);
					sentWhileWriteOpen = sends.some(sent => sent.writeOpen && sent.confirmed);
					confirmedAtEnd = storage.sessionClaimConfirmed!(ID, file);
				} finally {
					holding = false;
					writeOpen = false;
					await unlock();
					await written;
				}
				await afterHeartbeatInFlight(() => sends.length);
				expect({ sentWhileWriteOpen, confirmedAtEnd, failures: logged.failures }).toEqual({
					sentWhileWriteOpen: true,
					confirmedAtEnd: true,
					failures: [],
				});
				release?.();
			},
			30_000,
		);

		it.skipIf(adapter !== "postgres")(
			"sends a heartbeat while another claim of this store spins on a session lock another store holds, and keeps the held claim confirmed",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const heartbeat = heartbeatStatement(db.leaseTable);
				const file = sessionFile(db);
				const other = sessionFile(db, SECOND_ID);
				let collecting = false;
				let claimAttempts = 0;
				const sends: Array<{ confirmed: boolean; spinning: boolean }> = [];
				using logged = heartbeatFailures();
				const storage: SqlSessionStorage = await db.open({
					lease: SHORT,
					wrap: client =>
						watchedClient(client, query => {
							if (collecting && query.includes("pg_try_advisory_xact_lock")) claimAttempts++;
							// Heartbeats start only once a claim is held, after the store opened.
							if (!heartbeat.test(query)) return;
							// From its first try of the busy lock on, the second claim spins.
							const spinning = collecting && claimAttempts > 0;
							sends.push({ confirmed: storage.sessionClaimConfirmed!(ID, file), spinning });
						}),
				});
				const release = await storage.acquireSessionClaim?.(ID, file);
				expect(release).toBeFunction();
				// Another store's write to the second session holds that session's lock, shared, as its fence takes it.
				let gate: GatedClient | undefined;
				const holder = await db.open({
					lease: STILL,
					wrap: client => {
						gate = gatedClient(client, /pg_advisory_xact_lock_shared/);
						return gate.client;
					},
				});
				if (!gate) throw new Error("expected a gated client");
				gate.close();
				const holding = holder.writeText(other, transcript(SECOND_ID, "the other store's"));
				await gate.paused();
				collecting = true;
				const claimed = storage.acquireSessionClaim?.(SECOND_ID, other);
				let spun: boolean;
				let sentWhileSpinning: boolean;
				let confirmedAtEnd: boolean;
				try {
					// Three heartbeat intervals of a claim that tries the busy lock every 50 ms.
					await Bun.sleep(1500);
					spun = claimAttempts > 1;
					sentWhileSpinning = sends.some(sent => sent.spinning && sent.confirmed);
					confirmedAtEnd = storage.sessionClaimConfirmed!(ID, file);
				} finally {
					collecting = false;
					gate.open();
					await holding;
				}
				const second = await claimed;
				await afterHeartbeatInFlight(() => sends.length);
				expect({ spun, sentWhileSpinning, confirmedAtEnd, failures: logged.failures }).toEqual({
					spun: true,
					sentWhileSpinning: true,
					confirmedAtEnd: true,
					failures: [],
				});
				second?.();
				release?.();
			},
			30_000,
		);
	});
}

const POSTGRES_URL = ROW_LEASE_BACKENDS.find(backend => backend.adapter === "postgres")?.url;
const APPENDED_LINE = `${JSON.stringify({ type: "custom", customType: "turns" })}\n`;
/**
 * An append whose waits on heartbeats take one 500 ms bound in all goes on before this, a round trip after the bound.
 * One that gives a second wait its own bound goes on 800 ms or more after it starts, the least below being the first
 * attempt's 300 ms and then a whole bound.
 */
const ONE_BOUND_LIMIT_MS = 700;

describe.skipIf(!POSTGRES_URL)("SqlSessionStorage heartbeats and the store's own writes take turns (postgres)", () => {
	it("holds back an append that opened while the heartbeat waited for its connection, then sends after its commit: a 900 ms block of the process after the send fails nothing", async () => {
		const proxy = TcpProxy.for(POSTGRES_URL ?? "");
		const wire = proxy.recordPostgres();
		try {
			await using db = await openLeaseDb("postgres", POSTGRES_URL ?? "");
			using logged = heartbeatFailures();
			const stall = stallOnWire(wire, heartbeatStatement(db.leaseTable));
			let holdReserve: PromiseWithResolvers<void> | undefined;
			const reserveHeld = Promise.withResolvers<void>();
			let holdAppend: PromiseWithResolvers<void> | undefined;
			const appendOpen = Promise.withResolvers<void>();
			let stallNext = false;
			let heartbeats = 0;
			const stalled = Promise.withResolvers<void>();
			let granting: PromiseWithResolvers<void> | undefined;
			const storage = await db.open({
				dsn: proxy.urlFor(POSTGRES_URL ?? ""),
				lease: SHORT,
				wrap: client =>
					hookedClient(client, db.leaseTable, {
						async reserving() {
							const hold = holdReserve;
							if (!hold) return;
							holdReserve = undefined;
							reserveHeld.resolve();
							await hold.promise;
						},
						reserved() {
							granting?.resolve();
							granting = undefined;
						},
						async heartbeat(send) {
							heartbeats++;
							if (!stallNext) return send();
							stallNext = false;
							try {
								return await stall(send);
							} finally {
								stalled.resolve();
							}
						},
						async fenced() {
							if (!holdAppend) return;
							appendOpen.resolve();
							await holdAppend.promise;
						},
					}),
			});
			const file = sessionFile(db);
			const release = await storage.acquireSessionClaim?.(ID, file);
			await storage.writeText(file, transcript(ID, "before"));
			await storage.drain();
			// The store runs nothing else, so the next reservation is the next heartbeat's.
			const heartbeatReserve = Promise.withResolvers<void>();
			holdReserve = heartbeatReserve;
			await reserveHeld.promise;
			const appendHold = Promise.withResolvers<void>();
			holdAppend = appendHold;
			const writer = storage.openWriter(file);
			const appended = writer.append(APPENDED_LINE);
			// Past the heartbeat's turn, the append opens and its fence share-locks the lease row.
			await appendOpen.promise;
			const sentBefore = heartbeats;
			stallNext = true;
			const heartbeatGranted = Promise.withResolvers<void>();
			granting = heartbeatGranted;
			heartbeatReserve.resolve();
			let sentWhileAppendOpen: boolean;
			try {
				// The heartbeat's reservation was released. Without its check once it holds its connection, it sends in
				// the microtasks after the grant, before the next macrotask.
				await heartbeatGranted.promise;
				await Bun.sleep(0);
				sentWhileAppendOpen = heartbeats > sentBefore;
			} finally {
				holdAppend = undefined;
				appendHold.resolve();
			}
			await appended;
			await writer.close();
			await stalled.promise;
			await until(() => heartbeats > sentBefore + 1, 10_000, { what: "the heartbeat after the stalled one" });
			expect({
				sentWhileAppendOpen,
				failures: logged.failures,
				confirmed: storage.sessionClaimConfirmed!(ID, file),
			}).toEqual({ sentWhileAppendOpen: false, failures: [], confirmed: true });
			release?.();
		} finally {
			proxy.stop();
		}
	}, 30_000);

	it("holds back an append that starts while the heartbeat's query is on its way: a 900 ms block of the process after the send fails nothing", async () => {
		const proxy = TcpProxy.for(POSTGRES_URL ?? "");
		const wire = proxy.recordPostgres();
		try {
			await using db = await openLeaseDb("postgres", POSTGRES_URL ?? "");
			using logged = heartbeatFailures();
			const stall = stallOnWire(wire, heartbeatStatement(db.leaseTable));
			let holdHeartbeat: PromiseWithResolvers<void> | undefined;
			const heartbeatHeld = Promise.withResolvers<void>();
			const stalled = Promise.withResolvers<void>();
			let holdAppend: PromiseWithResolvers<void> | undefined;
			let watching = false;
			let reserveCalled = false;
			let heartbeats = 0;
			const storage = await db.open({
				dsn: proxy.urlFor(POSTGRES_URL ?? ""),
				lease: SHORT,
				wrap: client =>
					hookedClient(client, db.leaseTable, {
						async reserving() {
							if (watching) reserveCalled = true;
						},
						async heartbeat(send) {
							heartbeats++;
							const hold = holdHeartbeat;
							if (!hold) return send();
							holdHeartbeat = undefined;
							heartbeatHeld.resolve();
							await hold.promise;
							try {
								return await stall(send);
							} finally {
								stalled.resolve();
							}
						},
						async fenced() {
							if (holdAppend) await holdAppend.promise;
						},
					}),
			});
			const file = sessionFile(db);
			const release = await storage.acquireSessionClaim?.(ID, file);
			await storage.writeText(file, transcript(ID, "before"));
			await storage.drain();
			// The heartbeat passed its last check and its query waits to be sent.
			const heartbeatHold = Promise.withResolvers<void>();
			holdHeartbeat = heartbeatHold;
			await heartbeatHeld.promise;
			const heldAt = heartbeats;
			const appendHold = Promise.withResolvers<void>();
			holdAppend = appendHold;
			const writer = storage.openWriter(file);
			watching = true;
			const appended = writer.append(APPENDED_LINE);
			let reservedWhileHeartbeatOnItsWay: boolean;
			try {
				// Up to its gate the append runs in microtasks, so one macrotask later it waits there or, with no wait
				// there, has asked for its connection.
				await Bun.sleep(0);
				reservedWhileHeartbeatOnItsWay = reserveCalled;
				heartbeatHold.resolve();
				await stalled.promise;
			} finally {
				holdAppend = undefined;
				appendHold.resolve();
			}
			await appended;
			await writer.close();
			// A failure of the stalled beat is logged before a later beat is sent.
			await until(() => heartbeats > heldAt, 10_000, { what: "the heartbeat after the stalled one" });
			expect({
				reservedWhileHeartbeatOnItsWay,
				failures: logged.failures,
				confirmed: storage.sessionClaimConfirmed!(ID, file),
			}).toEqual({ reservedWhileHeartbeatOnItsWay: false, failures: [], confirmed: true });
			release?.();
		} finally {
			proxy.stop();
		}
	}, 30_000);

	it("holds back an append whose connection comes only after the heartbeat's query reached the server: it opens once that heartbeat answered", async () => {
		const proxy = TcpProxy.for(POSTGRES_URL ?? "");
		const wire = proxy.recordPostgres();
		// The test runs the heartbeat itself, right after the append has passed the gate, so the append's one bound for
		// waits on heartbeats is still ahead when it gets its connection.
		const timers = capturedHeartbeatTimers(SHORT.heartbeatMs);
		try {
			await using db = await openLeaseDb("postgres", POSTGRES_URL ?? "");
			using logged = heartbeatFailures();
			const heartbeat = heartbeatStatement(db.leaseTable);
			let holdReserve: PromiseWithResolvers<void> | undefined;
			let heldReservation: PromiseWithResolvers<void> | undefined;
			let watching = false;
			let granting: PromiseWithResolvers<void> | undefined;
			let appendSent = false;
			let appendOpen = false;
			let heartbeats = 0;
			let openedBeforeHeartbeatAnswered: boolean | undefined;
			const storage = await db.open({
				dsn: proxy.urlFor(POSTGRES_URL ?? ""),
				lease: SHORT,
				wrap: client =>
					hookedClient(client, db.leaseTable, {
						async reserving() {
							const hold = holdReserve;
							if (!hold) return;
							holdReserve = undefined;
							heldReservation = hold;
							await hold.promise;
						},
						reserved() {
							granting?.resolve();
							granting = undefined;
						},
						async heartbeat(send) {
							heartbeats++;
							const hold = heldReservation;
							if (!hold) return send();
							heldReservation = undefined;
							const from = wire.statements.length;
							// Calling `then` sends a Bun query now.
							const answer = send().then(
								result => ({ result }),
								(error: unknown) => ({ error }),
							);
							await until(
								() => wire.statements.slice(from).some(statement => heartbeat.test(statement.sql)),
								5000,
								{
									what: "the heartbeat on the wire",
									pollMs: 1,
								},
							);
							const appendGranted = Promise.withResolvers<void>();
							granting = appendGranted;
							hold.resolve();
							// The append's reservation was released. Without its check once it holds its connection, it
							// sends its first round trip in the microtasks after the grant, before the next macrotask.
							await appendGranted.promise;
							await Bun.sleep(0);
							openedBeforeHeartbeatAnswered = appendSent;
							const outcome = await answer;
							if ("error" in outcome) throw outcome.error;
							return outcome.result;
						},
						fenceSent() {
							if (watching) appendSent = true;
						},
						async fenced() {
							if (watching) appendOpen = true;
						},
					}),
			});
			const file = sessionFile(db);
			const release = await storage.acquireSessionClaim?.(ID, file);
			await storage.writeText(file, transcript(ID, "before"));
			await storage.drain();
			const writer = storage.openWriter(file);
			// No heartbeat is under way, so the append passes the gate and reserves its connection, held here; the store
			// runs nothing else.
			holdReserve = Promise.withResolvers<void>();
			watching = true;
			const appended = writer.append(APPENDED_LINE);
			await until(() => heldReservation !== undefined, 5000, { what: "the append's reservation", pollMs: 1 });
			timers.tick();
			await until(() => openedBeforeHeartbeatAnswered !== undefined, 10_000, {
				what: "a heartbeat sent while the append's reservation was held",
			});
			await appended;
			await writer.close();
			await afterHeartbeatInFlight(
				() => heartbeats,
				() => timers.tick(),
			);
			expect({
				openedBeforeHeartbeatAnswered,
				appendOpen,
				failures: logged.failures,
				confirmed: storage.sessionClaimConfirmed!(ID, file),
			}).toEqual({ openedBeforeHeartbeatAnswered: false, appendOpen: true, failures: [], confirmed: true });
			release?.();
		} finally {
			timers.restore();
			proxy.stop();
		}
	}, 30_000);

	it("sends each heartbeat well inside its claims' confirmation while appends overlap without a pause", async () => {
		await using db = await openLeaseDb("postgres", POSTGRES_URL ?? "");
		using logged = heartbeatFailures();
		let streaming = false;
		const sends: number[] = [];
		const storage = await db.open({
			lease: SHORT,
			wrap: client =>
				hookedClient(client, db.leaseTable, {
					heartbeat(send) {
						sends.push(performance.now());
						return send();
					},
					// Each append holds its fence 200 ms before its next round trip.
					fenced: () => (streaming ? Bun.sleep(200) : Promise.resolve()),
				}),
		});
		const first = sessionFile(db);
		const second = sessionFile(db, SECOND_ID);
		const releases = [
			await storage.acquireSessionClaim?.(ID, first),
			await storage.acquireSessionClaim?.(SECOND_ID, second),
		];
		await storage.writeText(first, transcript(ID, "first"));
		await storage.writeText(second, transcript(SECOND_ID, "second"));
		await storage.drain();
		const writers = [storage.openWriter(first), storage.openWriter(second)];
		streaming = true;
		const start = performance.now();
		// Two chains of appends, the second 100 ms behind: one is always open while the other moves on.
		const chain = async (index: number) => {
			if (index === 1) await Bun.sleep(100);
			while (streaming) await writers[index]!.append(APPENDED_LINE);
		};
		const chains = [chain(0), chain(1)];
		await Bun.sleep(2600);
		const end = performance.now();
		streaming = false;
		await Promise.all(chains);
		for (const writer of writers) await writer.close();
		await afterHeartbeatInFlight(() => sends.length);
		const marks = [start, ...sends.filter(at => at > start && at < end), end];
		const longestGap = Math.max(...marks.slice(1).map((at, index) => at - marks[index]!));
		// The confirmation is 2.5 s; an interval is 500 ms, and an open append ends within 200 ms.
		expect({
			gapWellInsideConfirmation: longestGap < 1200,
			failures: logged.failures,
			confirmed: [storage.sessionClaimConfirmed!(ID, first), storage.sessionClaimConfirmed!(SECOND_ID, second)],
		}).toEqual({ gapWellInsideConfirmation: true, failures: [], confirmed: [true, true] });
		for (const release of releases) release?.();
	}, 30_000);

	it("keeps no connection from an append for longer than its bound when a claim, waiting for a row that another client locks, opened while the heartbeat waited for its connection", async () => {
		await using db = await openLeaseDb("postgres", POSTGRES_URL ?? "");
		using logged = heartbeatFailures();
		const claiming = new RegExp(`INSERT INTO (?:"[^"]+"\\.)?${db.leaseTable} `);
		let holdReserve: PromiseWithResolvers<void> | undefined;
		const reserveHeld = Promise.withResolvers<void>();
		const claimSent = Promise.withResolvers<void>();
		let granting: PromiseWithResolvers<void> | undefined;
		const storage = await db.open({
			// The claim's own lock bound, 5 s, ends well before the claims' deadline does.
			lease: { expiryMs: 12_000, heartbeatMs: 2000 },
			max: 2,
			wrap: client =>
				hookedClient(
					watchedClient(client, query => {
						if (granting && claiming.test(query)) claimSent.resolve();
					}),
					db.leaseTable,
					{
						async reserving() {
							const hold = holdReserve;
							if (!hold) return;
							holdReserve = undefined;
							reserveHeld.resolve();
							await hold.promise;
						},
						reserved: () => granting?.resolve(),
					},
				),
		});
		const file = sessionFile(db);
		const release = await storage.acquireSessionClaim?.(ID, file);
		await storage.writeText(file, transcript(ID, "before"));
		await storage.drain();
		await db.sql(
			`INSERT INTO ${db.leaseTable} (session_id, holder, host, pid, acquired_at, heartbeat_at) ` +
				"VALUES (@1, 'another-holder', 'elsewhere', 1, 0, 0)",
			[SECOND_ID],
		);
		const unlock = await db.lockLeaseRow(SECOND_ID);
		let claimed: Promise<(() => void) | null | undefined> | undefined;
		try {
			// The store runs nothing else, so the next reservation is the next heartbeat's.
			const heartbeatReserve = Promise.withResolvers<void>();
			holdReserve = heartbeatReserve;
			await reserveHeld.promise;
			granting = Promise.withResolvers<void>();
			claimed = storage.acquireSessionClaim?.(SECOND_ID, sessionFile(db, SECOND_ID));
			await claimSent.promise;
			granting = Promise.withResolvers<void>();
			heartbeatReserve.resolve();
			await granting.promise;
			// The claim and the heartbeat hold both connections of the pool.
			const writer = storage.openWriter(file);
			const startedAt = performance.now();
			await writer.append(APPENDED_LINE);
			const wentOnAfterMs = performance.now() - startedAt;
			await writer.close();
			expect({
				wentOn: wentOnAfterMs < 2000 ? "well before the claim gave up" : wentOnAfterMs,
				failures: logged.failures,
				confirmed: storage.sessionClaimConfirmed!(ID, file),
			}).toEqual({ wentOn: "well before the claim gave up", failures: [], confirmed: true });
		} finally {
			await unlock();
			(await claimed)?.();
		}
		release?.();
	}, 30_000);

	it("fails once, not again and again, behind an append that opened while the heartbeat waited for its connection and holds the lease row past its bounds, then confirms the claim", async () => {
		await using db = await openLeaseDb("postgres", POSTGRES_URL ?? "");
		using logged = heartbeatFailures();
		let holdReserve: PromiseWithResolvers<void> | undefined;
		const reserveHeld = Promise.withResolvers<void>();
		let holdAppend: PromiseWithResolvers<void> | undefined;
		const appendOpen = Promise.withResolvers<void>();
		let heartbeats = 0;
		const storage = await db.open({
			lease: { expiryMs: 12_000, heartbeatMs: 2000 },
			wrap: client =>
				hookedClient(client, db.leaseTable, {
					async reserving() {
						const hold = holdReserve;
						if (!hold) return;
						holdReserve = undefined;
						reserveHeld.resolve();
						await hold.promise;
					},
					heartbeat(send) {
						heartbeats++;
						return send();
					},
					async fenced() {
						if (!holdAppend) return;
						appendOpen.resolve();
						await holdAppend.promise;
					},
				}),
		});
		const file = sessionFile(db);
		const release = await storage.acquireSessionClaim?.(ID, file);
		await storage.writeText(file, transcript(ID, "before"));
		await storage.drain();
		// The store runs nothing else, so the next reservation is the next heartbeat's.
		const heartbeatReserve = Promise.withResolvers<void>();
		holdReserve = heartbeatReserve;
		await reserveHeld.promise;
		const appendHold = Promise.withResolvers<void>();
		holdAppend = appendHold;
		const writer = storage.openWriter(file);
		const appended = writer.append(APPENDED_LINE);
		await appendOpen.promise;
		const before = heartbeats;
		heartbeatReserve.resolve();
		let sentWhileHeld: number;
		try {
			// Its wait and then its update's lock wait, 500 ms each, end well inside this. The retry starts at once, and a
			// heartbeat that comes due meanwhile finds it under way.
			await Bun.sleep(3500);
			sentWhileHeld = heartbeats - before;
		} finally {
			holdAppend = undefined;
			appendHold.resolve();
		}
		await appended;
		await writer.close();
		const atCommit = await heartbeatAt(db);
		await until(async () => (await heartbeatAt(db)) > atCommit, 10_000, {
			what: "a heartbeat after the append committed",
		});
		expect({
			sentWhileHeld,
			failures: logged.failures,
			confirmed: storage.sessionClaimConfirmed!(ID, file),
		}).toEqual({
			sentWhileHeld: 1,
			failures: [expect.objectContaining({ attempt: 1 })],
			confirmed: true,
		});
		release?.();
	}, 30_000);

	it("lets an append waiting for a heartbeat go on as soon as that heartbeat fails", async () => {
		await using db = await openLeaseDb("postgres", POSTGRES_URL ?? "");
		let refuse: PromiseWithResolvers<void> | undefined;
		const heartbeatHeld = Promise.withResolvers<void>();
		let fencedAt: number | undefined;
		let watching = false;
		const storage = await db.open({
			lease: SHORT,
			wrap: client =>
				hookedClient(client, db.leaseTable, {
					async heartbeat(send) {
						const decision = refuse;
						if (!decision) return send();
						refuse = undefined;
						heartbeatHeld.resolve();
						await decision.promise;
						throw new Error("heartbeat refused by the test");
					},
					async fenced() {
						if (watching) fencedAt ??= performance.now();
					},
				}),
		});
		const file = sessionFile(db);
		const release = await storage.acquireSessionClaim?.(ID, file);
		await storage.writeText(file, transcript(ID, "before"));
		await storage.drain();
		const decision = Promise.withResolvers<void>();
		refuse = decision;
		await heartbeatHeld.promise;
		watching = true;
		const writer = storage.openWriter(file);
		const appended = writer.append(APPENDED_LINE);
		// The append waits for the heartbeat under way.
		await Bun.sleep(100);
		const refusedAt = performance.now();
		decision.resolve();
		await appended;
		await writer.close();
		const wentOnMs = (fencedAt ?? Number.POSITIVE_INFINITY) - refusedAt;
		// Its own bound would have let it go on 400 ms after the refusal.
		expect({ wentOnWithinMs: wentOnMs < 250 }).toEqual({ wentOnWithinMs: true });
		release?.();
	}, 30_000);

	it("lets an append waiting for a heartbeat that never gets its answer go on after the heartbeat's bound", async () => {
		await using db = await openLeaseDb("postgres", POSTGRES_URL ?? "");
		let swallow = false;
		const heartbeatSent = Promise.withResolvers<void>();
		const answers = Promise.withResolvers<void>();
		let fencedAt: number | undefined;
		let watching = false;
		const storage = await db.open({
			lease: SHORT,
			wrap: client =>
				hookedClient(client, db.leaseTable, {
					async heartbeat(send) {
						if (!swallow) return send();
						swallow = false;
						const answer = send().then(result => result);
						heartbeatSent.resolve();
						// The query was started; its answer is held from the store until the test lets it go.
						await answers.promise;
						return answer;
					},
					async fenced() {
						if (watching) fencedAt ??= performance.now();
					},
				}),
		});
		const file = sessionFile(db);
		const release = await storage.acquireSessionClaim?.(ID, file);
		await storage.writeText(file, transcript(ID, "before"));
		await storage.drain();
		swallow = true;
		await heartbeatSent.promise;
		watching = true;
		const startedAt = performance.now();
		const writer = storage.openWriter(file);
		const appended = writer.append(APPENDED_LINE);
		let wentOnAfterMs: number | undefined;
		try {
			await until(() => fencedAt !== undefined || performance.now() > startedAt + 3000, 4000, {
				what: "the append to go on",
			});
			wentOnAfterMs = fencedAt === undefined ? undefined : fencedAt - startedAt;
		} finally {
			answers.resolve();
		}
		await appended;
		await writer.close();
		// It waits the heartbeat's whole 500 ms bound, and no longer: its wait after it is counted takes what is left of
		// that bound, which is nothing.
		expect({
			wentOn: wentOnAfterMs !== undefined,
			afterTheBound: (wentOnAfterMs ?? 0) >= 450,
			withinOneBound: (wentOnAfterMs ?? Number.POSITIVE_INFINITY) < ONE_BOUND_LIMIT_MS,
		}).toEqual({ wentOn: true, afterTheBound: true, withinOneBound: true });
		release?.();
	}, 30_000);

	/**
	 * An append waits 300 ms for a heartbeat attempt, which then fails, and gets its connection `queuedMs` after the next
	 * attempt sent. What is left of its bound, and no more, goes to that attempt.
	 */
	async function appendBetweenAttempts(queuedMs: number): Promise<void> {
		const proxy = TcpProxy.for(POSTGRES_URL ?? "");
		const wire = proxy.recordPostgres();
		try {
			await using db = await openLeaseDb("postgres", POSTGRES_URL ?? "");
			using logged = heartbeatFailures();
			const heartbeat = heartbeatStatement(db.leaseTable);
			let refuse: PromiseWithResolvers<void> | undefined;
			const firstHeld = Promise.withResolvers<void>();
			let holdSecond: PromiseWithResolvers<void> | undefined;
			let reservesToPass: number | undefined;
			let heldReservation: PromiseWithResolvers<void> | undefined;
			let fencedAt: number | undefined;
			let watching = false;
			let heartbeats = 0;
			const storage = await db.open({
				dsn: proxy.urlFor(POSTGRES_URL ?? ""),
				lease: SHORT,
				wrap: client =>
					hookedClient(client, db.leaseTable, {
						async reserving() {
							if (reservesToPass === undefined) return;
							if (reservesToPass > 0) {
								reservesToPass--;
								return;
							}
							reservesToPass = undefined;
							const hold = Promise.withResolvers<void>();
							heldReservation = hold;
							await hold.promise;
						},
						async heartbeat(send) {
							heartbeats++;
							const decision = refuse;
							if (decision) {
								refuse = undefined;
								firstHeld.resolve();
								await decision.promise;
								throw new Error("heartbeat refused by the test");
							}
							const hold = holdSecond;
							if (!hold) return send();
							holdSecond = undefined;
							const from = wire.statements.length;
							// Calling `then` sends a Bun query now.
							const answer = send().then(
								result => ({ result }),
								(error: unknown) => ({ error }),
							);
							await until(
								() => wire.statements.slice(from).some(statement => heartbeat.test(statement.sql)),
								5000,
								{
									what: "the second attempt on the wire",
									pollMs: 1,
								},
							);
							// The append gets its connection only after this attempt's final check.
							await Bun.sleep(queuedMs);
							heldReservation?.resolve();
							await hold.promise;
							const outcome = await answer;
							if ("error" in outcome) throw outcome.error;
							return outcome.result;
						},
						async fenced() {
							if (watching) fencedAt ??= performance.now();
						},
					}),
			});
			const file = sessionFile(db);
			const release = await storage.acquireSessionClaim?.(ID, file);
			await storage.writeText(file, transcript(ID, "before"));
			await storage.drain();
			const decision = Promise.withResolvers<void>();
			refuse = decision;
			await firstHeld.promise;
			const secondHold = Promise.withResolvers<void>();
			holdSecond = secondHold;
			watching = true;
			const startedAt = performance.now();
			const writer = storage.openWriter(file);
			const appended = writer.append(APPENDED_LINE);
			let wentOnAfterMs: number | undefined;
			try {
				await Bun.sleep(300);
				// The first attempt fails 300 ms into the append's bound. Its retry starts at once and reserves its
				// connection before the append's wait resumes, so the next reservation is the append's.
				reservesToPass = 1;
				decision.resolve();
				await until(() => fencedAt !== undefined || performance.now() > startedAt + 3000, 4000, {
					what: "the append to go on",
				});
				wentOnAfterMs = fencedAt === undefined ? undefined : fencedAt - startedAt;
			} finally {
				secondHold.resolve();
				heldReservation?.resolve();
			}
			await appended;
			await writer.close();
			await afterHeartbeatInFlight(() => heartbeats);
			// Waits for both attempts take one 500 ms bound in all: the second takes what the first left.
			expect({
				wentOn: wentOnAfterMs !== undefined,
				waitedForTheSecondAttempt: (wentOnAfterMs ?? 0) - queuedMs >= 450,
				withinOneBound: (wentOnAfterMs ?? Number.POSITIVE_INFINITY) - queuedMs < ONE_BOUND_LIMIT_MS,
				failures: logged.failures,
			}).toEqual({
				wentOn: true,
				waitedForTheSecondAttempt: true,
				withinOneBound: true,
				failures: [expect.objectContaining({ attempt: 1 })],
			});
			release?.();
		} finally {
			proxy.stop();
		}
	}

	it(
		"lets an append go on within one heartbeat bound in all when the attempt it waits for ends early and the next attempt sends before the append is counted",
		() => appendBetweenAttempts(0),
		30_000,
	);

	it(
		"holds an append back for what is left of its bound where it queued longer than the bound for its connection between the two attempts it waits for",
		() => appendBetweenAttempts(700),
		30_000,
	);
});
