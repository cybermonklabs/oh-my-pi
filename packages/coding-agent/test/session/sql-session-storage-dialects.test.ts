/**
 * Functional tests for {@link SqlSessionStorage}'s session-row-plus-parts
 * schema, driven through the store's public surface. They run against SQLite
 * always, and against PostgreSQL and MySQL when `OMP_TEST_SQL_POSTGRES_URL` /
 * `OMP_TEST_SQL_MYSQL_URL` name a throwaway database (a MySQL 8 server that
 * requires RSA key retrieval needs `?ssl=require` on the URL). Every test
 * creates its own table and drops it when done, so runs do not collide.
 */

import { describe, expect, it } from "bun:test";
import {
	FileSessionStorage,
	SessionReadConflictError,
	SessionWriteConflictError,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	parseTitleSlotLine,
	type SessionTitleUpdate,
	serializeTitleSlot,
} from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import {
	SqlSessionStorage,
	type SqlSessionStorageAdapter,
	type SqlSessionStorageClient,
	type SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import {
	dropSessionStoreTables,
	racingTitleUpdate,
	readStoredParts,
	readStoredSession,
} from "../helpers/sql-session-storage";
import { POSTGRES_TRANSACTION_POOLER, reserveWrapped } from "./sql-session-lease-fixture";

type SqlClient = InstanceType<typeof SQL>;

const MiB = 1024 * 1024;

const BACKENDS: ReadonlyArray<{ adapter: SqlSessionStorageAdapter; url: string | undefined }> = [
	{ adapter: "sqlite", url: "sqlite::memory:" },
	{ adapter: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
	{ adapter: "mysql", url: process.env.OMP_TEST_SQL_MYSQL_URL },
];

/** The session table as Oh My Pi created it before parts existed: no `byte_len`, no `<table>_parts`. */
function oldSchema(adapter: SqlSessionStorageAdapter, table: string): string {
	if (adapter === "mysql") {
		return (
			`CREATE TABLE ${table} (path VARCHAR(512) NOT NULL PRIMARY KEY, content LONGTEXT NOT NULL, ` +
			`mtime_ms BIGINT NOT NULL, title TEXT NULL, title_source VARCHAR(16) NULL, title_updated_at VARCHAR(64) NULL` +
			`) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`
		);
	}
	const integer = adapter === "postgres" ? "BIGINT" : "INTEGER";
	return (
		`CREATE TABLE ${table} (path TEXT PRIMARY KEY, content TEXT NOT NULL, mtime_ms ${integer} NOT NULL, ` +
		`title TEXT, title_source TEXT, title_updated_at TEXT)`
	);
}

/** The parts table DDL that docs/session.md gives `createTable: false` consumers. */
function partsSchema(adapter: SqlSessionStorageAdapter, table: string): string {
	if (adapter === "mysql") {
		return (
			`CREATE TABLE ${table}_parts (path VARCHAR(512) NOT NULL, start_offset BIGINT NOT NULL, ` +
			`content LONGTEXT NOT NULL, PRIMARY KEY (path, start_offset)` +
			`) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`
		);
	}
	const integer = adapter === "postgres" ? "BIGINT" : "INTEGER";
	return (
		`CREATE TABLE ${table}_parts (path TEXT NOT NULL, start_offset ${integer} NOT NULL, ` +
		`content TEXT NOT NULL, PRIMARY KEY (path, start_offset))`
	);
}

/** The blob table DDL that docs/session.md gives `createTable: false` consumers. */
function blobsSchema(adapter: SqlSessionStorageAdapter, table: string): string {
	if (adapter === "mysql") {
		return (
			`CREATE TABLE ${table}_blobs (sha256 CHAR(64) NOT NULL PRIMARY KEY, content LONGBLOB NOT NULL, ` +
			`byte_len BIGINT NOT NULL, mime_type VARCHAR(127) NULL, created_ms BIGINT NOT NULL` +
			`) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`
		);
	}
	const integer = adapter === "postgres" ? "BIGINT" : "INTEGER";
	return (
		`CREATE TABLE ${table}_blobs (sha256 TEXT PRIMARY KEY, content ${adapter === "postgres" ? "BYTEA" : "BLOB"} NOT NULL, ` +
		`byte_len ${integer} NOT NULL, mime_type TEXT, created_ms ${integer} NOT NULL)`
	);
}

/** The reference table DDL that docs/session.md gives `createTable: false` consumers: the table, then its index. */
function refsSchema(adapter: SqlSessionStorageAdapter, table: string): string[] {
	if (adapter === "mysql") {
		return [
			`CREATE TABLE ${table}_refs (path VARCHAR(512) NOT NULL, sha256 CHAR(64) NOT NULL, ` +
				`PRIMARY KEY (path, sha256), INDEX ${table}_rhash (sha256)` +
				`) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`,
		];
	}
	return [
		`CREATE TABLE ${table}_refs (path TEXT NOT NULL, sha256 TEXT NOT NULL, PRIMARY KEY (path, sha256))`,
		`CREATE INDEX ${table}_rhash ON ${table}_refs (sha256)`,
	];
}

/**
 * The receipt table DDL that docs/session.md gives `createTable: false` consumers (CHAIN9 r6 section 4 and U5), as a
 * consumer types it by hand: the check's list written without the space the store's own DDL has, which PostgreSQL
 * prints the same (r6 section 13, 00:42Z, the row of a table made by hand).
 */
function receiptsSchema(adapter: SqlSessionStorageAdapter, table: string): string {
	if (adapter === "mysql") {
		return (
			`CREATE TABLE ${table}_reqs (request_id VARCHAR(32) CHARACTER SET ascii NOT NULL PRIMARY KEY, ` +
			"state VARCHAR(4) NOT NULL, result TEXT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin"
		);
	}
	return `CREATE TABLE ${table}_reqs (request_id TEXT PRIMARY KEY, state TEXT NOT NULL CHECK (state IN ('done','void')), result TEXT)`;
}

let tableSeq = 0;

/** One test's database: a fresh table name, its clients, and the cleanup that drops both tables. */
class Db implements AsyncDisposable {
	readonly table = `omp_test_${process.pid}_${Date.now().toString(36)}_${tableSeq++}`;
	readonly client: SqlClient;
	readonly #clients: SqlClient[] = [];

	constructor(
		readonly adapter: SqlSessionStorageAdapter,
		readonly url: string,
	) {
		this.client = new SQL(url);
		this.#clients.push(this.client);
	}

	/** A second client of the same database; SQLite's in-memory database lives only on the first. */
	connect(options: { max?: number; connection?: Record<string, string> } = {}): SqlClient {
		if (this.adapter === "sqlite") return this.client;
		const client = new SQL(this.url, options);
		this.#clients.push(client);
		return client;
	}

	/**
	 * A second client of one connection whose lock waits end after 1 s. On PostgreSQL that is the connection's own
	 * `lock_timeout`, a start parameter, which the opening of every store transaction keeps (`SET LOCAL lock_timeout
	 * TO DEFAULT`) where it sets a session-level `SET` back; on MySQL a session-level `innodb_lock_wait_timeout`.
	 */
	async lockBoundClient(): Promise<SqlClient> {
		if (this.adapter === "postgres") return this.connect({ max: 1, connection: { lock_timeout: "1s" } });
		const client = this.connect({ max: 1 });
		await client.unsafe("SET SESSION innodb_lock_wait_timeout = 1");
		return client;
	}

	/** A store on the table with every row loaded: a store loads none when it opens, and the cases read paths synchronously. */
	async open(options: { createTable?: boolean; client?: SqlClient } = {}): Promise<SqlSessionStorage> {
		const storage = await SqlSessionStorage.create({
			client: options.client ?? this.client,
			table: this.table,
			createTable: options.createTable,
		});
		await storage.refresh();
		return storage;
	}

	/** Run fixture SQL written with `?` placeholders on any dialect. */
	async sql(query: string, values: unknown[] = []): Promise<void> {
		let n = 0;
		const text = this.adapter === "postgres" ? query.replace(/\?/g, () => `$${++n}`) : query;
		await this.client.unsafe(text, values);
	}

	stored(path: string): Promise<string | null> {
		return readStoredSession(this.client, this.table, path, this.adapter);
	}

	parts(path: string): Promise<string[]> {
		return readStoredParts(this.client, this.table, path, this.adapter);
	}

	async [Symbol.asyncDispose](): Promise<void> {
		await dropSessionStoreTables(this.client, this.table);
		for (const client of this.#clients) await client.end();
	}
}

/** Every window's head and tail must equal what {@link FileSessionStorage} returns for the same bytes on disk. */
async function expectSlicesMatchFile(
	storage: SqlSessionStorage,
	path: string,
	content: string,
	windows: ReadonlyArray<readonly [number, number]>,
): Promise<void> {
	using dir = TempDir.createSync("@omp-sql-session-slices-");
	const file = dir.join("session.jsonl");
	await Bun.write(file, content);
	const reference = new FileSessionStorage();
	for (const [prefix, suffix] of windows) {
		expect({ prefix, suffix, slices: await storage.readTextSlices(path, prefix, suffix) }).toEqual({
			prefix,
			suffix,
			slices: await reference.readTextSlices(file, prefix, suffix),
		});
	}
}

/** Windows whose head ends, or whose tail starts, within two bytes either side of each boundary. */
function windowsAround(boundaries: readonly number[], size: number): Array<[number, number]> {
	const windows: Array<[number, number]> = [];
	for (const at of boundaries) {
		for (const delta of [-2, -1, 0, 1, 2]) windows.push([at + delta, 0], [0, size - at - delta]);
	}
	return windows;
}

async function headsOf(storage: SqlSessionStorage, path: string): Promise<Record<string, string>> {
	const firstLine = (text: string): string => text.slice(0, text.indexOf("\n") + 1);
	const chunks: Uint8Array[] = [];
	for await (const chunk of storage.readChunks(path)) chunks.push(chunk);
	return {
		readText: firstLine(await storage.readText(path)),
		readTextSlices: firstLine((await storage.readTextSlices(path, 4096, 0))[0]),
		readTextFrom: firstLine((await storage.readTextFrom(path, 0, 4096)).text),
		readChunks: firstLine(Buffer.concat(chunks).toString("utf8")),
	};
}

function everywhere(line: string): Record<string, string> {
	return { readText: line, readTextSlices: line, readTextFrom: line, readChunks: line };
}

async function titlesOf(storage: SqlSessionStorage, path: string): Promise<Record<string, string | undefined>> {
	return Object.fromEntries(
		Object.entries(await headsOf(storage, path)).map(([reader, line]) => [reader, parseTitleSlotLine(line)?.title]),
	);
}

function refusingTitleWrites(client: SqlClient, refuse: { next: boolean }): SqlSessionStorageClient {
	const guarded = async (executor: SqlSessionStorageTransaction, query: string, values?: unknown[]) => {
		if (refuse.next && /^UPDATE \S+ SET title = /.test(query)) {
			refuse.next = false;
			throw new Error("title write refused before its commit");
		}
		return executor.unsafe(query, values);
	};
	return {
		options: client.options,
		unsafe: (query, values) => guarded(client, query, values),
		transaction: callback =>
			client.transaction(transaction =>
				callback({ unsafe: (query, values) => guarded(transaction, query, values) }),
			),
		...reserveWrapped(client, connection => ({ unsafe: (query, values) => guarded(connection, query, values) })),
	};
}

for (const { adapter, url } of BACKENDS) {
	describe.skipIf(!url)(`SqlSessionStorage session parts (${adapter})`, () => {
		const connect = (): Db => new Db(adapter, url ?? "");

		it("stores each append as its own part after the existing content", async () => {
			await using db = connect();
			const storage = await db.open();
			const path = "/sessions/p/append.jsonl";
			await storage.writeText(path, "head ✓\n");
			const writer = storage.openWriter(path);
			await writer.append("€ one\n");
			await writer.append("😀 two\n");
			await writer.close();
			// An append to a path with no row creates the session.
			const fresh = "/sessions/p/fresh.jsonl";
			const freshWriter = storage.openWriter(fresh);
			await freshWriter.append("first\n");
			await freshWriter.close();

			const expected = "head ✓\n€ one\n😀 two\n";
			expect(await storage.readText(path)).toBe(expected);
			expect(await db.parts(path)).toEqual(["head ✓\n", "€ one\n", "😀 two\n"]);
			expect(await db.stored(path)).toBe(expected);

			const reloaded = await db.open();
			expect(reloaded.statSync(path).size).toBe(Buffer.byteLength(expected));
			expect(await reloaded.readText(path)).toBe(expected);
			expect(await reloaded.readText(fresh)).toBe("first\n");
		});

		it("replaces every part on a full write and empties the session on truncate", async () => {
			await using db = connect();
			const storage = await db.open();
			const path = "/sessions/p/rewrite.jsonl";
			await storage.writeText(path, "old\n");
			const appender = storage.openWriter(path);
			await appender.append("old tail\n");
			await appender.close();

			await storage.writeText(path, "new\n");
			expect(await storage.readText(path)).toBe("new\n");
			expect(await db.parts(path)).toEqual(["new\n"]);

			const truncating = storage.openWriter(path, { flags: "w" });
			await truncating.append("fresh\n");
			await truncating.close();
			const reloaded = await db.open();
			expect(reloaded.statSync(path).size).toBe(6);
			expect(await reloaded.readText(path)).toBe("fresh\n");
			expect(await db.stored(path)).toBe("fresh\n");
		});

		it("commits a size-checked replace at the current size and conflicts at a stale one", async () => {
			await using db = connect();
			const storage = await db.open();
			const peer = await db.open({ client: db.connect() });
			const path = "/sessions/p/checked.jsonl";
			const body = "one\ntwo 😀\n";
			await storage.writeText(path, body);

			// A byte-identical replace at the current size is no conflict (MySQL reports it as 0 affected rows).
			storage.writeTextSync(path, body, { expectedSize: Buffer.byteLength(body) });
			await storage.drain();
			await storage.writeTextAtomic(path, "rewritten\n", { expectedSize: Buffer.byteLength(body) });
			expect(await storage.readText(path)).toBe("rewritten\n");

			await peer.refresh();
			const peerWriter = peer.openWriter(path);
			await peerWriter.append("peer\n");
			await peerWriter.close();

			await expect(storage.writeTextAtomic(path, "stale\n", { expectedSize: 10 })).rejects.toBeInstanceOf(
				SessionWriteConflictError,
			);
			expect(await (await db.open()).readText(path)).toBe("rewritten\npeer\n");
		});

		it("creates a missing session over orphan parts and refuses to create an existing one", async () => {
			await using db = connect();
			const late = await db.open();
			const storage = await db.open();
			const path = "/sessions/p/created.jsonl";
			await db.sql(`INSERT INTO ${db.table}_parts (path, start_offset, content) VALUES (?, ?, ?), (?, ?, ?)`, [
				path,
				0,
				"orphan-1\n",
				path,
				9,
				"orphan-2\n",
			]);

			storage.writeTextSync(path, "created\n", { expectedSize: null });
			await storage.drain();
			expect(await storage.readText(path)).toBe("created\n");
			expect(await db.parts(path)).toEqual(["created\n"]);

			await expect(late.writeTextAtomic(path, "late\n", { expectedSize: null })).rejects.toBeInstanceOf(
				SessionWriteConflictError,
			);
			expect(await (await db.open()).readText(path)).toBe("created\n");
		});

		it("renames a session with its parts over an existing destination", async () => {
			await using db = connect();
			const storage = await db.open();
			const source = "/sessions/p/source.jsonl";
			const destination = "/sessions/p/destination.jsonl";
			await storage.writeText(source, "source head\n");
			const sourceWriter = storage.openWriter(source);
			await sourceWriter.append("source tail 😀\n");
			await sourceWriter.close();
			await storage.writeText(destination, "destination head\n");
			const destinationWriter = storage.openWriter(destination);
			await destinationWriter.append("destination tail\n");
			await destinationWriter.close();

			await storage.rename(source, destination);
			const moved = "source head\nsource tail 😀\n";
			expect(storage.existsSync(source)).toBe(false);
			expect(await storage.readText(destination)).toBe(moved);
			const reloaded = await db.open();
			expect(reloaded.existsSync(source)).toBe(false);
			expect(await reloaded.readText(destination)).toBe(moved);
			expect(await db.parts(source)).toEqual([]);

			await storage.rename(destination, destination);
			expect(await storage.readText(destination)).toBe(moved);
			await db.sql(`DELETE FROM ${db.table} WHERE path = ?`, [destination]);
			await expect(storage.rename(destination, destination)).rejects.toMatchObject({ code: "ENOENT" });
		});

		it("deletes a session's row and parts together", async () => {
			await using db = connect();
			const storage = await db.open();
			const session = "/sessions/p/s1.jsonl";
			const sidecar = "/sessions/p/s1/draft.txt";
			const other = "/sessions/p/other.jsonl";
			await storage.writeText(session, "session\n");
			const writer = storage.openWriter(session);
			await writer.append("more\n");
			await writer.close();
			await storage.writeText(sidecar, "draft");
			await storage.writeText(other, "other\n");

			await storage.deleteSessionWithArtifacts(session);
			await storage.unlink(other);

			const reloaded = await db.open();
			for (const path of [session, sidecar, other]) {
				expect(reloaded.existsSync(path)).toBe(false);
				expect(await db.parts(path)).toEqual([]);
			}
		});

		it("keeps title updates across reloads of a session stored in parts", async () => {
			await using db = connect();
			const storage = await db.open();
			const path = "/sessions/p/titled.jsonl";
			const header = `${JSON.stringify({ type: "session", id: "s", timestamp: "t1", cwd: "/repo" })}\n`;
			const entry = `${JSON.stringify({ type: "message", id: "m" })}\n`;
			await storage.writeText(
				path,
				`${serializeTitleSlot({ title: "Old", source: "auto", updatedAt: "t1" })}${header}`,
			);
			const writer = storage.openWriter(path);
			await writer.append(entry);
			await writer.close();

			await storage.updateSessionTitle(path, { title: "New", source: "user", updatedAt: "t2" });

			const expectedTitle = { type: "title", title: "New", source: "user", updatedAt: "t2" };
			for (const view of [storage, await db.open()]) {
				const content = await view.readText(path);
				expect(JSON.parse(content.split("\n")[0])).toMatchObject(expectedTitle);
				expect(content.endsWith(`${header}${entry}`)).toBe(true);
				expect(JSON.parse((await view.readTextSlices(path, 256, 0))[0].split("\n")[0])).toMatchObject(
					expectedTitle,
				);
			}
		});

		it("reads another store's rename and clear without a refresh, and a row without title metadata as stored", async () => {
			await using db = connect();
			const storage = await db.open();
			const peer = await db.open({ client: db.connect() });
			const path = "/sessions/p/peer.jsonl";
			const header = `${JSON.stringify({ type: "session", id: "s", timestamp: "t1", cwd: "/repo" })}\n`;
			const old: SessionTitleUpdate = { title: "Old", source: "auto", updatedAt: "t1" };
			await storage.writeText(path, `${serializeTitleSlot(old)}${header}`);
			await peer.refresh();
			const peerBefore = await headsOf(peer, path);

			const renamed: SessionTitleUpdate = { title: "New", source: "user", updatedAt: "t2" };
			await storage.updateSessionTitle(path, renamed);
			const peerRenamed = await headsOf(peer, path);
			const cleared: SessionTitleUpdate = { title: "", source: "user", updatedAt: "t3" };
			await storage.updateSessionTitle(path, cleared);
			const peerCleared = await headsOf(peer, path);

			const storedSlot = `${serializeTitleSlot({ title: "Stored", source: "auto", updatedAt: "t0" })}${header}`;
			for (const [file, content] of [
				["/sessions/p/stored-slot.jsonl", storedSlot],
				["/sessions/p/legacy.jsonl", header],
			]) {
				await db.sql(`INSERT INTO ${db.table} (path, content, mtime_ms, byte_len) VALUES (?, ?, ?, ?)`, [
					file,
					content,
					1,
					Buffer.byteLength(content),
				]);
			}
			await peer.refresh();
			expect({
				before: peerBefore,
				renamed: peerRenamed,
				cleared: peerCleared,
				storedSlot: await peer.readText("/sessions/p/stored-slot.jsonl"),
				storedSlotTitles: await titlesOf(peer, "/sessions/p/stored-slot.jsonl"),
				legacy: await peer.readText("/sessions/p/legacy.jsonl"),
				legacyHeads: await headsOf(peer, "/sessions/p/legacy.jsonl"),
			}).toEqual({
				before: everywhere(serializeTitleSlot(old)),
				renamed: everywhere(serializeTitleSlot(renamed)),
				cleared: everywhere(serializeTitleSlot(cleared)),
				storedSlot,
				storedSlotTitles: {
					readText: "Stored",
					readTextSlices: "Stored",
					readTextFrom: "Stored",
					readChunks: "Stored",
				},
				legacy: header,
				legacyHeads: everywhere(header),
			});
		});

		it("carries no earlier title over a rewrite without one, a truncation, or a move onto a titled path", async () => {
			await using db = connect();
			const storage = await db.open();
			const header = `${JSON.stringify({ type: "session", id: "s", timestamp: "t1", cwd: "/repo" })}\n`;
			const titled = (title: string): string =>
				`${serializeTitleSlot({ title, source: "user", updatedAt: "t1" })}${header}`;
			const rename = (title: string): SessionTitleUpdate => ({ title, source: "user", updatedAt: "t2" });
			const [rewritten, truncated, moved, target] = ["rewritten", "truncated", "moved", "target"].map(
				name => `/sessions/p/${name}.jsonl`,
			);
			for (const path of [rewritten, truncated, target]) {
				await storage.writeText(path, titled("Before"));
				await storage.updateSessionTitle(path, rename("Renamed before"));
			}
			await storage.writeText(moved, header);

			await storage.writeText(rewritten, header);
			const writer = storage.openWriter(truncated, { flags: "w" });
			await writer.append(header);
			await writer.close();
			await storage.rename(moved, target);
			await storage.drain();

			const reopened = await db.open();
			for (const view of [storage, reopened]) {
				expect({
					rewritten: await headsOf(view, rewritten),
					truncated: await headsOf(view, truncated),
					target: await headsOf(view, target),
				}).toEqual({ rewritten: everywhere(header), truncated: everywhere(header), target: everywhere(header) });
			}
		});

		it("keeps the durable title and time on this store and another when a title write fails before it commits, and a later one wins", async () => {
			await using db = connect();
			const refuse = { next: false };
			const storage = await SqlSessionStorage.create({
				client: refusingTitleWrites(db.client, refuse),
				table: db.table,
			});
			const peer = await db.open({ client: db.connect() });
			const path = "/sessions/p/failed-title.jsonl";
			const header = `${JSON.stringify({ type: "session", id: "s", timestamp: "t1", cwd: "/repo" })}\n`;
			await storage.writeText(
				path,
				`${serializeTitleSlot({ title: "Durable", source: "auto", updatedAt: "t1" })}${header}`,
			);
			await peer.refresh();
			const before = storage.statSync(path).mtimeMs;

			refuse.next = true;
			await expect(
				storage.updateSessionTitle(path, { title: "Lost", source: "user", updatedAt: "t2" }),
			).rejects.toThrow("title write refused before its commit");
			const afterFailure = {
				local: await titlesOf(storage, path),
				peer: await titlesOf(peer, path),
				time: storage.statSync(path).mtimeMs,
			};
			await storage.updateSessionTitle(path, { title: "Later", source: "user", updatedAt: "t3" });
			const durable = {
				readText: "Durable",
				readTextSlices: "Durable",
				readTextFrom: "Durable",
				readChunks: "Durable",
			};
			const later = { readText: "Later", readTextSlices: "Later", readTextFrom: "Later", readChunks: "Later" };
			expect({
				afterFailure,
				afterLater: { local: await titlesOf(storage, path), peer: await titlesOf(peer, path) },
			}).toEqual({
				afterFailure: { local: durable, peer: durable, time: before },
				afterLater: { local: later, peer: later },
			});
		});

		it("rejects a title update with ENOENT when another process deleted the session's row, and leaves the session deleted", async () => {
			await using db = connect();
			const storage = await db.open();
			const path = "/sessions/p/deleted.jsonl";
			await storage.writeText(path, "session\n");
			// Another process deletes the row; this store's index still lists the session.
			await db
				.connect()
				.unsafe(`DELETE FROM ${db.table} WHERE path = ${adapter === "postgres" ? "$1" : "?"}`, [path]);

			await expect(
				storage.updateSessionTitle(path, { title: "New", source: "user", updatedAt: "t2" }),
			).rejects.toMatchObject({ code: "ENOENT" });
			expect(await db.stored(path)).toBeNull();
		}, 60_000);

		it("serves head and tail slices byte-identical to a file across part edges", async () => {
			await using db = connect();
			const storage = await db.open();
			const path = "/sessions/p/sliced.jsonl";
			// Three-byte characters put the 1 MiB split point mid-character, so
			// the full write's first part ends one byte early.
			const body = "€".repeat(400_000);
			const appends = ["😀a\n", "€b\n", "😀😀\n"];
			await storage.writeText(path, body);
			const writer = storage.openWriter(path);
			for (const line of appends) await writer.append(line);
			await writer.close();

			const content = body + appends.join("");
			const size = Buffer.byteLength(content);
			const partEdge = MiB - 1;
			expect((await db.parts(path)).map(part => Buffer.byteLength(part))).toEqual([
				partEdge,
				1_200_000 - partEdge,
				6,
				5,
				9,
			]);
			await expectSlicesMatchFile(storage, path, content, [
				[1, 0],
				[2, 0],
				[0, 1],
				[0, 3],
				[4, 3],
				[size + 7, 0],
				[0, size + 3],
				[size, size],
				...windowsAround([partEdge, 1_200_000, 1_200_006, 1_200_011], size),
			]);
		});

		it("reads back a full write larger than 1 MiB with no stored value over 1 MiB", async () => {
			await using db = connect();
			const storage = await db.open();
			const path = "/sessions/p/large.jsonl";
			const content = `${"😀".repeat(300_000)}\n${"€".repeat(500_000)}x\n`;
			await storage.writeText(path, content);

			expect(await storage.readText(path)).toBe(content);
			const reloaded = await db.open();
			expect(reloaded.statSync(path).size).toBe(Buffer.byteLength(content));
			expect(await reloaded.readText(path)).toBe(content);
			const parts = await db.parts(path);
			expect(parts.length).toBeGreaterThan(2);
			expect(Math.max(...parts.map(part => Buffer.byteLength(part)))).toBeLessThanOrEqual(MiB);
		});

		it("migrates a table from before parts and keeps serving its sessions", async () => {
			await using db = connect();
			await db.sql(oldSchema(adapter, db.table));
			const replaced = "/sessions/p/replaced.jsonl";
			const grown = "/sessions/p/grown.jsonl";
			const replacedBody = '{"type":"session","id":"r"}\n';
			const grownBody = '{"type":"session","id":"g"}\n€€';
			await db.sql(`INSERT INTO ${db.table} (path, content, mtime_ms) VALUES (?, ?, ?), (?, ?, ?)`, [
				replaced,
				replacedBody,
				1,
				grown,
				grownBody,
				2,
			]);

			const storage = await db.open();
			expect(storage.statSync(grown).size).toBe(Buffer.byteLength(grownBody));
			expect(await storage.readText(replaced)).toBe(replacedBody);
			await storage.writeTextAtomic(replaced, "rewritten\n", { expectedSize: Buffer.byteLength(replacedBody) });
			expect(await storage.readText(replaced)).toBe("rewritten\n");

			const writer = storage.openWriter(grown);
			await writer.append("😀 one\n");
			await writer.append("€ two\n");
			await writer.close();
			const content = `${grownBody}😀 one\n€ two\n`;
			const size = Buffer.byteLength(content);
			expect(await storage.readText(grown)).toBe(content);
			await expectSlicesMatchFile(storage, grown, content, [
				[size, 0],
				[0, size],
				...windowsAround([Buffer.byteLength(grownBody), Buffer.byteLength(grownBody) + 3], size),
			]);

			const moved = "/sessions/p/moved.jsonl";
			await storage.rename(grown, moved);
			// Re-running the migration on an already migrated table is a no-op.
			const reloaded = await db.open();
			expect(reloaded.existsSync(grown)).toBe(false);
			expect(await reloaded.readText(moved)).toBe(content);
			expect(await reloaded.readText(replaced)).toBe("rewritten\n");
			await reloaded.writeTextAtomic(moved, "compacted\n", { expectedSize: size });
			expect(await (await db.open()).readText(moved)).toBe("compacted\n");
		});

		it("refuses to start under createTable: false until the documented schema is in place", async () => {
			await using db = connect();
			await db.sql(oldSchema(adapter, db.table));
			const legacy = "/sessions/p/legacy.jsonl";
			await db.sql(`INSERT INTO ${db.table} (path, content, mtime_ms) VALUES (?, ?, ?)`, [legacy, "legacy\n", 1]);

			const bothMissing = db.open({ createTable: false });
			await expect(bothMissing).rejects.toThrow(`column ${db.table}.byte_len`);
			await expect(bothMissing).rejects.toThrow(`table ${db.table}_parts`);

			await db.sql(`ALTER TABLE ${db.table} ADD COLUMN byte_len ${adapter === "sqlite" ? "INTEGER" : "BIGINT"}`);
			// MySQL, MariaDB and SQLite: the tag column docs/session.md gives them (PostgreSQL's tag is xmin).
			if (adapter !== "postgres") {
				const type = adapter === "sqlite" ? "TEXT" : "VARCHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL";
				await db.sql(`ALTER TABLE ${db.table} ADD COLUMN write_id ${type}`);
			}
			const partsMissing: unknown = await db.open({ createTable: false }).catch((error: unknown) => error);
			expect(partsMissing).toBeInstanceOf(Error);
			expect((partsMissing as Error).message).toContain(`table ${db.table}_parts`);
			expect((partsMissing as Error).message).not.toContain("byte_len");

			await db.sql(partsSchema(adapter, db.table));
			const blobsMissing: unknown = await db.open({ createTable: false }).catch((error: unknown) => error);
			expect((blobsMissing as Error).message).toContain(`table ${db.table}_blobs`);
			expect((blobsMissing as Error).message).not.toContain(`table ${db.table}_parts`);

			await db.sql(blobsSchema(adapter, db.table));
			const refsMissing: unknown = await db.open({ createTable: false }).catch((error: unknown) => error);
			expect((refsMissing as Error).message).toContain(`table ${db.table}_refs`);
			expect((refsMissing as Error).message).not.toContain(`table ${db.table}_blobs`);

			for (const statement of refsSchema(adapter, db.table)) await db.sql(statement);
			const receiptsMissing: unknown = await db.open({ createTable: false }).catch((error: unknown) => error);
			expect((receiptsMissing as Error).message).toContain(`table ${db.table}_reqs (run: CREATE TABLE`);
			expect((receiptsMissing as Error).message).not.toContain(`table ${db.table}_refs`);

			// The receipt table by hand from docs/session.md: on PostgreSQL its check reads as the store's own, which
			// the table check accepts (r6 section 13, 00:42Z, the row of a table made by hand).
			await db.sql(receiptsSchema(adapter, db.table));
			if (adapter === "postgres") {
				const [check] = (await db.client.unsafe(
					"SELECT pg_catalog.pg_get_constraintdef(oid) AS definition FROM pg_catalog.pg_constraint " +
						`WHERE conrelid = '${db.table}_reqs'::regclass AND contype = 'c'`,
				)) as Array<{ definition: string }>;
				expect(check?.definition).toBe("CHECK ((state = ANY (ARRAY['done'::text, 'void'::text])))");
			}
			await expect(db.open({ createTable: false })).rejects.toThrow(legacy);

			const backfill = {
				sqlite: "length(cast(content AS blob))",
				postgres: "octet_length(content)",
				mysql: "length(content)",
			};
			await db.sql(`UPDATE ${db.table} SET byte_len = ${backfill[adapter]} WHERE byte_len IS NULL`);
			const storage = await db.open({ createTable: false });
			expect(await storage.readText(legacy)).toBe("legacy\n");
			// A journal write commits its receipt in the hand-made table.
			await storage.writeText(legacy, "rewritten\n");
			await storage.drain();
			expect(await (await db.open({ createTable: false })).readText(legacy)).toBe("rewritten\n");
		});
	});
}

for (const { adapter, url } of BACKENDS) {
	if (adapter === "sqlite") continue;
	describe.skipIf(!url)(`SqlSessionStorage concurrent clients (${adapter})`, () => {
		it("serializes appends from one client against a size-checked replace from another", async () => {
			await using db = new Db(adapter, url ?? "");
			const appender = await db.open();
			const replacer = await db.open({ client: db.connect() });
			const initial = "initial\n";
			const replacement = "replacement\n";

			for (let trial = 0; trial < 20; trial++) {
				const path = `/race/${trial}.jsonl`;
				await appender.writeText(path, initial);
				await replacer.refresh();
				const lines = Array.from({ length: 4 }, (_, line) => `t${trial}-a${line} 😀\n`);
				const writer = appender.openWriter(path);
				const appends = Promise.all(lines.map(line => writer.append(line)));
				const replace = replacer
					.writeTextAtomic(path, replacement, { expectedSize: Buffer.byteLength(initial) })
					.then(
						() => null,
						(error: unknown) => error,
					);
				await appends;
				await writer.close();
				const failure = await replace;

				// The replace either ran before every append or lost to the first one.
				if (failure === null) {
					expect(await db.stored(path)).toBe(replacement + lines.join(""));
				} else {
					expect(failure).toBeInstanceOf(SessionWriteConflictError);
					expect(await db.stored(path)).toBe(initial + lines.join(""));
				}
			}
		});

		it("creates sessions on adjacent new paths from two clients at once", async () => {
			await using db = new Db(adapter, url ?? "");
			const first = await db.open();
			const second = await db.open({ client: db.connect() });
			// Two parts each, so every create inserts into the parts table more than once.
			const body = `${"x".repeat(1024 * 1024 + 512)}\n`;

			for (let trial = 0; trial < 20; trial++) {
				const paths = [`/adjacent/${trial}/a.jsonl`, `/adjacent/${trial}/b.jsonl`];
				await Promise.all([
					first.writeTextAtomic(paths[0], body, { expectedSize: null }),
					second.writeTextAtomic(paths[1], body, { expectedSize: null }),
				]);
				for (const path of paths) expect(await db.stored(path)).toBe(body);
			}
		}, 60_000);

		// On PostgreSQL, direct connection only: the starter's 1 s lock bound is its connection's start parameter
		// (`lockBoundClient`), which a transaction pooler does not pass on.
		it.skipIf(adapter === "postgres" && POSTGRES_TRANSACTION_POOLER)(
			"starts while another client holds a session row lock",
			async () => {
				await using db = new Db(adapter, url ?? "");
				const storage = await db.open();
				await storage.writeText("/locked.jsonl", "locked\n");
				const starter = await db.lockBoundClient();

				const release = Promise.withResolvers<void>();
				const locked = Promise.withResolvers<void>();
				const holder = db.client.transaction(async transaction => {
					await transaction.unsafe(
						`SELECT byte_len FROM ${db.table} WHERE path = ${adapter === "postgres" ? "$1" : "?"} FOR UPDATE`,
						["/locked.jsonl"],
					);
					locked.resolve();
					await release.promise;
				});
				await locked.promise;
				try {
					const started = await db.open({ client: starter });
					expect(started.statSync("/locked.jsonl").size).toBe(7);
				} finally {
					release.resolve();
					await holder;
				}
			},
		);

		// On PostgreSQL, direct connection only: the peer's 1 s lock bound is its connection's start parameter
		// (`lockBoundClient`), which a transaction pooler does not pass on; without it the peer waits on the delete,
		// which waits on the peer.
		it.skipIf(adapter === "postgres" && POSTGRES_TRANSACTION_POOLER)(
			"leaves no orphan part when a peer appends to an artifact while its session is deleted",
			async () => {
				await using db = new Db(adapter, url ?? "");
				const session = "/race/s1.jsonl";
				const artifact = "/race/s1/sub.jsonl";
				const seed = await db.open();
				await seed.writeText(session, "session head\n");
				await seed.writeText(artifact, "");
				// The peer gives up on a lock after 1 s, so a peer the delete blocks
				// fails on its own instead of waiting for a commit that waits on it.
				const peerClient = await db.lockBoundClient();
				const peer = await db.open({ client: peerClient });

				// Pause the delete right after its first statement on the session's
				// parts, and let the peer append to the artifact meanwhile: the peer
				// either commits or times out on a lock the delete holds.
				let peerOutcome: unknown;
				const run = async (sql: string, values: unknown[] | undefined, executor: SqlSessionStorageTransaction) => {
					const result = await executor.unsafe(sql, values);
					if (peerOutcome === undefined && sql.includes(`${db.table}_parts`) && values?.includes(session)) {
						const writer = peer.openWriter(artifact);
						peerOutcome = await writer.append("peer line\n").then(
							() => writer.close().then(() => "appended"),
							(error: unknown) => error,
						);
					}
					return result;
				};
				const pausing: SqlSessionStorageClient = {
					options: db.client.options,
					unsafe: (sql, values) => run(sql, values, db.client),
					transaction: work =>
						db.client.transaction(async transaction =>
							work({ unsafe: (sql, values) => run(sql, values, transaction) }),
						),
					...reserveWrapped(db.client, connection => ({ unsafe: (sql, values) => run(sql, values, connection) })),
				};
				const deleter = await SqlSessionStorage.create({ client: pausing, table: db.table });
				await deleter.deleteSessionWithArtifacts(session);
				if (peerOutcome !== "appended") {
					expect(peerOutcome).toMatchObject({ errno: adapter === "postgres" ? "55P03" : 1205 });
				}

				const orphans = (await db.client.unsafe(
					`SELECT path, start_offset FROM ${db.table}_parts WHERE path NOT IN (SELECT path FROM ${db.table})`,
				)) as unknown[];
				expect([...orphans]).toEqual([]);
				const later = await db.open();
				const writer = later.openWriter(artifact);
				await writer.append("later line\n");
				await writer.close();
				const stored = await db.stored(artifact);
				expect(stored?.endsWith("later line\n")).toBe(true);
				expect((await db.open()).statSync(artifact).size).toBe(Buffer.byteLength(stored ?? ""));
				expect(await db.stored(session)).toBeNull();
			},
		);
	});
}

const MYSQL_URL = BACKENDS.find(({ adapter }) => adapter === "mysql")?.url;

interface Version {
	readonly title: string;
	readonly fill: string;
}

const FIRST: Version = { title: "Title of the first version", fill: "f" };
const SECOND: Version = { title: "Title of the other version", fill: "s" };

/** Equal part boundaries and an identical last part defeat the pre-snapshot MySQL page checks. */
function versionBody(version: Version): string {
	const pad = (id: string, fill: string): string =>
		JSON.stringify({
			type: "custom",
			customType: "pad",
			id,
			parentId: null,
			timestamp: "t1",
			data: fill.repeat(MiB),
		});
	const header = JSON.stringify({ type: "session", version: 3, id: "s", timestamp: "t1", cwd: "/repo" });
	const slot = serializeTitleSlot({ title: version.title, source: "user", updatedAt: "t1" });
	return `${slot}${header}\n${pad("p0", version.fill)}\n${pad("p1", "z")}\n`;
}

function pairOf(text: string): string {
	const title = /"title":"([^"]*)"/.exec(text)?.[1] ?? "(no title)";
	const fills = [FIRST, SECOND].filter(({ fill }) => text.includes(fill.repeat(64))).map(({ fill }) => fill);
	return `${title} / ${fills.join("") || "(no pad)"}`;
}

class StatementRace {
	#sent = 0;
	#at: number | undefined;
	#race: (() => Promise<void>) | undefined;
	ran = false;

	arm(at?: number, race?: () => Promise<void>): void {
		this.#sent = 0;
		this.#at = at;
		this.#race = race;
		this.ran = false;
	}

	get sent(): number {
		return this.#sent;
	}

	wrap(client: SqlClient): SqlSessionStorageClient {
		const exec = async (executor: SqlSessionStorageTransaction, query: string, values?: unknown[]) => {
			const at = this.#sent++;
			const result = await executor.unsafe(query, values);
			const race = this.#race;
			if (race && at === this.#at) {
				this.#race = undefined;
				this.ran = true;
				await race();
			}
			return result;
		};
		return {
			options: client.options,
			unsafe: (query, values) => exec(client, query, values),
			transaction: callback =>
				client.transaction(transaction =>
					callback({ unsafe: (query, values) => exec(transaction, query, values) }),
				),
			...reserveWrapped(client, connection => ({ unsafe: (query, values) => exec(connection, query, values) })),
		};
	}
}

interface TitleRow {
	title: string | null;
	title_source: string | null;
	title_updated_at: string | null;
	mtime_ms: number;
}

/** Bound real database pool waits: fake timers cannot release a leaked server connection. */
async function within<T>(promise: Promise<T>, what: string, ms = 20_000): Promise<T> {
	const late = Promise.withResolvers<never>();
	const timer = setTimeout(() => late.reject(new Error(`${what} did not settle within ${ms} ms`)), ms);
	try {
		return await Promise.race([promise, late.promise]);
	} finally {
		clearTimeout(timer);
	}
}

describe.skipIf(!MYSQL_URL)("SqlSessionStorage title updates and chunked reads on MySQL", () => {
	const connect = (): Db => new Db("mysql", MYSQL_URL ?? "");
	const readCommitted = async (db: Db): Promise<SqlClient> => {
		const client = db.connect({ max: 1 });
		await client.unsafe("SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED");
		return client;
	};
	const titleRowOf = async (db: Db, path: string): Promise<TitleRow | undefined> => {
		const [row] = (await db.client.unsafe(
			`SELECT title, title_source, title_updated_at, mtime_ms FROM ${db.table} WHERE path = ?`,
			[path],
		)) as TitleRow[];
		return row && { ...row, mtime_ms: Number(row.mtime_ms) };
	};

	// If this regresses, a title update on MySQL that another client already applied, which MySQL counts as no
	// changed row, fails as if the session were gone.
	it("stores a title update whose row another client already set to every value it sets", async () => {
		await using db = connect();
		const peer = db.connect();
		const storage = await SqlSessionStorage.create({
			client: racingTitleUpdate(db.client, async (update, query, values) => {
				await peer.unsafe(query, values);
				return update();
			}),
			table: db.table,
		});
		const path = "/sessions/p/same-title.jsonl";
		await storage.writeText(path, "session\n");
		await storage.updateSessionTitle(path, { title: "New", source: "user", updatedAt: "t2" });
		expect(await titleRowOf(db, path)).toEqual({
			title: "New",
			title_source: "user",
			title_updated_at: "t2",
			mtime_ms: storage.statSync(path).mtimeMs,
		});
	}, 60_000);

	// If this regresses, a title update on MySQL that matched no row reports the title stored when another client
	// created the session's row between the update and the store's look for it: the caller's title is never stored,
	// and every reader shows the other client's.
	const OTHER_ROWS: ReadonlyArray<{ differs: string; row: (update: TitleRow) => TitleRow }> = [
		{ differs: "title", row: update => ({ ...update, title: "Another title" }) },
		{ differs: "title source", row: update => ({ ...update, title_source: "auto" }) },
		{ differs: "title time", row: update => ({ ...update, title_updated_at: "t3" }) },
		{ differs: "modification time", row: update => ({ ...update, mtime_ms: update.mtime_ms + 1 }) },
	];
	for (const { differs, row } of OTHER_ROWS) {
		it(`rejects a title update with ENOENT, writing nothing, when another client creates the session's row with another ${differs} after the update matched none`, async () => {
			await using db = connect();
			const path = "/sessions/p/taken.jsonl";
			let created: TitleRow | undefined;
			// At READ COMMITTED no gap lock of the update holds the other client's insert until the update commits.
			const storage = await SqlSessionStorage.create({
				client: racingTitleUpdate(await readCommitted(db), async (update, _query, values) => {
					const result = await update();
					const [title, title_source, title_updated_at, mtime_ms] = values as [
						string | null,
						string | null,
						string | null,
						number,
					];
					created = row({ title, title_source, title_updated_at, mtime_ms });
					await db.sql(
						`INSERT INTO ${db.table} (path, content, mtime_ms, title, title_source, title_updated_at, byte_len) ` +
							"VALUES (?, '', ?, ?, ?, ?, 0)",
						[path, created.mtime_ms, created.title, created.title_source, created.title_updated_at],
					);
					return result;
				}),
				table: db.table,
			});
			await storage.writeText(path, "session\n");
			await db.sql(`DELETE FROM ${db.table} WHERE path = ?`, [path]);
			await expect(
				storage.updateSessionTitle(path, { title: "New", source: "user", updatedAt: "t2" }),
			).rejects.toMatchObject({ code: "ENOENT" });
			expect({ raced: created !== undefined, row: await titleRowOf(db, path) }).toEqual({
				raced: true,
				row: created,
			});
		}, 60_000);
	}

	for (const reserved of [false, true]) {
		const phases = reserved ? ["isolation", "opening", "read", "commit"] : ["opening", "read", "commit"];
		for (const phase of phases) {
			it(`surfaces a ${phase} failure and allows the next write and chunked read with a one-connection ${reserved ? "reserved" : "transaction-only"} client`, async () => {
				await using db = connect();
				const client = db.connect({ max: 1 });
				const failure = new Error(`injected snapshot ${phase} failure`);
				let armed = false;
				const exec = async (executor: SqlSessionStorageTransaction, query: string, values?: unknown[]) => {
					const fails =
						armed &&
						((phase === "isolation" && query.startsWith("SET TRANSACTION ")) ||
							(phase === "opening" && query === "START TRANSACTION") ||
							(phase === "read" && query.startsWith("SELECT start_offset, content")) ||
							(phase === "commit" && query === "COMMIT"));
					if (fails && phase === "commit") throw failure;
					const result = await executor.unsafe(query, values);
					if (fails) throw failure;
					return result;
				};
				const wrapped: SqlSessionStorageClient = {
					options: client.options,
					unsafe: (query, values) => client.unsafe(query, values),
					transaction: callback =>
						client.transaction(async transaction => {
							if (!reserved && armed && phase === "opening") throw failure;
							await callback({ unsafe: (query, values) => exec(transaction, query, values) });
							if (!reserved && armed && phase === "commit") throw failure;
						}),
					...(reserved
						? reserveWrapped(client, connection => ({
								unsafe: (query, values) => exec(connection, query, values),
							}))
						: {}),
				};
				const storage = await SqlSessionStorage.create({ client: wrapped, table: db.table });
				const file = "/sessions/p/snapshot-failure.jsonl";
				const before = versionBody(FIRST);
				const after = versionBody(SECOND);
				await storage.writeText(file, before);
				const read = async (): Promise<string> => {
					const chunks: Uint8Array[] = [];
					for await (const chunk of storage.readChunks(file)) chunks.push(chunk);
					return Buffer.concat(chunks).toString("utf8");
				};

				armed = true;
				await expect(within(read(), "the failed snapshot read")).rejects.toBe(failure);
				armed = false;
				await within(storage.writeText(file, after), "the write after the failed snapshot");
				expect({
					streamed: await within(read(), "the read after the failed snapshot"),
					stored: await db.stored(file),
				}).toEqual({ streamed: after, stored: after });
			}, 60_000);
		}
	}

	it("returns a transaction-only client's connection after an early stop and preserves its default isolation", async () => {
		await using db = connect();
		const client = await readCommitted(db);
		const storage = await SqlSessionStorage.create({
			client: {
				options: client.options,
				unsafe: (query, values) => client.unsafe(query, values),
				transaction: callback => client.transaction(callback),
			},
			table: db.table,
		});
		const file = "/sessions/p/fallback-early.jsonl";
		const before = versionBody(FIRST);
		const after = versionBody(SECOND);
		await storage.writeText(file, before);
		const read = storage.readChunks(file)[Symbol.asyncIterator]();
		try {
			const first = await within(read.next(), "the transaction-only read's first chunk");
			expect(Buffer.from(first.value ?? []).toString("utf8")).toBe(
				serializeTitleSlot({ title: FIRST.title, source: "user", updatedAt: "t1" }),
			);
		} finally {
			await within(read.return?.(undefined) ?? Promise.resolve(undefined), "the transaction-only read's close");
		}
		await within(storage.writeText(file, after), "the write after a transaction-only early stop");
		const chunks: Uint8Array[] = [];
		await within(
			(async () => {
				for await (const chunk of storage.readChunks(file)) chunks.push(chunk);
			})(),
			"the complete transaction-only read",
		);
		const [level] = (await client.unsafe("SELECT @@SESSION.transaction_isolation AS level")) as Array<{
			level: string;
		}>;
		expect({ streamed: Buffer.concat(chunks).toString("utf8"), level: level?.level }).toEqual({
			streamed: after,
			level: "READ-COMMITTED",
		});
	}, 60_000);

	// If this regresses, a chunked read of a MySQL session from inside its title slot, on a server whose
	// transactions run at READ COMMITTED, lays the title of one version over the bytes of another that a full write
	// committed during the read (the picker, a resume and the roster show a title the transcript never had), or the
	// read leaves its connection's transactions at another level than the server gave it.
	it("reads one version's title with that version's bytes on a connection at READ COMMITTED, and leaves the connection's level as it was", async () => {
		await using db = connect();
		const writer = await db.open();
		const file = "/sessions/p/versions.jsonl";
		await writer.writeText(file, versionBody(FIRST));
		const connection = await readCommitted(db);
		const race = new StatementRace();
		const reader = await SqlSessionStorage.create({ client: race.wrap(connection), table: db.table });
		// Every read must send the statements the first one counts: load the index now, so no read looks its path up first.
		await reader.refresh();
		const read = async (): Promise<string> => {
			const chunks: Uint8Array[] = [];
			try {
				for await (const chunk of reader.readChunks(file)) chunks.push(chunk);
			} catch (err) {
				if (err instanceof SessionReadConflictError) return "read conflict";
				throw err;
			}
			return pairOf(Buffer.concat(chunks).toString("utf8"));
		};
		race.arm();
		expect(await read()).toBe(`${FIRST.title} / ${FIRST.fill}`);
		const statements = race.sent;
		const outcomes: Array<{ after: number; raced: boolean; pair: string }> = [];
		for (let at = 0; at < statements; at++) {
			await writer.writeText(file, versionBody(FIRST));
			race.arm(at, () => writer.writeText(file, versionBody(SECOND)).then(() => {}));
			const pair = await read();
			outcomes.push({ after: at, raced: race.ran, pair });
		}
		const oneVersion = [`${FIRST.title} / ${FIRST.fill}`, `${SECOND.title} / ${SECOND.fill}`, "read conflict"];
		const [level] = (await connection.unsafe("SELECT @@SESSION.transaction_isolation AS level")) as Array<{
			level: string;
		}>;
		expect({
			mixed: outcomes.filter(({ raced, pair }) => !raced || !oneVersion.includes(pair)),
			level: level?.level,
		}).toEqual({ mixed: [], level: "READ-COMMITTED" });
	}, 120_000);

	// If this regresses, a process on MySQL with the CLI's pool of two connections hangs: two reads of sessions from
	// their head hold both connections, or one its consumer stopped keeps its own, and every append, title update and
	// claim waits behind them for ever.
	for (const stopAfter of [1, 3]) {
		it(`finishes two reads from the title slot at once at the CLI's pool size of 2, one stopped after ${stopAfter} chunks, while an append and a title update wait for a connection`, async () => {
			await using db = connect();
			// The pool the CLI opens its store with (`session-storage-config.ts`).
			const storage = await db.open({ client: db.connect({ max: 2 }) });
			const file = "/sessions/p/pooled.jsonl";
			const before = versionBody(FIRST);
			await storage.writeText(file, before);
			const line = `${JSON.stringify({ type: "custom", customType: "note", id: "n1", parentId: null, data: "appended" })}\n`;
			const renamed: SessionTitleUpdate = { title: "Renamed", source: "user", updatedAt: "t2" };
			const held = storage.readChunks(file)[Symbol.asyncIterator]();
			try {
				const heldFirst = await within(held.next(), "the held read's first chunk");
				let stoppedFirst: Uint8Array | undefined;
				let writes: Promise<unknown> | undefined;
				const writer = storage.openWriter(file);
				let stopped = 0;
				await within(
					(async () => {
						for await (const chunk of storage.readChunks(file)) {
							stoppedFirst ??= chunk;
							if (stopped++ === 0) {
								writes = Promise.all([writer.append(line), storage.updateSessionTitle(file, renamed)]);
							}
							if (stopped === stopAfter) break;
						}
					})(),
					"the stopped read's completion",
				);
				await within(
					writes ?? Promise.reject(new Error("the stopped read yielded nothing")),
					"the append and the title update",
				);
				await within(writer.close(), "the writer's close");
				const rest: Uint8Array[] = [];
				for (;;) {
					const next = await within(held.next(), "the held read's next chunk");
					if (next.done) break;
					rest.push(next.value);
				}
				const slot = Buffer.from(serializeTitleSlot(renamed), "utf-8");
				const after = Buffer.concat([slot, Buffer.from(before + line, "utf-8").subarray(slot.length)]).toString(
					"utf-8",
				);
				expect({
					stopped: Buffer.from(stoppedFirst ?? []).equals(Buffer.from(heldFirst.value ?? [])),
					held: Buffer.concat([heldFirst.value ?? new Uint8Array(), ...rest]).toString("utf-8") === before,
					after: (await within(storage.readText(file), "the read after the writes")) === after,
				}).toEqual({ stopped: true, held: true, after: true });
			} finally {
				await within(held.return?.(undefined) ?? Promise.resolve(undefined), "the held read's close");
			}
		}, 60_000);
	}
});
