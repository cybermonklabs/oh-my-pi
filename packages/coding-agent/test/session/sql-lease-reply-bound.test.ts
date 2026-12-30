/**
 * A session claim's and a session lease check's reply that stalls is bounded: the wait for it, its connection's and
 * its statement's, ends with a persistence error the user sees, and the attempt it left writes nothing. The store's
 * client wraps the server's: once armed, the first statement a case names runs on the server, and its answer is kept
 * from the store until the case lets it go. A claim's bound covers every wait of the claim, from its header read to
 * its COMMIT's answer; a lease check's covers its statements. On PostgreSQL the store closes the connection of the
 * attempt it gave up on, so the server ends that attempt's transaction and its locks. Each case has a control where
 * the answer is not kept: it shows the statement is the one the case means, and the write lands.
 */
import { expect, it } from "bun:test";
import * as fs from "node:fs";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type {
	SqlSessionStorage,
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { useAgentDir } from "../helpers/settings-test-state";
import {
	LEASE_BACKENDS,
	type LeaseDb,
	openLeaseDb,
	STILL,
	transcript,
	until,
	userTurn,
} from "./sql-session-lease-fixture";

/** By when a batch whose claim or lease check stalls settles: the claim's bound, its reply's grace, and slack. */
const SETTLE_BY_MS = 7_500;

/**
 * By when a MySQL or MariaDB claim settles whose answer is kept after the server ran its statement. The bound gives up
 * on an attempt whose connection is idle then: no statement of it runs for the store to kill, and a read before a kill
 * confirms nothing (a statement sent before the close can still start), so the store says it once its kill check's
 * bound (`LEASE_RELEASE_BOUND_MS`, 2 s) has passed, and the caller is told the lock may still be held.
 */
const UNCONFIRMED_SETTLE_BY_MS = SETTLE_BY_MS + 2_500;

/** A statement a case keeps the answer of: its text, its values, and what its connection sent before it. */
type Target = (query: string, values: readonly unknown[] | undefined, before: readonly string[]) => boolean;

/** The kept answer of a case, and what the store's client did around it. */
class Hold {
	armed = false;
	matched = false;
	matchedAt = Number.POSITIVE_INFINITY;
	/** PostgreSQL: the server process of the kept statement's connection. */
	backendPid = 0;
	/** Connections and transactions of the store's client still open: the attempt left ends with them. */
	open = 0;
	/** When each lease insert was sent, once armed. */
	readonly inserts: number[] = [];
	readonly reached = Promise.withResolvers<void>();
	readonly go = Promise.withResolvers<void>();

	constructor(
		readonly db: LeaseDb,
		readonly blocked: boolean,
		readonly target: Target,
		/** Keep the answer of a MySQL transaction, after its COMMIT, whose statements this names. */
		readonly transactionTarget?: (sent: readonly string[]) => boolean,
	) {}

	isLeaseInsert(query: string): boolean {
		return query.includes(this.db.leaseTable) && /INSERT INTO/i.test(query);
	}

	async #keep(executor: SqlSessionStorageTransaction): Promise<void> {
		this.matched = true;
		this.matchedAt = performance.now();
		if (this.db.adapter === "postgres") {
			const [row] = (await executor.unsafe("SELECT pg_backend_pid() AS pid")) as Array<{ pid: number }>;
			this.backendPid = Number(row?.pid);
		}
		this.reached.resolve();
		if (this.blocked) await this.go.promise;
	}

	executor(target: SqlSessionStorageTransaction, sent: string[] = []): SqlSessionStorageTransaction {
		return {
			unsafe: async (query, values) => {
				if (this.armed && this.isLeaseInsert(query)) this.inserts.push(performance.now());
				const before = [...sent];
				sent.push(query);
				const result = await target.unsafe(query, values);
				if (this.armed && !this.matched && this.target(query, values as unknown[] | undefined, before)) {
					await this.#keep(target);
				}
				return result;
			},
		};
	}

	wrap(client: SqlSessionStorageClient): SqlSessionStorageClient {
		return {
			options: client.options,
			unsafe: (query, values) => this.executor(client).unsafe(query, values),
			transaction: async work => {
				this.open++;
				try {
					const sent: string[] = [];
					const result = await client.transaction(connection => work(this.executor(connection, sent)));
					if (this.armed && !this.matched && this.transactionTarget?.(sent)) await this.#keep(client);
					return result;
				} finally {
					this.open--;
				}
			},
			reserve: async () => {
				const reserve = client.reserve?.bind(client);
				if (!reserve) throw new Error("UNKNOWN: the client has no reserve()");
				const connection = await reserve();
				this.open++;
				let ended = false;
				const end = () => {
					if (!ended) this.open--;
					ended = true;
				};
				return {
					...this.executor(connection),
					release: async () => {
						try {
							await connection.release();
						} finally {
							end();
						}
					},
					close: async () => {
						try {
							await connection.close();
						} finally {
							end();
						}
					},
				};
			},
			end: () => client.end?.() ?? Promise.resolve(),
		};
	}

	/** PostgreSQL: the kept connection's server process's state, `null` once it is gone; read for up to a second. */
	async backendGone(): Promise<string | null> {
		if (this.db.adapter !== "postgres") return null;
		const state = async () =>
			((await this.db.sql("SELECT state FROM pg_stat_activity WHERE pid = @1", [this.backendPid]))[0]?.state as
				| string
				| undefined) ?? null;
		const until = performance.now() + 1_000;
		let now = await state();
		while (now !== null && performance.now() < until) {
			await Bun.sleep(50);
			now = await state();
		}
		return now;
	}
}

interface Session {
	db: LeaseDb;
	store: SqlSessionStorage;
	manager: SessionManager;
	file: string;
	/** Each persistence error the session's observers heard, and when. */
	notices: Array<{ name: string; at: number }>;
}

async function openSession(
	cleanup: AsyncDisposableStack,
	adapter: "postgres" | "mysql",
	url: string,
	hold: (db: LeaseDb) => Hold,
): Promise<Session & { hold: Hold }> {
	const temp = TempDir.createSync("@omp-lease-reply-bound-");
	cleanup.defer(() => temp.removeSync());
	useAgentDir(cleanup, temp.join("agent"));
	const db = await openLeaseDb(adapter, url);
	cleanup.defer(() => db[Symbol.asyncDispose]());
	const held = hold(db);
	const store = await db.open({ lease: STILL, wrap: client => held.wrap(client) });
	const cwd = temp.join("project");
	fs.mkdirSync(cwd, { recursive: true });
	const manager = SessionManager.create(cwd, SessionManager.getDefaultSessionDir(cwd, undefined, store), store, {
		suppressBreadcrumb: true,
	});
	cleanup.defer(() => manager.close().catch(() => undefined));
	const notices: Session["notices"] = [];
	manager.onPersistenceError(error => notices.push({ name: error.name, at: performance.now() }));
	manager.appendMessage(userTurn("before the batch"));
	await manager.flush();
	const file = manager.getSessionFile();
	if (!file) throw new Error("UNKNOWN: the session has no file");
	return { db, store, manager, file, notices, hold: held };
}

const isFence = (db: LeaseDb, query: string) =>
	/^\s*SELECT\b/i.test(query) && query.includes(db.leaseTable) && /FOR SHARE|LOCK IN SHARE MODE/i.test(query);
const isHeaderRead = (query: string) => query.startsWith("SELECT 0 AS kind, 0 AS start_offset, CASE WHEN");

const PHASES = ["claim", "claim header read", "claim COMMIT", "fence"] as const;
type Phase = (typeof PHASES)[number];

/** The hold of `phase`: the statement whose answer it keeps. */
function phaseHold(db: LeaseDb, phase: Phase, blocked: boolean, file: () => string): Hold {
	const insert = (query: string) => query.includes(db.leaseTable) && /INSERT INTO/i.test(query);
	switch (phase) {
		case "claim":
			return new Hold(db, blocked, query => insert(query));
		case "claim header read":
			return new Hold(db, blocked, (query, values) => isHeaderRead(query) && (values ?? []).includes(file()));
		case "claim COMMIT":
			// The claim's COMMIT is the store's own statement on both: on PostgreSQL in its transaction, on MySQL and
			// MariaDB on the claim's reserved connection.
			return new Hold(
				db,
				blocked,
				(query, _values, before) => /^COMMIT\b/.test(query) && before.some(insert),
				sent => db.adapter === "mysql" && sent.some(insert),
			);
		case "fence":
			return new Hold(db, blocked, query => isFence(db, query));
	}
}

for (const { adapter, url } of LEASE_BACKENDS) {
	if (adapter === "sqlite") continue;
	const dialect = adapter as "postgres" | "mysql";
	for (const phase of PHASES) {
		const what =
			phase === "fence"
				? "session lease check"
				: phase === "claim"
					? "session claim"
					: phase === "claim header read"
						? "session claim's header read"
						: "session claim's COMMIT";
		for (const blocked of [false, true]) {
			const name = blocked
				? `fails a batch with a persistence error, and writes nothing, when the answer of its ${what} stalls (${adapter})`
				: `control: a batch whose ${what} answers persists (${adapter})`;
			it.skipIf(!url)(
				name,
				async () => {
					// If this regresses, the batch waits as long as the stalled answer does, past every bound of the
					// store, and the user hears nothing; or the attempt the store gave up on writes the batch later; or,
					// on PostgreSQL, its server process stays in its transaction with the locks it took.
					await using cleanup = new AsyncDisposableStack();
					let file = "";
					const session = await openSession(cleanup, dialect, url ?? "", db =>
						phaseHold(db, phase, blocked, () => file),
					);
					const { db, manager, hold, notices } = session;
					file = session.file;
					const settleBy =
						dialect === "mysql" && (phase === "claim" || phase === "claim COMMIT")
							? UNCONFIRMED_SETTLE_BY_MS
							: SETTLE_BY_MS;
					hold.armed = true;
					const started = performance.now();
					const batch = manager
						.appendEntriesAtomically(() => manager.appendMessage(userTurn("lease reply entry")))
						.then(
							() => "persisted",
							(error: Error) => `rejected: ${error.name}`,
						);
					let settledMs = Number.POSITIVE_INFINITY;
					let backendAfter: string | null = null;
					let insertsBeforeNotice = 0;
					try {
						await Promise.race([
							hold.reached.promise,
							batch.then(result => {
								throw new Error(`UNKNOWN: the batch ${result} before its ${what} ran`);
							}),
						]);
						if (blocked) {
							await Promise.race([batch, Bun.sleep(settleBy + 1_000)]);
							settledMs = performance.now() - started;
							backendAfter = await hold.backendGone();
							const noticed = notices[0]?.at ?? Number.POSITIVE_INFINITY;
							insertsBeforeNotice = hold.inserts.filter(at => at > hold.matchedAt && at < noticed).length;
						}
					} finally {
						hold.go.resolve();
					}
					const result = await batch;
					await until(() => hold.open === 0, 10_000, { what: "the store's connections to go back" });
					const stored = ((await db.row(file))?.content ?? "").includes("lease reply entry");
					if (!blocked) {
						expect({ result, stored }).toEqual({ result: "persisted", stored: true });
						return;
					}
					// The claim that read the kept header sent its lease insert only after the bound gave up, if at all: a
					// lease insert before the batch's failure was told means the read did not hold the claim.
					if (phase === "claim header read" && insertsBeforeNotice !== 0) {
						throw new Error(
							`UNKNOWN: a lease insert went out while the header read was kept (${insertsBeforeNotice})`,
						);
					}
					expect({
						settled: settledMs <= settleBy ? "within the bound" : `${Math.round(settledMs)} ms`,
						rejected: result.startsWith("rejected"),
						reported: notices.length > 0,
						stored,
						backendAfter,
					}).toEqual({
						settled: "within the bound",
						rejected: true,
						reported: true,
						stored: false,
						backendAfter: null,
					});
				},
				35_000,
			);
		}
	}
}

/** What a fenced write of `file` changes: the paths, the session row and its blob references. */
async function snapshot(db: LeaseDb, file: string): Promise<string> {
	const refs = await db.sql(`SELECT COUNT(*) AS n FROM ${db.table}_refs WHERE path = @1`, [file]);
	return JSON.stringify({ paths: await db.paths(), row: await db.row(file), refs: Number(refs[0]?.n) });
}

const BLOB = new TextEncoder().encode("a blob a fenced reference names");
const BLOB_HASH = new Bun.CryptoHasher("sha256").update(BLOB).digest("hex");

/** Each kind of write behind the lease check, as the store's caller makes it. */
const FENCED_WRITES: Record<string, (store: SqlSessionStorage, file: string) => Promise<unknown>> = {
	"a full write": async (store, file) =>
		store.writeTextAtomic(file, `${await store.readText(file)}`.replace("before the batch", "rewritten")),
	"a blob reference": (store, file) => store.blobTier.reference(file, [BLOB_HASH]),
	"a title update": (store, file) =>
		store.updateSessionTitle(file, { title: "Renamed", source: "user", updatedAt: "2026-12-29T00:00:00.000Z" }),
	"a rename": (store, file) => store.rename(file, file.replace(/\.jsonl$/, "-moved.jsonl")),
	"a delete": (store, file) => store.unlink(file),
};

const postgresUrl = LEASE_BACKENDS.find(backend => backend.adapter === "postgres")?.url;
for (const [kind, write] of Object.entries(FENCED_WRITES)) {
	for (const blocked of [false, true]) {
		it.skipIf(!postgresUrl)(
			blocked
				? `closes the PostgreSQL connection of ${kind}'s lease check that stalls, fails it with a persistence error, and writes nothing`
				: `control: ${kind} whose lease check answers lands (postgres)`,
			async () => {
				// If this regresses, the write's attempt the store gave up on keeps its server process in its
				// transaction, holding the lease row FOR SHARE, so no other process can take the session over.
				await using cleanup = new AsyncDisposableStack();
				const session = await openSession(
					cleanup,
					"postgres",
					postgresUrl ?? "",
					db => new Hold(db, blocked, query => isFence(db, query)),
				);
				const { db, store, file, hold, manager } = session;
				// The session's file is in the store, under this store's claim, so each write runs its lease check.
				await manager.ensureOnDisk();
				await manager.flush();
				if (!(await db.row(file))) throw new Error("UNKNOWN: the session's file is not in the store");
				store.blobTier.store(BLOB_HASH, Buffer.from(BLOB), "image/png");
				const before = await snapshot(db, file);
				hold.armed = true;
				const started = performance.now();
				const result = write(store, file).then(
					() => "landed",
					(error: Error) => `rejected: ${error.message}`,
				);
				let settledMs = Number.POSITIVE_INFINITY;
				let backendAfter: string | null = null;
				try {
					await Promise.race([
						hold.reached.promise,
						result.then(outcome => {
							throw new Error(`UNKNOWN: ${kind} ${outcome} before its lease check ran`);
						}),
					]);
					if (blocked) {
						await Promise.race([result, Bun.sleep(SETTLE_BY_MS + 1_000)]);
						settledMs = performance.now() - started;
						backendAfter = await hold.backendGone();
					}
				} finally {
					hold.go.resolve();
				}
				const outcome = await result;
				await until(() => hold.open === 0, 10_000, { what: "the store's connections to go back" });
				const after = await snapshot(db, file);
				if (!blocked) {
					expect({ outcome, changed: after !== before }).toEqual({ outcome: "landed", changed: true });
					return;
				}
				expect({
					settled: settledMs <= SETTLE_BY_MS ? "within the bound" : `${Math.round(settledMs)} ms`,
					outcome: outcome.includes("did not answer within its bound") ? "a store outage" : outcome,
					backendAfter,
					changed: after !== before,
				}).toEqual({ settled: "within the bound", outcome: "a store outage", backendAfter: null, changed: false });
			},
			35_000,
		);
	}
}

// MySQL and MariaDB: the claim attempt a bound gave up on sends nothing more, and until it ends every claim of the
// session fails at once, also one made anew for the session after the first was released.
const mysqlUrl = LEASE_BACKENDS.find(backend => backend.adapter === "mysql")?.url;
it.skipIf(!mysqlUrl)(
	"a claim attempt given up on sends no lease write, and every claim of its session fails at once until it ends (mysql)",
	async () => {
		// If this regresses, the attempt the store gave up on still writes the lease row once its locking read
		// answers; or a claim made for the session meanwhile waits behind that attempt's locks, past every bound.
		await using db = await openLeaseDb("mysql", mysqlUrl ?? "");
		const sessionId = "00000000-0000-4000-8000-000000000003";
		const file = `/probe/${sessionId}.jsonl`;
		const locked = Promise.withResolvers<void>();
		const reply = Promise.withResolvers<void>();
		const ended = Promise.withResolvers<void>();
		let armed = false;
		let trapped = false;
		let replied = false;
		let fromGivenUp = 0;
		let claimWrites = 0;
		// Locking reads of the lease row sent while the given-up attempt still holds its lock: a claim that fails at
		// once sends none, and one that runs its statement would wait behind that lock.
		let lockedBehind = 0;
		const store = await db.open({
			lease: STILL,
			wrap: client => ({
				options: client.options,
				unsafe: (query, params) => client.unsafe(query, params),
				end: () => client.end?.() ?? Promise.resolve(),
				async reserve() {
					const reservation = await client.reserve?.();
					if (!reservation) throw new Error("UNKNOWN: no reserved MySQL connection");
					let stalled = false;
					const endedIfStalled = () => {
						if (stalled && replied) ended.resolve();
					};
					return {
						async unsafe(query, params) {
							if (armed && query.includes(db.leaseTable) && /\bINSERT INTO\s|^UPDATE\s/i.test(query)) {
								claimWrites++;
								if (stalled) fromGivenUp++;
							}
							if (trapped && !replied && query.includes(db.leaseTable) && /FOR UPDATE/i.test(query))
								lockedBehind++;
							const result = await reservation.unsafe(query, params);
							if (armed && !trapped && query.includes(db.leaseTable) && /FOR UPDATE/i.test(query)) {
								trapped = true;
								stalled = true;
								locked.resolve();
								await reply.promise;
							}
							return result;
						},
						async release() {
							try {
								await reservation.release();
							} finally {
								endedIfStalled();
							}
						},
						async close() {
							try {
								await reservation.close();
							} finally {
								endedIfStalled();
							}
						},
					};
				},
				transaction: work => client.transaction(work),
			}),
		});
		let release = store.claimSession?.(sessionId, file);
		if (!release) throw new Error("UNKNOWN: the store gave no claim");
		armed = true;
		const write = (text: string) =>
			store.writeTextAtomic(file, transcript(sessionId, text), { expectedSize: null }).then(
				() => "written",
				(error: Error) => error.message,
			);
		const atOnce = async (text: string): Promise<string> =>
			Promise.race([write(text), Bun.sleep(700).then(() => "pending")]);
		const first = write("first write");
		try {
			const observed = await Promise.race([
				locked.promise.then(() => true),
				first.then(() => false),
				Bun.sleep(4_000).then(() => false),
			]);
			if (!observed) throw new Error("UNKNOWN: no locking read of the lease row was kept");
			const failed = await Promise.race([first, Bun.sleep(UNCONFIRMED_SETTLE_BY_MS).then(() => "pending")]);
			const again = await atOnce("second write");
			// A claim made anew for the session: the first released, the session claimed again.
			release();
			release = store.claimSession?.(sessionId, file);
			if (!release) throw new Error("UNKNOWN: the store gave no second claim");
			const anew = await atOnce("write under a new claim");
			const rowsBefore = (await db.leases(sessionId)).length;
			replied = true;
			reply.resolve();
			await ended.promise;
			const rowsAfter = (await db.leases(sessionId)).length;
			const next = await write("next write");
			const stored = ((await db.row(file))?.content ?? "").includes("next write");
			// The control: the next claim's own lease write is seen, so the count can see one.
			if (claimWrites - fromGivenUp < 1) throw new Error("UNKNOWN: no lease write of a later claim was seen");
			const bounded = (outcome: string) =>
				outcome.includes("the session claim did not answer within its bound") ? "a store outage" : outcome;
			expect({
				first: bounded(failed),
				// The attempt was idle in its transaction at the bound: its end cannot be confirmed, and the caller hears so.
				told: failed.includes(`the lease row lock of session ${sessionId} may still be held`),
				again: bounded(again),
				anew: bounded(anew),
				fromGivenUp,
				lockedBehind,
				rowsBefore,
				rowsAfter,
				next,
				stored,
			}).toEqual({
				first: "a store outage",
				told: true,
				again: "a store outage",
				anew: "a store outage",
				fromGivenUp: 0,
				lockedBehind: 0,
				rowsBefore: 0,
				rowsAfter: 0,
				next: "written",
				stored: true,
			});
		} finally {
			reply.resolve();
			await first;
			release?.();
		}
	},
	30_000,
);
