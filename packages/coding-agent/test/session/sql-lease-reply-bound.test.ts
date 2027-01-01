/**
 * A session claim's and a session lease check's reply that stalls is bounded: the wait for it, its connection's and
 * its statement's, ends with a persistence error the user sees, and the attempt it left writes nothing. The store's
 * client wraps the server's: once armed, the first statement a case names runs on the server, and its answer is kept
 * from the store until the case lets it go. A claim's bound covers every wait of the claim, from its header read to
 * its COMMIT's answer; a lease check's covers its statements. On PostgreSQL the store closes the connection of the
 * attempt it gave up on, so the server ends that attempt's transaction and its locks. Each case has a control where
 * the answer is not kept: it shows the statement is the one the case means, and the write lands. A write's claim
 * ends by the wait its session set and the reply's grace, with that grace for its answers when it starts later.
 *
 * A lease check of claims the store holds that the bound gave up on had sent no write, so the store sends the write
 * once more on a new connection: a stall on every connection fails the write within two bounds and keeps the lease,
 * and a stall on the first connection alone lands the write once. A write whose COMMIT was sent is never sent again
 * on its own: a read of the database decides it.
 */
import { expect, it } from "bun:test";
import * as fs from "node:fs";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SESSION_SQL_POOL_MAX } from "@oh-my-pi/pi-coding-agent/session/session-storage-config";
import {
	LEASE_REPLY_BOUND_MS,
	type SqlSessionStorage,
	type SqlSessionStorageClient,
	type SqlSessionStorageResult,
	type SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { useAgentDir } from "../helpers/settings-test-state";
import {
	type GatedClient,
	gatedClient,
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

/**
 * The longest a write waits for a lease check that stalls on every connection, from its first check's answer: the
 * bound of that attempt and of the one the store sends once more on a new connection. The slack is the timers' and
 * the closes' own time on a loaded machine; a third attempt would add a whole bound.
 */
const TWO_BOUNDS_MS = 2 * LEASE_REPLY_BOUND_MS;
const TWO_BOUNDS_SLACK_MS = 750;

/** A statement a case keeps the answer of: its text, its values, and what its connection sent before it. */
type Target = (query: string, values: readonly unknown[] | undefined, before: readonly string[]) => boolean;

/** The kept answer of a case, and what the store's client did around it. */
class Hold {
	armed = false;
	/** Keep the answer of every statement the case names, on every connection, not only the first one's. */
	every = false;
	/** With {@link every}, how many answers the case keeps at most: the statements past them run as they are. */
	keepAtMost = Number.POSITIVE_INFINITY;
	matched = false;
	matchedAt = Number.POSITIVE_INFINITY;
	/** How many answers the case kept: one for each attempt of the write that reached the statement. */
	kept = 0;
	/** PostgreSQL: the server process of each kept statement's connection. */
	readonly backendPids: number[] = [];
	/** Connections and transactions of the store's client still open: the attempt left ends with them. */
	open = 0;
	/** When each lease insert was sent, once armed. */
	readonly inserts: number[] = [];
	readonly reached = Promise.withResolvers<void>();
	readonly go = Promise.withResolvers<void>();
	/** What a reservation of the store waits for before the pool gives it a connection. */
	beforeReserve: (() => Promise<void>) | undefined;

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

	/** Whether the case still keeps the answer of a statement it names. */
	get keeping(): boolean {
		return this.armed && (this.every ? this.kept < this.keepAtMost : !this.matched);
	}

	async #keep(executor: SqlSessionStorageTransaction): Promise<void> {
		this.matched = true;
		this.kept++;
		this.matchedAt = Math.min(this.matchedAt, performance.now());
		if (this.db.adapter === "postgres") {
			const [row] = (await executor.unsafe("SELECT pg_backend_pid() AS pid")) as Array<{ pid: number }>;
			this.backendPids.push(Number(row?.pid));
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
				if (this.keeping && this.target(query, values as unknown[] | undefined, before)) {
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
					if (this.keeping && this.transactionTarget?.(sent)) await this.#keep(client);
					return result;
				} finally {
					this.open--;
				}
			},
			reserve: async () => {
				await this.beforeReserve?.();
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

	/**
	 * PostgreSQL: the state of a kept connection's server process that is still there, `null` once every one is
	 * gone; read for up to a second.
	 */
	async backendGone(): Promise<string | null> {
		if (this.db.adapter !== "postgres") return null;
		const state = async () => {
			for (const pid of this.backendPids) {
				const [row] = await this.db.sql("SELECT state FROM pg_stat_activity WHERE pid = @1", [pid]);
				if (row) return `${pid}: ${String(row.state)}`;
			}
			return null;
		};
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

/** What a case wraps the store's client in: a {@link Hold}, or a {@link CommitLoss}. */
interface ClientWrap {
	wrap(client: SqlSessionStorageClient): SqlSessionStorageClient;
}

async function openSession<H extends ClientWrap>(
	cleanup: AsyncDisposableStack,
	adapter: "postgres" | "mysql",
	url: string,
	hold: (db: LeaseDb) => H,
): Promise<Session & { hold: H }> {
	const temp = TempDir.createSync("@omp-lease-reply-bound-");
	cleanup.defer(() => temp.removeSync());
	useAgentDir(cleanup, temp.join("agent"));
	const db = await openLeaseDb(adapter, url);
	cleanup.defer(() => db[Symbol.asyncDispose]());
	const held = hold(db);
	const store = await db.open({ lease: STILL, poolMax: SESSION_SQL_POOL_MAX, wrap: client => held.wrap(client) });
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
		case "fence": {
			// The stall holds on every connection the batch's write uses: the attempt the store sends once more stalls
			// as the first did. A third would not stall, and would land the batch. The removal of the batch's staged
			// parts after its failure runs a lease check of its own, which is not held.
			const hold = new Hold(db, blocked, query => isFence(db, query));
			hold.every = true;
			hold.keepAtMost = 2;
			return hold;
		}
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
			const name = !blocked
				? `control: a batch whose ${what} answers persists (${adapter})`
				: phase === "fence"
					? `fails a batch with a persistence error, writes nothing and keeps the lease, within two bounds, when the answer of its ${what} stalls on every connection (${adapter})`
					: `fails a batch with a persistence error, and writes nothing, when the answer of its ${what} stalls (${adapter})`;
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
					const { db, manager, hold, notices, store } = session;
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
					let settledAt = Number.POSITIVE_INFINITY;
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
							settledAt = performance.now();
							settledMs = settledAt - started;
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
					if (phase !== "fence") return;
					// The store sent the write once more on a new connection, whose check stalled too, and no third time;
					// the claim it holds stays held.
					const sessionId = manager.getSessionId();
					const waitedMs = settledAt - hold.matchedAt;
					expect({
						attempts: hold.kept,
						withinTwoBounds:
							waitedMs <= TWO_BOUNDS_MS + TWO_BOUNDS_SLACK_MS
								? "within two bounds"
								: `${Math.round(waitedMs)} ms`,
						leaseRows: (await db.leases(sessionId)).length,
						claimLost: store.sessionClaimLost?.(sessionId),
					}).toEqual({ attempts: 2, withinTwoBounds: "within two bounds", leaseRows: 1, claimLost: false });
				},
				35_000,
			);
		}
	}
}

/** The entry the once-only cases count in the stored session. */
const ONCE_MARKER = "lease reply entry kept once";

function occurrences(text: string, part: string): number {
	return text.split(part).length - 1;
}

/** The code each driver gives a connection that closed before its answer came. */
const LOST = { postgres: "ERR_POSTGRES_CONNECTION_CLOSED", mysql: "ERR_MYSQL_CONNECTION_CLOSED" } as const;

/**
 * Loses the answer of the batch's `COMMIT` once armed: the server runs it, and the store hears that its connection
 * closed. The batch's transaction is the one that moves its staged parts into the session (`UPDATE ..._parts SET
 * path =`). Where the write runs on a reserved connection (PostgreSQL, and MySQL and MariaDB on a client that
 * reserves one) the `COMMIT` is the store's own statement; in the driver's transaction the answer of the whole
 * transaction is lost. It also counts the store's sends of a write of the session: each one checks the session
 * row's size under its lock first (`SELECT byte_len ... FOR UPDATE`), also a send that fails after that check.
 */
class CommitLoss implements ClientWrap {
	armed = false;
	/** Lose the answer of the next such `COMMIT`, once. */
	lose = false;
	lostAt: number | undefined;
	/** How many transactions checked the session row's size under its lock, since the case last reset the count. */
	sends = 0;

	constructor(readonly db: LeaseDb) {}

	#sizeCheck(query: string): boolean {
		return (
			query.startsWith("SELECT byte_len FROM ") &&
			new RegExp(`\\b${this.db.table}\\b`).test(query) &&
			query.endsWith(" FOR UPDATE")
		);
	}

	#swap(query: string): boolean {
		return /^UPDATE\s/i.test(query) && query.includes(`${this.db.table}_parts`) && / SET path = /i.test(query);
	}

	#lost(): never {
		this.lostAt = performance.now();
		throw Object.assign(new Error("the batch's COMMIT answer was lost"), {
			code: LOST[this.db.adapter as "postgres" | "mysql"],
		});
	}

	#executor(
		target: SqlSessionStorageTransaction,
		state: { swapped: boolean; checked: boolean },
	): SqlSessionStorageTransaction {
		return {
			unsafe: async (query, values) => {
				if (this.armed && !state.checked && this.#sizeCheck(query)) {
					state.checked = true;
					this.sends++;
				}
				const result = await target.unsafe(query, values);
				if (!state.swapped && this.#swap(query)) state.swapped = true;
				if (this.lose && state.swapped && query === "COMMIT" && this.lostAt === undefined) this.#lost();
				return result;
			},
		};
	}

	wrap(client: SqlSessionStorageClient): SqlSessionStorageClient {
		return {
			options: client.options,
			unsafe: (query, values) => client.unsafe(query, values),
			end: () => client.end?.() ?? Promise.resolve(),
			transaction: async work => {
				const state = { swapped: false, checked: false };
				const result = await client.transaction(transaction => work(this.#executor(transaction, state)));
				if (this.lose && state.swapped && this.lostAt === undefined) this.#lost();
				return result;
			},
			reserve: async () => {
				const reserve = client.reserve?.bind(client);
				if (!reserve) throw new Error("UNKNOWN: the client has no reserve()");
				const connection = await reserve();
				return {
					...this.#executor(connection, { swapped: false, checked: false }),
					release: () => connection.release(),
					close: () => connection.close(),
				};
			},
		};
	}
}

// A lease check that stalls on the first connection alone. The store gives up on that attempt at the bound, before
// it sent the write, and sends the write once more on a new connection, where the check answers: the batch lands
// once. The kept answer is let go only after that, and the attempt it belongs to sends nothing more.
for (const { adapter, url } of LEASE_BACKENDS) {
	if (adapter === "sqlite") continue;
	const dialect = adapter as "postgres" | "mysql";
	it.skipIf(!url)(
		`lands a batch once on a new connection when the answer of its session lease check stalls on its first connection alone (${adapter})`,
		async () => {
			// If this regresses, a batch the server would take fails with a persistence error because one connection
			// stalled, or the attempt the store gave up on lands it a second time.
			await using cleanup = new AsyncDisposableStack();
			const session = await openSession(
				cleanup,
				dialect,
				url ?? "",
				db => new Hold(db, true, query => isFence(db, query)),
			);
			const { db, manager, hold, notices, store, file } = session;
			hold.armed = true;
			const batch = manager
				.appendEntriesAtomically(() => manager.appendMessage(userTurn(ONCE_MARKER)))
				.then(
					() => "persisted",
					(error: Error) => `rejected: ${error.name}`,
				);
			let result = "pending";
			let backendAfter: string | null = null;
			try {
				await Promise.race([
					hold.reached.promise,
					batch.then(outcome => {
						throw new Error(`UNKNOWN: the batch ${outcome} before its session lease check ran`);
					}),
				]);
				result = await Promise.race([batch, Bun.sleep(SETTLE_BY_MS + 1_000).then(() => "pending")]);
				backendAfter = await hold.backendGone();
			} finally {
				hold.go.resolve();
			}
			await batch;
			await until(() => hold.open === 0, 10_000, { what: "the store's connections to go back" });
			const sessionId = manager.getSessionId();
			expect({
				result,
				attempts: hold.kept,
				stored: occurrences((await db.row(file))?.content ?? "", ONCE_MARKER),
				reported: notices.length,
				backendAfter,
				leaseRows: (await db.leases(sessionId)).length,
				claimLost: store.sessionClaimLost?.(sessionId),
			}).toEqual({
				result: "persisted",
				attempts: 1,
				stored: 1,
				reported: 0,
				backendAfter: null,
				leaseRows: 1,
				claimLost: false,
			});
		},
		35_000,
	);
}

// A batch whose COMMIT was sent and whose answer was lost has an unknown outcome: the store never sends that write
// again on its own, and a read of the database decides it. The batch committed, so it is kept, once, and the store
// sent it as it sends any batch: as many transactions checked the session's size as for a batch whose answers came,
// which the case counts first. A second send of the batch would check it once more, even where it then fails on the
// size the first send left. The control loses no answer.
for (const { adapter, url } of LEASE_BACKENDS) {
	if (adapter === "sqlite") continue;
	const dialect = adapter as "postgres" | "mysql";
	for (const lose of [false, true]) {
		it.skipIf(!url)(
			lose
				? `reads back a batch whose COMMIT's answer was lost after its session lease check answered, sends it no second time and keeps it once (${adapter})`
				: `control: a batch whose COMMIT answers is sent once and kept once (${adapter})`,
			async () => {
				// If this regresses, the store sends a batch whose COMMIT it already sent once more without reading the
				// database: the session holds the batch twice, or the second attempt fails on what the first committed.
				await using cleanup = new AsyncDisposableStack();
				const session = await openSession(cleanup, dialect, url ?? "", db => new CommitLoss(db));
				const { db, manager, hold, notices, file } = session;
				const batch = (marker: string): Promise<string> =>
					Promise.race([
						manager
							.appendEntriesAtomically(() => manager.appendMessage(userTurn(marker)))
							.then(
								() => "persisted",
								(error: Error) => `rejected: ${error.name}`,
							),
						Bun.sleep(SETTLE_BY_MS + 1_000).then(() => "pending"),
					]);
				hold.armed = true;
				// The session's first batch also publishes what came before it: the count is taken on the batch after it.
				for (const marker of ["the session's first batch", "a batch whose answers come"]) {
					hold.sends = 0;
					if ((await batch(marker)) !== "persisted") throw new Error(`UNKNOWN: ${marker} did not persist`);
				}
				const perBatch = hold.sends;
				if (perBatch === 0) throw new Error("UNKNOWN: no transaction checked the session's size for a batch");
				hold.sends = 0;
				hold.lose = lose;
				const result = await batch(ONCE_MARKER);
				if (lose && hold.lostAt === undefined) throw new Error("UNKNOWN: the batch's COMMIT answer was not lost");
				hold.armed = false;
				const sent = hold.sends === perBatch ? "as any batch" : `${hold.sends} sends for ${perBatch}`;
				const inMemory = manager.getEntries().filter(entry => JSON.stringify(entry).includes(ONCE_MARKER)).length;
				const stored = occurrences((await db.row(file))?.content ?? "", ONCE_MARKER);
				manager.appendMessage(userTurn("the turn after the batch"));
				await manager.flush();
				const storedAfterNextWrite = occurrences((await db.row(file))?.content ?? "", ONCE_MARKER);
				expect({
					result,
					sent,
					inMemory,
					stored,
					storedAfterNextWrite,
					reported: notices.length,
				}).toEqual({
					result: "persisted",
					sent: "as any batch",
					inMemory: 1,
					stored: 1,
					storedAfterNextWrite: 1,
					reported: 0,
				});
			},
			35_000,
		);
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
	"a blob reference": async (store, file) =>
		store.blobTier.reference(file, [BLOB_HASH], await store.readStoredRevision!(file)),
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
				? `closes the PostgreSQL connection of each attempt of ${kind} whose lease check stalls on every connection, fails it with a persistence error within two bounds, writes nothing and keeps the lease`
				: `control: ${kind} whose lease check answers lands (postgres)`,
			async () => {
				// If this regresses, the write's attempt the store gave up on keeps its server process in its
				// transaction, holding the lease row FOR SHARE, so no other process can take the session over.
				await using cleanup = new AsyncDisposableStack();
				const session = await openSession(cleanup, "postgres", postgresUrl ?? "", db => {
					// The stall holds on every connection: the attempt the store sends once more stalls too.
					const hold = new Hold(db, blocked, query => isFence(db, query));
					hold.every = true;
					return hold;
				});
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
				let settledAt = Number.POSITIVE_INFINITY;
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
						settledAt = performance.now();
						settledMs = settledAt - started;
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
				const sessionId = manager.getSessionId();
				const waitedMs = settledAt - hold.matchedAt;
				// A rename's destination names another session id (its stem ends in `-moved`), which this store holds no
				// claim on: a lease check that covers it has one attempt.
				const attempts = kind === "a rename" ? 1 : 2;
				expect({
					settled: settledMs <= SETTLE_BY_MS ? "within the bound" : `${Math.round(settledMs)} ms`,
					outcome: outcome.includes("did not answer within its bound") ? "a store outage" : outcome,
					backendAfter,
					changed: after !== before,
					attempts: hold.kept,
					withinTwoBounds:
						waitedMs <= TWO_BOUNDS_MS + TWO_BOUNDS_SLACK_MS ? "within two bounds" : `${Math.round(waitedMs)} ms`,
					leaseRows: (await db.leases(sessionId)).length,
					claimLost: store.sessionClaimLost?.(sessionId),
				}).toEqual({
					settled: "within the bound",
					outcome: "a store outage",
					backendAfter: null,
					changed: false,
					attempts,
					withinTwoBounds: "within two bounds",
					leaseRows: 1,
					claimLost: false,
				});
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
		const sessionId = "claim-given-up";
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
			poolMax: SESSION_SQL_POOL_MAX,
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

/**
 * A {@link Hold} whose case answers each statement itself: `answer` sends it (`send`) and gives the store its answer
 * when and as the case says. `before` is what the statement's connection sent before it.
 */
class Answers extends Hold {
	constructor(
		db: LeaseDb,
		readonly answer: (
			query: string,
			before: readonly string[],
			send: () => Promise<SqlSessionStorageResult>,
		) => Promise<SqlSessionStorageResult>,
	) {
		super(db, false, () => false);
	}

	override executor(target: SqlSessionStorageTransaction, sent: string[] = []): SqlSessionStorageTransaction {
		return {
			unsafe: (query, values) => {
				const before = [...sent];
				sent.push(query);
				const send = () => target.unsafe(query, values);
				return this.armed ? this.answer(query, before, send) : send();
			},
		};
	}
}

// The clock at an answer's arrival decides, not the bound's timer: a lease check whose answer reaches the store past
// its give-up time, before the timer had its turn, is no answer, as one the timer gave up on is. The case keeps the
// process busy until past the bound right at the fence's last statement on its connection (PostgreSQL's
// `SET LOCAL lock_timeout TO DEFAULT`, MySQL's lease read), so the store reads its answer before any timer can run.
// - A late answer, on every attempt: the store gives up on the attempt and sends the write once more, as for a stalled
//   check, and gives up on that one too: the write fails as an outage and the claim stays held.
// - A late lock refusal (MySQL, whose lease read is refused at once while another transaction holds the row's lock),
//   on the first attempt alone: a refusal past the bound is no answer either, so it does not lose the claim, and the
//   write the store sends once more lands.
// The control answers at once.
const LATE_MODES = ["control", "late answer", "late refusal"] as const;
for (const { adapter, url } of LEASE_BACKENDS) {
	if (adapter === "sqlite") continue;
	const dialect = adapter as "postgres" | "mysql";
	for (const mode of LATE_MODES) {
		if (mode === "late refusal" && dialect !== "mysql") continue;
		it.skipIf(!url)(
			mode === "control"
				? `control: a write whose lease check answers at once lands (${adapter})`
				: mode === "late answer"
					? `refuses a write whose lease check answers past its bound before the bound's timer runs, and keeps the lease (${adapter})`
					: `keeps the claim of a write whose lease read is refused past its bound before the bound's timer runs, and lands the write on a new connection (${adapter})`,
			async () => {
				// If this regresses, an answer that came too late is taken as a pass whenever the process was busy at the
				// bound, and the write goes on under a lease check the store had timed out; or a refusal that came too
				// late loses a claim the store still holds.
				await using cleanup = new AsyncDisposableStack();
				let reached = 0;
				let late = 0;
				const session = await openSession(
					cleanup,
					dialect,
					url ?? "",
					db =>
						new Answers(db, async (query, before, send) => {
							const endsFence =
								db.adapter === "postgres"
									? /^SET LOCAL lock_timeout TO DEFAULT/i.test(query) && before.some(sent => isFence(db, sent))
									: isFence(db, query);
							if (!endsFence) return send();
							reached++;
							const sentAt = performance.now();
							if (mode === "late refusal") {
								if (late > 0) return send();
								late++;
								Bun.sleepSync(Math.max(0, sentAt + LEASE_REPLY_BOUND_MS + 200 - performance.now()));
								throw Object.assign(
									new Error(
										"Statement aborted because lock(s) could not be acquired immediately and NOWAIT is set.",
									),
									{ errno: 3572 },
								);
							}
							const result = await send();
							if (mode === "late answer") {
								late++;
								Bun.sleepSync(Math.max(0, sentAt + LEASE_REPLY_BOUND_MS + 200 - performance.now()));
							}
							return result;
						}),
				);
				const { db, store, file, hold, manager } = session;
				// The session's file is in the store, under this store's claim, so the write runs its lease check.
				await manager.ensureOnDisk();
				await manager.flush();
				if (!(await db.row(file))) throw new Error("UNKNOWN: the session's file is not in the store");
				const before = await snapshot(db, file);
				hold.armed = true;
				const outcome = await FENCED_WRITES["a full write"](store, file).then(
					() => "landed",
					(error: Error) => `rejected: ${error.message}`,
				);
				hold.armed = false;
				await until(() => hold.open === 0, 10_000, { what: "the store's connections to go back" });
				if (reached === 0) throw new Error("UNKNOWN: the write sent no lease check");
				const changed = (await snapshot(db, file)) !== before;
				if (mode === "control") {
					expect({ outcome, changed }).toEqual({ outcome: "landed", changed: true });
					return;
				}
				const sessionId = manager.getSessionId();
				expect({
					outcome: outcome.includes("the session lease check did not answer within its bound")
						? "a store outage"
						: outcome,
					changed,
					late,
					leaseRows: (await db.leases(sessionId)).length,
					claimLost: store.sessionClaimLost?.(sessionId),
				}).toEqual(
					mode === "late answer"
						? { outcome: "a store outage", changed: false, late: 2, leaseRows: 1, claimLost: false }
						: { outcome: "landed", changed: true, late: 1, leaseRows: 1, claimLost: false },
				);
			},
			35_000,
		);
	}
}

// A fenced write the store runs again after its lease check answered (here the server chose its transaction as a
// deadlock's victim after the first check's bound had passed) sends its lease check again, and the bound covers the
// next attempt anew from the deadlock on: the wait for its connection, the wait for its lease check's answer, and that
// check's lock bound. The case answers the write's first statement after its lease check with the deadlock, past the
// first bound, and then:
// - "lease check": keeps the answer of the next lease check until it lets it go: the write fails as an outage within
//   a bound of the deadlock, and the claim stays held;
// - "connection": keeps the next attempt waiting for its connection until it lets it go: the same;
// - "lock refusal" (MySQL): refuses the next lease read's lock at once, as another transaction's lock refuses it:
//   inside the new lock bound that is a refusal to try again, not a lost claim, and the write lands.
// The control keeps nothing: the write lands on its second attempt.
const RETRY_MODES = ["control", "lease check", "connection", "lock refusal"] as const;
for (const { adapter, url } of LEASE_BACKENDS) {
	if (adapter === "sqlite") continue;
	const dialect = adapter as "postgres" | "mysql";
	for (const mode of RETRY_MODES) {
		if (mode === "lock refusal" && dialect !== "mysql") continue;
		it.skipIf(!url)(
			mode === "control"
				? `control: a write run again after its lease check answered lands (${adapter})`
				: mode === "lock refusal"
					? `lands a write run again after its lease check answered, whose next lease read is refused once past the first lock bound, and keeps the claim (${adapter})`
					: `fails a write run again after its lease check answered, as an outage within a bound, when the next attempt's ${mode} stalls (${adapter})`,
			async () => {
				// If this regresses, the bound's one timer has run before the write runs again, and the next attempt waits
				// as long as its stall does, past every bound of the store; or its lease read is held to the first lock
				// bound, and a refusal the next attempt should try again loses the claim.
				await using cleanup = new AsyncDisposableStack();
				let deadlocking = false;
				let deadlockedAt = Number.POSITIVE_INFINITY;
				let kept = false;
				const letGo = Promise.withResolvers<void>();
				const session = await openSession(
					cleanup,
					dialect,
					url ?? "",
					db =>
						new Answers(db, async (query, before, send) => {
							const afterFence =
								!isFence(db, query) && !/^SET LOCAL /i.test(query) && before.some(sent => isFence(db, sent));
							if (!deadlocking && afterFence) {
								deadlocking = true;
								await Bun.sleep(LEASE_REPLY_BOUND_MS + 500);
								deadlockedAt = performance.now();
								throw Object.assign(
									new Error("Deadlock found when trying to get lock; try restarting transaction"),
									{
										errno: db.adapter === "postgres" ? "40P01" : 1213,
									},
								);
							}
							if (deadlockedAt === Number.POSITIVE_INFINITY || kept || !isFence(db, query)) return send();
							if (mode === "lease check") {
								kept = true;
								const result = await send();
								await Promise.race([letGo.promise, Bun.sleep(12_000)]);
								return result;
							}
							if (mode === "lock refusal") {
								kept = true;
								throw Object.assign(
									new Error(
										"Statement aborted because lock(s) could not be acquired immediately and NOWAIT is set.",
									),
									{ errno: 3572 },
								);
							}
							return send();
						}),
				);
				const { db, store, file, hold, manager } = session;
				hold.beforeReserve = async () => {
					if (mode !== "connection" || deadlockedAt === Number.POSITIVE_INFINITY || kept) return;
					kept = true;
					await Promise.race([letGo.promise, Bun.sleep(12_000)]);
				};
				await manager.ensureOnDisk();
				await manager.flush();
				if (!(await db.row(file))) throw new Error("UNKNOWN: the session's file is not in the store");
				const before = await snapshot(db, file);
				hold.armed = true;
				const outcome = await FENCED_WRITES["a full write"](store, file).then(
					() => "landed",
					(error: Error) => `rejected: ${error.message}`,
				);
				const settledAt = performance.now();
				letGo.resolve();
				hold.armed = false;
				await until(() => hold.open === 0, 10_000, { what: "the store's connections to go back" });
				if (deadlockedAt === Number.POSITIVE_INFINITY) {
					throw new Error("UNKNOWN: the write sent nothing after its lease check");
				}
				if (mode !== "control" && !kept) throw new Error(`UNKNOWN: the next attempt's ${mode} was not reached`);
				const changed = (await snapshot(db, file)) !== before;
				const sessionId = manager.getSessionId();
				const claimLost = store.sessionClaimLost?.(sessionId);
				if (mode === "control" || mode === "lock refusal") {
					expect({ outcome, changed, claimLost }).toEqual({ outcome: "landed", changed: true, claimLost: false });
					return;
				}
				const waitedMs = settledAt - deadlockedAt;
				expect({
					outcome: outcome.includes("the session lease check did not answer within its bound")
						? "a store outage"
						: outcome,
					withinBound:
						waitedMs <= LEASE_REPLY_BOUND_MS + TWO_BOUNDS_SLACK_MS
							? "within a bound"
							: `${Math.round(waitedMs)} ms`,
					changed,
					leaseRows: (await db.leases(sessionId)).length,
					claimLost,
				}).toEqual({
					outcome: "a store outage",
					withinBound: "within a bound",
					changed: false,
					leaseRows: 1,
					claimLost: false,
				});
			},
			35_000,
		);
	}
}

// A write whose lease check answered is the caller's from then on: the bound gives up on nothing after that, also
// where the write's own COMMIT answers past the lease check's bound. The case holds that COMMIT's answer past the
// bound and counts the COMMITs the store sends: one, and the write lands.
for (const { adapter, url } of LEASE_BACKENDS) {
	if (adapter === "sqlite") continue;
	const dialect = adapter as "postgres" | "mysql";
	it.skipIf(!url)(
		`keeps a write whose own COMMIT answers past its lease check's bound, and sends that COMMIT once (${adapter})`,
		async () => {
			// If this regresses, the bound gives up on a write that it no longer covers: the write is told it failed,
			// or is sent again, while its COMMIT has landed.
			await using cleanup = new AsyncDisposableStack();
			let commits = 0;
			const session = await openSession(
				cleanup,
				dialect,
				url ?? "",
				db =>
					new Answers(db, async (query, before, send) => {
						if (!/^COMMIT\b/i.test(query) || !before.some(sent => isFence(db, sent))) return send();
						commits++;
						const result = await send();
						await Bun.sleep(LEASE_REPLY_BOUND_MS + 500);
						return result;
					}),
			);
			const { db, store, file, hold, manager } = session;
			await manager.ensureOnDisk();
			await manager.flush();
			if (!(await db.row(file))) throw new Error("UNKNOWN: the session's file is not in the store");
			const before = await snapshot(db, file);
			hold.armed = true;
			const outcome = await FENCED_WRITES["a full write"](store, file).then(
				() => "landed",
				(error: Error) => `rejected: ${error.message}`,
			);
			hold.armed = false;
			await until(() => hold.open === 0, 10_000, { what: "the store's connections to go back" });
			// The store sends that COMMIT itself on the write's reserved connection (MySQL: where the client reserves one).
			if (commits === 0) throw new Error("UNKNOWN: the store sent no COMMIT of the write on its own connection");
			const sessionId = manager.getSessionId();
			expect({
				outcome,
				changed: (await snapshot(db, file)) !== before,
				commits,
				leaseRows: (await db.leases(sessionId)).length,
				claimLost: store.sessionClaimLost?.(sessionId),
			}).toEqual({ outcome: "landed", changed: true, commits: 1, leaseRows: 1, claimLost: false });
		},
		35_000,
	);
}

/**
 * The session the wait-bound cases claim, by its file's name: a canonical session id, as real sessions have (on
 * PostgreSQL the store writes an append's lease fence into its text only for such an id), joined from its parts so that
 * the source holds no session id.
 */
const WAIT_BOUND_ID = ["01a2cb79", "0000", "7000", "8000", "0000000000d1"].join("-");

/**
 * A store of `db` whose claim of {@link WAIT_BOUND_ID} is registered and still unanswered: the case fails the lease
 * insert of the claim's first attempt, so the next write's own claim runs it again, under that write's wait bound.
 */
async function unansweredClaim(db: LeaseDb): Promise<{ store: SqlSessionStorage; file: string; release: () => void }> {
	let failed = 0;
	const hold = new Answers(db, async (query, _before, send) => {
		if (failed > 0 || !hold.isLeaseInsert(query)) return send();
		failed++;
		throw new Error("the case fails the lease insert of the claim's first attempt");
	});
	const store = await db.open({ lease: STILL, poolMax: SESSION_SQL_POOL_MAX, wrap: client => hold.wrap(client) });
	const file = db.dir.join("sessions", "-project-", `2026-11-17T00-00-00-000Z_${WAIT_BOUND_ID}.jsonl`);
	hold.armed = true;
	const release = await store.acquireSessionClaim?.(WAIT_BOUND_ID, file);
	if (failed !== 1 || typeof release !== "function") {
		release?.();
		throw new Error("UNKNOWN: the claim's first attempt did not fail at its lease insert");
	}
	return { store, file, release };
}

// A write's claim attempt that starts past the wait bound its session set (a send of SessionManager's lock wait that
// starts as that wait ends) still tries each lock once, as before the reply bound, with the reply's grace for its
// answers: a bound from that wait alone gives up before the attempt sends anything. The case sets the session's wait
// bound 2 s back, past the reply's 1 s grace, and writes. The control sets no wait bound.
const WAIT_BOUND_MODES = ["control", "wait bound passed"] as const;
for (const { adapter, url } of LEASE_BACKENDS) {
	if (adapter === "sqlite") continue;
	for (const mode of WAIT_BOUND_MODES) {
		it.skipIf(!url)(
			mode === "control"
				? `control: a write claims again after its claim's first attempt failed, and lands (${adapter})`
				: `gives the claim a write starts past its session's wait bound the reply's grace, and lands the write (${adapter})`,
			async () => {
				// If this regresses, the claim's bound runs from the session's wait bound alone: the store gives up on
				// an attempt started past it before any answer can come, and the write fails as an outage, where each of
				// the claim's locks answers at once.
				await using db = await openLeaseDb(adapter, url ?? "");
				const { store, file, release } = await unansweredClaim(db);
				try {
					if (mode === "wait bound passed") store.boundLeaseWait?.(file, performance.now() - 2_000);
					const outcome = await store.writeText(file, transcript(WAIT_BOUND_ID, "written under the claim")).then(
						() => "landed",
						(error: Error) => `rejected: ${error.message}`,
					);
					store.boundLeaseWait?.(file, undefined);
					expect({
						outcome,
						stored: (await db.row(file))?.content,
						leaseRows: (await db.leases(WAIT_BOUND_ID)).length,
						claimLost: store.sessionClaimLost?.(WAIT_BOUND_ID),
					}).toEqual({
						outcome: "landed",
						stored: transcript(WAIT_BOUND_ID, "written under the claim"),
						leaseRows: 1,
						claimLost: false,
					});
				} finally {
					release();
				}
			},
			35_000,
		);
	}
}

/** The store's reply grace past a claim's deadline (`LEASE_REPLY_GRACE_MS`). */
const REPLY_GRACE_MS = 1_000;
/** The timers' and the KILL check's own time past that grace on a loaded machine. */
const GAP_LOCK_SLACK_MS = 750;

// MySQL's lease INSERT waits for a gap lock under the session's row-lock wait alone, which the claim sets to end
// before its bound gives up: a write without a claim, open after its lease check answered, holds one where the
// missing lease row would go, and the claim's NOWAIT read does not wait for it. Each case starts the claiming write
// while that lock is held, and lets the lock go `letGoMs` later:
// - "wait bound ends": the session's wait bound ends 500 ms after the write starts, and the lock goes at 4 s, before
//   the claim's own 5 s lock bound would end. The write is refused by that wait bound and the reply's grace, before
//   the lock goes; the claim's INSERT, refused by its own lock wait (or ended by the KILL as the bound gives up),
//   leaves no lease row once the lock has gone, and nothing of the write lands.
// - "answers inside the wait bound": the wait bound ends at 3 s and the lock goes at 1 s: the INSERT answers inside
//   the wait, and the write lands before the wait bound ends.
// - control: no wait bound, the lock goes at 4 s: the write lands after the lock went, which shows the INSERT waited
//   for that lock.
const GAP_LOCK_MODES = [
	{ mode: "control", waitBoundMs: undefined, letGoMs: 4_000 },
	{ mode: "answers inside the wait bound", waitBoundMs: 3_000, letGoMs: 1_000 },
	{ mode: "wait bound ends", waitBoundMs: 500, letGoMs: 4_000 },
] as const;
for (const { adapter, url } of LEASE_BACKENDS) {
	if (adapter !== "mysql") continue;
	for (const { mode, waitBoundMs, letGoMs } of GAP_LOCK_MODES) {
		it.skipIf(!url)(
			mode === "control"
				? `control: a write's claim whose lease INSERT waits for a gap lock lands once the lock is let go (${adapter})`
				: mode === "answers inside the wait bound"
					? `lands a write whose claim's lease INSERT gets a gap lock inside its session's wait bound (${adapter})`
					: `refuses a write whose claim's lease INSERT waits for a gap lock past its session's wait bound, by that bound and the reply's grace, and commits no lease row after the lock goes (${adapter})`,
			async () => {
				// If this regresses, the claim's bound outlasts the wait its session set: the INSERT waits for the gap
				// lock past that wait, and the claim and the write land after the session stopped waiting for them.
				await using db = await openLeaseDb(adapter, url ?? "");
				const { store, file, release } = await unansweredClaim(db);
				let gate: GatedClient | undefined;
				const writer = await db.open({
					lease: STILL,
					wrap: client => {
						gate = gatedClient(client, new RegExp(`\\b${db.table}\\b`), "before");
						return gate.client;
					},
				});
				if (!gate) throw new Error("UNKNOWN: the writer's client was not gated");
				gate.close();
				const written = writer.writeText(file, transcript(WAIT_BOUND_ID, "a write without a claim"));
				let letGoAt = Number.POSITIVE_INFINITY;
				try {
					// The other write's lease check answered and took its gap lock; it stays open before its own statement.
					await gate.paused();
					const started = performance.now();
					setTimeout(() => {
						letGoAt = performance.now();
						gate?.open();
					}, letGoMs);
					const waitEnds = waitBoundMs === undefined ? Number.POSITIVE_INFINITY : started + waitBoundMs;
					if (waitBoundMs !== undefined) store.boundLeaseWait?.(file, waitEnds);
					const outcome = await store.writeText(file, transcript(WAIT_BOUND_ID, "written under the claim")).then(
						() => "landed",
						(error: Error) => `rejected: ${error.message}`,
					);
					const answeredAt = performance.now();
					store.boundLeaseWait?.(file, undefined);
					gate.open();
					await written;
					const stored = (await db.row(file))?.content;
					if (mode !== "wait bound ends") {
						expect({
							outcome,
							afterTheLockWasLetGo: answeredAt >= letGoAt,
							withinTheWaitBound: answeredAt <= waitEnds,
							stored,
						}).toEqual({
							outcome: "landed",
							afterTheLockWasLetGo: true,
							withinTheWaitBound: true,
							stored: transcript(WAIT_BOUND_ID, "written under the claim"),
						});
						return;
					}
					// The lock has gone: a killed INSERT that ran on would commit its lease row now. Read after the claim's
					// own 5 s lock bound, so a claim the KILL missed has had its time.
					await Bun.sleep(Math.max(0, started + 5_000 + REPLY_GRACE_MS - performance.now()));
					const lateMs = answeredAt - waitEnds - REPLY_GRACE_MS;
					expect({
						refused: outcome.startsWith("rejected"),
						byTheWaitBoundAndTheGrace: lateMs <= GAP_LOCK_SLACK_MS ? true : `${Math.round(lateMs)} ms late`,
						beforeTheLockWasLetGo: answeredAt < letGoAt,
						leaseRows: (await db.leases(WAIT_BOUND_ID)).length,
						stored,
					}).toEqual({
						refused: true,
						byTheWaitBoundAndTheGrace: true,
						beforeTheLockWasLetGo: true,
						leaseRows: 0,
						stored: transcript(WAIT_BOUND_ID, "a write without a claim"),
					});
				} finally {
					gate.open();
					await written.catch(() => undefined);
					release();
					await store.drain();
				}
			},
			35_000,
		);
	}
}
