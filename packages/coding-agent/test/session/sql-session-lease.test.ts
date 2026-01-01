/**
 * `SqlSessionStorage` session claims at the storage level: who may claim a
 * session, the database fence on every content write, the heartbeat that
 * keeps a claim and the self-fence that pauses writes when it cannot be
 * confirmed. PostgreSQL and MySQL claim with a lease row in the lease table;
 * a SQLite file database with an OS lock the kernel drops when its process
 * dies. Each runs against SQLite always and against PostgreSQL and MySQL when
 * `OMP_TEST_SQL_POSTGRES_URL` / `OMP_TEST_SQL_MYSQL_URL` name a database.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	defaultSessionStorage,
	isSessionStoreOutage,
	SessionLeaseLostError,
	setDefaultSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { PG_CONDITIONAL_PARAMETERS, pgOpening } from "@oh-my-pi/pi-coding-agent/session/sql-session-postgres-settings";
import {
	postgresWriteIdleCapMs,
	SESSION_LEASE_EXPIRY_MS,
	SESSION_LEASE_HEARTBEAT_MS,
	SESSION_OPEN_CLAIM_WAIT_MS,
	SqlSessionStorage,
	type SqlSessionStorageClient,
	type SqlSessionStorageResult,
	type SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";
import { heldDriverText } from "../helpers/driver-text";
import { dropSessionStoreTables } from "../helpers/sql-session-storage";
import {
	type GatedClient,
	gatedClient,
	LEASE_BACKENDS,
	type LeaseDb,
	LeaseProcess,
	type LeaseProcessConfig,
	MYSQL57_URL,
	MYSQL_ROT_URL,
	openLeaseDb,
	POSTGRES_TRANSACTION_POOLER,
	ROW_LEASE_BACKENDS,
	rejection,
	reserveWrapped,
	RowTables,
	STILL,
	TcpProxy,
	transcript,
	until,
} from "./sql-session-lease-fixture";

// These tests wait in real time on purpose: a lease expires and a heartbeat
// runs on the database clock and the store's own interval timer, across
// processes, which no fake timer reaches. The timings below keep each wait short.

const ID = "01a1f000-0000-7000-8000-000000000001";
const OTHER_ID = "01a1f000-0000-7000-8000-000000000002";
/** Short timings so a test sees a heartbeat and an expiry in seconds. */
const SHORT = { expiryMs: 3000, heartbeatMs: 500 };
/** How far past its wait a claim behind a stalled lock may answer: the lock bound and a little room. */
const LOCK_SLACK_MS = 3500;
/**
 * How long a row's tables may take to make, before the row, and to drop, after it (see {@link RowTables}): CREATE and
 * DROP TABLE wait for the server to flush its data dictionary to disk, which on a node busy with I/O took seconds a
 * table, so a row whose own bound is for its lock waits makes and drops its tables outside that bound.
 */
const TABLES_BOUND_MS = 120_000;

/**
 * Session {@link ID} claimed by a store whose next write stalls inside its
 * transaction, right after its fence locked the lease row, until
 * `holdMs` passed or `finish()` runs; with `stale`, the lease was aged past
 * its expiry first, so the holder looks dead to the database clock.
 */
async function stallHolderInsideAWrite(
	db: LeaseDb,
	options: { stale: boolean; holdMs: number },
): Promise<{ inside(): boolean; finish(): Promise<void> }> {
	let gate: GatedClient | undefined;
	const fence = new RegExp(`FROM (?:"[^"]+"\\.)?${db.leaseTable} WHERE session_id = .* AND holder = `);
	const holder = await db.open({
		lease: STILL,
		wrap: client => {
			gate = gatedClient(client, fence);
			return gate.client;
		},
	});
	if (!gate) throw new Error("the holder's client was not gated");
	const file = sessionFile(db);
	const release = await holder.acquireSessionClaim?.(ID, file);
	await holder.writeText(file, transcript(ID, "before"));
	await holder.drain();
	if (options.stale) await db.ageLease(ID, STILL.expiryMs + 60_000);
	gate.close();
	const started = performance.now();
	const written = holder.writeText(file, transcript(ID, "in flight")).catch((err: unknown) => err);
	await gate.paused();
	const timer = setTimeout(() => gate?.open(), options.holdMs);
	return {
		inside: () => performance.now() - started < options.holdMs,
		async finish() {
			clearTimeout(timer);
			gate?.open();
			await written;
			release?.();
			await holder.drain().catch(() => undefined);
		},
	};
}

function sessionFile(db: LeaseDb, id = ID): string {
	return path.join(db.dir.path(), "sessions", "-project-", `2026-11-17T00-00-00-000Z_${id}.jsonl`);
}

/** A store client whose holder lookup waits at a gate (see {@link pausedLookup}). */
interface PausedLookup {
	readonly client: SqlSessionStorageClient;
	/** Resolves once the lookup waits at the gate. */
	readonly reached: Promise<void>;
	/** Let the lookup go. */
	go(): void;
}

/**
 * `client`, whose first read of the holder of a lease in `leaseTable` (an acquire's holder lookup, on any engine and
 * in any of its forms) waits before it is sent until `go()` runs.
 */
function pausedLookup(client: SqlSessionStorageClient, leaseTable: string): PausedLookup {
	const lookup = new RegExp(`host, pid, CASE WHEN .* FROM (?:"[^"]+"\\.)?${leaseTable} WHERE session_id`);
	const reached = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	let held = false;
	const hold = async (query: string): Promise<void> => {
		if (held || !lookup.test(query)) return;
		held = true;
		reached.resolve();
		await gate.promise;
	};
	const gated = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			await hold(query);
			return executor.unsafe(query, values);
		},
	});
	return {
		client: {
			options: client.options,
			unsafe: async (query, values) => {
				await hold(query);
				return client.unsafe(query, values);
			},
			transaction: callback => client.transaction(transaction => callback(gated(transaction))),
			end: () => client.end?.() ?? Promise.resolve(),
			...reserveWrapped(client, gated),
		},
		reached: reached.promise,
		go: () => gate.resolve(),
	};
}

/** A store client of a one-connection pool whose connection another holder takes (see {@link poolTakenAfterRefusal}). */
interface PoolTakenAfterRefusal {
	readonly client: SqlSessionStorageClient;
	/** When each holder lookup was sent, on the `performance.now()` clock. */
	readonly lookups: number[];
	/** Resolves with the server's id of the pool's connection once the other holder has it. */
	readonly taken: Promise<number>;
	/** Give the pool's connection back. */
	free(): void;
}

/**
 * `client`, a pool of one connection: as the store's first claim ends (on MySQL its transaction, which read the
 * lease row; on PostgreSQL its reserved connection, which sent the claim's advisory lock, going back), another
 * holder asks the pool for its connection at once, ahead of anything the store asks for next, and keeps it until
 * `free()`. A claim refused by a fresh lease ends that way, so the acquire's holder lookup that follows waits for
 * that connection, on any engine and in any of its forms.
 */
function poolTakenAfterRefusal(
	client: SqlSessionStorageClient,
	leaseTable: string,
	adapter: string,
): PoolTakenAfterRefusal {
	const reserve = client.reserve?.bind(client);
	if (!reserve) throw new Error("UNKNOWN: the store's client has no reserve(), so the row cannot hold its pool");
	const lookup = new RegExp(`host, pid, CASE WHEN .* FROM (?:"[^"]+"\\.)?${leaseTable} WHERE session_id`);
	const claimRead = new RegExp(`SELECT holder, CASE WHEN .* FROM (?:"[^"]+"\\.)?${leaseTable} WHERE session_id`);
	const lookups: number[] = [];
	const taken = Promise.withResolvers<number>();
	const freed = Promise.withResolvers<void>();
	let took = false;
	const take = async (): Promise<void> => {
		if (took) return;
		took = true;
		const connection = await reserve();
		try {
			const [row] = (await connection.unsafe(
				adapter === "postgres" ? "SELECT pg_catalog.pg_backend_pid() AS id" : "SELECT CONNECTION_ID() AS id",
			)) as Array<{ id: unknown }>;
			taken.resolve(Number(row?.id));
			await freed.promise;
		} finally {
			await connection.release();
		}
	};
	const seen = (executor: SqlSessionStorageTransaction, claimed: () => void): SqlSessionStorageTransaction => ({
		unsafe(query, values) {
			if (lookup.test(query)) lookups.push(performance.now());
			if (claimRead.test(query) || query.includes("pg_try_advisory_xact_lock(")) claimed();
			return executor.unsafe(query, values);
		},
	});
	return {
		client: {
			options: client.options,
			unsafe: (query, values) => seen(client, () => undefined).unsafe(query, values),
			async transaction(callback) {
				let claim = false;
				await client.transaction(transaction =>
					callback(
						seen(transaction, () => {
							claim = true;
						}),
					),
				);
				if (claim) void take().catch(taken.reject);
			},
			end: () => client.end?.() ?? Promise.resolve(),
			async reserve() {
				const connection = await reserve();
				let claim = false;
				return {
					unsafe: seen(connection, () => {
						claim = true;
					}).unsafe,
					close: () => connection.close(),
					async release() {
						await connection.release();
						if (claim) void take().catch(taken.reject);
					},
				};
			},
		},
		lookups,
		taken: taken.promise,
		free: () => freed.resolve(),
	};
}

function foreignFence(db: LeaseDb): RegExp {
	const postgres = db.adapter === "postgres";
	const table = postgres ? `"public"\\.${db.leaseTable}` : db.leaseTable;
	const [sid, store] = postgres ? ["\\$1", "\\$2"] : ["\\?", "\\?"];
	return new RegExp(
		`^SELECT holder FROM ${table} WHERE session_id = ${sid} AND NOT substr\\(holder, 1, 16\\) = ${store} AND NOT `,
	);
}

function processConfig(db: LeaseDb, lease = STILL): LeaseProcessConfig {
	return { dsn: db.dsn, table: db.table, leaseTable: db.leaseTable, lease };
}

/**
 * `client`, which answers the store's own fence statement with a held row
 * while `forging()` holds, as if that write's fence were gone: a write that
 * then lands proves its fence, not an earlier check, is what refuses it. On
 * PostgreSQL an append sends its fence in its first round trip, one simple
 * query with its opening, which answers one result per statement: the
 * query runs, and the fence's result is forged.
 */
function forgingFence(
	client: SqlSessionStorageClient,
	leaseTable: string,
	forging: () => boolean,
): SqlSessionStorageClient {
	const fence = new RegExp(`^SELECT holder FROM (?:"[^"]+"\\.)?${leaseTable} WHERE session_id = .* AND holder = `);
	const forged = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			if (!forging()) return executor.unsafe(query, values);
			if (fence.test(query)) return [{ holder: "forged" }];
			const statements = values === undefined ? query.split("; ") : [];
			if (!statements.some(statement => fence.test(statement))) return executor.unsafe(query, values);
			const results = await executor.unsafe(query, values);
			return statements.map((statement, index) => (fence.test(statement) ? [{ holder: "forged" }] : results[index]));
		},
	});
	return {
		options: client.options,
		unsafe: forged(client).unsafe,
		transaction: callback => client.transaction(transaction => callback(forged(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, forged),
	};
}

/** The words a failing claim's client error carries: kept under the held error, printed nowhere. */
const CLAIM_DRIVER_WORDS = "server closed the connection unexpectedly (claim probe 5f3c)";

/** How many claim statements a {@link failingClaims} client may still fail, and how many it failed. */
interface ClaimFailures {
	left: number;
	failed: number;
}

/**
 * `client`, whose claim statement of `db`'s lease table (PostgreSQL's upsert, the MySQL and MariaDB insert) fails
 * unsent with a closed connection's code while `failures.left` is above zero, as a server that ended the
 * claimant's connection would; each failure counts `left` down and `failed` up.
 */
function failingClaims(client: SqlSessionStorageClient, db: LeaseDb, failures: ClaimFailures): SqlSessionStorageClient {
	// The claim's own insert; never a MySQL start-up's zero-row grants probe of the lease table, which ends `WHERE 1 = 0`.
	const claim = new RegExp(
		`^(?!.* WHERE 1 = 0$)(?:SET STATEMENT innodb_lock_wait_timeout = \\d+ FOR )?INSERT INTO (?:"[^"]+"\\.)?${db.leaseTable} `,
	);
	const code = db.adapter === "postgres" ? "ERR_POSTGRES_CONNECTION_CLOSED" : "ERR_MYSQL_CONNECTION_CLOSED";
	const failing = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			if (failures.left <= 0 || !claim.test(query)) return executor.unsafe(query, values);
			failures.left--;
			failures.failed++;
			throw Object.assign(new Error(CLAIM_DRIVER_WORDS), { code });
		},
	});
	return {
		options: client.options,
		unsafe: failing(client).unsafe,
		transaction: callback => client.transaction(transaction => callback(failing(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, failing),
	};
}

/** One backend write method, run on the claimed path `file`; `other` is the unclaimed path a rename uses. */
interface FencedWrite {
	name: string;
	/** Whether `other` must hold a session first (a rename onto the claimed path). */
	otherSession?: true;
	/** The path the refusal names, when it is not `file` (a write under the session's artifacts directory). */
	refused?(file: string): string;
	run(storage: SqlSessionStorage, file: string, other: string): Promise<unknown>;
}

const FENCED_WRITES: readonly FencedWrite[] = [
	{
		name: "append",
		async run(storage, file) {
			const writer = storage.openWriter(file);
			try {
				await writer.append('{"type":"late"}\n');
			} finally {
				await writer.close().catch(() => undefined);
			}
		},
	},
	{ name: "writeFull", run: (storage, file) => storage.writeText(file, "replaced\n") },
	{
		name: "truncate",
		async run(storage, file) {
			const writer = storage.openWriter(file, { flags: "w" });
			try {
				await writer.flush();
			} finally {
				await writer.close().catch(() => undefined);
			}
		},
	},
	{
		name: "updateSessionTitle",
		run: (storage, file) =>
			storage.updateSessionTitle(file, { title: "renamed", source: "user", updatedAt: "2026-11-17" }),
	},
	{ name: "remove", run: (storage, file) => storage.unlink(file) },
	{ name: "move (source)", run: (storage, file, other) => storage.rename(file, other) },
	{ name: "move (destination)", otherSession: true, run: (storage, file, other) => storage.rename(other, file) },
	{
		name: "a marker write (the draft-only marker in the session's artifacts directory)",
		refused: markerOf,
		run: (storage, file) => storage.writeText(markerOf(file), ""),
	},
];

/** The draft-only session marker `SessionManager` writes under `file`'s artifacts directory. */
function markerOf(file: string): string {
	return path.join(file.slice(0, -".jsonl".length), ".draft-only-session");
}

/** The stored rows a fenced write may change: the session, the other session a rename uses, and the marker. */
async function watchedRows(db: LeaseDb, file: string, other: string) {
	return [await db.row(file), await db.row(other), await db.row(markerOf(file))];
}

/**
 * A transcript of session {@link ID} past 16 MiB, each later line padded with
 * `fill`: a staged full write of it stores more than 16 parts of 1 MiB, so it
 * takes more than one staging batch (16 parts per transaction).
 */
function stagedLines(fill: string): string[] {
	const pad = fill.repeat(1024 * 1024);
	return [
		transcript(ID, "staged"),
		...Array.from(
			{ length: 18 },
			(_, n) =>
				`${JSON.stringify({ type: "custom", customType: "pad", id: `p${n}`, parentId: null, timestamp: "2026-11-17T00:00:00.000Z", data: pad })}\n`,
		),
	];
}

/** The staging paths that hold parts (`<path>#staging-…`): a staged full write's parts not yet swapped in. */
async function stagingPaths(db: LeaseDb): Promise<string[]> {
	const rows = await db.sql(`SELECT DISTINCT path FROM ${db.table}_parts`);
	return rows.map(row => String(row.path)).filter(stored => stored.includes("#staging-"));
}

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`SqlSessionStorage session claims (${adapter})`, () => {
		it("claims only when asked to, and never on an in-memory SQLite database", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const claiming = await db.open();
			expect([typeof claiming.claimSession, typeof claiming.acquireSessionClaim]).toEqual(["function", "function"]);
			// An SDK caller's store, which passes no `claims`, claims nothing, as before.
			const plain = await db.open({ claims: false });
			expect([plain.claimSession, plain.acquireSessionClaim, plain.sessionClaimLost]).toEqual([
				undefined,
				undefined,
				undefined,
			]);
			if (adapter === "sqlite") {
				const client = new SQL("sqlite::memory:");
				try {
					const memory = await SqlSessionStorage.create({ client, claims: true });
					expect([memory.claimSession, memory.acquireSessionClaim]).toEqual([undefined, undefined]);
				} finally {
					await client.end();
				}
			}
		});

		it("refuses a session another process holds, and gives it up when released", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const storage = await db.open();
			const file = sessionFile(db);
			await using other = await LeaseProcess.start(processConfig(db), db.dir.join("home"));
			expect((await other.run({ op: "claim", sessionId: ID, path: file })).held).toBe(true);

			expect(await storage.acquireSessionClaim?.(ID, file)).toBeNull();
			await other.run({ op: "release", sessionId: ID });
			const release = await storage.acquireSessionClaim?.(ID, file);
			expect(release).toBeFunction();
			release?.();
		}, 30_000);

		it("does not claim a session at a path that now holds another session", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const storage = await db.open();
			const file = sessionFile(db);
			await storage.writeText(file, transcript(OTHER_ID, "another session moved here"));

			expect(await storage.acquireSessionClaim?.(ID, file)).toBeNull();
			const release = await storage.acquireSessionClaim?.(OTHER_ID, file);
			expect(release).toBeFunction();
			release?.();
		});

		it("counts the claims of one store: the session stays held until the last release", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const storage = await db.open();
			const file = sessionFile(db);
			await using other = await LeaseProcess.start(processConfig(db), db.dir.join("home"));
			const first = await storage.acquireSessionClaim?.(ID, file);
			const second = await storage.acquireSessionClaim?.(ID, file);
			expect([first, second].map(release => typeof release)).toEqual(["function", "function"]);

			first?.();
			await storage.drain();
			expect((await other.run({ op: "claim", sessionId: ID, path: file })).held).toBe(false);
			second?.();
			await storage.drain();
			if (adapter !== "sqlite") expect(await db.leases(ID)).toEqual([]);
			expect((await other.run({ op: "claim", sessionId: ID, path: file })).held).toBe(true);
		}, 30_000);

		it("refuses a claim while the holder lives, and after it is killed only once its lease expired", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const storage = await db.open({ lease: SHORT });
			const file = sessionFile(db);
			const holder = await LeaseProcess.start(processConfig(db, SHORT), db.dir.join("home"));
			await using _holder = holder;
			expect((await holder.run({ op: "claim", sessionId: ID, path: file })).held).toBe(true);
			// Past one expiry, the live holder's heartbeats keep the session its own.
			await Bun.sleep(SHORT.expiryMs + 500);
			expect(await storage.acquireSessionClaim?.(ID, file)).toBeNull();

			await holder.kill();
			if (adapter === "sqlite") {
				// The kernel dropped the dead holder's lock.
				const release = await storage.acquireSessionClaim?.(ID, file);
				expect(release).toBeFunction();
				release?.();
				return;
			}
			expect(await storage.acquireSessionClaim?.(ID, file)).toBeNull();
			const [refusedAt] = await db.leases(ID);
			expect(refusedAt?.ageMs).toBeLessThan(SHORT.expiryMs);
			await until(async () => ((await db.leases(ID))[0]?.ageMs ?? 0) > SHORT.expiryMs + 250);
			const release = await storage.acquireSessionClaim?.(ID, file);
			expect(release).toBeFunction();
			expect((await db.leases(ID))[0]?.pid).toBe(process.pid);
			release?.();
		}, 30_000);

		it("lets the holder's staged full write land, and refuses one once another process holds the session, changing and staging nothing", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const storage = await db.open({ lease: STILL });
			const file = sessionFile(db);
			const release = await storage.acquireSessionClaim?.(ID, file);
			expect(release).toBeFunction();
			await storage.writeText(file, transcript(ID, "before"));

			// The holder's own staged write, of more than one staging batch, lands whole.
			const held = stagedLines("h");
			await storage.writeLinesAtomic(file, held, { expectedSize: storage.statSync(file).size });
			const landed = await db.row(file);
			const [parts] = await db.sql(`SELECT count(*) AS n FROM ${db.table}_parts WHERE path = @1`, [file]);
			expect({
				landed: landed?.content === held.join(""),
				moreThanOneBatch: Number(parts?.n) > 16,
				staging: await stagingPaths(db),
			}).toEqual({ landed: true, moreThanOneBatch: true, staging: [] });
			if (adapter === "sqlite") {
				// A live process's OS lock keeps every other process from taking the session.
				release?.();
				return;
			}

			// The holder looks dead to the database clock, and another process takes the session over.
			await db.ageLease(ID, STILL.expiryMs + 60_000);
			await using other = await LeaseProcess.start(processConfig(db), db.dir.join("home"));
			expect((await other.run({ op: "claim", sessionId: ID, path: file })).held).toBe(true);
			const before = await db.row(file);
			expect(storage.sessionClaimLost?.(ID)).toBe(false);

			const refused = await rejection(
				storage.writeLinesAtomic(file, stagedLines("r"), { expectedSize: storage.statSync(file).size }),
			);
			expect(refused).toBeInstanceOf(SessionLeaseLostError);
			expect(refused).toMatchObject({ path: file, sessionId: ID });
			// The stored row and parts read back byte for byte as before. No staging part is left: the
			// delete of a failed write's own staging parts is fenced too, and refused under a lost lease,
			// so a staging part here would mean a staging batch landed before the fence refused.
			expect({
				lost: storage.sessionClaimLost?.(ID),
				unchanged: Bun.deepEquals(await db.row(file), before),
				staging: await stagingPaths(db),
			}).toEqual({ lost: true, unchanged: true, staging: [] });
			release?.();
		}, 120_000);

		it.skipIf(adapter !== "sqlite")(
			"refuses a claim through another spelling of the database file while another process holds the session",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const file = sessionFile(db);
				await using holder = await LeaseProcess.start(processConfig(db), db.dir.join("home"));
				expect((await holder.run({ op: "claim", sessionId: ID, path: file })).held).toBe(true);
				const alias = db.dir.join("alias.db");
				fs.symlinkSync(db.dir.join("sessions.db"), alias);
				const throughAlias = await db.open({ dsn: `sqlite://${alias}` });

				expect(await throughAlias.acquireSessionClaim?.(ID, file)).toBeNull();
			},
			30_000,
		);

		it.skipIf(adapter !== "sqlite")(
			"lets two stores of one process that reach one new database through two spellings take turns",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				// A database file that does not exist yet, opened first through a symlink to it.
				const target = db.dir.join("fresh.db");
				const alias = db.dir.join("fresh-alias.db");
				fs.symlinkSync(target, alias);
				const transactions: Array<"begin" | "commit"> = [];
				const observeWrites = (client: SqlSessionStorageClient): SqlSessionStorageClient => ({
					options: client.options,
					async unsafe(query, values) {
						if (query === "BEGIN IMMEDIATE") transactions.push("begin");
						const result = await client.unsafe(query, values);
						if (query === "COMMIT") transactions.push("commit");
						return result;
					},
					transaction: callback => client.transaction(callback),
					end: () => client.end?.() ?? Promise.resolve(),
				});
				const throughAlias = await db.open({ dsn: `sqlite://${alias}`, claims: false, wrap: observeWrites });
				const direct = await db.open({ dsn: `sqlite://${target}`, claims: false, wrap: observeWrites });

				const writes: Promise<void>[] = [];
				for (let n = 0; n < 8; n++) {
					writes.push(throughAlias.writeText(db.dir.join(`alias-${n}.jsonl`), transcript(ID, `alias ${n}`)));
					writes.push(direct.writeText(db.dir.join(`direct-${n}.jsonl`), transcript(OTHER_ID, `direct ${n}`)));
				}
				const outcomes = await Promise.allSettled(writes);

				expect(outcomes.filter(outcome => outcome.status === "rejected")).toEqual([]);
				expect(transactions).toEqual(writes.flatMap(() => ["begin", "commit"]));
			},
			60_000,
		);
	});
}

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	describe.skipIf(!url)(`SqlSessionStorage lease rows (${adapter})`, () => {
		for (const write of FENCED_WRITES) {
			for (const forged of [false, true]) {
				it(
					forged
						? `lets ${write.name} land when only its own fence's answer is forged: its fence is what refuses it`
						: `refuses ${write.name} at its own fence once another holder took the session over, changing nothing`,
					async () => {
						await using db = await openLeaseDb(adapter, url ?? "");
						let forging = false;
						const storage = await db.open({
							lease: STILL,
							wrap: client => forgingFence(client, db.leaseTable, () => forging),
						});
						const file = sessionFile(db);
						const other = sessionFile(db, OTHER_ID);
						const release = await storage.acquireSessionClaim?.(ID, file);
						expect(release).toBeFunction();
						await storage.writeText(file, transcript(ID, "owner"));
						if (write.otherSession) await storage.writeText(other, transcript(OTHER_ID, "unclaimed"));
						await storage.drain();
						// The session changes hands behind this store's back: it still believes it holds it,
						// so this write, not an earlier one, is the first to meet the loss.
						await db.sql(`UPDATE ${db.leaseTable} SET holder = 'another-holder' WHERE session_id = @1`, [ID]);
						const before = await watchedRows(db, file, other);
						expect(storage.sessionClaimLost?.(ID)).toBe(false);

						forging = forged;
						const outcome = await write.run(storage, file, other).then(
							() => undefined,
							(err: unknown) => err,
						);
						forging = false;
						const after = await watchedRows(db, file, other);
						if (forged) {
							expect({ outcome, changed: !Bun.deepEquals(after, before) }).toEqual({
								outcome: undefined,
								changed: true,
							});
						} else {
							expect(outcome).toBeInstanceOf(SessionLeaseLostError);
							expect(outcome).toMatchObject({ path: write.refused?.(file) ?? file, sessionId: ID });
							expect({ lost: storage.sessionClaimLost?.(ID), unchanged: Bun.deepEquals(after, before) }).toEqual(
								{
									lost: true,
									unchanged: true,
								},
							);
						}
						release?.();
					},
				);
			}
		}

		/**
		 * Hold the write before any fence lock so the taker can commit before the
		 * fence reads the new holder. The margin covers two store start-ups and
		 * fixture cleanup on a loaded test host.
		 */
		const TAKEOVER_MID_WRITE_TIMEOUT_MS = 16_000;
		for (const write of FENCED_WRITES) {
			it(
				`refuses ${write.name} when a takeover commits while the write is open, before its fence, and changes nothing`,
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					let gate: GatedClient | undefined;
					// The held fence locks the row with this read. A PostgreSQL append sends it in
					// the opening's simple query, so the gate stops that entire round trip.
					const fence = new RegExp(
						`(?:^|; )SELECT holder FROM (?:"[^"]+"\\.)?${db.leaseTable} WHERE session_id = .* AND holder = `,
					);
					const owner = await db.open({
						lease: STILL,
						wrap: client => {
							gate = gatedClient(client, fence, "before");
							return gate.client;
						},
					});
					if (!gate) throw new Error("expected a gated client");
					const file = sessionFile(db);
					const other = sessionFile(db, OTHER_ID);
					const release = await owner.acquireSessionClaim?.(ID, file);
					expect(release).toBeFunction();
					await owner.writeText(file, transcript(ID, "owner"));
					if (write.otherSession) await owner.writeText(other, transcript(OTHER_ID, "unclaimed"));
					await owner.drain();
					await db.ageLease(ID, STILL.expiryMs + 60_000);
					const before = await watchedRows(db, file, other);

					// The write's transaction is open and has not reached its fence.
					gate.close();
					const outcome = write.run(owner, file, other).then(
						() => undefined,
						(err: unknown) => err,
					);
					await gate.paused();
					// Another holder takes the session over, and commits, while the write waits.
					const taker = await db.open({ lease: STILL });
					const releaseTaker = await taker.acquireSessionClaim?.(ID, file);
					expect(releaseTaker).toBeFunction();
					gate.open();

					expect(await outcome).toBeInstanceOf(SessionLeaseLostError);
					expect(Bun.deepEquals(await watchedRows(db, file, other), before)).toBe(true);
					release?.();
					releaseTaker?.();
				},
				TAKEOVER_MID_WRITE_TIMEOUT_MS,
			);

			it(`makes a takeover wait for ${write.name} once its fence ran, so the new holder sees it`, async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				let gate: GatedClient | undefined;
				// On PostgreSQL an append's fence goes in its first round trip, with its opening.
				const fence = new RegExp(
					`(?:^|; )SELECT holder FROM (?:"[^"]+"\\.)?${db.leaseTable} WHERE session_id = .* AND holder = `,
				);
				const owner = await db.open({
					lease: STILL,
					wrap: client => {
						gate = gatedClient(client, fence);
						return gate.client;
					},
				});
				if (!gate) throw new Error("expected a gated client");
				const file = sessionFile(db);
				const other = sessionFile(db, OTHER_ID);
				const release = await owner.acquireSessionClaim?.(ID, file);
				expect(release).toBeFunction();
				await owner.writeText(file, transcript(ID, "owner"));
				if (write.otherSession) await owner.writeText(other, transcript(OTHER_ID, "unclaimed"));
				await owner.drain();
				await db.ageLease(ID, STILL.expiryMs + 60_000);

				// The write checked its lease and holds its transaction open.
				gate.close();
				const written = write.run(owner, file, other).then(
					() => undefined,
					(err: unknown) => err,
				);
				await gate.paused();
				const taker = await db.open({ lease: STILL });
				let settled = false;
				const takeover = (taker.acquireSessionClaim?.(ID, file) ?? Promise.resolve(null)).finally(() => {
					settled = true;
				});
				await Bun.sleep(1500);
				const takenBeforeCommit = settled;
				gate.open();
				const outcome = await written;
				const releaseTaker = await takeover;

				expect({ takenBeforeCommit, outcome, taken: typeof releaseTaker }).toEqual({
					takenBeforeCommit: false,
					outcome: undefined,
					taken: "function",
				});
				release?.();
				releaseTaker?.();
			}, 30_000);
		}

		it("makes a takeover wait for a fenced write in flight, so the new holder sees that write", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			let gate: GatedClient | undefined;
			const fence = new RegExp(`FROM (?:"[^"]+"\\.)?${db.leaseTable} WHERE session_id = .* AND holder = `);
			const owner = await db.open({
				lease: STILL,
				wrap: client => {
					gate = gatedClient(client, fence);
					return gate.client;
				},
			});
			if (!gate) throw new Error("expected a gated client");
			const file = sessionFile(db);
			const release = await owner.acquireSessionClaim?.(ID, file);
			expect(release).toBeFunction();
			await owner.writeText(file, transcript(ID, "before"));
			await db.ageLease(ID, STILL.expiryMs + 60_000);
			await using next = await LeaseProcess.start(processConfig(db), db.dir.join("home"));

			// The owner's write has checked its lease and holds its transaction open.
			gate.close();
			const written = owner.writeText(file, `${transcript(ID, "before")}{"type":"from-owner"}\n`);
			await gate.paused();
			let settled = false;
			const takeover = next.run({ op: "claim", sessionId: ID, path: file, read: true }).finally(() => {
				settled = true;
			});
			await Bun.sleep(1500);
			const takenBeforeCommit = settled;
			gate.open();
			await written;

			const taken = await takeover;
			expect({ takenBeforeCommit, held: taken.held, sawOwnersWrite: taken.content?.includes("from-owner") }).toEqual(
				{
					takenBeforeCommit: false,
					held: true,
					sawOwnersWrite: true,
				},
			);
			release?.();
		}, 30_000);

		// The two rows' tables are made before each row and dropped after it (see {@link RowTables}), so their 30 s holds
		// the heartbeat answers they delay, not a store's first open or its drop. On MariaDB both ran out their 30 s, one
		// after the other, in one run of the file whose rows took 239 s against 104 to 126 s in its five repeats (the rows
		// took 9.8 to 11.3 s and 1.1 to 1.6 s there; 20261229T020104Z-f49d769f-9994).
		describe("with their tables made before the heartbeats", () => {
			const tables = new RowTables(`lease rows (${adapter}) > heartbeat answers`, TABLES_BOUND_MS);
			let db: LeaseDb;
			beforeEach(
				() =>
					tables.make(async open => {
						db = await open(adapter, url ?? "");
						await db.open({ lease: STILL });
					}),
				tables.hookMs,
			);
			afterEach(() => tables.drop(), tables.hookMs);

			it("ends a claim's validity at its heartbeat's send time plus the self-fence, however late the answer", async () => {
				const lease = { expiryMs: 4000, heartbeatMs: 500 };
				const validityMs = lease.expiryMs - lease.heartbeatMs;
				const answerDelayMs = 5000;
				let delaying = false;
				const heartbeat = new RegExp(`UPDATE (?:"[^"]+"\\.)?${db.leaseTable} SET heartbeat_at`);
				// A write's fence: the first statement that reads its lease row inside its transaction.
				const fence = new RegExp(`^SELECT holder FROM (?:"[^"]+"\\.)?${db.leaseTable} WHERE session_id`);
				/** When the first write from `delaying` on sent its fence. */
				let fenceSentAt: number | undefined;
				// The heartbeat reaches the database at once; only its answer is late.
				const lateAnswers = (client: SqlSessionStorageClient): SqlSessionStorageClient => {
					const late = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
						async unsafe(query, values) {
							const delay = delaying && heartbeat.test(query);
							if (delaying && fence.test(query)) fenceSentAt ??= Date.now();
							const result = await executor.unsafe(query, values);
							if (delay) await Bun.sleep(answerDelayMs);
							return result;
						},
					});
					return {
						options: client.options,
						unsafe: late(client).unsafe,
						transaction: callback => client.transaction(transaction => callback(late(transaction))),
						end: () => client.end?.() ?? Promise.resolve(),
						...reserveWrapped(client, late),
					};
				};
				const storage = await db.open({ lease, wrap: lateAnswers });
				const first = sessionFile(db);
				const second = sessionFile(db, OTHER_ID);
				const releases = [
					await storage.acquireSessionClaim?.(ID, first),
					await storage.acquireSessionClaim?.(OTHER_ID, second),
				];
				await storage.writeText(first, transcript(ID, "one"));
				await storage.writeText(second, transcript(OTHER_ID, "two"));
				await Bun.sleep(lease.heartbeatMs * 3);

				const t0 = Date.now();
				delaying = true;
				// Within the validity the last answered heartbeat gave, a write goes out at once: it sends its fence without
				// waiting for a heartbeat. The bound ends at the fence, not at the write's end: a durable server's log flush
				// held a COMMIT for up to 2 s, and a fence waits for a heartbeat's COMMIT that holds the lease row.
				await storage.writeText(first, transcript(ID, "early"));
				if (fenceSentAt === undefined) throw new Error("UNKNOWN: the early write sent no fence this row could see");
				expect(fenceSentAt - t0).toBeLessThan(1000);

				// Every heartbeat sent from t0 on is answered 5 s late, so validity ends by t0 + 3.5 s + 0.5 s.
				await Bun.sleep(t0 + validityMs + lease.heartbeatMs + 200 - Date.now());
				const late = storage.writeText(second, transcript(OTHER_ID, "late"));
				// By now a heartbeat sent after t0 has been answered; its answer did not extend the validity.
				await Bun.sleep(t0 + lease.heartbeatMs + answerDelayMs + 1000 - Date.now());
				expect((await db.row(second))?.content).not.toContain("late");
				delaying = false;
				await late;
				expect((await db.row(second))?.content).toContain("late");
				for (const release of releases) release?.();
			}, 30_000);

			it("keeps its claim when its own heartbeat's answer is slow: on PostgreSQL the heartbeat's one query carried its COMMIT, so its row lock is gone before its answer arrives; on MySQL the heartbeat runs outside a transaction and holds no lock", async () => {
				const lease = { expiryMs: 20_000, heartbeatMs: 500 };
				const answerDelayMs = 4000;
				let delaying = false;
				const heartbeat = new RegExp(`UPDATE (?:"[^"]+"\\.)?${db.leaseTable} SET heartbeat_at`);
				// Each heartbeat reaches the database at once; its answer comes back 4 s later, as on a slow network.
				// On PostgreSQL the heartbeat's whole transaction, COMMIT included, is one query, so the server frees the
				// row lock when it commits, before the 4 s delay. On MySQL the heartbeat is two autocommit statements, so
				// the row lock is freed at once and the delay is network-only.
				const slowAnswers = (client: SqlSessionStorageClient): SqlSessionStorageClient => {
					const slow = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
						async unsafe(query, values) {
							const delay = delaying && heartbeat.test(query);
							const result = await executor.unsafe(query, values);
							if (delay) await Bun.sleep(answerDelayMs);
							return result;
						},
					});
					return {
						options: client.options,
						unsafe: slow(client).unsafe,
						transaction: callback => client.transaction(transaction => callback(slow(transaction))),
						end: () => client.end?.() ?? Promise.resolve(),
						...reserveWrapped(client, slow),
					};
				};
				const storage = await db.open({ lease, wrap: slowAnswers });
				const file = sessionFile(db);
				const release = await storage.acquireSessionClaim?.(ID, file);
				await storage.writeText(file, transcript(ID, "before"));
				await storage.drain();
				delaying = true;
				// A heartbeat is out, its answer still on the way back.
				await Bun.sleep(lease.heartbeatMs * 2);
				const outcome = await storage.writeText(file, transcript(ID, "during the slow answer")).then(
					() => "written",
					(err: unknown) => String(err),
				);
				delaying = false;
				expect({ outcome, lost: storage.sessionClaimLost?.(ID) }).toEqual({ outcome: "written", lost: false });
				expect((await db.row(file))?.content).toBe(transcript(ID, "during the slow answer"));
				release?.();
			}, 30_000);
		});
		it.skipIf(adapter !== "postgres")(
			"holds no lease row lock while its process is stalled: its transaction committed in its one round trip",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const lease = { expiryMs: 20_000, heartbeatMs: 300 };
				let gate: GatedClient | undefined;
				const heartbeat = new RegExp(`UPDATE (?:"[^"]+"\\.)?${db.leaseTable} SET heartbeat_at`);
				const storage = await db.open({
					lease,
					wrap: client => {
						gate = gatedClient(client, heartbeat);
						return gate.client;
					},
				});
				if (!gate) throw new Error("expected a gated heartbeat client");
				const file = sessionFile(db);
				const release = await storage.acquireSessionClaim?.(ID, file);
				await storage.writeText(file, transcript(ID, "before"));
				await storage.drain();

				// This pauses the process right after the heartbeat's one query, which carried its own COMMIT, so the
				// lease row's lock is already gone. Real timers: the fence's lock timeout is the behaviour under test.
				gate.close();
				await gate.paused();
				const started = performance.now();
				let outcome: string;
				try {
					outcome = await storage.writeText(file, transcript(ID, "while the heartbeat cannot commit")).then(
						() => "written",
						(error: unknown) => String(error),
					);
				} finally {
					gate.open();
				}
				const elapsedMs = performance.now() - started;

				expect({
					outcome: outcome!,
					finishedInsideFence: elapsedMs < 2000,
					lost: storage.sessionClaimLost?.(ID),
				}).toEqual({ outcome: "written", finishedInsideFence: true, lost: false });
				release?.();
				await storage.drain();
			},
			30_000,
		);
		it.skipIf(adapter !== "postgres")(
			"is not ended for idleness however long its process stalls: the beat lands, the claim is held, and a fenced write lands",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const lease = { expiryMs: 20_000, heartbeatMs: 1000 };
				const heartbeat = new RegExp(`UPDATE (?:"[^"]+"\\.)?${db.leaseTable} SET heartbeat_at`);
				let idleEnds = 0;
				let stalls = 0;
				let stalling = false;
				// Each heartbeat's query is followed by a stall far longer than the 500 ms bound the beat used to
				// set for itself. Its transaction is already committed, so the server has nothing to end.
				const trace = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
					async unsafe(query, values) {
						let result: SqlSessionStorageResult;
						try {
							result = await executor.unsafe(query, values);
						} catch (err) {
							if (typeof err === "object" && err !== null && "errno" in err && err.errno === "25P03") {
								idleEnds++;
							}
							throw err;
						}
						if (stalling && heartbeat.test(query)) {
							stalls++;
							const end = performance.now() + 1500;
							while (performance.now() < end) {}
						}
						return result;
					},
				});
				const storage = await db.open({
					lease,
					wrap: client => ({
						options: client.options,
						unsafe: trace(client).unsafe,
						transaction: callback => client.transaction(transaction => callback(trace(transaction))),
						end: () => client.end?.() ?? Promise.resolve(),
						...reserveWrapped(client, trace),
					}),
				});
				const file = sessionFile(db);
				const release = await storage.acquireSessionClaim?.(ID, file);
				await storage.writeText(file, transcript(ID, "before"));
				await storage.drain();
				const heartbeatAt = async () =>
					Number(
						(await db.sql(`SELECT heartbeat_at FROM ${db.leaseTable} WHERE session_id = @1`, [ID]))[0]
							?.heartbeat_at,
					);
				const before = await heartbeatAt();

				stalling = true;
				await until(async () => stalls >= 2 && (await heartbeatAt()) > before, lease.heartbeatMs * 10, {
					what: "two stalled beats to land",
				});
				stalling = false;
				await storage.writeText(file, transcript(ID, "after the stalled beats"));

				expect({
					idleEnds,
					lost: storage.sessionClaimLost?.(ID),
					beatLanded: (await heartbeatAt()) > before,
					fencedWriteLanded: (await db.row(file))?.content === transcript(ID, "after the stalled beats"),
				}).toEqual({ idleEnds: 0, lost: false, beatLanded: true, fencedWriteLanded: true });
				release?.();
				await storage.drain();
			},
			30_000,
		);
		it.skipIf(adapter !== "postgres")(
			"sends a heartbeat as one message on one connection: the opening, the read-only check, the lock bound, the update, the held read and COMMIT in one simple query",
			async () => {
				const proxy = TcpProxy.for(url ?? "");
				const wire = proxy.recordPostgres();
				try {
					await using db = await openLeaseDb(adapter, proxy.urlFor(url ?? ""));
					// The conditional parameters this server has, read as the store's probe reads them.
					const placeholders = PG_CONDITIONAL_PARAMETERS.map((_name, index) => `@${index + 1}`).join(", ");
					const rows = await db.sql(`SELECT name FROM pg_catalog.pg_settings WHERE name IN (${placeholders})`, [
						...PG_CONDITIONAL_PARAMETERS,
					]);
					const present = new Set(rows.map(row => String(row.name)));
					const heartbeat = new RegExp(
						`UPDATE (?:"[^"]+"\\.)?${db.leaseTable} SET heartbeat_at = .* RETURNING session_id`,
					);
					const lease = { expiryMs: 20_000, heartbeatMs: 500 };
					// A recording proxy sees every connection; the deployed two would interleave this beat's
					// statements with another connection's on the wire. Not a case about the pool width.
					const storage = await db.open({ dsn: proxy.urlFor(url ?? ""), lease, poolMax: 8 });
					const file = sessionFile(db);
					const release = await storage.acquireSessionClaim?.(ID, file);
					await storage.writeText(file, transcript(ID, "before"));
					await storage.drain();
					const beforeCount = wire.statements.length;
					// Real timer: the heartbeat fires on the store's interval and the wire records the actual protocol.
					await Bun.sleep(lease.heartbeatMs * 2);
					release?.();
					await storage.drain();
					// The heartbeat's whole transaction is one statement message; nothing of it waits for the client.
					const afterSetup = wire.statements.slice(beforeCount);
					const beat = afterSetup.find(s => heartbeat.test(s.sql));
					if (!beat) throw new Error("no heartbeat UPDATE found on the wire");
					const connStmts = afterSetup.filter(s => s.connection === beat.connection);
					expect(connStmts.map(({ protocol }) => protocol)).toEqual(["query"]);
					expect(beat.protocol).toBe("query");
					expect(beat.sql.startsWith(pgOpening("write", present, postgresWriteIdleCapMs(lease)))).toBe(true);
					expect(beat.sql).toContain("; SET LOCAL lock_timeout = 500; ");
					expect(beat.sql).not.toContain("SET LOCAL idle_in_transaction_session_timeout = ");
					expect(beat.sql.endsWith("; COMMIT")).toBe(true);
				} finally {
					proxy.stop();
				}
			},
			30_000,
		);

		// Direct connection only: its premise is a session-level SET on its one connection that the store's later
		// transactions meet, which a transaction pooler does not keep, and the SET would stay on a pooled connection.
		it.skipIf(adapter !== "postgres" || POSTGRES_TRANSACTION_POOLER)(
			"refreshes through a pooled read-only connection without a refused heartbeat statement",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const lease = { expiryMs: 20_000, heartbeatMs: 300 };
				// One connection, so the session-level setting below is the one every statement meets.
				const single = new SQL(db.dsn, { max: 1 });
				let refusedStatements = 0;
				const observe = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
					async unsafe(query, values) {
						try {
							return await executor.unsafe(query, values);
						} catch (error) {
							if (error instanceof Error && "errno" in error && error.errno === "25006") refusedStatements++;
							throw error;
						}
					},
				});
				const observed: SqlSessionStorageClient = {
					options: single.options,
					unsafe: observe(single as unknown as SqlSessionStorageTransaction).unsafe,
					transaction: callback => single.transaction(transaction => callback(observe(transaction))),
					end: () => single.end(),
					...reserveWrapped(single, observe),
				};
				const storage = await db.open({
					lease,
					wrap: client => {
						void client.end?.();
						return observed;
					},
				});
				const file = sessionFile(db);
				const release = await storage.acquireSessionClaim?.(ID, file);
				await storage.writeText(file, transcript(ID, "before"));
				await storage.drain();
				// As a pooled server connection another client set read-only and never reset.
				await single.unsafe("SET default_transaction_read_only = on");
				// A refresh is a heartbeat that commits after the SET: it moves the row's heartbeat_at. The row polls the real
				// server for one, for as long as the lease lasts without it, and asserts no heartbeat age: on a node short of
				// CPU or I/O the server recorded no heartbeat for 0.9 to 1.6 s with the lease held
				// (20261229T020056Z-1297e492-6d62).
				const heartbeatAt = async (): Promise<string> => {
					const [row] = await db.sql(`SELECT heartbeat_at FROM ${db.leaseTable} WHERE session_id = @1`, [ID]);
					return String(row?.heartbeat_at);
				};
				const before = await heartbeatAt();
				let after = before;
				const until = performance.now() + lease.expiryMs;
				while (after === before && refusedStatements === 0 && performance.now() < until) {
					await Bun.sleep(lease.heartbeatMs);
					after = await heartbeatAt();
				}
				expect({
					refreshed: after !== before,
					lost: storage.sessionClaimLost?.(ID),
					refusedStatements,
				}).toEqual({ refreshed: true, lost: false, refusedStatements: 0 });
				release?.();
				await storage.drain();
				await single.end();
			},
			30_000,
		);

		// Direct connection only: its premise is the connection's own start parameter, which a transaction pooler
		// does not pass on.
		it.skipIf(adapter !== "postgres" || POSTGRES_TRANSACTION_POOLER)(
			"keeps the connection's own lock_timeout for the rest of a write after its fence",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				// One connection whose own lock_timeout is 1 s, as an SDK caller may set it: a start parameter, the value
				// each store transaction's opening keeps (`SET LOCAL lock_timeout TO DEFAULT`).
				const single = new SQL(db.dsn, { max: 1, connection: { lock_timeout: "1s" } });
				const storage = await db.open({
					lease: STILL,
					wrap: client => {
						void client.end?.();
						return single as unknown as SqlSessionStorageClient;
					},
				});
				const file = sessionFile(db);
				const release = await storage.acquireSessionClaim?.(ID, file);
				await storage.writeText(file, transcript(ID, "before"));
				await storage.drain();
				// Another client holds the session's row for 8 s; the write's fence passes, then its update waits.
				const locker = new SQL(db.dsn, { max: 1 });
				const { promise: locked, resolve: lockTaken } = Promise.withResolvers<void>();
				const { promise: unlock, resolve: letGo } = Promise.withResolvers<void>();
				const holding = locker.begin(async transaction => {
					await transaction.unsafe(`SELECT path FROM ${db.table} WHERE path = $1 FOR UPDATE`, [file]);
					lockTaken();
					await unlock;
				});
				await locked;
				const timer = setTimeout(letGo, 8000);
				const started = performance.now();
				const outcome = await storage.writeText(file, transcript(ID, "while the row is locked")).then(
					() => "written",
					(err: unknown) => err,
				);
				const elapsedMs = performance.now() - started;
				clearTimeout(timer);
				letGo();
				await holding;
				// The server's refusal reaches the caller held: the error prints the client's codes alone (55P03, a
				// lock not available), and the server's own words are kept as the held error's `driverError`.
				expect({
					outcome: String(outcome),
					words: outcome instanceof Error ? heldDriverText(outcome) : undefined,
					withinTheConnectionsTimeout: elapsedMs < 4000,
				}).toEqual({
					outcome: "SqlDriverError: SQL client error ERR_POSTGRES_SERVER_ERROR 55P03",
					words: expect.stringContaining("lock timeout"),
					withinTheConnectionsTimeout: true,
				});
				release?.();
				await storage.drain().catch(() => undefined);
				await locker.end();
				await single.end();
			},
			30_000,
		);

		it("refuses a write to a session this store holds no claim on while another holder's lease of it is fresh", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const holder = await db.open({ lease: STILL });
			const file = sessionFile(db);
			// A subagent's transcript under the session's artifacts directory falls under its lease too.
			const artifact = path.join(path.dirname(file), path.basename(file, ".jsonl"), "agent-1.jsonl");
			const release = await holder.acquireSessionClaim?.(ID, file);
			expect(release).toBeFunction();
			await holder.writeText(file, transcript(ID, "held"));
			await holder.drain();
			const before = await db.row(file);
			const other = await db.open({ lease: STILL });

			const refused = await Promise.all(
				[() => other.writeText(file, transcript(ID, "unclaimed")), () => other.writeText(artifact, "{}\n")].map(
					write => rejection(write()),
				),
			);
			expect(refused.map(err => err instanceof SessionLeaseLostError)).toEqual([true, true]);
			expect([await db.row(file), await db.row(artifact)]).toEqual([before, undefined]);
			release?.();
			await holder.drain();
			// Once the holder let go, the same write lands.
			await other.writeText(file, transcript(ID, "unclaimed"));
			expect((await db.row(file))?.content).toContain("unclaimed");
		});

		it("counts a lease row that is gone as lost, and writes nothing more under it", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const storage = await db.open({ lease: SHORT });
			const file = sessionFile(db);
			const release = await storage.acquireSessionClaim?.(ID, file);
			expect(release).toBeFunction();
			await storage.writeText(file, transcript(ID, "held"));
			await storage.drain();
			const before = await db.row(file);
			// Another holder came, wrote and released: only a release deletes a row.
			await db.sql(`DELETE FROM ${db.leaseTable} WHERE session_id = @1`, [ID]);
			await until(() => storage.sessionClaimLost?.(ID) === true, 5000);

			expect(await rejection(storage.writeText(file, transcript(ID, "after")))).toBeInstanceOf(
				SessionLeaseLostError,
			);
			expect(await db.row(file)).toEqual(before);
			release?.();
		}, 30_000);

		it("refuses createTable: false without the lease table when it claims, and needs none when it does not", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			await db.open();
			await db.sql(`DROP TABLE ${db.leaseTable}`);
			const client = new SQL(db.dsn);
			try {
				const options = { client, table: db.table, leaseTable: db.leaseTable, createTable: false };
				const error = await rejection(SqlSessionStorage.create({ ...options, claims: true }));
				expect(String(error)).toContain(`no table ${db.leaseTable}`);
				expect(await SqlSessionStorage.create(options)).toBeInstanceOf(SqlSessionStorage);
			} finally {
				await client.end();
			}
		});

		it("gives up a release the database cannot finish within 2 s, and leaves the lease to expire", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const storage = await db.open({ lease: STILL });
			const file = sessionFile(db);
			const release = await storage.acquireSessionClaim?.(ID, file);
			expect(release).toBeFunction();
			await storage.writeText(file, transcript(ID, "owner"));
			await storage.drain();
			const unlock = await db.lockLeaseRow(ID);
			let outcome: { drained: boolean; elapsedMs: number };
			try {
				const started = performance.now();
				release?.();
				const drained = await Promise.race([storage.drain().then(() => true), Bun.sleep(6000).then(() => false)]);
				outcome = { drained, elapsedMs: performance.now() - started };
			} finally {
				await unlock();
			}
			expect({ drained: outcome.drained, withinBound: outcome.elapsedMs < 3000 }).toEqual({
				drained: true,
				withinBound: true,
			});
			// The delete the database could not run was rolled back; the unrefreshed row expires on its own.
			expect((await db.leases(ID)).map(lease => lease.pid)).toEqual([process.pid]);
		}, 30_000);

		it("takes back the lease row its own lost answer committed, which no other store may take", async () => {
			// The other half of a claim that fails inside its transaction: there the insert rolls back, here it
			// commits and the connection dies before the answer reaches the store. The claim runs again on a new
			// connection, as every store transaction does, and the row it meets is the one its lost answer wrote,
			// under its own holder: it takes that row, so the acquire answers held, writes land under it, and no
			// other store may take it while it is fresh. The injection counter is the control: a case where the
			// loss never fired would read the same claim with no commit lost.
			await using db = await openLeaseDb(adapter, url ?? "");
			const file = sessionFile(db);
			let losses = 0;
			const connectionLost = Object.assign(
				new Error("test connection lost after the commit"),
				adapter === "postgres" ? { code: "ERR_POSTGRES_CONNECTION_CLOSED" } : { code: "ECONNRESET" },
			);
			// On PostgreSQL the store sends its own COMMIT on a reserved connection; on MySQL the driver commits
			// when the transaction's callback returns. The loss is injected right after either, once.
			const storage = await db.open({
				lease: STILL,
				wrap(client) {
					const wrap = (
						inner: SqlSessionStorageTransaction,
						seen: { insert: boolean },
					): SqlSessionStorageTransaction => ({
						async unsafe(query, values) {
							const result = await inner.unsafe(query, values);
							if (
								/^INSERT INTO /i.test(query) &&
								query.includes(db.leaseTable) &&
								(values?.includes(ID) ?? false)
							) {
								seen.insert = true;
							} else if (seen.insert && losses === 0 && /^\s*COMMIT/i.test(query)) {
								seen.insert = false;
								losses++;
								throw connectionLost;
							}
							return result;
						},
					});
					return {
						options: client.options,
						unsafe: (query, values) => client.unsafe(query, values),
						async transaction(callback) {
							const seen = { insert: false };
							await client.transaction(transaction => callback(wrap(transaction, seen)));
							if (!seen.insert || losses > 0) return;
							losses++;
							throw connectionLost;
						},
						end: () => client.end?.() ?? Promise.resolve(),
						...reserveWrapped(client, connection => wrap(connection, { insert: false })),
					};
				},
			});
			// The first acquire's own outcome, read before anything else touches the lease: the claim it returned,
			// the row it left, and a write that lands under that claim alone. A reacquire before the write would
			// leave open whether the first acquire ever came back holding the session.
			let first: (() => void) | undefined;
			const outcome = await Promise.resolve(storage.acquireSessionClaim?.(ID, file)).then(
				value => {
					if (value === null || value === undefined) return "refused";
					first = value;
					return typeof value;
				},
				() => "threw",
			);
			const left = await db.leases(ID);
			const UNDER_FIRST = "written under the claim the first acquire returned";
			await storage.writeText(file, transcript(ID, UNDER_FIRST));
			await storage.drain();
			const writtenUnderFirst = (await db.row(file))?.content.includes(UNDER_FIRST) ?? false;
			const heldAfterFirst = await db.leases(ID);
			const other = await db.open({ lease: STILL });
			const taken = await other.acquireSessionClaim?.(ID, file, { waitMs: 0 });
			const again = await storage.acquireSessionClaim?.(ID, file);
			try {
				await storage.writeText(file, transcript(ID, "written under the row it took back"));
				await storage.drain();
				expect({
					losses,
					outcome,
					rows: left.length,
					pid: left[0]?.pid,
					writtenUnderFirst,
					heldAfterFirst: heldAfterFirst.map(lease => lease.pid),
					taken: taken ? typeof taken : "refused",
					again: again ? typeof again : "refused",
					written: (await db.row(file))?.content.includes("written under the row it took back"),
				}).toEqual({
					losses: 1,
					outcome: "function",
					rows: 1,
					pid: process.pid,
					writtenUnderFirst: true,
					heldAfterFirst: [process.pid],
					taken: "refused",
					again: "function",
					written: true,
				});
			} finally {
				first?.();
				taken?.();
				again?.();
				await storage.drain().catch(() => undefined);
				await other.drain().catch(() => undefined);
			}
		}, 60_000);

		it("lets a released row whose delete gave up expire while the store holds another session, so another store claims it", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const storage = await db.open({ lease: SHORT });
			const file = sessionFile(db);
			const release = await storage.acquireSessionClaim?.(ID, file);
			const kept = await storage.acquireSessionClaim?.(OTHER_ID, sessionFile(db, OTHER_ID));
			await storage.writeText(file, transcript(ID, "owner"));
			await storage.drain();
			const unlock = await db.lockLeaseRow(ID);
			try {
				release?.();
				await storage.drain();
				// The store stops waiting shortly after the database's 2 s bound; hold the lock until that delete surely gave up.
				await Bun.sleep(1500);
			} finally {
				await unlock();
			}
			// The store goes on heartbeating the session it kept; the released row is left to expire.
			await Bun.sleep(SHORT.expiryMs * 2);
			const next = await db.open({ lease: SHORT });
			const taken = await next.acquireSessionClaim?.(ID, file);
			expect({
				taken: typeof taken,
				keptStillFresh: (await db.leases(OTHER_ID)).map(lease => lease.ageMs < SHORT.expiryMs),
			}).toEqual({ taken: "function", keptStillFresh: [true] });
			taken?.();
			kept?.();
		}, 30_000);

		for (const stale of [false, true]) {
			it(`refuses an acquire behind a holder stalled inside a write (its lease ${stale ? "stale" : "fresh"}) once the wait ends, never later and never as held`, async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const stalled = await stallHolderInsideAWrite(db, { stale, holdMs: 12_000 });
				try {
					const other = await db.open({ lease: STILL });
					const started = performance.now();
					const taken = await other.acquireSessionClaim?.(ID, sessionFile(db), { waitMs: 3000 });
					const elapsedMs = performance.now() - started;
					expect({
						taken: taken ?? null,
						withinWait: elapsedMs < 3000 + LOCK_SLACK_MS,
						holderStillInsideItsWrite: stalled.inside(),
					}).toEqual({ taken: null, withinWait: true, holderStillInsideItsWrite: true });
				} finally {
					await stalled.finish();
				}
			}, 60_000);
		}

		// A claim's lock wait counts from the claim's start, its read of the session's header included. On MySQL and
		// MariaDB the claim started its lock-retry clock again once that read answered, so a read that answered at the
		// end of the wait added the whole wait to the acquire: here 8 s of refused lock reads after a read that took 9 s.
		it("refuses an acquire behind a holder stalled inside a write at once when its claim's read of the session's header answers past the wait", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const stalled = await stallHolderInsideAWrite(db, { stale: false, holdMs: 30_000 });
			const waitMs = 8000;
			const header = /SELECT 0 AS kind, 0 AS start_offset/;
			let armed = false;
			let answeredAt: number | undefined;
			// The first header read after `armed` answers 9 s late, past the 8 s wait.
			const slow = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
				async unsafe(query, values) {
					const result = await executor.unsafe(query, values);
					if (armed && header.test(query)) {
						armed = false;
						await Bun.sleep(waitMs + 1000);
						answeredAt = performance.now();
					}
					return result;
				},
			});
			try {
				const other = await db.open({
					lease: STILL,
					wrap: client => ({
						options: client.options,
						unsafe: slow(client).unsafe,
						transaction: callback => client.transaction(transaction => callback(slow(transaction))),
						end: () => client.end?.() ?? Promise.resolve(),
						...reserveWrapped(client, slow),
					}),
				});
				armed = true;
				const started = performance.now();
				const taken = await other.acquireSessionClaim?.(ID, sessionFile(db), { waitMs });
				const ended = performance.now();
				if (answeredAt === undefined) {
					throw new Error(
						"UNKNOWN: the claim sent no read of the session's header, so this row says nothing about one",
					);
				}
				console.log(
					`acquire whose claim's header read answered ${Math.round(answeredAt - started)} ms in: refused ${Math.round(ended - answeredAt)} ms after that answer`,
				);
				expect({
					taken: taken ?? null,
					refusedAfterTheRead: ended - answeredAt < LOCK_SLACK_MS,
					holderStillInsideItsWrite: stalled.inside(),
				}).toEqual({ taken: null, refusedAfterTheRead: true, holderStillInsideItsWrite: true });
			} finally {
				await stalled.finish();
			}
		}, 60_000);

		// The holder lookup after a refused claim is part of the acquire's wait. A claim behind a holder stalled inside
		// a write runs out the wait in its lock bound; an ACCESS EXCLUSIVE lock queued behind the holder's then held the
		// lookup that followed for as long as it stayed queued, past the wait (7.45 s against 3 s).
		for (const queued of [false, true]) {
			it.skipIf(adapter !== "postgres")(
				`refuses an acquire behind a holder stalled inside a write within its wait, ${queued ? "with" : "without"} an ACCESS EXCLUSIVE lock queued behind the holder`,
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const outside = new SQL(url ?? "", { max: 2 });
					const waiter = await outside.reserve();
					const [identity] = (await waiter.unsafe("SELECT pg_catalog.pg_backend_pid() AS pid")) as Array<{
						pid: number;
					}>;
					// Opened first: the store's open reads the lease table, which the queued lock would hold.
					const other = await db.open({ lease: STILL });
					const stalled = await stallHolderInsideAWrite(db, { stale: false, holdMs: 20_000 });
					let lock: Promise<unknown> = Promise.resolve();
					// The queued lock is let go 8 s in, so the row ends where a lookup outside the wait would wait for it.
					let letGo: Timer | undefined;
					const cancel = () => outside.unsafe("SELECT pg_catalog.pg_cancel_backend($1)", [identity?.pid]);
					try {
						if (queued) {
							await waiter.unsafe("BEGIN");
							lock = waiter.unsafe(`LOCK TABLE ${db.leaseTable} IN ACCESS EXCLUSIVE MODE`).catch(error => error);
							await until(
								async () =>
									(
										await outside.unsafe(
											"SELECT 1 FROM pg_catalog.pg_stat_activity WHERE pid = $1 AND wait_event_type = 'Lock'",
											[identity?.pid],
										)
									).length === 1,
								3000,
								{ what: "the ACCESS EXCLUSIVE lock to queue behind the holder" },
							);
							letGo = setTimeout(() => void cancel().catch(() => undefined), 8000);
						}
						const started = performance.now();
						const taken = await other.acquireSessionClaim?.(ID, sessionFile(db), { waitMs: 3000 });
						const elapsedMs = performance.now() - started;
						console.log(
							`acquire behind a stalled holder, lock queued ${queued}: refused after ${Math.round(elapsedMs)} ms`,
						);
						expect({
							taken: taken ?? null,
							withinWait: elapsedMs < 3000 + LOCK_SLACK_MS,
							holderStillInsideItsWrite: stalled.inside(),
						}).toEqual({ taken: null, withinWait: true, holderStillInsideItsWrite: true });
					} finally {
						clearTimeout(letGo);
						if (queued) await cancel().catch(() => undefined);
						await lock;
						await waiter.unsafe("ROLLBACK").catch(() => undefined);
						await outside.close({ timeout: 0 });
						await stalled.finish();
					}
				},
				60_000,
			);
		}

		// A lookup that starts with time left and then waits for a lock on the lease table: the server ends it when the
		// wait runs out (PostgreSQL's statement_timeout, MySQL's max_execution_time, MariaDB's max_statement_time).
		it("refuses an acquire within its wait while its holder lookup waits for a lock on the lease table", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const postgres = adapter === "postgres";
			const holder = await db.open({ lease: STILL });
			const release = await holder.acquireSessionClaim?.(ID, sessionFile(db));
			let paused: PausedLookup | undefined;
			const other = await db.open({
				lease: STILL,
				wrap: client => {
					paused = pausedLookup(client, db.leaseTable);
					return paused.client;
				},
			});
			if (!paused) throw new Error("UNKNOWN: the store's client was not wrapped");
			const outside = new SQL(url ?? "", { max: 2 });
			const locker = await outside.reserve();
			let locked = false;
			const unlock = async (): Promise<void> => {
				if (!locked) return;
				locked = false;
				await locker.unsafe(postgres ? "ROLLBACK" : "UNLOCK TABLES");
			};
			// The lock is let go 8 s in, so the row ends where a lookup outside the wait would wait for it.
			let letGo: Timer | undefined;
			try {
				const started = performance.now();
				const acquiring = other.acquireSessionClaim?.(ID, sessionFile(db), { waitMs: 3000 });
				if (!acquiring) throw new Error("UNKNOWN: the store claims no session");
				if (
					(await Promise.race([paused.reached.then(() => "paused"), acquiring.then(() => "ended")])) !== "paused"
				) {
					throw new Error(
						"UNKNOWN: the acquire ended before its holder lookup, so this row says nothing about it",
					);
				}
				if (postgres) {
					await locker.unsafe("BEGIN");
					await locker.unsafe(`LOCK TABLE ${db.leaseTable} IN ACCESS EXCLUSIVE MODE`);
				} else {
					await locker.unsafe(`LOCK TABLES ${db.leaseTable} WRITE`);
				}
				locked = true;
				letGo = setTimeout(
					() => void unlock().catch(() => undefined),
					Math.max(0, 8000 - (performance.now() - started)),
				);
				paused.go();
				// The lookup is seen waiting for the lock: else this row says nothing about a lookup that waits.
				await until(
					async () =>
						(postgres
							? await outside.unsafe(
									"SELECT 1 FROM pg_catalog.pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%host, pid, CASE WHEN%'",
								)
							: await outside.unsafe(
									"SELECT 1 FROM information_schema.PROCESSLIST WHERE STATE LIKE '%metadata lock%' AND INFO LIKE '%host, pid, CASE WHEN%'",
								)
						).length === 1,
					2000,
					{ what: "the holder lookup to wait for the lock on the lease table" },
				);
				const taken = await acquiring;
				const elapsedMs = performance.now() - started;
				console.log(`acquire whose holder lookup waits for a lock: refused after ${Math.round(elapsedMs)} ms`);
				expect({ taken: taken ?? null, withinWait: elapsedMs < 3000 + LOCK_SLACK_MS }).toEqual({
					taken: null,
					withinWait: true,
				});
			} finally {
				clearTimeout(letGo);
				paused.go();
				await unlock().catch(() => undefined);
				await outside.close({ timeout: 0 });
				release?.();
				await holder.drain();
			}
		}, 60_000);

		// The wait for a connection of the store's pool is part of the acquire's wait too, and a connection that comes
		// after it goes back to the pool, nothing sent on it. With the pool's one connection held 2.4 s from the
		// refused claim, and a 1 s wait, the lookup's bound was counted from after that wait: PostgreSQL sent the lookup
		// at 2,408 ms and answered at 2,409 ms, MySQL and MariaDB answered at 2,403 ms.
		for (const past of [false, true]) {
			it(`refuses an acquire within its wait while its holder lookup waits for the store's one pool connection, ${past ? "held past" : "given back inside"} the wait`, async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const holder = await db.open({ lease: STILL });
				const release = await holder.acquireSessionClaim?.(ID, sessionFile(db));
				if (!release) throw new Error("UNKNOWN: the holder did not take the session");
				let pool: PoolTakenAfterRefusal | undefined;
				const other = await db.open({
					lease: STILL,
					poolMax: 1,
					wrap: client => {
						pool = poolTakenAfterRefusal(client, db.leaseTable, adapter);
						return pool.client;
					},
				});
				if (!pool) throw new Error("UNKNOWN: the store's client was not wrapped");
				const waitMs = 1000;
				try {
					const started = performance.now();
					let answeredAt = 0;
					const acquiring = other.acquireSessionClaim?.(ID, sessionFile(db), { waitMs });
					if (!acquiring) throw new Error("UNKNOWN: the store claims no session");
					const answered = acquiring.then(taken => {
						answeredAt = performance.now();
						return taken;
					});
					if (
						(await Promise.race([pool.taken.then(() => "taken"), Bun.sleep(850).then(() => "not")])) !== "taken"
					) {
						throw new Error(
							"UNKNOWN: no claim ended with the pool's connection taken, so this row says nothing about a lookup that waits for it",
						);
					}
					await Bun.sleep(past ? 2400 : 25);
					pool.free();
					const taken = await answered;
					taken?.();
					// A lookup sent late, after the answer, is still seen.
					await Bun.sleep(150);
					const elapsedMs = answeredAt - started;
					const sentMs = pool.lookups.map(at => Math.round(at - started));
					console.log(
						`acquire whose holder lookup waits for the pool, ${past ? "held past" : "given back inside"} its wait: refused after ${Math.round(elapsedMs)} ms; lookups sent at ${JSON.stringify(sentMs)} ms`,
					);
					if (!past && sentMs.length === 0) {
						throw new Error("UNKNOWN: the pool was given back inside the wait and no holder lookup was sent");
					}
					// Given back inside the wait, the lookup finds the holder and the acquire claims once more when the
					// wait ends, a round of statements that no lock wait bounds: on a busy node that round took 1.9 s
					// (refused at 2,949 ms, the lookup sent at 30 ms), so that case has the file's lock slack. Held past
					// the wait, nothing is sent after it.
					expect({
						taken: taken ?? null,
						withinWait: elapsedMs < waitMs + (past ? 750 : LOCK_SLACK_MS),
						sentPastWait: sentMs.some(at => at > waitMs + 750),
					}).toEqual({ taken: null, withinWait: true, sentPastWait: false });
				} finally {
					pool.free();
					release();
					await holder.drain();
				}
			}, 30_000);
		}

		// The same, the lease table locked as the pool's connection comes back 2 s into a 3 s wait: the lookup then
		// waits for the lock, and the server ends it when what was left of the wait runs out. With the bound counted
		// from before the wait for the pool, MySQL answered at 5,005 ms and MariaDB at 5,002 ms.
		it("refuses an acquire within its wait while its holder lookup waits for the store's one pool connection, then for a lock on the lease table", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const postgres = adapter === "postgres";
			const holder = await db.open({ lease: STILL });
			const release = await holder.acquireSessionClaim?.(ID, sessionFile(db));
			if (!release) throw new Error("UNKNOWN: the holder did not take the session");
			let pool: PoolTakenAfterRefusal | undefined;
			const other = await db.open({
				lease: STILL,
				poolMax: 1,
				wrap: client => {
					pool = poolTakenAfterRefusal(client, db.leaseTable, adapter);
					return pool.client;
				},
			});
			if (!pool) throw new Error("UNKNOWN: the store's client was not wrapped");
			const outside = new SQL(url ?? "", { max: 2 });
			const locker = await outside.reserve();
			let locked = false;
			const unlock = async (): Promise<void> => {
				if (!locked) return;
				locked = false;
				await locker.unsafe(postgres ? "ROLLBACK" : "UNLOCK TABLES");
			};
			// The lock is let go 9 s in, so the row ends where a lookup bounded from before the pool's wait would end.
			let letGo: Timer | undefined;
			try {
				const started = performance.now();
				const acquiring = other.acquireSessionClaim?.(ID, sessionFile(db), { waitMs: 3000 });
				if (!acquiring) throw new Error("UNKNOWN: the store claims no session");
				if ((await Promise.race([pool.taken.then(() => "taken"), acquiring.then(() => "ended")])) !== "taken") {
					throw new Error("UNKNOWN: the acquire ended before the pool's connection was taken");
				}
				if (postgres) {
					await locker.unsafe("BEGIN");
					await locker.unsafe(`LOCK TABLE ${db.leaseTable} IN ACCESS EXCLUSIVE MODE`);
				} else {
					await locker.unsafe(`LOCK TABLES ${db.leaseTable} WRITE`);
				}
				locked = true;
				letGo = setTimeout(
					() => void unlock().catch(() => undefined),
					Math.max(0, 9000 - (performance.now() - started)),
				);
				await Bun.sleep(Math.max(0, 2000 - (performance.now() - started)));
				pool.free();
				// The lookup is seen waiting for the lock: else this row says nothing about a lookup that waits.
				const waited = await until(
					async () =>
						(postgres
							? await outside.unsafe(
									"SELECT 1 FROM pg_catalog.pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%host, pid, CASE WHEN%'",
								)
							: await outside.unsafe(
									"SELECT 1 FROM information_schema.PROCESSLIST WHERE STATE LIKE '%metadata lock%' AND INFO LIKE '%host, pid, CASE WHEN%'",
								)
						).length === 1,
					2000,
					{ what: "the holder lookup to wait for the lock on the lease table", pollMs: 10 },
				).then(
					() => true,
					() => false,
				);
				const taken = await acquiring;
				const elapsedMs = performance.now() - started;
				console.log(
					`acquire whose holder lookup waits for the pool, then for a lock: refused after ${Math.round(elapsedMs)} ms; lookup seen waiting for the lock: ${waited}`,
				);
				if (!waited)
					throw new Error("UNKNOWN: the holder lookup was never seen waiting for the lock on the lease table");
				expect({ taken: taken ?? null, withinWait: elapsedMs < 3000 + 750 }).toEqual({
					taken: null,
					withinWait: true,
				});
			} finally {
				clearTimeout(letGo);
				pool.free();
				await unlock().catch(() => undefined);
				await outside.close({ timeout: 0 });
				release();
				await holder.drain();
			}
		}, 60_000);

		// Each holder lookup sends its bound as a value, on one text. A server keeps a prepared statement for each text
		// a connection sent, as long as the connection lives, and `max_prepared_stmt_count` counts every connection's:
		// with the bound in the text, 41 lookups of 41 texts took the server's count from 5 to 48.
		it.skipIf(adapter !== "mysql")(
			"keeps the server's prepared statements flat over holder lookups with different time left",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const holder = await db.open({ lease: STILL });
				const release = await holder.acquireSessionClaim?.(ID, sessionFile(db));
				if (!release) throw new Error("UNKNOWN: the holder did not take the session");
				const lookup = new RegExp(`host, pid, CASE WHEN .* FROM ${db.leaseTable} WHERE session_id`);
				let lookups = 0;
				const counted = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
					unsafe(query, values) {
						if (lookup.test(query)) lookups++;
						return executor.unsafe(query, values);
					},
				});
				const other = await db.open({
					lease: STILL,
					poolMax: 1,
					wrap: client => ({
						options: client.options,
						unsafe: (query, values) => counted(client).unsafe(query, values),
						transaction: callback => client.transaction(transaction => callback(counted(transaction))),
						end: () => client.end?.() ?? Promise.resolve(),
						...reserveWrapped(client, counted),
					}),
				});
				const outside = new SQL(url ?? "", { max: 1 });
				const count = async (): Promise<number> =>
					Number(
						(
							(await outside.unsafe("SHOW GLOBAL STATUS LIKE 'Prepared_stmt_count'")) as Array<{
								Value: unknown;
							}>
						)[0]?.Value,
					);
				try {
					// One acquire first, so each text the claim and the lookup send is prepared once before the count.
					if (await other.acquireSessionClaim?.(ID, sessionFile(db), { waitMs: 300 })) {
						throw new Error("UNKNOWN: an acquire took a session another store holds");
					}
					lookups = 0;
					const before = await count();
					for (let i = 0; i < 40; i++) {
						if (await other.acquireSessionClaim?.(ID, sessionFile(db), { waitMs: 40 + 17 * i })) {
							throw new Error("UNKNOWN: an acquire took a session another store holds");
						}
					}
					const after = await count();
					// The controls, on a connection of their own: 40 texts add about 40, one text sent 40 times about 1.
					const probe = new SQL(url ?? "", { max: 1 });
					let texts = 0;
					let oneText = 0;
					try {
						const p0 = await count();
						for (let i = 0; i < 40; i++) await probe.unsafe(`SELECT /* t${5000 + i} */ ? AS x`, [i]);
						const p1 = await count();
						for (let i = 0; i < 40; i++) await probe.unsafe("SELECT ? AS y", [i]);
						texts = p1 - p0;
						oneText = (await count()) - p1;
					} finally {
						await probe.close({ timeout: 0 });
					}
					console.log(
						`prepared statements over ${lookups} holder lookups: ${before} -> ${after}; 40 texts added ${texts}, one text 40 times added ${oneText}`,
					);
					if (texts < 35)
						throw new Error(`UNKNOWN: 40 texts on one connection moved the server's count by ${texts}`);
					if (oneText > 2)
						throw new Error(`UNKNOWN: one text sent 40 times moved the server's count by ${oneText}`);
					if (lookups < 20) throw new Error(`UNKNOWN: the 40 acquires sent only ${lookups} holder lookups`);
					expect({ added: after - before <= 2 }).toEqual({ added: true });
				} finally {
					await outside.close({ timeout: 0 });
					release();
					await holder.drain();
				}
			},
			120_000,
		);

		it("keeps an open's 35 s wait behind a holder stalled inside a write", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const stalled = await stallHolderInsideAWrite(db, {
				stale: false,
				holdMs: SESSION_OPEN_CLAIM_WAIT_MS + 10_000,
			});
			try {
				const other = await db.open({ lease: STILL });
				const started = performance.now();
				const taken = await other.acquireSessionClaim?.(ID, sessionFile(db), {
					waitMs: SESSION_OPEN_CLAIM_WAIT_MS,
				});
				const elapsedMs = performance.now() - started;
				expect({
					taken: taken ?? null,
					withinWait: elapsedMs < SESSION_OPEN_CLAIM_WAIT_MS + LOCK_SLACK_MS,
				}).toEqual({
					taken: null,
					withinWait: true,
				});
			} finally {
				await stalled.finish();
			}
		}, 90_000);

		it("makes a claim wait for a write in flight from a store that holds no claim on the session", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			let gate: GatedClient | undefined;
			const writer = await db.open({
				lease: STILL,
				wrap: client => {
					gate = gatedClient(client, foreignFence(db));
					return gate.client;
				},
			});
			if (!gate) throw new Error("the writer's client was not gated");
			const file = sessionFile(db);
			gate.close();
			const written = writer.writeText(file, transcript(ID, "a write without a claim"));
			// The write found no fresh lease of the session and is still open; it is let go in 3 s.
			await gate.paused();
			let letGoAt = Number.POSITIVE_INFINITY;
			setTimeout(() => {
				letGoAt = performance.now();
				gate?.open();
			}, 3000);
			const claimer = await db.open({ lease: STILL });
			const release = await claimer.acquireSessionClaim?.(ID, file, { waitMs: 10_000 });
			const claimedAt = performance.now();
			await written;
			// The claim waits for the write: it can answer only once the write may commit.
			expect({ held: typeof release, claimedAfterTheWriteWasLetGo: claimedAt >= letGoAt }).toEqual({
				held: "function",
				claimedAfterTheWriteWasLetGo: true,
			});
			release?.();
		}, 30_000);

		// The row's two sets of tables are made before it and dropped after it, under a bound of their own
		// ({@link TABLES_BOUND_MS}), and the claimer's store opens before the write is held. The claim must answer
		// inside the row's 4 s window, and a store's first open makes its tables, which on a node busy with I/O
		// waited on the disk for seconds (a 5.25 s sample failed here, 20261228T034149Z-74316f78-f3e6).
		describe("with its tables made before it", () => {
			const tables = new RowTables(`lease rows (${adapter}) > keeps two lease tables apart`, TABLES_BOUND_MS);
			let db: LeaseDb;
			let elsewhere: LeaseDb;
			beforeEach(
				() =>
					tables.make(async open => {
						db = await open(adapter, url ?? "");
						// Another session and lease table on the same database, as a second deployment would have.
						elsewhere = await open(adapter, url ?? "");
						await db.open({ lease: STILL });
						await elsewhere.open({ lease: STILL });
					}),
				tables.hookMs,
			);
			afterEach(() => tables.drop(), tables.hookMs);

			it("keeps two lease tables apart: a write in flight under one table's lease makes no claim of the same session id under another wait", async () => {
				let gate: GatedClient | undefined;
				const writer = await db.open({
					lease: STILL,
					wrap: client => {
						gate = gatedClient(client, foreignFence(db));
						return gate.client;
					},
				});
				if (!gate) throw new Error("the writer's client was not gated");
				const claimer = await elsewhere.open({ lease: STILL });
				gate.close();
				const written = writer.writeText(sessionFile(db), transcript(ID, "a write without a claim"));
				// The write found no fresh lease of the session in its table and holds its transaction open for 4 s.
				await gate.paused();
				let letGoAt = Number.POSITIVE_INFINITY;
				setTimeout(() => {
					letGoAt = performance.now();
					gate?.open();
				}, 4000);
				const release = await claimer.acquireSessionClaim?.(ID, sessionFile(elsewhere), { waitMs: 3000 });
				const claimedAt = performance.now();
				await written;
				// The same session id under the other table is another lease: the claim neither waits nor is refused.
				expect({
					held: release === null ? "refused" : typeof release,
					claimedBeforeTheWriteWasLetGo: claimedAt < letGoAt,
				}).toEqual({
					held: "function",
					claimedBeforeTheWriteWasLetGo: true,
				});
				release?.();
			}, 30_000);
		});

		// PostgreSQL folds an unquoted name to lower case, so `omp_x` and `OMP_X` are one table. On MySQL and MariaDB the
		// server's lower_case_table_names decides, and the claim and the fence lock the lease row itself.
		for (const spelling of ["the same", "upper case"] as const) {
			it.skipIf(adapter !== "postgres")(
				`makes a claim wait for a write in flight from a store that names the same lease table, spelled in ${spelling}`,
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const leaseTable = spelling === "upper case" ? db.leaseTable.toUpperCase() : db.leaseTable;
					let gate: GatedClient | undefined;
					const writer = await db.open({
						lease: STILL,
						wrap: client => {
							gate = gatedClient(client, foreignFence(db));
							return gate.client;
						},
					});
					if (!gate) throw new Error("the writer's client was not gated");
					const claimer = await db.open({ lease: STILL, leaseTable });
					const [{ tables }] = (await db.sql(
						"SELECT count(*)::int AS tables FROM pg_catalog.pg_class WHERE relname IN (@1, @2) AND relkind = 'r'",
						[db.leaseTable, leaseTable],
					)) as Array<{ tables: number }>;
					const file = sessionFile(db);
					gate.close();
					const written = writer.writeText(file, transcript(ID, "a write without a claim"));
					// The write found no fresh lease of the session and is still open; it is let go in 3 s.
					await gate.paused();
					let letGoAt = Number.POSITIVE_INFINITY;
					setTimeout(() => {
						letGoAt = performance.now();
						gate?.open();
					}, 3000);
					const release = await claimer.acquireSessionClaim?.(ID, file, { waitMs: 10_000 });
					const claimedAt = performance.now();
					await written;
					// Both stores use one physical table, and the claim waits for the write as it would under one spelling.
					expect({
						physicalLeaseTables: tables,
						held: release === null ? "refused" : typeof release,
						claimedAfterTheWriteWasLetGo: claimedAt >= letGoAt,
					}).toEqual({
						physicalLeaseTables: 1,
						held: "function",
						claimedAfterTheWriteWasLetGo: true,
					});
					release?.();
				},
				30_000,
			);
		}

		// Start-up's table check picks out the lease table among the store's tables; the pick must not depend on how the
		// name is spelled, or a lease table that names the session table is checked for the lease's index twice.
		for (const spelling of ["the same", "upper case"] as const) {
			it.skipIf(adapter !== "postgres")(
				`refuses to start on a lease table that names the session table, spelled in ${spelling}, naming its missing holder index once`,
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					await (await db.open()).drain();
					const leaseTable = spelling === "upper case" ? db.table.toUpperCase() : db.table;
					const refused = String(await rejection(db.open({ leaseTable, createTable: false })));
					expect({
						byTheTableCheck: refused.includes("The store starts only on tables as"),
						holderIndexProblems: refused.split("no index on column holder").length - 1,
					}).toEqual({ byTheTableCheck: true, holderIndexProblems: 1 });
				},
			);
		}

		// The row's tables are made before it and dropped after it (see {@link RowTables}). On MySQL the claim waits out
		// the write's 10 s hold, and a store's first open and the disposal waited on the disk for seconds a table inside
		// the row's 60 s (one sample took 45.9 s, 20261228T131107Z-0bad5ff6-07b9).
		describe("with its tables made before the stalled write", () => {
			const tables = new RowTables(
				`lease rows (${adapter}) > bounds a claim behind a stalled write`,
				TABLES_BOUND_MS,
			);
			let db: LeaseDb;
			beforeEach(
				() =>
					tables.make(async open => {
						db = await open(adapter, url ?? "");
						await db.open({ lease: STILL });
					}),
				tables.hookMs,
			);
			afterEach(() => tables.drop(), tables.hookMs);

			it("bounds a claim behind a stalled write from a store that holds no claim by its wait, except on MySQL, which bounds no INSERT", async () => {
				const holdMs = 10_000;
				const waitMs = 3000;
				let gate: GatedClient | undefined;
				const writer = await db.open({
					lease: STILL,
					wrap: client => {
						gate = gatedClient(client, foreignFence(db));
						return gate.client;
					},
				});
				if (!gate) throw new Error("the writer's client was not gated");
				const file = sessionFile(db);
				gate.close();
				const written = writer.writeText(file, transcript(ID, "a write without a claim"));
				// The write found no fresh lease of the session and stays open for 10 s.
				await gate.paused();
				const stalledAt = performance.now();
				let letGoAt = Number.POSITIVE_INFINITY;
				setTimeout(() => {
					letGoAt = performance.now();
					gate?.open();
				}, holdMs);
				const claimer = await db.open({ lease: STILL });
				const release = await claimer.acquireSessionClaim?.(ID, file, { waitMs });
				const answeredAt = performance.now();
				await written;
				const outcome = {
					held: release === null ? "refused" : typeof release,
					answeredWithinWait: answeredAt - stalledAt < waitMs + LOCK_SLACK_MS,
					answeredAfterTheWriteWasLetGo: answeredAt >= letGoAt,
				};
				if (db.server === "mysql") {
					// MySQL has no statement-scoped bound for an INSERT's lock wait: the
					// claim's insert waits for the write's gap lock, then claims.
					expect(outcome).toEqual({
						held: "function",
						answeredWithinWait: false,
						answeredAfterTheWriteWasLetGo: true,
					});
				} else {
					// Refused once the wait ends, the session held by the other process.
					expect(outcome).toEqual({
						held: "refused",
						answeredWithinWait: true,
						answeredAfterTheWriteWasLetGo: false,
					});
				}
				release?.();
			}, 60_000);
		});

		// The row's tables are made before it and dropped after it (see {@link RowTables}), so its 30 s holds the fence's
		// lock wait and not a store's first open: one copy ran out the 30 s with no other sign, while the store's first
		// open took up to 13.8 s on a node busy with I/O (20261229T015252Z-1297e492-32d9, 20261229T041119Z-1729d404-4828).
		describe("with its tables made before the locked write", () => {
			const tables = new RowTables(
				`lease rows (${adapter}) > refuses a write past the fence's lock bound`,
				TABLES_BOUND_MS,
			);
			let db: LeaseDb;
			beforeEach(
				() =>
					tables.make(async open => {
						db = await open(adapter, url ?? "");
						await db.open({ lease: STILL });
					}),
				tables.hookMs,
			);
			afterEach(() => tables.drop(), tables.hookMs);

			it(`refuses a write past the fence's lock bound and ${adapter === "postgres" ? "keeps" : "loses"} the claim`, async () => {
				const storage = await db.open({ lease: STILL });
				const file = sessionFile(db);
				const release = await storage.acquireSessionClaim?.(ID, file);
				await storage.writeText(file, transcript(ID, "before"));
				await storage.drain();
				const unlock = await db.lockLeaseRow(ID);
				let outcome: unknown;
				let elapsedMs = 0;
				try {
					const started = performance.now();
					outcome = await Promise.race([
						storage.writeText(file, transcript(ID, "while the row is locked")).then(
							() => "written",
							(err: unknown) => err,
						),
						Bun.sleep(10_000).then(() => "still waiting"),
					]);
					elapsedMs = performance.now() - started;
				} finally {
					await unlock();
				}
				expect({
					refused:
						adapter === "postgres" ? isSessionStoreOutage(outcome) : outcome instanceof SessionLeaseLostError,
					withinBound: elapsedMs < LOCK_SLACK_MS,
					lost: storage.sessionClaimLost?.(ID),
				}).toEqual({ refused: true, withinBound: true, lost: adapter !== "postgres" });
				if (adapter === "postgres") expect(outcome).toMatchObject({ cause: { errno: "55P03" } });
				await storage.drain().catch(() => undefined);
				expect((await db.row(file))?.content).toBe(transcript(ID, "before"));
				release?.();
			}, 30_000);
		});

		it.skipIf(adapter !== "postgres")(
			"opens, claims, heartbeats, writes and releases as a login that owns none of the tables",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const role = `lease_agent_${process.pid}`;
				const parts = `${db.table}_parts`;
				const blobs = `${db.table}_blobs`;
				const refs = `${db.table}_refs`;
				// The owner makes the tables and the indexes from docs/session.md; the agent login
				// gets CREATE on the schema and row DML on the five tables, nothing more.
				for (const statement of [
					`CREATE TABLE ${db.table} (path TEXT PRIMARY KEY, content TEXT NOT NULL, mtime_ms BIGINT NOT NULL, ` +
						"title TEXT, title_source TEXT, title_updated_at TEXT, byte_len BIGINT)",
					`CREATE TABLE ${parts} (path TEXT NOT NULL, start_offset BIGINT NOT NULL, content TEXT NOT NULL, ` +
						"PRIMARY KEY (path, start_offset))",
					`CREATE TABLE ${blobs} (sha256 TEXT PRIMARY KEY, content BYTEA NOT NULL, byte_len BIGINT NOT NULL, ` +
						"mime_type TEXT, created_ms BIGINT NOT NULL)",
					`CREATE TABLE ${refs} (path TEXT NOT NULL, sha256 TEXT NOT NULL, PRIMARY KEY (path, sha256))`,
					`CREATE INDEX ${db.table}_rhash ON ${refs} (sha256)`,
					`CREATE TABLE ${db.leaseTable} (session_id TEXT PRIMARY KEY, holder TEXT NOT NULL, host TEXT NOT NULL, ` +
						"pid BIGINT NOT NULL, acquired_at BIGINT NOT NULL, heartbeat_at BIGINT NOT NULL)",
					`CREATE INDEX ${db.leaseTable}_holder ON ${db.leaseTable} (holder)`,
					`CREATE ROLE ${role} LOGIN`,
					`GRANT USAGE, CREATE ON SCHEMA public TO ${role}`,
					`GRANT SELECT, INSERT, UPDATE, DELETE ON ${db.table}, ${parts}, ${blobs}, ${refs}, ${db.leaseTable} TO ${role}`,
				]) {
					await db.sql(statement);
				}
				const agentUrl = new URL(db.dsn);
				agentUrl.username = role;
				const client = new SQL(agentUrl.toString());
				try {
					const storage = await SqlSessionStorage.create({
						client,
						table: db.table,
						leaseTable: db.leaseTable,
						claims: true,
						lease: SHORT,
					});
					const file = sessionFile(db);
					const release = await storage.acquireSessionClaim?.(ID, file);
					expect(release).toBeFunction();
					await storage.writeText(file, transcript(ID, "written by the agent login"));
					await storage.drain();
					expect((await db.row(file))?.content).toContain("written by the agent login");
					await db.ageLease(ID, SHORT.expiryMs);
					await until(async () => ((await db.leases(ID))[0]?.ageMs ?? Number.POSITIVE_INFINITY) < SHORT.expiryMs);
					release?.();
					await storage.drain();
					expect(await db.leases(ID)).toEqual([]);
				} finally {
					await client.end();
					await dropSessionStoreTables({ unsafe: query => db.sql(query) }, db.table, db.leaseTable);
					await db.sql(`REVOKE ALL ON SCHEMA public FROM ${role}`);
					await db.sql(`DROP ROLE IF EXISTS ${role}`);
				}
			},
			30_000,
		);

		it.skipIf(adapter !== "mysql")(
			"opens with the id table, claims, heartbeats, writes, finds the session by id and releases as a MySQL user with row access and CREATE on the six tables and no ALTER or INDEX",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const user = `lease_agent_${process.pid}`;
				// The user is made for the host the server sees for this client (USER()'s host part), not '%': an
				// account at a more specific host, such as MariaDB's anonymous ''@'localhost' that mariadb-install-db
				// makes, outranks 'user'@'%' (MySQL manual, "Access Control, Stage 1: Connection Verification").
				const [seen] = (await db.sql("SELECT SUBSTRING_INDEX(USER(), '@', -1) AS host")) as Array<{ host: string }>;
				const account = `'${user}'@'${String(seen?.host).replaceAll("'", "''")}'`;
				// A fresh secret per run, so no fixed credential sits in the test.
				const secret = Bun.randomUUIDv7();
				const parts = `${db.table}_parts`;
				const blobs = `${db.table}_blobs`;
				const refs = `${db.table}_refs`;
				const ids = `${db.table}_ids`;
				const options = " ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin";
				// Another user makes the six tables and their indexes from docs/session.md, the id table with its
				// session_id index among them; this user gets row access and CREATE on each, and neither ALTER nor
				// INDEX, so the server refuses any statement that needs one. (Start-up looks first and sends a
				// table that is there no CREATE TABLE, but for the id table, whose statement it sends anyway.)
				for (const statement of [
					`CREATE TABLE ${db.table} (path VARCHAR(512) NOT NULL PRIMARY KEY, content LONGTEXT NOT NULL, ` +
						"mtime_ms BIGINT NOT NULL, title TEXT NULL, title_source VARCHAR(16) NULL, " +
						`title_updated_at VARCHAR(64) NULL, byte_len BIGINT NULL)${options}`,
					`CREATE TABLE ${parts} (path VARCHAR(512) NOT NULL, start_offset BIGINT NOT NULL, ` +
						`content LONGTEXT NOT NULL, PRIMARY KEY (path, start_offset))${options}`,
					`CREATE TABLE ${blobs} (sha256 CHAR(64) NOT NULL PRIMARY KEY, content LONGBLOB NOT NULL, ` +
						`byte_len BIGINT NOT NULL, mime_type VARCHAR(127) NULL, created_ms BIGINT NOT NULL)${options}`,
					`CREATE TABLE ${refs} (path VARCHAR(512) NOT NULL, sha256 CHAR(64) NOT NULL, ` +
						`PRIMARY KEY (path, sha256), INDEX ${db.table}_rhash (sha256))${options}`,
					`CREATE TABLE ${ids} (path VARCHAR(512) NOT NULL PRIMARY KEY, session_id VARCHAR(255) NOT NULL, ` +
						`INDEX ${db.table}_sid (session_id))${options}`,
					`CREATE TABLE ${db.leaseTable} (session_id VARCHAR(512) NOT NULL PRIMARY KEY, holder VARCHAR(64) NOT NULL, ` +
						"host VARCHAR(255) NOT NULL, pid BIGINT NOT NULL, acquired_at BIGINT NOT NULL, " +
						`heartbeat_at BIGINT NOT NULL, INDEX ${db.leaseTable}_holder (holder))${options}`,
					`CREATE USER ${account} IDENTIFIED BY '${secret}'`,
					...[db.table, parts, blobs, refs, ids, db.leaseTable].map(
						table => `GRANT SELECT, INSERT, UPDATE, DELETE, CREATE ON ${table} TO ${account}`,
					),
				]) {
					await db.sql(statement);
				}
				const agentUrl = new URL(db.dsn);
				agentUrl.username = user;
				agentUrl.password = secret;
				// The user is made with a password (caching_sha2_password on MySQL 8), whose first login over a
				// connection without TLS needs the server's RSA key: this disposable login may fetch it.
				const client = new SQL(agentUrl.toString(), { allowPublicKeyRetrieval: true });
				try {
					const storage = await SqlSessionStorage.create({
						client,
						table: db.table,
						leaseTable: db.leaseTable,
						claims: true,
						lease: SHORT,
					});
					const file = sessionFile(db);
					const release = await storage.acquireSessionClaim?.(ID, file);
					expect(release).toBeFunction();
					await storage.writeText(file, transcript(ID, "written by the agent user"));
					await storage.drain();
					expect((await db.row(file))?.content).toContain("written by the agent user");
					// The id read finds the written session: a store that fell back to no-ids mode at start-up answers
					// undefined here.
					expect((await storage.findPathsById(ID))?.map(entry => entry.path)).toEqual([file]);
					await db.ageLease(ID, SHORT.expiryMs);
					await until(async () => ((await db.leases(ID))[0]?.ageMs ?? Number.POSITIVE_INFINITY) < SHORT.expiryMs);
					release?.();
					await storage.drain();
					expect(await db.leases(ID)).toEqual([]);
				} finally {
					await client.end();
					await dropSessionStoreTables({ unsafe: query => db.sql(query) }, db.table, db.leaseTable);
					await db.sql(`DROP USER IF EXISTS ${account}`);
				}
			},
			30_000,
		);

		// A claim the database could not answer holds nothing. If this regresses, an open whose claim statement met a
		// client error goes on as if it held the session: it skips the wait for another holder and the refusal after
		// it, and the error reaches the person only at the session's first write.
		it("tries an open's claim again within the start-up wait after a client error, and holds the lease", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const failures: ClaimFailures = { left: 0, failed: 0 };
			const storage = await db.open({ lease: STILL, wrap: client => failingClaims(client, db, failures) });
			const file = sessionFile(db);
			await storage.writeText(file, transcript(ID, "before"));
			await storage.drain();
			const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
			failures.left = 1;
			const outcome = await manager.claimOpenedSession({ waitMs: SESSION_OPEN_CLAIM_WAIT_MS }).then(
				() => "opened",
				(err: unknown) => err,
			);
			expect({
				outcome,
				failed: failures.failed,
				file: manager.getSessionFile(),
				leases: (await db.leases(ID)).map(lease => lease.pid),
			}).toEqual({ outcome: "opened", failed: 1, file, leases: [process.pid] });
			await manager.close();
		}, 30_000);

		it("refuses an open whose claim meets a client error until the wait ends, naming its codes, with nothing written", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const failures: ClaimFailures = { left: 0, failed: 0 };
			const storage = await db.open({ lease: STILL, wrap: client => failingClaims(client, db, failures) });
			const file = sessionFile(db);
			await storage.writeText(file, transcript(ID, "before"));
			await storage.drain();
			const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
			const waitMs = 3000;
			failures.left = Number.POSITIVE_INFINITY;
			const started = performance.now();
			const outcome = await manager.claimOpenedSession({ waitMs }).then(
				() => "opened",
				(err: unknown) => err,
			);
			const elapsedMs = performance.now() - started;
			failures.left = 0;
			const code = adapter === "postgres" ? "ERR_POSTGRES_CONNECTION_CLOSED" : "ERR_MYSQL_CONNECTION_CLOSED";
			expect({
				refusal: String(outcome),
				words: outcome instanceof Error ? heldDriverText(outcome) : undefined,
				printed: Bun.inspect(outcome, { depth: 8 }).includes(CLAIM_DRIVER_WORDS),
				triedAgain: failures.failed > 1,
				answeredOnceTheWaitEnded: elapsedMs >= waitMs && elapsedMs < waitMs + LOCK_SLACK_MS,
				content: (await db.row(file))?.content,
				leases: await db.leases(ID),
			}).toEqual({
				refusal: claimRefusal(ID, code),
				words: CLAIM_DRIVER_WORDS,
				printed: false,
				triedAgain: true,
				answeredOnceTheWaitEnded: true,
				content: transcript(ID, "before"),
				leases: [],
			});
			await manager.close().catch(() => undefined);
		}, 30_000);
	});
}

/**
 * The refusal a claim the database could not take rejects with, as `String()` prints it: `expiresInS` when the
 * lease row the claim may have written could not be deleted either.
 */
function claimRefusal(id: string, codes: string, expiresInS?: number): string {
	const head = `SessionClaimRefusedError: Session ${id} could not be claimed: the session database failed the claim (${codes})`;
	return expiresInS === undefined
		? `${head}. Nothing was written to the session; try again.`
		: `${head}, and the lease row it may have written could not be deleted: it expires by the lease clock within ` +
				`${expiresInS} s. Nothing was written to the session; try again once that row has expired.`;
}

/** The steps of a claim a {@link claimFaults} client fails, each while its count is above zero, and what it sent. */
interface ClaimFaults {
	/** Claim writes whose COMMIT runs, and then fails as if its answer was lost. */
	lost: number;
	/** Reads that confirm a claim whose outcome is unknown, failed unsent. */
	confirm: number;
	/** Deletes of a lease row, failed unsent. */
	release: number;
	/** Claim writes that ran, confirming reads sent, and deletes sent. */
	writes: number;
	confirms: number;
	deletes: number;
}

function noClaimFaults(): ClaimFaults {
	return { lost: 0, confirm: 0, release: 0, writes: 0, confirms: 0, deletes: 0 };
}

/**
 * `client`, which fails steps of a claim of `db`'s lease table with a closed connection's code, as a server that
 * ended the connection would: a claim write whose COMMIT ran (the reserved connection's `COMMIT` on PostgreSQL, the
 * transaction's end on MySQL and MariaDB) while `faults.lost` counts, the read that confirms a claim (`SELECT
 * session_id … WHERE holder IN`) while `faults.confirm` does, and the delete of a lease row while `faults.release`
 * does. Every other statement runs as it is.
 */
function claimFaults(client: SqlSessionStorageClient, db: LeaseDb, faults: ClaimFaults): SqlSessionStorageClient {
	const table = `(?:"[^"]+"\\.)?${db.leaseTable}`;
	const write = new RegExp(
		`^(?!.* WHERE 1 = 0$)(?:SET STATEMENT innodb_lock_wait_timeout = \\d+ FOR )?INSERT INTO ${table} `,
	);
	const confirm = new RegExp(`^SELECT session_id FROM ${table} WHERE holder IN `);
	const remove = new RegExp(`^DELETE FROM ${table} WHERE session_id = `);
	const code = db.adapter === "postgres" ? "ERR_POSTGRES_CONNECTION_CLOSED" : "ERR_MYSQL_CONNECTION_CLOSED";
	const closed = () => Object.assign(new Error(CLAIM_DRIVER_WORDS), { code });
	const loseAnswer = () => {
		if (faults.lost <= 0) return;
		faults.lost--;
		throw closed();
	};
	// `wrote` hears each claim write that ran, so the step that ends its transaction can lose the answer.
	const faulty = (executor: SqlSessionStorageTransaction, wrote: () => void): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			if (confirm.test(query)) {
				if (faults.confirm > 0) {
					faults.confirm--;
					throw closed();
				}
				faults.confirms++;
			}
			if (remove.test(query)) {
				if (faults.release > 0) {
					faults.release--;
					throw closed();
				}
				faults.deletes++;
			}
			const result = await executor.unsafe(query, values);
			if (write.test(query)) {
				faults.writes++;
				wrote();
			}
			return result;
		},
	});
	return {
		options: client.options,
		unsafe: faulty(client, () => {}).unsafe,
		async transaction(callback) {
			let claimed = false;
			const result = await client.transaction(transaction =>
				callback(
					faulty(transaction, () => {
						claimed = true;
					}),
				),
			);
			if (claimed) loseAnswer();
			return result;
		},
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, connection => {
			let claimed = false;
			const wrapped = faulty(connection, () => {
				claimed = true;
			});
			return {
				async unsafe(query, values) {
					const result = await wrapped.unsafe(query, values);
					if (query === "COMMIT" && claimed) {
						claimed = false;
						loseAnswer();
					}
					return result;
				},
			};
		}),
	};
}

/**
 * `client`, whose claim write of `db`'s lease table the database refuses with the codes of a missing privilege, as
 * Bun's client gives them: PostgreSQL's 42501, MySQL's and MariaDB's 1142 under SQLSTATE 42000.
 */
function refusingClaims(client: SqlSessionStorageClient, db: LeaseDb): SqlSessionStorageClient {
	const write = new RegExp(
		`^(?!.* WHERE 1 = 0$)(?:SET STATEMENT innodb_lock_wait_timeout = \\d+ FOR )?INSERT INTO (?:"[^"]+"\\.)?${db.leaseTable} `,
	);
	const codes =
		db.adapter === "postgres"
			? { name: "PostgresError", code: "ERR_POSTGRES_SERVER_ERROR", errno: "42501", severity: "ERROR" }
			: { name: "MySQLError", code: "ERR_MYSQL_SERVER_ERROR", errno: 1142, sqlState: "42000" };
	const refusing = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			if (write.test(query)) throw Object.assign(new Error(CLAIM_DRIVER_WORDS), codes);
			return executor.unsafe(query, values);
		},
	});
	return {
		options: client.options,
		unsafe: refusing(client).unsafe,
		transaction: callback => client.transaction(transaction => callback(refusing(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, refusing),
	};
}

/**
 * The ways a session is claimed with no wait for another holder, each run on the stored session at `file`: what a
 * run that claimed resolves to, read from its result and the store after it (`done`), and what that is.
 */
const NO_WAIT_PATHS: Array<{
	name: string;
	run(storage: SqlSessionStorage, file: string): Promise<unknown>;
	done(db: LeaseDb, file: string, result: unknown): Promise<unknown>;
	expected: unknown;
}> = [
	{
		name: "the automatic resume",
		async run(storage, file) {
			const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
			try {
				await manager.claimOpenedSession();
				return manager.getSessionFile() === file ? "kept its file and id" : "moved to a new id";
			} finally {
				await manager.close();
			}
		},
		async done(_db, _file, result) {
			return result;
		},
		expected: "kept its file and id",
	},
	{
		name: "a rename",
		async run(storage, file) {
			const before = defaultSessionStorage();
			setDefaultSessionStorage(storage);
			try {
				return await SessionManager.renameSessionTitle(file, "Renamed after an outage");
			} finally {
				setDefaultSessionStorage(before);
			}
		},
		async done(db, file, result) {
			return [result, (await db.row(file))?.content.includes("Renamed after an outage")];
		},
		expected: ["Renamed after an outage", true],
	},
	{
		name: "a delete",
		async run(storage, file) {
			await SessionManager.deleteSessionFile(file, storage);
			return "deleted";
		},
		async done(db, file, result) {
			return [result, await db.row(file)];
		},
		expected: ["deleted", undefined],
	},
	{
		name: "a move",
		async run(storage, file) {
			const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
			try {
				await manager.moveTo("/moved", path.join(path.dirname(path.dirname(file)), "-moved-"));
				return manager.getSessionFile();
			} finally {
				await manager.close();
			}
		},
		async done(db, file, result) {
			return [typeof result === "string" && result.includes(`${path.sep}-moved-${path.sep}`), await db.row(file)];
		},
		expected: [true, undefined],
	},
];

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	describe.skipIf(!url)(`SqlSessionStorage claims the database could not answer (${adapter})`, () => {
		const closedCode = adapter === "postgres" ? "ERR_POSTGRES_CONNECTION_CLOSED" : "ERR_MYSQL_CONNECTION_CLOSED";

		// A claim whose COMMIT ran holds the session. If this regresses, a claim whose answer was lost is refused while
		// its row stays, fresh, under a holder token nobody releases: another process finds the session held.
		it("holds a claim whose COMMIT ran but whose answer was lost, once a read on another connection finds its row; its release deletes the row and another store claims the session", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const file = sessionFile(db);
			const original = await db.open({ claims: false });
			await original.writeText(file, transcript(ID, "before"));
			await original.drain();
			const faults = noClaimFaults();
			const claimant = await db.open({ lease: STILL, wrap: client => claimFaults(client, db, faults) });
			const contender = await db.open({ lease: STILL });
			// Every claim write commits and loses its answer: only the read of the claim's own row can say it holds.
			faults.lost = Number.POSITIVE_INFINITY;
			const release = await claimant.acquireSessionClaim?.(ID, file).catch((err: unknown) => err);
			faults.lost = 0;
			const whileHeld = (await db.leases(ID)).map(lease => lease.pid);
			if (typeof release === "function") release();
			await claimant.drain();
			const afterRelease = await db.leases(ID);
			const next = await contender.acquireSessionClaim?.(ID, file);
			next?.();
			await contender.drain();
			expect({
				outcome: typeof release === "function" ? "held" : String(release),
				writes: faults.writes,
				confirms: faults.confirms,
				whileHeld,
				afterRelease,
				next: typeof next,
			}).toEqual({
				outcome: "held",
				writes: 1,
				confirms: 1,
				whileHeld: [process.pid],
				afterRelease: [],
				next: "function",
			});
		}, 30_000);

		// A claim the database could neither answer nor confirm leaves no row. If this regresses, the refused claim's
		// row stays fresh under a holder token nobody releases, and another process finds the session held.
		it("refuses a claim whose answer was lost when the read that would confirm it fails too, deleting its row by its holder token first", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const file = sessionFile(db);
			const original = await db.open({ claims: false });
			await original.writeText(file, transcript(ID, "before"));
			await original.drain();
			const faults = noClaimFaults();
			const claimant = await db.open({ lease: STILL, wrap: client => claimFaults(client, db, faults) });
			const contender = await db.open({ lease: STILL });
			faults.lost = 1;
			faults.confirm = 1;
			const refused = await rejection(claimant.acquireSessionClaim?.(ID, file) ?? Promise.resolve());
			// Read before any drain: the delete ran before the refusal.
			const leases = await db.leases(ID);
			const next = await contender.acquireSessionClaim?.(ID, file);
			next?.();
			await contender.drain();
			expect({
				refusal: String(refused),
				expiresInMs: refused instanceof Error ? Reflect.get(refused, "leaseExpiresInMs") : "not an error",
				printed: Bun.inspect(refused, { depth: 8 }).includes(CLAIM_DRIVER_WORDS),
				writes: faults.writes,
				deletes: faults.deletes,
				leases,
				next: typeof next,
			}).toEqual({
				refusal: claimRefusal(ID, closedCode),
				expiresInMs: undefined,
				printed: false,
				writes: 1,
				deletes: 1,
				leases: [],
				next: "function",
			});
		}, 30_000);

		// The refusal says when the row stays. If this regresses, the person is told to try again at once, and the
		// next process finds the session held by a row this one could not delete.
		it("says the lease row ages out by the lease clock when the read that would confirm a lost answer and the delete both fail", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const file = sessionFile(db);
			const original = await db.open({ claims: false });
			await original.writeText(file, transcript(ID, "before"));
			await original.drain();
			const faults = noClaimFaults();
			const claimant = await db.open({ lease: STILL, wrap: client => claimFaults(client, db, faults) });
			const contender = await db.open({ lease: STILL });
			faults.lost = 1;
			faults.confirm = 1;
			faults.release = 1;
			const refused = await rejection(claimant.acquireSessionClaim?.(ID, file) ?? Promise.resolve());
			const leases = (await db.leases(ID)).map(lease => lease.pid);
			const next = await contender.acquireSessionClaim?.(ID, file);
			next?.();
			expect({
				refusal: String(refused),
				expiresInMs: refused instanceof Error ? Reflect.get(refused, "leaseExpiresInMs") : "not an error",
				leases,
				next,
			}).toEqual({
				refusal: claimRefusal(ID, closedCode, STILL.expiryMs / 1000),
				expiresInMs: STILL.expiryMs,
				leases: [process.pid],
				next: null,
			});
		}, 30_000);

		// The next start keeps the session. If this regresses, the row of a claim whose answer was lost stays after
		// its process let go, and the next process's automatic resume moves the session to a new id.
		for (const read of ["answers", "fails"] as const) {
			it(`gives the next process's automatic resume the same session after an open whose claim's answer was lost, when the confirming read ${read}`, async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const file = sessionFile(db);
				const faults = noClaimFaults();
				const first = await db.open({ lease: STILL, wrap: client => claimFaults(client, db, faults) });
				await first.writeText(file, transcript(ID, "before"));
				await first.drain();
				const manager = await SessionManager.open(file, path.dirname(file), first, { suppressBreadcrumb: true });
				faults.lost = 1;
				faults.confirm = read === "fails" ? 1 : 0;
				const outcome = await manager.claimOpenedSession().then(
					() => "opened",
					(err: unknown) => String(err),
				);
				const idAfterOpen = manager.getSessionId();
				await manager.close().catch(() => undefined);
				await first.drain();
				// The next process: another store, as the person's next `omp` with the automatic resume.
				const next = await db.open({ lease: STILL });
				const other = await SessionManager.open(file, path.dirname(file), next, { suppressBreadcrumb: true });
				const nextOutcome = await other.claimOpenedSession().then(
					() => "opened",
					(err: unknown) => String(err),
				);
				const report = {
					outcome,
					idAfterOpen,
					nextOutcome,
					nextId: other.getSessionId(),
					nextFile: other.getSessionFile(),
					leases: (await db.leases(ID)).map(lease => lease.pid),
				};
				await other.close();
				expect(report).toEqual({
					outcome: read === "answers" ? "opened" : claimRefusal(ID, closedCode),
					idAfterOpen: ID,
					nextOutcome: "opened",
					nextId: ID,
					nextFile: file,
					leases: [process.pid],
				});
			}, 30_000);
		}

		// No wait means no wait for another holder, not no second try. If this regresses, one dropped connection fails
		// a start, a rename, a delete or a move that a second try a moment later would have done.
		for (const noWait of NO_WAIT_PATHS) {
			it(`gets ${noWait.name} past one closed connection on its claim by one more try, and refuses it after a second, naming the session, with nothing written`, async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const failures: ClaimFailures = { left: 0, failed: 0 };
				const storage = await db.open({ lease: STILL, wrap: client => failingClaims(client, db, failures) });
				const once = sessionFile(db, ID);
				const always = sessionFile(db, OTHER_ID);
				await storage.writeText(once, transcript(ID, "before"));
				await storage.writeText(always, transcript(OTHER_ID, "before"));
				await storage.drain();
				failures.left = 1;
				const transient = await noWait.run(storage, once).then(
					result => noWait.done(db, once, result),
					(err: unknown) => String(err),
				);
				const transientFailed = failures.failed;
				const pathsBefore = await db.paths();
				failures.left = Number.POSITIVE_INFINITY;
				failures.failed = 0;
				const persistent = await noWait.run(storage, always).then(
					result => result,
					(err: unknown) => String(err),
				);
				failures.left = 0;
				expect({
					transient,
					transientFailed,
					persistent,
					persistentTries: failures.failed,
					paths: await db.paths(),
					content: (await db.row(always))?.content,
					leases: await db.leases(OTHER_ID),
				}).toEqual({
					transient: noWait.expected,
					transientFailed: 1,
					persistent: claimRefusal(OTHER_ID, closedCode),
					persistentTries: 2,
					paths: pathsBefore,
					content: transcript(OTHER_ID, "before"),
					leases: [],
				});
			}, 30_000);
		}

		// Only an outage is waited out. If this regresses, a claim the database refuses for good (a missing privilege)
		// makes an explicit resume wait its whole 35 s before it says why.
		it("refuses an open that waits for its claim at once, in under 1 s, when the database refuses the claim with a missing privilege's codes", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const storage = await db.open({ lease: STILL, wrap: client => refusingClaims(client, db) });
			const file = sessionFile(db);
			await storage.writeText(file, transcript(ID, "before"));
			await storage.drain();
			const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
			const started = performance.now();
			const outcome = await manager.claimOpenedSession({ waitMs: SESSION_OPEN_CLAIM_WAIT_MS }).then(
				() => "opened",
				(err: unknown) => err,
			);
			const elapsedMs = performance.now() - started;
			expect({
				refusal: String(outcome),
				underOneSecond: elapsedMs < 1000,
				printed: Bun.inspect(outcome, { depth: 8 }).includes(CLAIM_DRIVER_WORDS),
				id: manager.getSessionId(),
				content: (await db.row(file))?.content,
				leases: await db.leases(ID),
			}).toEqual({
				refusal: claimRefusal(
					ID,
					adapter === "postgres" ? "ERR_POSTGRES_SERVER_ERROR 42501" : "ERR_MYSQL_SERVER_ERROR 42000 1142",
				),
				underOneSecond: true,
				printed: false,
				id: ID,
				content: transcript(ID, "before"),
				leases: [],
			});
			await manager.close().catch(() => undefined);
		}, 60_000);
	});
}

/**
 * A client of a database where another login made every table, column and
 * index the store needs: the catalog probes say so, and every statement the
 * store sends, on the client, in a transaction or on a reserved connection,
 * is recorded in `sent`.
 */
function ownerMadeSchemaClient(adapter: "postgres" | "mysql", sent: string[]): SqlSessionStorageClient {
	const columns = ["path", "content", "mtime_ms", "title", "title_source", "title_updated_at", "byte_len"].map(
		column_name => ({ column_name }),
	);
	const idColumns = ["path", "session_id"].map(column_name => ({ column_name }));
	const answer = (sql: string, values?: unknown[]): SqlSessionStorageResult => {
		if (sql.includes(" AS column_name FROM ")) return String(values?.[0]).endsWith("_ids") ? idColumns : columns;
		// Every table is there, so start-up makes none: PostgreSQL's look, then MySQL's.
		if (sql.startsWith("SELECT pg_catalog.to_regclass("))
			return [{ session: true, parts: true, lease: true, blobs: true, refs: true, ids: true }];
		if (sql.startsWith("SELECT EXISTS (SELECT 1 FROM information_schema.TABLES "))
			return [{ session: 1, parts: 1, lease: 1, blobs: 1, refs: 1, ids: 1, spend: 1 }];
		if (sql === "SELECT VERSION() AS version") return [{ version: "8.4.13" }];
		// MySQL: the blob, reference and id tables' keys, and the id table's index, as docs/session.md gives them.
		if (sql.includes("information_schema.KEY_COLUMN_USAGE")) {
			const table = String(values?.[0]);
			if (table.endsWith("_ids")) return [{ name: "path" }];
			return table.endsWith("_refs") ? [{ name: "path" }, { name: "sha256" }] : [{ name: "sha256" }];
		}
		if (sql.includes("information_schema.STATISTICS")) return [{ name: "omp_session_files_sid" }];
		// The lease table's holder index exists, under the name the store gives it.
		if (sql.startsWith("SELECT i.indexrelid::text AS oid FROM pg_catalog.pg_index i")) return [{ oid: "1" }];
		if (sql.startsWith("SELECT c.oid::text AS oid, c.relkind::text AS kind")) {
			return [
				{ oid: "1", kind: "i", name: "public.omp_session_leases_holder", on_table: "public.omp_session_leases" },
			];
		}
		return [];
	};
	const executor: SqlSessionStorageTransaction = {
		async unsafe(sql, values): Promise<SqlSessionStorageResult> {
			sent.push(sql);
			return answer(sql, values);
		},
	};
	return {
		options: { adapter },
		unsafe: executor.unsafe,
		transaction: callback => callback(executor),
		async reserve() {
			return { ...executor, release() {}, async close() {} };
		},
	};
}

/**
 * The openings of the store's PostgreSQL transactions where the probe finds none of the conditional parameters, as
 * the fake's does: `BEGIN` and `SET LOCAL` of session settings, which any login may run.
 */
const NON_OWNER_OPENINGS: ReadonlySet<string> = new Set([
	pgOpening(
		"write",
		new Set(),
		postgresWriteIdleCapMs({ expiryMs: SESSION_LEASE_EXPIRY_MS, heartbeatMs: SESSION_LEASE_HEARTBEAT_MS }),
	),
	pgOpening("read", new Set()),
]);

/** What a login that owns none of the tables may run at start-up: no-op creates, reads, and transaction settings. */
const NON_OWNER_STARTUP: readonly RegExp[] = [
	/^CREATE TABLE IF NOT EXISTS /,
	/^COMMIT$/,
	// PostgreSQL: the probe of the opening's conditional parameters.
	/^SELECT name FROM pg_catalog\.pg_settings WHERE name IN \(/,
	/^SELECT setting, reset_val FROM pg_settings WHERE name = 'default_transaction_read_only'$/,
	/^SELECT pg_advisory_xact_lock\(\d+\)$/,
	/^SELECT (attname|column_name) AS column_name FROM /,
	/^SELECT pg_catalog\.to_regclass\((\$1| \$omp\$)/,
	/^SELECT i\.indexrelid::text AS oid FROM pg_catalog\.pg_index i /,
	/^SELECT c\.oid::text AS oid, c\.relkind::text AS kind, /,
	// The index load: plain columns of every session row, whichever columns it lists, and nothing after the table.
	/^SELECT path(?:, [a-z_]+)* FROM \S+$/,
	/^SELECT a\.attname AS name, a\.atttypid::text AS type_oid, /,
	/^SELECT 'trigger' AS kind, /,
	// PostgreSQL: the collation the parts' path column compares with, and the database's: one read-only
	// pg_catalog SELECT, matched whole so that nothing else rides under it.
	/^SELECT pg_catalog\.to_jsonb\(c\)::pg_catalog\.text AS collation, pg_catalog\.to_jsonb\(d\)::pg_catalog\.text AS database FROM pg_catalog\.pg_attribute a JOIN pg_catalog\.pg_collation c ON c\.oid = a\.attcollation JOIN pg_catalog\.pg_database d ON d\.datname = pg_catalog\.current_database\(\) WHERE a\.attrelid = pg_catalog\.to_regclass\((\$1| \$omp\$[^$]*\$omp\$ )\) AND a\.attname = 'path' AND NOT a\.attisdropped$/,
	/^SELECT a\.attname::text AS name FROM pg_catalog\.pg_index i /,
	/^SELECT pg_catalog\.has_table_privilege\(/,
	/^SELECT EXISTS \(SELECT FROM pg_catalog\.pg_index i JOIN pg_catalog\.pg_attribute a ON a\.attrelid = i\.indrelid AND a\.attnum = i\.indkey\[0\] JOIN pg_catalog\.pg_class c ON c\.oid = i\.indexrelid JOIN pg_catalog\.pg_am m ON m\.oid = c\.relam JOIN pg_catalog\.pg_opclass o ON o\.oid = i\.indclass\[0\] WHERE i\.indrelid = pg_catalog\.to_regclass\((\$1| \$omp\$[^$]*\$omp\$ )\) AND i\.indexprs IS NULL AND i\.indpred IS NULL AND i\.indisvalid AND a\.attname = 'path' AND m\.amname = 'btree' AND o\.opcdefault AND i\.indcollation\[0\] = 'pg_catalog\."C"'::pg_catalog\.regcollation\) AS indexed$/,
	// PostgreSQL: whether the session table has an index on `path` in the C collation, for directory loads: one
	// read-only pg_catalog SELECT, matched whole.
	/^SELECT EXISTS \(SELECT FROM pg_catalog\.pg_index i JOIN pg_catalog\.pg_attribute a ON a\.attrelid = i\.indrelid AND a\.attnum = i\.indkey\[0\] JOIN pg_catalog\.pg_class c ON c\.oid = i\.indexrelid JOIN pg_catalog\.pg_am m ON m\.oid = c\.relam WHERE i\.indrelid = pg_catalog\.to_regclass\((\$1| \$omp\$[^$]*\$omp\$ )\) AND i\.indexprs IS NULL AND i\.indpred IS NULL AND i\.indisvalid AND a\.attname = 'path' AND m\.amname = 'btree' AND i\.indcollation\[0\] IN \('pg_catalog\."C"'::pg_catalog\.regcollation, 'pg_catalog\."POSIX"'::pg_catalog\.regcollation\)\) AS indexed$/,
	/^SELECT EXISTS \(SELECT FROM pg_catalog\.pg_index i JOIN pg_catalog\.pg_attribute a ON a\.attrelid = i\.indrelid AND a\.attnum = i\.indkey\[0\] JOIN pg_catalog\.pg_class c ON c\.oid = i\.indexrelid JOIN pg_catalog\.pg_am m ON m\.oid = c\.relam JOIN pg_catalog\.pg_opclass o ON o\.oid = i\.indclass\[0\] WHERE i\.indrelid = pg_catalog\.to_regclass\((\$1| \$omp\$[^$]*\$omp\$ )\) AND i\.indexprs IS NULL AND i\.indpred IS NULL AND i\.indisvalid AND a\.attname = 'path' AND m\.amname = 'btree' AND o\.opcdefault AND i\.indcollation\[0\] = 'pg_catalog\."C"'::pg_catalog\.regcollation\) AS indexed$/,
	// PostgreSQL: what this login may make of the id table, read before it would make any.
	/^SELECT pg_catalog\.has_schema_privilege\(\$1, 'CREATE'\) AS can_create, /,
	// MySQL: which of the store's tables are there, read before it would make any.
	/^SELECT EXISTS \(SELECT 1 FROM information_schema\.TABLES WHERE TABLE_SCHEMA = DATABASE\(\) AND TABLE_NAME = \?\) AS `session`, /,
	// MySQL: the blob and reference tables' keys, and the spend table's statements that change no row and need one
	// privilege each.
	/^SELECT COLUMN_NAME AS name FROM information_schema\.KEY_COLUMN_USAGE /,
	// MySQL: the id table's indexes led by session_id.
	/^SELECT INDEX_NAME AS name FROM information_schema\.STATISTICS /,
	/^INSERT INTO \S+ \([a-z0-9_, ]+\) SELECT [a-z0-9_, ]+ FROM \S+ WHERE 1 = 0$/,
	/^DELETE FROM \S+ WHERE 1 = 0$/,
	/^UPDATE \S+ SET (path = path|sha256 = sha256) WHERE 1 = 0$/,
	// MySQL: the grants check, a statement per table and row privilege that changes, locks and returns no row.
	/^SELECT \* FROM \S+ LIMIT 0$/,
	/^INSERT INTO \S+ \([a-z0-9_, ]+\) SELECT v(?:, v)* FROM \(SELECT '' AS v\) AS probe WHERE 1 = 0$/,
	/^UPDATE \S+ SET [a-z0-9_]+ = '' WHERE 1 = 0$/,
	// MySQL: whether the server has NOWAIT locking reads.
	/^SELECT VERSION\(\) AS version$/,
	// MySQL and MariaDB: the lock form the version picked, once, matching no row (a read a row grant allows).
	/^SELECT holder FROM \S+ WHERE session_id = \? AND holder = \? (FOR SHARE NOWAIT|LOCK IN SHARE MODE NOWAIT)$/,
	/^SET STATEMENT innodb_lock_wait_timeout = 1 FOR SELECT holder FROM \S+ WHERE false$/,
	// MySQL and MariaDB: the kept table's own lock-wait bounds, session settings any login may set, on the
	// connection its optional open reserves: read first, set, and set back before the connection goes back (see
	// #openKeptTable).
	/^SELECT @@SESSION\.innodb_lock_wait_timeout AS innodb_lock_wait_timeout, @@SESSION\.lock_wait_timeout AS lock_wait_timeout$/,
	/^SET SESSION (?:innodb_)?lock_wait_timeout = \d+$/,
];

describe("SqlSessionStorage start-up on tables another login made", () => {
	for (const adapter of ["postgres", "mysql"] as const) {
		it(`sends no statement on ${adapter} that only the tables' owner may run`, async () => {
			const sent: string[] = [];
			await SqlSessionStorage.create({ client: ownerMadeSchemaClient(adapter, sent), claims: true });

			expect(
				sent.filter(sql => !NON_OWNER_OPENINGS.has(sql) && !NON_OWNER_STARTUP.some(allowed => allowed.test(sql))),
			).toEqual([]);
			// Both look first and make nothing that is there; MySQL still sends the id table's no-op create, whose
			// refusal for want of CREATE leaves it the id table that is there.
			expect(sent.filter(sql => sql.startsWith("CREATE TABLE IF NOT EXISTS "))).toEqual(
				adapter === "postgres"
					? []
					: [expect.stringMatching(/^CREATE TABLE IF NOT EXISTS omp_session_files_ids \(/)],
			);
		});
	}
});

describe.skipIf(!MYSQL57_URL)("SqlSessionStorage on MySQL 5.7", () => {
	it("refuses to claim sessions at start-up, naming the server version, since it can bound no lock wait", async () => {
		await using db = await openLeaseDb("mysql", MYSQL57_URL ?? "");
		const refused = await rejection(db.open());
		expect(String(refused)).toMatch(
			/SqlSessionStorage: claiming sessions needs MySQL 8\.0 or later, or MariaDB 10\.3 or later; this server is 5\.7\.\d+/,
		);
	}, 60_000);

	it("opens, writes and reads a session without claims, as before", async () => {
		await using db = await openLeaseDb("mysql", MYSQL57_URL ?? "");
		const storage = await db.open({ claims: false });
		const file = sessionFile(db);
		await storage.writeText(file, transcript(ID, "on 5.7"));
		await storage.drain();
		expect([storage.acquireSessionClaim, await storage.readText(file)]).toEqual([
			undefined,
			transcript(ID, "on 5.7"),
		]);
	}, 60_000);
});

/**
 * The MySQL-family servers the lock-refusal rows run on, with the
 * `innodb_rollback_on_timeout` each must have. With it ON a lock wait timeout
 * (error 1205, MariaDB's answer to a refused `NOWAIT` read too) rolls back the
 * whole transaction, not only the statement: nothing the store sends after it
 * in that transaction would be in a transaction, or hold a lock, any more.
 */
const ROLLBACK_ON_TIMEOUT_SERVERS = [
	{ setting: "OFF", url: LEASE_BACKENDS.find(backend => backend.adapter === "mysql")?.url },
	{ setting: "ON", url: MYSQL_ROT_URL },
] as const;

for (const { setting, url } of ROLLBACK_ON_TIMEOUT_SERVERS) {
	describe.skipIf(!url)(
		`SqlSessionStorage lock reads that first meet another transaction's lock (MySQL family, innodb_rollback_on_timeout ${setting})`,
		() => {
			/** Fail unless `db`'s server has the setting these rows are for: a row on the wrong server proves nothing. */
			async function expectSetting(db: LeaseDb): Promise<void> {
				const [row] = await db.sql("SELECT @@GLOBAL.innodb_rollback_on_timeout AS rot");
				expect(Number(row?.rot)).toBe(setting === "ON" ? 1 : 0);
			}

			// Each row's tables are made before the row and dropped after it, under a bound of their own. A CREATE or
			// DROP TABLE waits for the server to flush its data dictionary to disk, and on a node busy with I/O each
			// took up to 3 s (a store's first open, 10.7 s), so inside a row they used up the 30 s that is there for
			// the row's lock waits. The row's own stores then open on tables that are already there.
			const tables = new RowTables(`lock reads (innodb_rollback_on_timeout ${setting})`, TABLES_BOUND_MS);
			let db: LeaseDb;
			beforeEach(
				() =>
					tables.make(async open => {
						db = await open("mysql", url ?? "");
						await expectSetting(db);
						await db.open({ lease: STILL });
					}),
				tables.hookMs,
			);
			afterEach(() => tables.drop(), tables.hookMs);

			it("keeps a fence's share lock after its lock read met another transaction's lock, so a takeover waits for the write", async () => {
				let gate: GatedClient | undefined;
				const fence = new RegExp(
					`FROM ${db.leaseTable} WHERE session_id = \\? AND holder = \\? (FOR SHARE|LOCK IN SHARE MODE)`,
				);
				const owner = await db.open({
					lease: STILL,
					wrap: client => {
						gate = gatedClient(client, fence);
						return gate.client;
					},
				});
				if (!gate) throw new Error("expected a gated client");
				const file = sessionFile(db);
				const release = await owner.acquireSessionClaim?.(ID, file);
				expect(release).toBeFunction();
				await owner.writeText(file, transcript(ID, "before"));
				await owner.drain();
				// The owner looks dead to the database clock, so a taker nothing makes wait takes the session at once.
				await db.ageLease(ID, STILL.expiryMs + 60_000);
				// Another transaction holds the lease row for 300 ms, so the write's fence meets its lock first.
				const unlock = await db.lockLeaseRow(ID);
				gate.close();
				const written = owner.writeText(file, transcript(ID, "the owner's write")).then(
					() => "written",
					(err: unknown) => String(err),
				);
				setTimeout(() => void unlock(), 300);
				await gate.paused();

				// The write is past its fence and holds its transaction open.
				const taker = await db.open({ lease: STILL });
				let settled = false;
				const takeover = (
					taker.acquireSessionClaim?.(ID, file, { waitMs: 10_000 }) ?? Promise.resolve(null)
				).finally(() => {
					settled = true;
				});
				await Bun.sleep(1500);
				const takenWhileTheWriteWasOpen = settled;
				gate.open();
				const outcome = await written;
				const releaseTaker = await takeover;

				expect({ takenWhileTheWriteWasOpen, outcome, taken: typeof releaseTaker }).toEqual({
					takenWhileTheWriteWasOpen: false,
					outcome: "written",
					taken: "function",
				});
				release?.();
				releaseTaker?.();
			}, 30_000);

			it("keeps a claim's row lock after its lock read met another transaction's lock, so one claimant holds the session", async () => {
				const file = sessionFile(db);
				// A holder that died: its lease is stale on the database clock.
				const dead = await db.open({ lease: STILL });
				expect(await dead.acquireSessionClaim?.(ID, file)).toBeFunction();
				await db.ageLease(ID, STILL.expiryMs + 60_000);
				let gate: GatedClient | undefined;
				const lockRead = new RegExp(
					`^SELECT holder, CASE WHEN .* FROM ${db.leaseTable} WHERE session_id = \\? FOR UPDATE`,
				);
				const first = await db.open({
					lease: STILL,
					wrap: client => {
						gate = gatedClient(client, lockRead);
						return gate.client;
					},
				});
				if (!gate) throw new Error("expected a gated client");
				// Another transaction holds the lease row for 300 ms, so the first claim's lock read meets its lock first.
				const unlock = await db.lockLeaseRow(ID);
				gate.close();
				const firstClaim = first.acquireSessionClaim?.(ID, file, { waitMs: 10_000 }) ?? Promise.resolve(null);
				setTimeout(() => void unlock(), 300);
				await gate.paused();

				// The first claimant read the stale lease and holds its transaction open, before it takes the row over.
				const second = await db.open({ lease: STILL });
				let settled = false;
				const secondClaim = (
					second.acquireSessionClaim?.(ID, file, { waitMs: 3000 }) ?? Promise.resolve(null)
				).finally(() => {
					settled = true;
				});
				await Bun.sleep(1500);
				const secondAnsweredWhileTheFirstHeldTheRow = settled;
				gate.open();
				const firstRelease = await firstClaim;
				const secondRelease = await secondClaim;

				expect({
					secondAnsweredWhileTheFirstHeldTheRow,
					first: typeof firstRelease,
					second: secondRelease === null ? "refused" : typeof secondRelease,
				}).toEqual({ secondAnsweredWhileTheFirstHeldTheRow: false, first: "function", second: "refused" });
				firstRelease?.();
				secondRelease?.();
			}, 30_000);

			it("keeps the share lock of a write to a session its store holds no claim on after its lock read met another transaction's lock, so a claim waits for the write", async () => {
				const file = sessionFile(db);
				// A holder that died: its lease row is there, and stale on the database clock.
				const dead = await db.open({ lease: STILL });
				expect(await dead.acquireSessionClaim?.(ID, file)).toBeFunction();
				await dead.writeText(file, transcript(ID, "before"));
				await dead.drain();
				await db.ageLease(ID, STILL.expiryMs + 60_000);
				let gate: GatedClient | undefined;
				const writer = await db.open({
					lease: STILL,
					wrap: client => {
						gate = gatedClient(client, foreignFence(db));
						return gate.client;
					},
				});
				if (!gate) throw new Error("expected a gated client");
				// Another transaction holds the lease row for 300 ms, so the write's fence meets its lock first.
				const unlock = await db.lockLeaseRow(ID);
				gate.close();
				const written = writer.writeText(file, transcript(ID, "a write without a claim")).then(
					() => "written",
					(err: unknown) => String(err),
				);
				setTimeout(() => void unlock(), 300);
				await gate.paused();

				// The write is past its fence and holds its transaction open; it is let go in 1.5 s.
				let letGoAt = Number.POSITIVE_INFINITY;
				setTimeout(() => {
					letGoAt = performance.now();
					gate?.open();
				}, 1500);
				const claimer = await db.open({ lease: STILL });
				const releaseClaim = await claimer.acquireSessionClaim?.(ID, file, { waitMs: 10_000 });
				const claimedAt = performance.now();
				const outcome = await written;

				expect({ held: typeof releaseClaim, claimedAfterTheWriteWasLetGo: claimedAt >= letGoAt, outcome }).toEqual({
					held: "function",
					claimedAfterTheWriteWasLetGo: true,
					outcome: "written",
				});
				releaseClaim?.();
			}, 30_000);
		},
	);
}

/** `client`, whose start-up read of the server's version answers `reported` instead. */
function reportingVersion(client: SqlSessionStorageClient, reported: string): SqlSessionStorageClient {
	return {
		options: client.options,
		unsafe: (query, values) =>
			query === "SELECT VERSION() AS version"
				? Promise.resolve([{ version: reported }])
				: client.unsafe(query, values),
		transaction: callback => client.transaction(callback),
		end: () => client.end?.() ?? Promise.resolve(),
	};
}

const MYSQL_URL = LEASE_BACKENDS.find(backend => backend.adapter === "mysql")?.url;

describe.skipIf(!MYSQL_URL)(
	"SqlSessionStorage start-up on a MySQL-family server that reports another family's version",
	() => {
		it("refuses to claim sessions when the server rejects the lock syntax its reported version calls for, naming both", async () => {
			await using db = await openLeaseDb("mysql", MYSQL_URL ?? "");
			// MariaDB and MySQL 8 each reject the other's lock syntax; the check names the first form the server refuses.
			const reported = db.server === "mariadb" ? "8.0.36" : "10.11.6-MariaDB";
			const syntax = db.server === "mariadb" ? "FOR SHARE NOWAIT" : "LOCK IN SHARE MODE NOWAIT";

			const refused = String(
				await rejection(
					db.open({ wrap: client => reportingVersion(client as unknown as SqlSessionStorageClient, reported) }),
				),
			);
			// Control: the server's own version opens.
			const opened = await db.open();

			expect({
				namesTheVersion: refused.includes(`reports version ${reported}`),
				namesTheSyntax: refused.includes(syntax),
				opensUnderItsOwnVersion: typeof opened.acquireSessionClaim,
			}).toEqual({ namesTheVersion: true, namesTheSyntax: true, opensUnderItsOwnVersion: "function" });
		}, 60_000);
	},
);
