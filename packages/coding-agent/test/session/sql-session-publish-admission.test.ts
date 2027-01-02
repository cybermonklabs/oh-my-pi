/**
 * The publish guard at the swap's admission (design 14.10). A guarded full rewrite checks its commit guard again in
 * the same synchronous step as it hands the swap's `COMMIT` to the database. So a guard that turns false after the
 * stream's final check (or a text publish's check) and before that hand-off swaps nothing, and a guard that turns
 * false after it leaves the swap to land.
 *
 * Runs on SQLite always, on PostgreSQL when `OMP_TEST_SQL_POSTGRES_URL` names a server, and on MySQL or MariaDB when
 * `OMP_TEST_SQL_MYSQL_URL` does.
 */
import { describe, expect, it } from "bun:test";
import {
	type SqlSessionStorageAdapter,
	SqlSessionStorage,
	type SqlSessionStorageClient,
	type SqlSessionStorageReservedConnection,
	type SqlSessionStorageResult,
	type SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import type { SQL } from "bun";
import { dropSessionStoreTables, openTestSqlClient, readStoredSession } from "../helpers/sql-session-storage";

type SqlClient = InstanceType<typeof SQL>;

const BACKENDS: ReadonlyArray<{ adapter: SqlSessionStorageAdapter; url: string | undefined }> = [
	{ adapter: "sqlite", url: "sqlite::memory:" },
	{ adapter: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
	{ adapter: "mysql", url: process.env.OMP_TEST_SQL_MYSQL_URL },
];

const PREVIOUS = "previous body\n";
const NEXT_LINES = ["rewritten first line\n", "rewritten second line\n"];

let tableSeq = 0;

/**
 * A client that passes every statement to `client`, and records what the swap sends: it sees the swap's row write
 * (`INSERT INTO <table> ... UPDATE`, sent by the swap transaction after the stream's last guard check) and can hold
 * it. It records each `COMMIT` and `ROLLBACK` the store makes on it ("COMMIT", "ROLLBACK"), and when the store
 * starts the execution of a `COMMIT` ("COMMIT handed off": `execute()` on the lazy query). A `COMMIT` that a
 * driver's own `transaction()` sends passes no statement here, so it is not recorded.
 */
class AdmissionClient implements SqlSessionStorageClient {
	readonly options: SqlSessionStorageClient["options"];
	readonly events: string[] = [];
	/** The swap's row write: set by a case once the store is open and the previous body is written. */
	watch = false;
	/** When set, the next row write waits for it; `reached` resolves as it starts to wait. */
	hold: PromiseWithResolvers<void> | undefined;
	readonly reached = Promise.withResolvers<void>();
	/** Called once at the next row write, before it is sent (or held). */
	onRowWrite: (() => void) | undefined;
	/** When set, the first `DELETE` after the next `ROLLBACK` fails here, unsent: a staging cleanup the database refused. */
	failDeleteAfterRollback = false;
	#rolledBack = false;
	readonly #client: SqlClient;
	readonly #table: string;

	constructor(client: SqlClient, table: string) {
		this.#client = client;
		this.#table = table;
		this.options = client.options;
	}

	unsafe(query: string, values?: unknown[]): Promise<SqlSessionStorageResult> {
		return this.#run(this.#client, query, values);
	}

	transaction(callback: (transaction: SqlSessionStorageTransaction) => Promise<void>): Promise<void> {
		return this.#client.transaction(transaction =>
			callback({ unsafe: (query, values) => this.#run(transaction, query, values) }),
		) as Promise<void>;
	}

	async reserve(): Promise<SqlSessionStorageReservedConnection> {
		const reserved = await this.#client.reserve();
		return {
			unsafe: (query, values) => this.#run(reserved, query, values),
			release: () => reserved.release(),
			close: () => reserved.close(),
		};
	}

	end(): Promise<void> {
		return this.#client.end();
	}

	#isRowWrite(query: string): boolean {
		return (
			query.startsWith("INSERT INTO ") &&
			query.includes(`${this.#table} (path, content, mtime_ms`) &&
			query.includes("UPDATE")
		);
	}

	#run(executor: SqlSessionStorageTransaction, query: string, values?: unknown[]): Promise<SqlSessionStorageResult> {
		if (query === "ROLLBACK") {
			this.events.push("ROLLBACK");
			if (this.failDeleteAfterRollback) this.#rolledBack = true;
		}
		if (this.#rolledBack && query.startsWith("DELETE")) {
			this.#rolledBack = false;
			this.failDeleteAfterRollback = false;
			this.events.push("staging cleanup refused");
			return Promise.reject(new Error("injected: the staging cleanup failed"));
		}
		if (query === "COMMIT") {
			this.events.push("COMMIT");
			const sent = executor.unsafe(query, values);
			const execute = (sent as { execute?: unknown }).execute;
			if (typeof execute === "function") {
				(sent as unknown as { execute: () => unknown }).execute = () => {
					this.events.push("COMMIT handed off");
					return execute.call(sent);
				};
			}
			return sent;
		}
		if (this.watch && this.#isRowWrite(query)) {
			this.watch = false;
			this.events.push("row write");
			const onRowWrite = this.onRowWrite;
			this.onRowWrite = undefined;
			onRowWrite?.();
			const hold = this.hold;
			this.hold = undefined;
			if (hold) {
				this.reached.resolve();
				return hold.promise.then(() => executor.unsafe(query, values));
			}
		}
		return executor.unsafe(query, values);
	}
}

interface Opened {
	readonly raw: SqlClient;
	readonly client: AdmissionClient;
	readonly storage: SqlSessionStorage;
	readonly table: string;
	readonly path: string;
}

async function open(adapter: SqlSessionStorageAdapter, url: string): Promise<Opened> {
	const raw = openTestSqlClient(url);
	const table = `omp_adm_${process.pid}_${Date.now().toString(36)}_${tableSeq++}`;
	const client = new AdmissionClient(raw, table);
	const storage = await SqlSessionStorage.create({ client, table });
	await storage.refresh();
	const path = `/sessions/admission/${table}.jsonl`;
	await storage.writeText(path, PREVIOUS);
	await storage.drain();
	expect(await readStoredSession(raw, table, path, adapter)).toBe(PREVIOUS);
	return { raw, client, storage, table, path };
}

async function close(opened: Opened, adapter: SqlSessionStorageAdapter): Promise<void> {
	await opened.storage.drain().catch(() => undefined);
	if (adapter !== "sqlite") await dropSessionStoreTables(opened.raw, opened.table, `${opened.table}_leases`);
	await opened.raw.end();
}

/** The two guarded publishes: a text publish (`writeFull`) and a streamed one (`writeFullStream`). */
const PUBLISHES = [
	{
		kind: "text",
		publish: (storage: SqlSessionStorage, path: string, guard: () => boolean) =>
			storage.writeTextAtomic(path, NEXT_LINES.join(""), { commitGuard: guard }),
	},
	{
		kind: "stream",
		publish: (storage: SqlSessionStorage, path: string, guard: () => boolean) => {
			const write = storage.writeLinesAtomic;
			if (!write) throw new Error("SqlSessionStorage has no writeLinesAtomic");
			return write.call(storage, path, NEXT_LINES, { commitGuard: guard });
		},
	},
] as const;

function settled(promise: Promise<unknown>): Promise<string> {
	return promise.then(
		() => "resolved",
		(err: unknown) => `rejected: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`,
	);
}

for (const { adapter, url } of BACKENDS) {
	describe.skipIf(!url)(`publish guard at the swap's admission (${adapter})`, () => {
		for (const { kind, publish } of PUBLISHES) {
			it(`${kind}: a guard that turns false before the swap's COMMIT swaps nothing`, async () => {
				const opened = await open(adapter, url as string);
				try {
					let allowed = true;
					const calls: boolean[] = [];
					const guard = () => {
						calls.push(allowed);
						return allowed;
					};
					const hold = Promise.withResolvers<void>();
					opened.client.hold = hold;
					opened.client.watch = true;
					const outcome = settled(publish(opened.storage, opened.path, guard));
					await opened.client.reached.promise;
					// Every check before the swap passed; the row revision is unchanged. Another writer takes over.
					expect(calls.every(Boolean)).toBe(true);
					allowed = false;
					opened.client.events.push("guard turned false");
					hold.resolve();
					expect(await outcome).toBe("resolved");
					expect({
						stored: await readStoredSession(opened.raw, opened.table, opened.path, adapter),
						// The admission check ran after the guard turned false, and the swap's transaction (the one that
						// sent the row write) ended in ROLLBACK, with no COMMIT. A streamed write then removes its staging
						// set in a transaction of its own, whose COMMIT comes after that ROLLBACK.
						lastCheck: calls.at(-1),
						swapEnd: opened.client.events
							.slice(opened.client.events.indexOf("row write"))
							.find(event => event === "COMMIT" || event === "ROLLBACK"),
					}).toEqual({ stored: PREVIOUS, lastCheck: false, swapEnd: "ROLLBACK" });
				} finally {
					await close(opened, adapter);
				}
			}, 30_000);

			it(`${kind}: a guard that turns false right after the admission leaves the swap to land`, async () => {
				const opened = await open(adapter, url as string);
				try {
					let allowed = true;
					let armed = false;
					const guard = () => {
						const answer = allowed;
						if (armed) {
							armed = false;
							// The invalidation runs in the first job after the admission check: an `await` between the
							// check and the hand-off (mutant m40) would let it run before the hand-off.
							queueMicrotask(() => {
								allowed = false;
								opened.client.events.push("guard turned false");
							});
						}
						return answer;
					};
					opened.client.onRowWrite = () => {
						armed = true;
					};
					opened.client.watch = true;
					expect(await settled(publish(opened.storage, opened.path, guard))).toBe("resolved");
					const events = opened.client.events;
					const fromRowWrite = events.slice(events.indexOf("row write"));
					expect({
						stored: await readStoredSession(opened.raw, opened.table, opened.path, adapter),
						order: fromRowWrite
							.filter(event => event === "COMMIT handed off" || event === "guard turned false")
							.slice(0, 2),
					}).toEqual({
						stored: NEXT_LINES.join(""),
						// The control: the COMMIT's execution started in the admission's own synchronous step.
						order: ["COMMIT handed off", "guard turned false"],
					});
				} finally {
					await close(opened, adapter);
				}
			}, 30_000);
		}

		// A body equal to the stored one is the case a read-back would take as landed.
		for (const [body, lines] of [
			["another body", NEXT_LINES],
			["the stored body", [PREVIOUS]],
		] as const) {
			it(`stream: a staging set the refused swap cannot remove fails the write (${body})`, async () => {
				const opened = await open(adapter, url as string);
				try {
					let allowed = true;
					const hold = Promise.withResolvers<void>();
					opened.client.hold = hold;
					opened.client.watch = true;
					opened.client.failDeleteAfterRollback = true;
					const write = opened.storage.writeLinesAtomic;
					if (!write) throw new Error("SqlSessionStorage has no writeLinesAtomic");
					const outcome = settled(write.call(opened.storage, opened.path, lines, { commitGuard: () => allowed }));
					await opened.client.reached.promise;
					allowed = false;
					hold.resolve();
					expect({
						outcome: await outcome,
						stored: await readStoredSession(opened.raw, opened.table, opened.path, adapter),
						cleanupRefused: opened.client.events.includes("staging cleanup refused"),
					}).toEqual({
						// The database failed a statement: the caller hears that, not a clean refusal it would read as
						// "not published, nothing wrong", and not a read-back that finds its own bytes stored.
						outcome: "rejected: Error: injected: the staging cleanup failed",
						stored: PREVIOUS,
						cleanupRefused: true,
					});
				} finally {
					await close(opened, adapter);
				}
			}, 30_000);
		}

		// A MySQL or MariaDB client without reserve() is refused at start-up (CHAIN9 section 4), so a guarded swap always
		// runs on a reserved connection there; the refusal's row is in sql-session-postgres-transaction.test.ts ("a MySQL
		// client without reserve() is refused at open").
	});
}
