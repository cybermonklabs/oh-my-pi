/**
 * What the SQL and Redis session stores establish about one journal write when another store changed the session
 * behind this store's view. The size check that finds the change runs before the write's first change, in its
 * conditional statement or script, so the write's receipt reads refused, while the error keeps its type for the
 * callers that handle a `SessionWriteConflictError` by type. A store whose view is current publishes, and the receipt
 * reads committed. SQLite always; PostgreSQL and MySQL where `OMP_TEST_SQL_POSTGRES_URL` and
 * `OMP_TEST_SQL_MYSQL_URL` name throwaway databases; Redis through the fake server the Redis store's own tests use.
 */
import { describe, expect, it } from "bun:test";
import { type JournalOutcome, JournalWrite } from "@oh-my-pi/pi-coding-agent/session/journal-publication";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { type SessionStorage, SessionWriteConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	type SqlSessionStorageAdapter,
	type SqlSessionStorageClient,
	SqlSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";
import { createFakeRedis } from "../helpers/session-dirs-2";

const SQL_STORES = [
	{ name: "SQLite", adapter: "sqlite", url: "sqlite::memory:" },
	{ name: "PostgreSQL", adapter: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
	{ name: "MySQL", adapter: "mysql", url: process.env.OMP_TEST_SQL_MYSQL_URL },
] as const;

const FIRST = '{"first":true}\n';
const EXTERNAL = '{"anotherStoreWroteThis":true}\n';

/**
 * One database that several stores open, as separate processes would: each `open()` is a store with its own view
 * (index) of the same table. PostgreSQL and MySQL get a table of their own, dropped at the end.
 */
async function openDb(
	adapter: SqlSessionStorageAdapter,
	url: string,
): Promise<{
	client: SQL;
	table: string;
	open(client?: SqlSessionStorageClient): Promise<SqlSessionStorage>;
	row(path: string): Promise<{ content: string } | undefined>;
	[Symbol.asyncDispose](): Promise<void>;
}> {
	const client = new SQL(url);
	const table = adapter === "sqlite" ? "omp_session_files" : `omp_receipt_${process.pid}_${Date.now()}`;
	const placeholder = adapter === "postgres" ? "$1" : "?";
	return {
		client,
		table,
		open: through => SqlSessionStorage.create({ client: through ?? client, adapter, table }),
		async row(path) {
			const rows = (await client.unsafe(`SELECT content FROM ${table} WHERE path = ${placeholder}`, [path])) as {
				content: string;
			}[];
			return rows[0];
		},
		async [Symbol.asyncDispose]() {
			if (adapter !== "sqlite") await client.unsafe(`DROP TABLE IF EXISTS ${table}`).catch(() => undefined);
			await client.end();
		},
	};
}

/** The settled outcome of `call`, which carries `write`, and what it threw: the caller ends the call, then reads `result`. */
async function settled(
	write: JournalWrite,
	call: () => Promise<void>,
): Promise<{ outcome: JournalOutcome; thrown: unknown }> {
	let thrown: unknown;
	try {
		await call();
	} catch (err) {
		thrown = err;
	}
	write.settle(thrown);
	// A queued publish settles `result` once the backend answers; one that never settles fails the row at its timeout.
	return { outcome: await write.result, thrown };
}

/** Check one write against a session `view` describes: refused with a conflict when stale, committed when current. */
function expectOutcome(view: "current" | "stale", result: { outcome: JournalOutcome; thrown: unknown }): void {
	if (view === "stale") {
		expect(result.thrown).toBeInstanceOf(SessionWriteConflictError);
		expect(result.outcome).toMatchObject({ kind: "refused", error: result.thrown });
	} else {
		expect(result.thrown).toBeUndefined();
		expect(result.outcome).toEqual({ kind: "committed" });
	}
}

for (const store of SQL_STORES) {
	describe.skipIf(!store.url)(`a ${store.name} store`, () => {
		it("reports an append to a session whose view is current", async () => {
			await using db = await openDb(store.adapter, store.url ?? "");
			const path = "/sessions/receipt/session.jsonl";
			const current = await db.open();
			await current.writeTextAtomic(path, FIRST);
			const writer = current.openWriter(path);
			const write = new JournalWrite();

			const result = await settled(write, () => writer.append('{"marker":true}\n', { receipt: write }));
			await writer.close().catch(() => undefined);

			expectOutcome("current", result);
			expect((await db.row(path))?.content).toBe(`${FIRST}{"marker":true}\n`);
		});

		it.each(["current", "stale"] as const)("reports a whole rewrite of a session whose view is %s", async view => {
			await using db = await openDb(store.adapter, store.url ?? "");
			const path = "/sessions/receipt/session.jsonl";
			const current = await db.open();
			await current.writeTextAtomic(path, FIRST);
			const other = await db.open();
			if (view === "stale") await other.writeTextAtomic(path, EXTERNAL);
			const write = new JournalWrite();

			const result = await settled(write, () =>
				current.writeTextAtomic(path, '{"rewritten":true}\n', { expectedSize: FIRST.length, receipt: write }),
			);

			expectOutcome(view, result);
			expect((await db.row(path))?.content).toBe(view === "stale" ? EXTERNAL : '{"rewritten":true}\n');
		});

		it.each(["current", "stale"] as const)(
			"reports a first write of a session that must not exist yet, whose view is %s",
			async view => {
				await using db = await openDb(store.adapter, store.url ?? "");
				const path = "/sessions/receipt/session.jsonl";
				const current = await db.open();
				// The store's view holds the path as missing before another store makes it.
				expect(current.existsSync(path)).toBe(false);
				const other = await db.open();
				if (view === "stale") await other.writeTextAtomic(path, EXTERNAL);
				const write = new JournalWrite();

				const result = await settled(write, () =>
					current.writeTextAtomic(path, '{"created":true}\n', { expectedSize: null, receipt: write }),
				);

				expectOutcome(view, result);
				expect((await db.row(path))?.content).toBe(view === "stale" ? EXTERNAL : '{"created":true}\n');
			},
		);
	});
}

describe("a SQLite store whose conditional rewrite changed no row", () => {
	it("leaves the rewrite unresolved when another writer made the expected size before the store re-read it", async () => {
		await using db = await openDb("sqlite", "sqlite::memory:");
		const path = "/sessions/receipt/session.jsonl";
		// Another writer's body of the size this store expects, which is not this store's body.
		const competitor = `${"x".repeat(FIRST.length - 1)}\n`;
		let raced = false;
		// The other writer changes the row's size just before this store's conditional UPDATE runs, so it matches no
		// row, then writes a body of the expected size before the store reads the row back.
		const racing: SqlSessionStorageClient = {
			options: { adapter: "sqlite" },
			async unsafe(query, values) {
				if (!raced && query.startsWith(`UPDATE ${db.table} SET content = ?, mtime_ms = ?, title = ?`)) {
					raced = true;
					await db.client.unsafe(`UPDATE ${db.table} SET content = ? WHERE path = ?`, [EXTERNAL, path]);
					const result = await db.client.unsafe(query, values);
					await db.client.unsafe(`UPDATE ${db.table} SET content = ? WHERE path = ?`, [competitor, path]);
					return result;
				}
				return db.client.unsafe(query, values);
			},
			transaction: callback => db.client.transaction(transaction => callback(transaction)),
		};
		const current = await db.open(racing);
		await current.writeTextAtomic(path, FIRST);
		const write = new JournalWrite();

		const result = await settled(write, () =>
			current.writeTextAtomic(path, '{"rewritten":true}\n', { expectedSize: FIRST.length, receipt: write }),
		);

		expect(raced).toBe(true);
		// v19.9 counts the matching size as the precondition holding and returns, though its body is not stored: the
		// receipt must not read committed.
		expect(result.thrown).toBeUndefined();
		expect((await db.row(path))?.content).toBe(competitor);
		expect(result.outcome).toMatchObject({
			kind: "unresolved",
			error: expect.objectContaining({ message: expect.stringContaining("without confirming") }),
		});
	});
});

describe("a Redis store", () => {
	it.each(["current", "stale"] as const)("reports a whole rewrite of a session whose view is %s", async view => {
		const redis = createFakeRedis();
		const open = async (): Promise<SessionStorage> => {
			const storage = await RedisSessionStorage.create({ client: redis });
			await storage.refresh();
			return storage;
		};
		const path = "/sessions/receipt/session.jsonl";
		const current = await open();
		await current.writeText(path, FIRST);
		const other = await open();
		if (view === "stale") await other.writeText(path, EXTERNAL);
		const write = new JournalWrite();

		const result = await settled(write, () =>
			current.writeTextAtomic(path, '{"rewritten":true}\n', { expectedSize: FIRST.length, receipt: write }),
		);

		expectOutcome(view, result);
		expect(redis.strings.get(`omp:sessions:file:${path}`)).toBe(view === "stale" ? EXTERNAL : '{"rewritten":true}\n');
	});

	it("leaves a whole rewrite unresolved when the script's reply is not its size check's refusal", async () => {
		const redis = createFakeRedis();
		const storage = await RedisSessionStorage.create({ client: redis });
		await storage.refresh();
		const path = "/sessions/receipt/session.jsonl";
		await storage.writeText(path, FIRST);
		// A reply the whole-write script never gives from its size check (a nil here): it proves nothing about what the
		// script did before it answered.
		const send = redis.send;
		redis.send = (async (command: string, args: string[]) =>
			command === "EVAL" && args[1] === "3" ? null : send(command, args)) as typeof redis.send;
		const write = new JournalWrite();

		const result = await settled(write, () =>
			storage.writeTextAtomic(path, '{"rewritten":true}\n', { expectedSize: FIRST.length, receipt: write }),
		);

		expect(result.thrown).toBeInstanceOf(SessionWriteConflictError);
		expect(result.outcome).toMatchObject({ kind: "unresolved", error: result.thrown });
	});
});
