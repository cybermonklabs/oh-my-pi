/**
 * `releaseHeldClaims` returns within its bound, and an exclusive stop calls `process.exit` right after it, so a
 * lease release it leaves unconfirmed must be said BEFORE it returns: there is no later. These cases hold the
 * release's COMMIT at the server, on PostgreSQL and on MySQL, and read what the store has said when the call
 * returns. PostgreSQL holds it in a deferred trigger that waits for an advisory lock another connection holds;
 * MySQL holds it behind `FLUSH TABLES WITH READ LOCK` from another connection, which keeps every COMMIT waiting.
 * Each release the call leaves unconfirmed is said once: the line said at return is the only one, also once the
 * release's own bound passes. A release that still waits for its claim's last write is said at return too, since at
 * an exit it never runs; the case lets it run after the call, and it frees the lease without a second line. Two
 * calls that each stop waiting for one release say it once. On PostgreSQL two more events are counted: a process
 * that ends by `process.exit` right after the call (as an exclusive stop does), whose exit hook then finds the
 * release it said; and a claim attempt the reply bound gave up on, said at the call, whose wait later reaches the
 * lease's expiry. The row such an attempt may have committed is one event however many releases free it: a second
 * claim released while the attempt still runs, a claim made again before its release ran (which the row is then
 * left to), and a distinct claim the row is left to say it no more once it was said, also where the release was said
 * while the claim's reply was still pending, before the bound gave the attempt up; a claim that then takes the
 * session itself holds a row of its own, which is said as its own, also once that claim is lost, and also where it
 * took the session before the attempt's late step left it the row, lost by then or not.
 */
import { expect, spyOn, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type {
	SqlSessionStorageAdapter,
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { logger } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import {
	FILE as GATE_FILE,
	ID as GATE_ID,
	HEADER as GATE_HEADER,
	gateCommit,
	mustObserve,
} from "./sql-lease-commit-gate";
import {
	type LeaseDb,
	openLeaseDb,
	POSTGRES_TRANSACTION_POOLER,
	reserveWrapped,
	STILL,
	transcript,
	until,
} from "./sql-session-lease-fixture";

const ID = "01a1f000-0000-7000-8000-00000000c1d1";
/** What `releaseHeldClaims` says, before it returns, of a release it stopped waiting for. */
const OUTLASTED = "SqlSessionStorage session lease release unconfirmed: the release outlasted the exit";
/** What it says of the release of a claim registered before its attempt answered (one the bound gave up on, too). */
const ATTEMPT_OUTLASTED =
	"SqlSessionStorage session lease release unconfirmed: the release of a claim made before its attempt answered outlasted the exit";
/**
 * Every line that says a lease release is unconfirmed: the call's two, the release's own bound's, the expiry of a
 * claim attempt that has not ended, and the exit hook's of a release that never started.
 */
const UNCONFIRMED = new Set([
	OUTLASTED,
	ATTEMPT_OUTLASTED,
	"SqlSessionStorage stopped waiting to release a session lease; it expires on its own",
	"SqlSessionStorage left a session lease of a claim attempt that has not ended",
	"SqlSessionStorage left a session lease: the process ended before its exit release started",
]);
/** The same lines in an earlier build's words: a build that says one event twice fails by its count, not its words. */
const UNCONFIRMED_EARLIER = /outlasted the exit|stopped waiting to release|left a session lease/;

/** Whether `text` says that a lease release is unconfirmed. */
function unconfirmedLine(text: string): boolean {
	return UNCONFIRMED.has(text) || UNCONFIRMED_EARLIER.test(text);
}
const RELEASE_FAILED = "SqlSessionStorage could not release a session lease";
/** The store's release bound with its grace (2 s + 250 ms), with room for a loaded runner. */
const RETURNS_WITHIN_MS = 4000;
/** These cases wait out the store's 2.25 s release bound against a real server: wall-clock waits. */
const SLOW = 60_000;

/** The server holding one transaction's COMMIT, on one engine. */
interface CommitHold extends AsyncDisposable {
	/** On the connection whose transaction just ran the lease DELETE: hold its COMMIT; that connection's id. */
	afterDelete(executor: SqlSessionStorageTransaction): Promise<number>;
	/** Whether the server holds a COMMIT of the connection `id` now. */
	holding(id: number): Promise<boolean>;
	/** Whether the connection `id` has no transaction open, or is gone. */
	ended(id: number): Promise<boolean>;
	/** Let the held COMMIT go on. */
	unlock(): Promise<void>;
}

/**
 * PostgreSQL: a deferred trigger on the lease table waits, inside COMMIT, for an advisory lock this connection
 * holds from now on. Made after the store made its tables.
 */
async function postgresHold(db: LeaseDb): Promise<CommitHold> {
	const locker = new SQL(db.dsn, { max: 1 });
	const wait = `${db.leaseTable}_hold`;
	const key = `pg_catalog.hashtextextended('${db.leaseTable}', 0)`;
	let locked = false;
	const unlock = async (): Promise<void> => {
		if (!locked) return;
		await locker.unsafe(`SELECT pg_catalog.pg_advisory_unlock(${key})`);
		locked = false;
	};
	await db.sql(
		`CREATE FUNCTION ${wait}() RETURNS trigger LANGUAGE plpgsql AS $$ ` +
			`BEGIN PERFORM pg_catalog.pg_advisory_xact_lock(${key}); RETURN NULL; END; $$`,
	);
	await db.sql(
		`CREATE CONSTRAINT TRIGGER hold_release AFTER DELETE ON ${db.leaseTable} ` +
			`DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${wait}()`,
	);
	await locker.unsafe(`SELECT pg_catalog.pg_advisory_lock(${key})`);
	locked = true;
	return {
		async afterDelete(executor) {
			const [row] = (await executor.unsafe("SELECT pg_catalog.pg_backend_pid() AS pid")) as Array<{ pid: number }>;
			return Number(row?.pid);
		},
		async holding(pid) {
			const rows = await db.sql(
				"SELECT pid FROM pg_stat_activity WHERE pid = @1 AND query = 'COMMIT' AND wait_event = 'advisory'",
				[pid],
			);
			return rows.length === 1;
		},
		async ended(pid) {
			const open = await db.sql("SELECT pid FROM pg_stat_activity WHERE pid = @1 AND xact_start IS NOT NULL", [pid]);
			return open.length === 0;
		},
		unlock,
		async [Symbol.asyncDispose]() {
			try {
				await unlock();
			} finally {
				await locker.end();
				try {
					await db.sql(`DROP TRIGGER IF EXISTS hold_release ON ${db.leaseTable}`);
				} finally {
					await db.sql(`DROP FUNCTION IF EXISTS ${wait}()`);
				}
			}
		},
	};
}

/** MySQL: once the release's DELETE ran, `FLUSH TABLES WITH READ LOCK` on another connection holds its COMMIT. */
async function mysqlHold(db: LeaseDb): Promise<CommitHold> {
	const locker = new SQL(db.dsn, { max: 1 });
	let locked = false;
	const unlock = async (): Promise<void> => {
		if (!locked) return;
		await locker.unsafe("UNLOCK TABLES");
		locked = false;
	};
	const committing = async (id: number): Promise<boolean> =>
		(await db.sql("SHOW FULL PROCESSLIST")).some(
			row => Number(row.Id) === id && String(row.Info).toUpperCase().includes("COMMIT"),
		);
	return {
		async afterDelete(executor) {
			const [row] = (await executor.unsafe("SELECT CONNECTION_ID() AS id")) as Array<{ id: number }>;
			await locker.unsafe("FLUSH TABLES WITH READ LOCK");
			locked = true;
			return Number(row?.id);
		},
		holding: committing,
		async ended(id) {
			return !(await committing(id));
		},
		unlock,
		async [Symbol.asyncDispose]() {
			try {
				await unlock();
			} finally {
				await locker.end();
			}
		},
	};
}

const POSTGRES = process.env.OMP_TEST_SQL_POSTGRES_URL;
const MYSQL = process.env.OMP_TEST_SQL_MYSQL_URL;
const ENGINES: ReadonlyArray<{
	adapter: SqlSessionStorageAdapter;
	url: string | undefined;
	skip: boolean;
	hold: (db: LeaseDb) => Promise<CommitHold>;
}> = [
	// The PostgreSQL hold reads one backend's wait and keeps a session-level advisory lock: a direct connection only.
	{ adapter: "postgres", url: POSTGRES, skip: !POSTGRES || POSTGRES_TRANSACTION_POOLER, hold: postgresHold },
	{ adapter: "mysql", url: MYSQL, skip: !MYSQL, hold: mysqlHold },
];

/**
 * `promise`, or a failure naming `what` once `ms` pass first (a wall-clock bound, as these cases' other waits on a
 * real server): a step a case waits for then fails by name, not at the case's timeout.
 */
async function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
	const late = Promise.withResolvers<never>();
	const timer = setTimeout(() => late.reject(new Error(`Waited ${ms} ms for ${what}`)), ms);
	try {
		return await Promise.race([promise, late.promise]);
	} finally {
		clearTimeout(timer);
	}
}

type WarnCalls = ReadonlyArray<[message: string, context?: Record<string, unknown>]>;

/** The warnings among `calls` that say `message` of the session {@link ID}. */
function saidOf(calls: WarnCalls, message: string) {
	return calls.filter(([text, context]) => text === message && context?.sessionId === ID);
}

/** The lines among `calls` that say a lease release of the session `id` is unconfirmed, in order. */
function unconfirmedOf(calls: WarnCalls, id = ID): string[] {
	return calls.filter(([text, context]) => unconfirmedLine(text) && context?.sessionId === id).map(([text]) => text);
}

/** A module the exit child imports, by its absolute path: the child's script lives in a temporary directory. */
const STORAGE_MODULE = Bun.resolveSync("@oh-my-pi/pi-coding-agent/session/sql-session-storage", import.meta.dir);
const UTILS_MODULE = Bun.resolveSync("@oh-my-pi/pi-utils", import.meta.dir);

/**
 * A process that ends as an exclusive stop ends it (`SessionManager`'s stop): `releaseHeldClaims`, then a bare
 * `process.exit(1)`, past which only the exit hook's synchronous report runs. It claims {@link ID} at `file` on the
 * fixture's tables, writes the session, logs to `logDir` alone, prints `claimed`, and waits for its stdin to close
 * (the store refuses to open on a table with a trigger, so the hold is made then); it prints `returned` once the call
 * returned.
 */
const EXIT_CHILD = `
import { SQL } from "bun";
import { SqlSessionStorage } from ${JSON.stringify(STORAGE_MODULE)};
import { logger } from ${JSON.stringify(UTILS_MODULE)};

const [dsn, table, leaseTable, logDir, file, content] = JSON.parse(process.argv[2] ?? "[]");
logger.setTransports({ file: logDir, console: false });
const client = new SQL(dsn, { max: 2 });
const storage = await SqlSessionStorage.create({ client, table, leaseTable, claims: true });
const release = await storage.acquireSessionClaim?.(${JSON.stringify(ID)}, file);
if (typeof release !== "function") throw new Error("UNKNOWN: the child did not claim the session");
await storage.writeText(file, content);
await storage.drain();
logger.warn("LEASE-EXIT-CHILD log witness");
console.log("LEASE-EXIT-CHILD claimed");
await Bun.stdin.text();
await storage.releaseHeldClaims?.().catch(() => undefined);
console.log("LEASE-EXIT-CHILD returned");
process.exit(1);
`;

/**
 * A store on `db` whose claim of {@link GATE_ID} committed its lease row while the server's reply to that COMMIT is
 * held (by {@link gateCommit}, until `gate.deliver`): the reply bound gives the attempt up, and `write`, the first
 * write under the claim, ends with that. Lease timings under which nothing expires during a case.
 */
async function stalledClaim(db: LeaseDb) {
	const gate = gateCommit(db.leaseTable);
	const storage = await db.open({ wrap: gate.wrap, lease: STILL });
	const release = storage.claimSession?.(GATE_ID, GATE_FILE);
	if (!release) throw new Error("UNKNOWN: an optimistic lease was not registered");
	const write = storage.writeText(GATE_FILE, GATE_HEADER).then(
		() => "written",
		(err: Error) => err.message,
	);
	await mustObserve(gate.committed.promise, "server COMMIT");
	return { storage, gate, release, write };
}

/**
 * A client of the store that, once `arm()`ed, holds the next statement that deletes a lease row before it reaches
 * the server, until `letGo()`: the store's release bound then passes with that delete unanswered, whatever the table
 * holds.
 */
function stalledDelete(db: LeaseDb) {
	let armed = false;
	const reached = Promise.withResolvers<void>();
	const go = Promise.withResolvers<void>();
	const watch = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			const leaseDelete =
				/^DELETE FROM\b/.test(query) && query.includes(db.leaseTable) && query.includes("session_id =");
			if (armed && leaseDelete) {
				armed = false;
				reached.resolve();
				await go.promise;
			}
			return executor.unsafe(query, values);
		},
	});
	const wrap = (client: SqlSessionStorageClient): SqlSessionStorageClient => ({
		options: client.options,
		unsafe: (query, values) => client.unsafe(query, values),
		transaction: callback => client.transaction(transaction => callback(watch(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, watch),
	});
	return {
		wrap,
		arm() {
			armed = true;
		},
		reached: reached.promise,
		letGo: go.resolve,
	};
}

/** A store's client from {@link instrumented}, and what it lets a case hold. */
interface InstrumentedClient {
	wrap(client: SqlSessionStorageClient): SqlSessionStorageClient;
	/** `armed`: hold the COMMIT of the next lease DELETE (by `hold`); `gated`: hold the next statement until `open()`. */
	state: { armed: boolean; gated: boolean; hold: CommitHold | undefined };
	/** The connection id of the release whose COMMIT is held. */
	deleted: Promise<number>;
	/** Settles once a statement waits at the gate. */
	gateReached: Promise<void>;
	open(): void;
}

/**
 * A client of the store that, while `state.armed`, has the server hold the COMMIT of the next transaction that runs
 * the lease DELETE (by `state.hold`, set once the store made its tables), and while `state.gated` holds the next
 * statement of any transaction until `open()`.
 */
function instrumented(db: LeaseDb): InstrumentedClient {
	const deleted = Promise.withResolvers<number>();
	const gateReached = Promise.withResolvers<void>();
	const gateOpen = Promise.withResolvers<void>();
	const state = { armed: false, gated: false, hold: undefined as CommitHold | undefined };
	const watch = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			if (state.gated) {
				state.gated = false;
				gateReached.resolve();
				await gateOpen.promise;
			}
			const answer = await executor.unsafe(query, values);
			const leaseDelete =
				/^DELETE FROM\b/.test(query) && query.includes(db.leaseTable) && query.includes("session_id =");
			if (state.armed && state.hold && leaseDelete) {
				state.armed = false;
				try {
					deleted.resolve(await state.hold.afterDelete(executor));
				} catch (error) {
					deleted.reject(error);
					throw error;
				}
			}
			return answer;
		},
	});
	const wrap = (client: SqlSessionStorageClient): SqlSessionStorageClient => ({
		options: client.options,
		unsafe: (query, values) => client.unsafe(query, values),
		transaction: callback => client.transaction(transaction => callback(watch(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, watch),
	});
	return {
		wrap,
		state,
		deleted: deleted.promise,
		gateReached: gateReached.promise,
		open: gateOpen.resolve,
	};
}

/** A store on `db` through `client` that holds a claim of {@link ID}, its session stored and its lease row written. */
async function claimed(db: LeaseDb, client: InstrumentedClient) {
	const storage = await db.open({ wrap: client.wrap, lease: STILL });
	const file = db.dir.join(`2026-12-28T00-00-00-000Z_${ID}.jsonl`);
	const release = await storage.acquireSessionClaim?.(ID, file);
	if (typeof release !== "function") throw new Error("Expected the store to claim the session");
	await storage.writeText(file, transcript(ID, "owner"));
	await storage.drain();
	// A control: the release below has a row to delete.
	expect(await db.leases(ID)).toHaveLength(1);
	return { storage, file };
}

for (const { adapter, url, skip, hold } of ENGINES) {
	const engineTest = test.skipIf(skip);

	for (const letGo of ["after", "before", "twice"] as const) {
		engineTest(
			letGo === "after"
				? `releaseHeldClaims says a release whose COMMIT ${adapter} holds past its bound is unconfirmed before it returns, once`
				: letGo === "twice"
					? `two releaseHeldClaims calls that each stop waiting for one release whose COMMIT ${adapter} holds say it once`
					: `releaseHeldClaims says nothing of a release whose COMMIT ${adapter} lets go within its bound, which deletes the row`,
			async () => {
				await using db = await openLeaseDb(adapter, url!);
				const client = instrumented(db);
				const { storage } = await claimed(db, client);
				await using held = await hold(db);
				client.state.hold = held;
				using warn = spyOn(logger, "warn").mockImplementation(() => {});
				client.state.armed = true;
				const started = performance.now();
				const first = storage.releaseHeldClaims!();
				// A second call finds the claim releasing already and waits for the same release, under its own bound.
				const second = letGo === "twice" ? storage.releaseHeldClaims!() : undefined;
				const releasing = Promise.all([first, second]);
				void releasing.catch(() => undefined);
				const id = await within(client.deleted, RETURNS_WITHIN_MS, "the release's lease DELETE");
				// Well inside the 2.25 s bound, so a COMMIT let go here finishes before it.
				await until(() => held.holding(id), 1500, { what: "the server to hold the release's COMMIT" });
				if (letGo === "before") await held.unlock();
				await within(releasing, RETURNS_WITHIN_MS, "releaseHeldClaims to return");
				const elapsedMs = performance.now() - started;
				// Read in the same turn the call returned in: what an exclusive stop's `process.exit` would leave said.
				const atReturn = unconfirmedOf(warn.mock.calls);
				if (letGo === "before") {
					expect({ atReturn, leases: await db.leases(ID) }).toEqual({ atReturn: [], leases: [] });
				} else {
					// A control in the same read: the outcome is still unknown when the call returns, as the row the
					// release would delete is still there.
					const leases = (await db.leases(ID)).length;
					expect({ atReturn, withinBound: elapsedMs < RETURNS_WITHIN_MS, leases }).toEqual({
						atReturn: [OUTLASTED],
						withinBound: true,
						leases: 1,
					});
					await held.unlock();
				}
				await until(() => held.ended(id), 10_000, { what: "the held release's transaction to end" });
				await storage.drain();
				// One event, one line: the release's own bound, and the late answer of its COMMIT, say it no more.
				expect({
					unconfirmed: unconfirmedOf(warn.mock.calls),
					failed: saidOf(warn.mock.calls, RELEASE_FAILED).length,
				}).toEqual({
					unconfirmed: letGo === "before" ? [] : [OUTLASTED],
					failed: 0,
				});
			},
			SLOW,
		);
	}

	engineTest(
		`releaseHeldClaims says once that a ${adapter} release still waiting for its claim's last write outlasted the exit, and the write's lease is freed`,
		async () => {
			await using db = await openLeaseDb(adapter, url!);
			const client = instrumented(db);
			const { storage, file } = await claimed(db, client);
			using warn = spyOn(logger, "warn").mockImplementation(() => {});
			// The last write stops before its first statement reaches the server, past the call's bound.
			client.state.gated = true;
			const writing = storage.writeText(file, transcript(ID, "the last write"));
			void writing.catch(() => undefined);
			await within(client.gateReached, RETURNS_WITHIN_MS, "the last write at the gate");
			try {
				await within(storage.releaseHeldClaims!(), RETURNS_WITHIN_MS, "releaseHeldClaims to return");
				// A control: the release waited for the write through the whole bound, which has not landed.
				expect((await db.row(file))?.content).toBe(transcript(ID, "owner"));
				// At an exit the release never runs, so the call says it before it returns.
				expect(unconfirmedOf(warn.mock.calls)).toEqual([OUTLASTED]);
			} finally {
				client.open();
			}
			await within(writing, RETURNS_WITHIN_MS, "the last write to land");
			await storage.drain();
			expect({
				stored: (await db.row(file))?.content,
				leases: await db.leases(ID),
				unconfirmed: unconfirmedOf(warn.mock.calls),
				failed: saidOf(warn.mock.calls, RELEASE_FAILED).length,
			}).toEqual({ stored: transcript(ID, "the last write"), leases: [], unconfirmed: [OUTLASTED], failed: 0 });
		},
		SLOW,
	);

	if (adapter !== "postgres") continue;

	engineTest(
		"a process that ends by process.exit right after releaseHeldClaims said a postgres release is unconfirmed says it once",
		async () => {
			await using db = await openLeaseDb(adapter, url!);
			const directory = await mkdtemp(path.join(os.tmpdir(), "omp-lease-exit-once-"));
			try {
				const script = path.join(directory, "exit-child.ts");
				await Bun.write(script, EXIT_CHILD);
				const logDir = directory;
				const file = db.dir.join(`2026-12-28T00-00-00-000Z_${ID}.jsonl`);
				const child = Bun.spawn(
					[
						process.execPath,
						script,
						JSON.stringify([db.dsn, db.table, db.leaseTable, logDir, file, transcript(ID, "owner")]),
					],
					{
						env: { ...process.env },
						stdin: "pipe",
						stdout: "pipe",
						stderr: "pipe",
						signal: AbortSignal.timeout(30_000),
					},
				);
				const stderr = child.stderr.text();
				const reader = child.stdout.getReader();
				const decoder = new TextDecoder();
				let stdout = "";
				/** Read the child's stdout until it says `until`, or to its end. */
				const read = async (until?: string): Promise<void> => {
					while (until === undefined || !stdout.includes(until)) {
						const { value, done } = await reader.read();
						if (done) return;
						stdout += decoder.decode(value, { stream: true });
					}
				};
				await within(read("LEASE-EXIT-CHILD claimed"), 15_000, "the exit child's claim");
				if (!stdout.includes("LEASE-EXIT-CHILD claimed")) {
					throw new Error(`UNKNOWN: the exit child did not claim: ${stdout}\n${await stderr}`);
				}
				// The child's store made its tables and holds its row: from now on the server holds its release's COMMIT.
				await using held = await hold(db);
				child.stdin.end();
				const [code] = await Promise.all([child.exited, read()]);
				// A control: the child claimed, the call returned with the server still holding the release's COMMIT
				// (its row is still there), and the process then ended by its own exit.
				if (code !== 1 || !stdout.includes("LEASE-EXIT-CHILD returned")) {
					throw new Error(`UNKNOWN: the exit child ended otherwise: ${code}\n${stdout}\n${await stderr}`);
				}
				expect((await db.leases(ID)).length).toBe(1);
				await held.unlock();
				const logFiles = (await readdir(logDir)).filter(name => name.endsWith(".log"));
				const logs = (await Promise.all(logFiles.map(name => Bun.file(path.join(logDir, name)).text()))).join("\n");
				expect(logs, "UNKNOWN: the child's log holds no witness").toContain("LEASE-EXIT-CHILD log witness");
				const lines = logs
					.split("\n")
					.filter(
						line =>
							line.includes(ID) &&
							([...UNCONFIRMED].some(message => line.includes(message)) || UNCONFIRMED_EARLIER.test(line)),
					);
				// One event, one line: the call's, and not the exit hook's of the same release after it.
				expect({ count: lines.length, said: lines.some(line => line.includes(OUTLASTED)) }).toEqual({
					count: 1,
					said: true,
				});
			} finally {
				await rm(directory, { recursive: true, force: true });
			}
		},
		SLOW,
	);

	engineTest(
		"a postgres claim attempt the reply bound gave up on, said by releaseHeldClaims, is not said again at the lease's expiry",
		async () => {
			await using db = await openLeaseDb(adapter, url!);
			const gate = gateCommit(db.leaseTable);
			const expiryMs = 4000;
			const storage = await db.open({ wrap: gate.wrap, lease: { expiryMs, heartbeatMs: 1000 } });
			const release = storage.claimSession?.(GATE_ID, GATE_FILE);
			if (!release) throw new Error("UNKNOWN: an optimistic lease was not registered");
			const write = storage.writeText(GATE_FILE, GATE_HEADER).then(
				() => "written",
				(err: Error) => err.message,
			);
			using warn = spyOn(logger, "warn").mockImplementation(() => {});
			try {
				await mustObserve(gate.committed.promise, "server COMMIT");
				expect(await write).toContain("did not answer within its bound");
				const startedAt = performance.now();
				release();
				await within(storage.releaseHeldClaims!(), RETURNS_WITHIN_MS, "releaseHeldClaims to return");
				const atReturn = unconfirmedOf(warn.mock.calls, GATE_ID);
				// Past the expiry the wait for the attempt stops at, with room for a loaded runner.
				const left = startedAt + expiryMs + 2000 - performance.now();
				if (left > 0) await Bun.sleep(left);
				// A control in the same read: the attempt has not ended, so the row it committed is still there.
				expect({
					atReturn,
					afterExpiry: unconfirmedOf(warn.mock.calls, GATE_ID),
					rowsLeft: (await db.leases(GATE_ID)).length,
				}).toEqual({ atReturn: [ATTEMPT_OUTLASTED], afterExpiry: [ATTEMPT_OUTLASTED], rowsLeft: 1 });
			} finally {
				gate.deliver.resolve();
				release();
				await write;
				await storage.drain().catch(() => undefined);
			}
		},
		SLOW,
	);

	engineTest(
		"a postgres claim attempt the reply bound gave up on is said once however many releases wait on it",
		async () => {
			await using db = await openLeaseDb(adapter, url!);
			const { storage, gate, release, write } = await stalledClaim(db);
			using warn = spyOn(logger, "warn").mockImplementation(() => {});
			let again: (() => void) | undefined;
			try {
				expect(await write).toContain("did not answer within its bound");
				release();
				await within(storage.releaseHeldClaims!(), RETURNS_WITHIN_MS, "the first releaseHeldClaims to return");
				const first = unconfirmedOf(warn.mock.calls, GATE_ID);
				// A second release that waits on the same attempt, still in flight: a claim made anew, released.
				again = storage.claimSession?.(GATE_ID, GATE_FILE) ?? undefined;
				if (!again) throw new Error("UNKNOWN: the claim did not register again");
				again();
				await within(storage.releaseHeldClaims!(), RETURNS_WITHIN_MS, "the second releaseHeldClaims to return");
				expect({ first, second: unconfirmedOf(warn.mock.calls, GATE_ID) }).toEqual({
					first: [ATTEMPT_OUTLASTED],
					second: [ATTEMPT_OUTLASTED],
				});
			} finally {
				gate.deliver.resolve();
				release();
				again?.();
				await write;
				await storage.drain().catch(() => undefined);
			}
		},
		SLOW,
	);

	engineTest(
		"a postgres claim made again before its release ran, which a stalled attempt's row is left to, says its release once",
		async () => {
			await using db = await openLeaseDb(adapter, url!);
			const { storage, gate, release, write } = await stalledClaim(db);
			using warn = spyOn(logger, "warn").mockImplementation(() => {});
			let renewed: (() => void) | undefined;
			try {
				expect(await write).toContain("did not answer within its bound");
				release();
				// Claimed again in the same turn, before the release ran: the same claim, kept through the reply.
				renewed = storage.claimSession?.(GATE_ID, GATE_FILE) ?? undefined;
				if (!renewed) throw new Error("UNKNOWN: the claim could not register again in the same turn");
				// The attempt ends; its late step, which the drain waits for, leaves its row to the renewed claim.
				gate.deliver.resolve();
				await storage.drain().catch(() => undefined);
				// A control: the attempt's row is still there, left to the renewed claim.
				expect((await db.leases(GATE_ID)).length).toBe(1);
				await using held = await hold(db);
				renewed();
				const returned = await within(
					storage.releaseHeldClaims!().then(
						() => "returned",
						(error: Error) => error.message,
					),
					RETURNS_WITHIN_MS,
					"releaseHeldClaims to settle",
				);
				const atReturn = unconfirmedOf(warn.mock.calls, GATE_ID);
				await held.unlock();
				await storage.drain().catch(() => undefined);
				expect({ returned, atReturn, after: unconfirmedOf(warn.mock.calls, GATE_ID) }).toEqual({
					returned: "returned",
					atReturn: [expect.any(String)],
					after: [expect.any(String)],
				});
			} finally {
				gate.deliver.resolve();
				release();
				renewed?.();
				await write;
				await storage.drain().catch(() => undefined);
			}
		},
		SLOW,
	);

	for (const acquires of [true, false]) {
		engineTest(
			acquires
				? "a postgres claim that takes the session after a stalled attempt's row was left to it says its own release too"
				: "a postgres claim a stalled attempt's row was left to, which never takes the session, says that row once",
			async () => {
				await using db = await openLeaseDb(adapter, url!);
				const { storage, gate, release, write } = await stalledClaim(db);
				using warn = spyOn(logger, "warn").mockImplementation(() => {});
				let successor: (() => void) | undefined;
				try {
					expect(await write).toContain("did not answer within its bound");
					release();
					await within(storage.releaseHeldClaims!(), RETURNS_WITHIN_MS, "the first releaseHeldClaims to return");
					const first = unconfirmedOf(warn.mock.calls, GATE_ID);
					// A distinct claim, made once the first one's release ran, while the attempt still runs.
					successor = storage.claimSession?.(GATE_ID, GATE_FILE) ?? undefined;
					if (!successor) throw new Error("UNKNOWN: the claim did not register again");
					// Where the successor takes the session, the attempt left no row: the successor writes its own.
					if (acquires) await db.sql(`DELETE FROM ${db.leaseTable} WHERE session_id = @1`, [GATE_ID]);
					// The attempt ends; its late step, which the drain waits for, leaves the row to the successor.
					gate.deliver.resolve();
					await storage.drain().catch(() => undefined);
					// The successor's claim runs again with its write and takes the session.
					if (acquires) await storage.writeText(GATE_FILE, GATE_HEADER);
					// A control: one row, the attempt's or the successor's own.
					expect((await db.leases(GATE_ID)).length).toBe(1);
					await using held = await hold(db);
					successor();
					await within(storage.releaseHeldClaims!(), RETURNS_WITHIN_MS, "the second releaseHeldClaims to return");
					const atReturn = unconfirmedOf(warn.mock.calls, GATE_ID);
					await held.unlock();
					await storage.drain().catch(() => undefined);
					// The attempt's row once; the successor's own row, where it took one, once more.
					const expected = acquires ? [ATTEMPT_OUTLASTED, expect.any(String)] : [ATTEMPT_OUTLASTED];
					expect({ first, atReturn, after: unconfirmedOf(warn.mock.calls, GATE_ID) }).toEqual({
						first: [ATTEMPT_OUTLASTED],
						atReturn: expected,
						after: expected,
					});
				} finally {
					gate.deliver.resolve();
					release();
					successor?.();
					await write;
					await storage.drain().catch(() => undefined);
				}
			},
			SLOW,
		);
	}

	engineTest(
		"a postgres release said while its claim's reply was pending is not said again once the bound gives that attempt up",
		async () => {
			await using db = await openLeaseDb(adapter, url!);
			const gate = gateCommit(db.leaseTable);
			const expiryMs = 4000;
			const storage = await db.open({ wrap: gate.wrap, lease: { expiryMs, heartbeatMs: 1000 } });
			const release = storage.claimSession?.(GATE_ID, GATE_FILE);
			if (!release) throw new Error("UNKNOWN: an optimistic lease was not registered");
			let writeEnded = false;
			const write = storage.writeText(GATE_FILE, GATE_HEADER).then(
				() => "written",
				(err: Error) => err.message,
			);
			void write.finally(() => {
				writeEnded = true;
			});
			using warn = spyOn(logger, "warn").mockImplementation(() => {});
			try {
				await mustObserve(gate.committed.promise, "server COMMIT");
				// The claim's reply is still pending: the release waits for the claim's write, which waits for it.
				release();
				await within(storage.releaseHeldClaims!(), RETURNS_WITHIN_MS, "releaseHeldClaims to return");
				const atReturn = unconfirmedOf(warn.mock.calls, GATE_ID);
				// A control: the call returned before the reply bound gave the attempt up.
				const pendingAtReturn = !writeEnded;
				const failed = await write;
				// Past the expiry the wait for that attempt stops at, with room for a loaded runner.
				await Bun.sleep(expiryMs + 2000);
				expect({
					atReturn,
					pendingAtReturn,
					gaveUp: failed.includes("did not answer within its bound"),
					afterExpiry: unconfirmedOf(warn.mock.calls, GATE_ID),
					rowsLeft: (await db.leases(GATE_ID)).length,
				}).toEqual({
					atReturn: [ATTEMPT_OUTLASTED],
					pendingAtReturn: true,
					gaveUp: true,
					afterExpiry: [ATTEMPT_OUTLASTED],
					rowsLeft: 1,
				});
			} finally {
				gate.deliver.resolve();
				release();
				await write;
				await storage.drain().catch(() => undefined);
			}
		},
		SLOW,
	);

	engineTest(
		"a postgres claim that took the session after a stalled attempt's row was left to it, then lost it, says its own release",
		async () => {
			await using db = await openLeaseDb(adapter, url!);
			const gate = gateCommit(db.leaseTable);
			const stall = stalledDelete(db);
			// A heartbeat that finds a lost row within a second, and no expiry during the case.
			const storage = await db.open({
				wrap: client => gate.wrap(stall.wrap(client)),
				lease: { expiryMs: 60_000, heartbeatMs: 300 },
			});
			const release = storage.claimSession?.(GATE_ID, GATE_FILE);
			if (!release) throw new Error("UNKNOWN: an optimistic lease was not registered");
			const write = storage.writeText(GATE_FILE, GATE_HEADER).then(
				() => "written",
				(err: Error) => err.message,
			);
			using warn = spyOn(logger, "warn").mockImplementation(() => {});
			const lost = Promise.withResolvers<void>();
			let successor: (() => void) | undefined;
			try {
				await mustObserve(gate.committed.promise, "server COMMIT");
				expect(await write).toContain("did not answer within its bound");
				release();
				await within(storage.releaseHeldClaims!(), RETURNS_WITHIN_MS, "the first releaseHeldClaims to return");
				const first = unconfirmedOf(warn.mock.calls, GATE_ID);
				successor = storage.claimSession?.(GATE_ID, GATE_FILE, { onLost: () => lost.resolve() }) ?? undefined;
				if (!successor) throw new Error("UNKNOWN: the claim did not register again");
				// The attempt left no row; it ends, and its late step (the drain waits for it) leaves it to the successor.
				await db.sql(`DELETE FROM ${db.leaseTable} WHERE session_id = @1`, [GATE_ID]);
				gate.deliver.resolve();
				await storage.drain().catch(() => undefined);
				// The successor takes the session with its write: a row of its own.
				await storage.writeText(GATE_FILE, GATE_HEADER);
				expect((await db.leases(GATE_ID)).length).toBe(1);
				// Its row goes: the next heartbeat finds the lease gone and marks the claim lost.
				await db.sql(`DELETE FROM ${db.leaseTable} WHERE session_id = @1`, [GATE_ID]);
				await within(lost.promise, RETURNS_WITHIN_MS, "the heartbeat to find the claim lost");
				expect(storage.sessionClaimLost?.(GATE_ID)).toBe(true);
				// Its release still sends the DELETE it owes, which stalls past the bound.
				stall.arm();
				successor();
				await within(stall.reached, RETURNS_WITHIN_MS, "the successor's lease DELETE");
				await within(storage.releaseHeldClaims!(), RETURNS_WITHIN_MS, "the second releaseHeldClaims to return");
				const atReturn = unconfirmedOf(warn.mock.calls, GATE_ID);
				stall.letGo();
				await storage.drain().catch(() => undefined);
				// The attempt's row once, and the successor's own row once.
				const expected = [ATTEMPT_OUTLASTED, expect.any(String)];
				expect({ first, atReturn, after: unconfirmedOf(warn.mock.calls, GATE_ID) }).toEqual({
					first: [ATTEMPT_OUTLASTED],
					atReturn: expected,
					after: expected,
				});
			} finally {
				stall.letGo();
				gate.deliver.resolve();
				release();
				successor?.();
				await write;
				await storage.drain().catch(() => undefined);
			}
		},
		SLOW,
	);

	engineTest(
		"a postgres claim that took the session while a stalled attempt still ran, which that attempt's row is then left to, says its own release",
		async () => {
			await using db = await openLeaseDb(adapter, url!);
			const gate = gateCommit(db.leaseTable);
			const stall = stalledDelete(db);
			const storage = await db.open({ wrap: client => gate.wrap(stall.wrap(client)), lease: STILL });
			// A claim with no write: its release removes it at once and waits for its attempt, whose reply is held.
			const release = storage.claimSession?.(GATE_ID, GATE_FILE);
			if (!release) throw new Error("UNKNOWN: an optimistic lease was not registered");
			using warn = spyOn(logger, "warn").mockImplementation(() => {});
			let successor: (() => void) | undefined;
			try {
				await mustObserve(gate.committed.promise, "server COMMIT");
				release();
				await within(storage.releaseHeldClaims!(), RETURNS_WITHIN_MS, "the first releaseHeldClaims to return");
				const first = unconfirmedOf(warn.mock.calls, GATE_ID);
				// A distinct claim, made before the bound gives the attempt up: it waits for the first claim's release,
				// then takes the session (the row names this store) while the attempt's reply is still held.
				successor = storage.claimSession?.(GATE_ID, GATE_FILE) ?? undefined;
				if (!successor) throw new Error("UNKNOWN: the claim did not register again");
				const written = await within(
					storage.writeText(GATE_FILE, GATE_HEADER).then(
						() => "written",
						(err: Error) => err.message,
					),
					15_000,
					"the successor's write",
				);
				// The attempt ends; its late step (the drain waits for it) leaves its row to the successor, held now.
				gate.deliver.resolve();
				await storage.drain().catch(() => undefined);
				// A control: the successor took the session, and one row is there.
				const rows = (await db.leases(GATE_ID)).length;
				// Its release sends its DELETE, which stalls past the bound.
				stall.arm();
				successor();
				await within(stall.reached, RETURNS_WITHIN_MS, "the successor's lease DELETE");
				await within(storage.releaseHeldClaims!(), RETURNS_WITHIN_MS, "the second releaseHeldClaims to return");
				const atReturn = unconfirmedOf(warn.mock.calls, GATE_ID);
				stall.letGo();
				await storage.drain().catch(() => undefined);
				// The attempt's row once, and the successor's own row once.
				const expected = [ATTEMPT_OUTLASTED, expect.any(String)];
				expect({ written, rows, first, atReturn, after: unconfirmedOf(warn.mock.calls, GATE_ID) }).toEqual({
					written: "written",
					rows: 1,
					first: [ATTEMPT_OUTLASTED],
					atReturn: expected,
					after: expected,
				});
			} finally {
				stall.letGo();
				gate.deliver.resolve();
				release();
				successor?.();
				await storage.drain().catch(() => undefined);
			}
		},
		SLOW,
	);

	engineTest(
		"a postgres claim that took the session while a stalled attempt still ran, then lost it before that attempt's row was left to it, says its own release",
		async () => {
			await using db = await openLeaseDb(adapter, url!);
			const gate = gateCommit(db.leaseTable);
			const stall = stalledDelete(db);
			// A heartbeat that finds a lost row within a second, and no expiry during the case.
			const storage = await db.open({
				wrap: client => gate.wrap(stall.wrap(client)),
				lease: { expiryMs: 60_000, heartbeatMs: 300 },
			});
			// A claim with no write: its release removes it at once and waits for its attempt, whose reply is held.
			const release = storage.claimSession?.(GATE_ID, GATE_FILE);
			if (!release) throw new Error("UNKNOWN: an optimistic lease was not registered");
			using warn = spyOn(logger, "warn").mockImplementation(() => {});
			const lost = Promise.withResolvers<void>();
			let successor: (() => void) | undefined;
			try {
				await mustObserve(gate.committed.promise, "server COMMIT");
				release();
				await within(storage.releaseHeldClaims!(), RETURNS_WITHIN_MS, "the first releaseHeldClaims to return");
				const first = unconfirmedOf(warn.mock.calls, GATE_ID);
				// A distinct claim, made before the bound gives the attempt up: it waits for the first claim's release,
				// then takes the session (the row names this store) while the attempt's reply is still held.
				successor = storage.claimSession?.(GATE_ID, GATE_FILE, { onLost: () => lost.resolve() }) ?? undefined;
				if (!successor) throw new Error("UNKNOWN: the claim did not register again");
				const written = await within(
					storage.writeText(GATE_FILE, GATE_HEADER).then(
						() => "written",
						(err: Error) => err.message,
					),
					15_000,
					"the successor's write",
				);
				// Its row goes: the next heartbeat finds the lease gone and marks the claim lost.
				await db.sql(`DELETE FROM ${db.leaseTable} WHERE session_id = @1`, [GATE_ID]);
				await within(lost.promise, RETURNS_WITHIN_MS, "the heartbeat to find the claim lost");
				const lostBefore = storage.sessionClaimLost?.(GATE_ID);
				// The attempt ends; its late step (the drain waits for it) leaves its row to the successor, lost now.
				gate.deliver.resolve();
				await storage.drain().catch(() => undefined);
				// Its release sends the DELETE it owes, which stalls past the bound.
				stall.arm();
				successor();
				await within(stall.reached, RETURNS_WITHIN_MS, "the successor's lease DELETE");
				await within(storage.releaseHeldClaims!(), RETURNS_WITHIN_MS, "the second releaseHeldClaims to return");
				const atReturn = unconfirmedOf(warn.mock.calls, GATE_ID);
				stall.letGo();
				await storage.drain().catch(() => undefined);
				// The attempt's row once, and the successor's own row once.
				const expected = [ATTEMPT_OUTLASTED, expect.any(String)];
				expect({ written, lostBefore, first, atReturn, after: unconfirmedOf(warn.mock.calls, GATE_ID) }).toEqual({
					written: "written",
					lostBefore: true,
					first: [ATTEMPT_OUTLASTED],
					atReturn: expected,
					after: expected,
				});
			} finally {
				stall.letGo();
				gate.deliver.resolve();
				release();
				successor?.();
				await storage.drain().catch(() => undefined);
			}
		},
		SLOW,
	);
}
