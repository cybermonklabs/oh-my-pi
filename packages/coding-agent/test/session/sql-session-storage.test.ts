/**
 * Functional tests for {@link SqlSessionStorage} against a real in-memory `Bun.SQL` SQLite instance.
 * PostgreSQL/MySQL statements are covered by capturing the SQL the query builder renders,
 * and live by sql-session-storage-dialects.test.ts when a server is configured.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { listAllSessions } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionReadConflictError, SessionWriteConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { type SessionTitleUpdate, serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { copyTranscriptTree } from "@oh-my-pi/pi-coding-agent/session/session-transcript-tree";
import { pgOpening } from "@oh-my-pi/pi-coding-agent/session/sql-session-postgres-settings";
import {
	SqlSessionStorage,
	type SqlSessionStorageClient,
	type SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { readStoredParts, readStoredSession, readStoredSessions } from "../helpers/sql-session-storage";

const MiB = 1024 * 1024;

/** The SQLite schema docs/session.md gives `createTable: false` consumers. */
const SQLITE_SCHEMA = [
	`CREATE TABLE omp_session_files (path TEXT PRIMARY KEY, content TEXT NOT NULL, mtime_ms INTEGER NOT NULL, title TEXT, title_source TEXT, title_updated_at TEXT, byte_len INTEGER, write_id TEXT)`,
	`CREATE TABLE omp_session_files_parts (path TEXT NOT NULL, start_offset INTEGER NOT NULL, content TEXT NOT NULL, PRIMARY KEY (path, start_offset))`,
	`CREATE TABLE omp_session_files_blobs (sha256 TEXT PRIMARY KEY, content BLOB NOT NULL, byte_len INTEGER NOT NULL, mime_type TEXT, created_ms INTEGER NOT NULL)`,
	`CREATE TABLE omp_session_files_refs (path TEXT NOT NULL, sha256 TEXT NOT NULL, PRIMARY KEY (path, sha256))`,
	`CREATE INDEX omp_session_files_rhash ON omp_session_files_refs (sha256)`,
	// CHAIN9 r6 section 4 and U5: every journal write commits a receipt in `<table>_reqs`, so a store started with
	// `createTable: false` needs that table too.
	`CREATE TABLE omp_session_files_reqs (request_id TEXT PRIMARY KEY, state TEXT NOT NULL CHECK (state IN ('done', 'void')), result TEXT)`,
];

const NO_FULL_CONTENT_SELECT = /SELECT\s+content\s+AS\s+content/i;

let clients: SQL[] = [];
afterEach(async () => {
	await Promise.all(clients.map(client => client.end()));
	clients = [];
});

function newClient(): SQL {
	const client = new SQL("sqlite::memory:");
	clients.push(client);
	return client;
}

/** A store with every row loaded: a store loads none when it opens, and the cases read paths synchronously. */
async function createLoaded(options: Parameters<typeof SqlSessionStorage.create>[0]): Promise<SqlSessionStorage> {
	const storage = await SqlSessionStorage.create(options);
	await storage.refresh();
	return storage;
}

async function createSqlite(): Promise<{ client: SQL; storage: SqlSessionStorage }> {
	const client = newClient();
	return { client, storage: await createLoaded({ client }) };
}

/** Open a SQLite store whose client is released even if its initialization fails. */
async function openSqlite(cleanup: AsyncDisposableStack): Promise<{ client: SQL; storage: SqlSessionStorage }> {
	const client = new SQL("sqlite::memory:");
	cleanup.defer(() => client.end());
	return { client, storage: await createLoaded({ client }) };
}

async function selectRows(client: SQL, sql: string, values?: unknown[]): Promise<unknown[]> {
	return (await client.unsafe(sql, values)) as unknown[];
}

interface CapturedQuery {
	sql: string;
	values: unknown[] | undefined;
	/**
	 * The transaction that sent it, numbered from 1 in `transaction()` and `reserve()` call order (on
	 * PostgreSQL each transaction of the store is one reserved connection); `null` for the bare client.
	 */
	transaction: number | null;
}

/** What the stub answers inside a transaction to the store's read of `default_transaction_read_only`. */
interface FakeServer {
	/** The session's own value; no row unless `resetVal` is set too. */
	setting?: string;
	/** The default the session started from; no row unless `setting` is set too. */
	resetVal?: string;
	/** MySQL's packet ceiling, including the statement's headroom. */
	maxPacket?: number;
	/**
	 * MySQL: a path's size, as the store reads it under the row lock after an append grew the row, and where its
	 * stored bytes end then (the append's own bytes included); no row for a path this leaves out.
	 */
	sizes?: Readonly<Record<string, number>>;
}

const READ_ONLY_READ = "SELECT setting, reset_val FROM pg_settings WHERE name = 'default_transaction_read_only'";
/** The stub's probe finds none of the opening's conditional parameters, so every opening holds none of them. */
const NONE: ReadonlySet<string> = new Set();
/** What every PostgreSQL read transaction sends before its work; the opening locks search_path to pg_catalog. */
const READ_OPENING = pgOpening("read", NONE);
/** What every PostgreSQL write transaction sends before its work. */
const WRITE_OPENING = [pgOpening("write", NONE), READ_ONLY_READ];
/** What every PostgreSQL start-up transaction sends before its work. */
const START_UP_OPENING = [...WRITE_OPENING, expect.stringMatching(/^SELECT pg_advisory_xact_lock\(\d+\)$/)];
/**
 * An append's check of the read-only default: on one the store honours it casts its mark to an integer, which
 * fails with SQLSTATE 22P02 and a message that quotes the mark.
 */
const READ_ONLY_MARK = "omp_read_only_default";
const READ_ONLY_CHECK =
	"SELECT CAST(CASE WHEN setting = 'on' AND reset_val = 'on' " +
	`THEN '${READ_ONLY_MARK}' ELSE '0' END AS integer) FROM pg_catalog.pg_settings ` +
	"WHERE name = 'default_transaction_read_only'";
/** An append's first round trip on a store that claims nothing: its opening and its read-only check, in one query. */
const APPEND_OPENING = `${pgOpening("write", NONE)}; ${READ_ONLY_CHECK}`;
/**
 * The same round trip for an append that carries a request (CHAIN9 r6 section 4, the receipt gate): the receipt
 * table's lock on the request id, then its read of the receipt, as literals in the same simple query.
 */
const GATED_APPEND_SOURCE =
	`^${escapeRegExp(APPEND_OPENING)}; ` +
	String.raw`SELECT pg_catalog\.pg_advisory_xact_lock\(\d+, pg_catalog\.hashtext\(pg_catalog\.textcat\('"public"\.omp_session_files_reqs:', '([0-9a-f]{32})'\)\)\); ` +
	String.raw`SELECT state, result FROM "public"\.omp_session_files_reqs WHERE request_id = '\1'`;
const GATED_APPEND_OPENING = expect.stringMatching(new RegExp(`${GATED_APPEND_SOURCE}$`));
/**
 * The same round trip after an earlier write released its request: the delete of that receipt, its id written in,
 * follows the gate in the same simple query (r6 section 4b; r6 section 13, 02:19Z).
 */
const RELEASING_APPEND_OPENING = expect.stringMatching(
	new RegExp(
		`${GATED_APPEND_SOURCE}; ` +
			String.raw`DELETE FROM "public"\.omp_session_files_reqs WHERE request_id IN \('(?!\1)[0-9a-f]{32}'\)$`,
	),
);

/** The receipt gate on PostgreSQL (CHAIN9 r6 section 4, step 1): the receipt table's lock on the request id... */
const RECEIPT_LOCK = expect.stringMatching(
	/^SELECT pg_catalog\.pg_advisory_xact_lock\(\d+, pg_catalog\.hashtext\(pg_catalog\.textcat\('"public"\.omp_session_files_reqs:', '[0-9a-f]{32}'\)\)\)$/,
);
/** ...then the read of its receipt. */
const RECEIPT_READ = 'SELECT state, result FROM "public".omp_session_files_reqs WHERE request_id = $1';
/** A request's result, the last statement of its transaction on PostgreSQL (CHAIN9 r6 section 4, step 4). */
const RECEIPT_DONE = `INSERT INTO "public".omp_session_files_reqs (request_id, state, result) VALUES ($1, 'done', $2)`;
/** The session row's size and tag under its lock (CHAIN9 r6 section 3). */
const LOCK_REVISION =
	'SELECT byte_len, CAST(xmin AS text) AS tag FROM "public".omp_session_files WHERE path = $1 FOR UPDATE';

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Records every rendered query; forwards to `real` when given (Postgres/MySQL can't run in-process, so they get a
 * stub). `onRows` sees the rows of each statement `real` runs on the client itself, outside a transaction.
 */
function capturingClient(
	adapter: string,
	real?: SQL,
	server: FakeServer = {},
	onRows?: (sql: string, rows: unknown[]) => void,
): { client: SqlSessionStorageClient; queries: CapturedQuery[] } {
	const queries: CapturedQuery[] = [];
	let transactions = 0;
	/**
	 * PostgreSQL: the byte length of each session row a whole write of the stub made. A written request's result
	 * holds the size and tag of the row it left, read under the row lock, and the index takes the path's size and
	 * presence from that result (CHAIN9 r6 sections 3 and 5), so the stub answers that read as a server would.
	 */
	const pgRows = new Map<string, number>();
	const handle = (
		transaction: number | null,
		executor?: SqlSessionStorageTransaction,
	): SqlSessionStorageTransaction => {
		// Whether an error aborted this transaction: its COMMIT then answers ROLLBACK, as PostgreSQL's does.
		let aborted = false;
		return {
			async unsafe(sql, values) {
				queries.push({ sql, values, transaction });
				if (executor) {
					const rows = await executor.unsafe(sql, values);
					if (transaction === null) onRows?.(sql, rows);
					return rows;
				}
				if (sql === "COMMIT" && aborted) return Object.assign([], { command: "ROLLBACK" });
				// An append's first round trip: a simple query of several statements answers one result each.
				if (values === undefined && sql.startsWith(APPEND_OPENING)) {
					if (server.setting === "on" && server.resetVal === "on") {
						aborted = true;
						throw Object.assign(new Error(`invalid input syntax for type integer: "${READ_ONLY_MARK}"`), {
							name: "PostgresError",
							errno: "22P02",
							severity: "ERROR",
						});
					}
					return sql.split("; ").map(() => []);
				}
				// The append statement: values path, the expected size (null), mtime and the bytes' length first.
				if (sql.startsWith("WITH size AS MATERIALIZED ")) {
					return [{ size: null, byte_len: Number(values?.[3]), locked: null }];
				}
				if (transaction !== null && sql === READ_ONLY_READ && server.setting && server.resetVal) {
					return [{ setting: server.setting, reset_val: server.resetVal }];
				}
				// MySQL's receipt gate (CHAIN9 r6 section 4): the reservation inserts a new request's `done` row.
				if (/^INSERT IGNORE INTO \S*omp_session_files_reqs /.test(sql))
					return Object.assign([], { affectedRows: 1 });
				if (sql.startsWith("SELECT @@GLOBAL.max_allowed_packet")) {
					const packet = server.maxPacket ?? 64 * 1024 * 1024;
					return [{ max_packet: packet, session_packet: packet }];
				}
				// MySQL's start-up checks the blob, reference and id tables' keys, and the id table's columns and index:
				// as docs/session.md gives them.
				if (sql.includes("information_schema.KEY_COLUMN_USAGE")) {
					const table = String(values?.[0]);
					if (table.endsWith("_ids")) return [{ name: "path" }];
					return table.endsWith("_refs") ? [{ name: "path" }, { name: "sha256" }] : [{ name: "sha256" }];
				}
				if (sql.includes("information_schema.columns") && String(values?.[0]).endsWith("_ids")) {
					return [{ column_name: "path" }, { column_name: "session_id" }];
				}
				if (sql.includes("information_schema.STATISTICS")) return [{ name: "omp_session_files_sid" }];
				const size = server.sizes?.[String(values?.[0])];
				const locksSize = /^SELECT byte_len FROM \S*omp_session_files WHERE path = \? FOR UPDATE$/.test(sql);
				if (size !== undefined && locksSize) return [{ byte_len: size }];
				if (size !== undefined && sql.endsWith(" AS stored_end")) return [{ stored_end: size }];
				// The revision the append left, which its request's result holds (CHAIN9 r6 section 3, `RequestResult`):
				// the grown row, with no `write_id` of its own in the stub.
				const locksRevision =
					/^SELECT byte_len, write_id AS tag FROM \S*omp_session_files WHERE path = \? FOR UPDATE$/;
				if (size !== undefined && locksRevision.test(sql)) return [{ byte_len: size, tag: null }];
				if (sql.startsWith('INSERT INTO "public".omp_session_files (path, content, mtime_ms, title, ')) {
					pgRows.set(String(values?.[0]), Number(values?.[5]));
					return [];
				}
				const pgRow = pgRows.get(String(values?.[0]));
				if (pgRow !== undefined && sql === LOCK_REVISION) return [{ byte_len: pgRow, tag: "1" }];
				// A PostgreSQL title update answers the row it updated: the path it was bound.
				if (sql.startsWith('UPDATE "public".omp_session_files SET title = ') && sql.endsWith(" RETURNING path")) {
					return [{ path: values?.at(-1) }];
				}
				return [];
			},
		};
	};
	const bare = handle(null, real);
	const client: SqlSessionStorageClient = {
		options: real ? real.options : { adapter },
		unsafe: (sql, values) => bare.unsafe(sql, values),
		async transaction(callback) {
			const transaction = ++transactions;
			return real
				? real.transaction(executor => callback(handle(transaction, executor)))
				: callback(handle(transaction));
		},
		// Each PostgreSQL reservation runs one transaction; real clients keep their own connection.
		async reserve() {
			const transaction = ++transactions;
			if (!real) return { ...handle(transaction), release() {}, async close() {} };
			const connection = await real.reserve();
			return {
				...handle(transaction, connection),
				release: () => connection.release(),
				close: () => connection.close(),
			};
		},
	};
	return { client, queries };
}

const SESSION_HEADER = `${JSON.stringify({ type: "session", id: "s", timestamp: "t1", cwd: "/repo" })}\n`;

/** The first line every reader of `storage` gives `path`: its text, its head slice and its line scan. */
async function headsOf(storage: SqlSessionStorage, path: string): Promise<Record<string, string>> {
	const firstLine = (text: string): string => text.split("\n")[0] ?? "";
	let scanned = "";
	await storage.scanLines(path, line => {
		scanned = line;
		return true;
	});
	return {
		readText: firstLine(await storage.readText(path)),
		readTextSlices: firstLine((await storage.readTextSlices(path, 4096, 0))[0]),
		scanLines: scanned,
	};
}

/** `line` as the first line of every reader {@link headsOf} asks. */
function everywhere(line: string): Record<string, string> {
	return { readText: line, readTextSlices: line, scanLines: line };
}

/** The title slot `update` makes, as a line. */
function slotLine(update: SessionTitleUpdate): string {
	return serializeTitleSlot(update).slice(0, -1);
}

describe("SqlSessionStorage (SQLite backend)", () => {
	it("indexes writeText metadata and reads content asynchronously", async () => {
		const { client, storage } = await createSqlite();
		await storage.writeText("/sessions/p/a.jsonl", "line1\nline2\n");

		expect(storage.existsSync("/sessions/p/a.jsonl")).toBe(true);
		expect(await storage.readText("/sessions/p/a.jsonl")).toBe("line1\nline2\n");
		expect(await readStoredSessions(client, "omp_session_files")).toEqual([
			{ path: "/sessions/p/a.jsonl", content: "line1\nline2\n" },
		]);
		expect(storage.statSync("/sessions/p/a.jsonl").size).toBe(12);
	});

	it("createTable: false skips DDL and refresh() loads metadata without reading session content", async () => {
		const client = newClient();
		for (const ddl of SQLITE_SCHEMA) await client.unsafe(ddl);
		await client.unsafe(`INSERT INTO omp_session_files (path, content, mtime_ms, byte_len) VALUES (?, '', ?, ?)`, [
			"/sessions/p/huge.jsonl",
			Date.now(),
			10,
		]);
		await client.unsafe(`INSERT INTO omp_session_files_parts (path, start_offset, content) VALUES (?, 0, ?)`, [
			"/sessions/p/huge.jsonl",
			"0123456789",
		]);
		const { client: wrapped, queries } = capturingClient("sqlite", client);

		const storage = await createLoaded({ client: wrapped, createTable: false });
		expect(storage.statSync("/sessions/p/huge.jsonl").size).toBe(10);
		expect(queries.some(q => q.sql.startsWith("CREATE TABLE"))).toBe(false);
		expect(queries.filter(q => /\bcontent\b/i.test(q.sql))).toEqual([]);

		await storage.writeText("/s/x.jsonl", "ok");
		expect(await storage.readText("/s/x.jsonl")).toBe("ok");
	});

	it("listFilesSync returns only direct children matching the glob", async () => {
		const { storage } = await createSqlite();
		for (const path of ["/dir/a.jsonl", "/dir/b.jsonl", "/dir/sub/c.jsonl", "/dir/note.bak"]) {
			await storage.writeText(path, "x");
		}
		expect(storage.listFilesSync("/dir", "*.jsonl").sort()).toEqual(["/dir/a.jsonl", "/dir/b.jsonl"]);
		expect(storage.listFilesSync("/dir", "*.bak")).toEqual(["/dir/note.bak"]);
	});

	it("listAllSessions finds SQL-only sessions across every project directory", async () => {
		const { storage } = await createSqlite();
		await storage.writeText("/sessions/projA/a.jsonl", '{"type":"session","id":"session-a","cwd":"/work/a"}\n');
		await storage.writeText("/sessions/projB/b.jsonl", '{"type":"session","id":"session-b","cwd":"/work/b"}\n');

		const sessions = await listAllSessions(storage, "/sessions");

		expect(sessions.map(session => session.id).sort()).toEqual(["session-a", "session-b"]);
	});

	it("writer appends reach SQL; flags='w' truncates the existing row", async () => {
		const { client, storage } = await createSqlite();

		const writer = storage.openWriter("/sessions/p/session.jsonl");
		await writer.append('{"type":"session"}\n');
		await writer.append('{"type":"message"}\n');
		expect(await storage.readText("/sessions/p/session.jsonl")).toBe('{"type":"session"}\n{"type":"message"}\n');
		await storage.drain();
		expect(await readStoredSession(client, "omp_session_files", "/sessions/p/session.jsonl")).toBe(
			'{"type":"session"}\n{"type":"message"}\n',
		);
		await writer.close();

		await storage.writeText("/sessions/p/keep.jsonl", "old content\n");
		const truncating = storage.openWriter("/sessions/p/keep.jsonl", { flags: "w" });
		await truncating.append("fresh\n");
		await truncating.close();
		expect(await storage.readText("/sessions/p/keep.jsonl")).toBe("fresh\n");
		expect(await readStoredSession(client, "omp_session_files", "/sessions/p/keep.jsonl")).toBe("fresh\n");
	});

	it("statSync mtimes are strictly monotonic across rapid writes", async () => {
		const { storage } = await createSqlite();
		for (const path of ["/s/a", "/s/b", "/s/c"]) await storage.writeText(path, "1");
		const [a, b, c] = ["/s/a", "/s/b", "/s/c"].map(path => storage.statSync(path).mtimeMs);
		expect(b).toBeGreaterThan(a);
		expect(c).toBeGreaterThan(b);
	});

	it("drain() surfaces writer errors so background failures are observable", async () => {
		const { client, storage } = await createSqlite();
		const writer = storage.openWriter("/sessions/p/fail.jsonl");
		await client.unsafe("DROP TABLE omp_session_files");
		void writer.append("doomed\n").catch(() => {});

		await expect(storage.drain()).rejects.toThrow();
		expect(writer.getError()).toBeInstanceOf(Error);
	});

	it.each(["s1", "odd%_#name"])("deleteSessionWithArtifacts removes JSONL plus sidecar keys (%s)", async name => {
		const { client, storage } = await createSqlite();
		const doomed = [`/sessions/p/${name}.jsonl`, `/sessions/p/${name}/draft.txt`, `/sessions/p/${name}/sub/notes`];
		for (const path of [...doomed, "/sessions/p/other.jsonl"]) await storage.writeText(path, "x");

		await storage.deleteSessionWithArtifacts(doomed[0]);

		for (const path of doomed) expect(storage.existsSync(path)).toBe(false);
		expect(await selectRows(client, `SELECT path FROM omp_session_files`)).toEqual([
			{ path: "/sessions/p/other.jsonl" },
		]);
	});

	it("rename moves content and mtime over an existing destination; same-path keeps the row; missing → ENOENT", async () => {
		const { client, storage } = await createSqlite();
		await storage.writeText("/sessions/p/a.jsonl", "from-a\n");
		await storage.writeText("/sessions/p/b.jsonl", "from-b\n");
		const originalMtime = storage.statSync("/sessions/p/a.jsonl").mtimeMs;

		await storage.rename("/sessions/p/a.jsonl", "/sessions/p/b.jsonl");
		expect(storage.existsSync("/sessions/p/a.jsonl")).toBe(false);
		expect(storage.statSync("/sessions/p/b.jsonl").mtimeMs).toBe(originalMtime);
		await storage.rename("/sessions/p/b.jsonl", "/sessions/p/b.jsonl");
		expect(await storage.readText("/sessions/p/b.jsonl")).toBe("from-a\n");
		expect(await readStoredSessions(client, "omp_session_files")).toEqual([
			{ path: "/sessions/p/b.jsonl", content: "from-a\n" },
		]);

		await client.unsafe(`DELETE FROM omp_session_files`);
		await expect(storage.rename("/sessions/p/b.jsonl", "/sessions/p/b.jsonl")).rejects.toMatchObject({
			code: "ENOENT",
		});
		await expect(storage.rename("/sessions/p/missing.jsonl", "/sessions/p/new.jsonl")).rejects.toMatchObject({
			code: "ENOENT",
		});
		await expect(storage.unlink("/sessions/p/ghost.jsonl")).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("rename failures leave the destination intact (rolled back move, externally deleted source)", async () => {
		const { client, storage } = await createSqlite();
		const source = "/sessions/p/source.jsonl";
		const destination = "/sessions/p/destination.jsonl";
		await storage.writeText(source, "source\n");
		await storage.writeText(destination, "destination\n");
		await client.unsafe(
			`CREATE TRIGGER reject_session_move BEFORE UPDATE OF path ON omp_session_files ` +
				`WHEN OLD.path = '${source}' BEGIN SELECT RAISE(ABORT, 'move rejected'); END`,
		);

		await expect(storage.rename(source, destination)).rejects.toThrow("move rejected");
		expect(await storage.readText(source)).toBe("source\n");
		expect(await storage.readText(destination)).toBe("destination\n");

		await client.unsafe(`DELETE FROM omp_session_files WHERE path = ?`, [source]);
		await expect(storage.rename(source, destination)).rejects.toMatchObject({ code: "ENOENT" });
		expect(await storage.readText(destination)).toBe("destination\n");
		expect(await readStoredSessions(client, "omp_session_files")).toEqual([
			{ path: destination, content: "destination\n" },
		]);
	});

	it("refresh() reloads the mirror from SQL after out-of-band writes", async () => {
		const { client, storage } = await createSqlite();
		await client.unsafe(`INSERT INTO omp_session_files (path, content, mtime_ms, byte_len) VALUES (?, ?, ?, ?)`, [
			"/peer/x.jsonl",
			"from peer\n",
			Date.now() + 5_000,
			10,
		]);
		expect(storage.existsSync("/peer/x.jsonl")).toBe(false);

		await storage.refresh();
		expect(await storage.readText("/peer/x.jsonl")).toBe("from peer\n");
	});

	it("readTextSlices returns head/tail byte windows via bounded SQL substrings", async () => {
		const { client, queries } = capturingClient("sqlite", newClient());
		const storage = await createLoaded({ client });
		const path = "/sessions/p/big.jsonl";
		await storage.writeText(path, "abcdefghij");

		queries.length = 0;
		expect(await storage.readTextSlices(path, 4, 3)).toEqual(["abcd", "hij"]);
		expect(queries).toHaveLength(1);
		expect(queries[0].sql).toContain("substr(cast(content AS blob)");
		expect(queries[0].sql).not.toMatch(NO_FULL_CONTENT_SELECT);

		expect((await storage.readTextSlices(path, 100, 0))[0]).toBe("abcdefghij");
		expect((await storage.readTextSlices(path, 0, 0))[0]).toBe("");
		expect((await storage.readTextSlices(path, 0, 100))[1]).toBe("abcdefghij");
	});

	it("readChunks streams the parts in start_offset order, a part per chunk, from any offset", async () => {
		const { client, storage } = await createSqlite();
		const path = "/sessions/p/parts.jsonl";
		// Three-byte characters put the full write's 1 MiB cut one byte early; each append is a part of its own size.
		const body = `${"€".repeat(400_000)}\n`;
		const appends = Array.from({ length: 10 }, (_, n) => `${n}:${"😀".repeat(n * 30_000)}€\n`);
		await storage.writeText(path, body);
		const writer = storage.openWriter(path);
		for (const line of appends) await writer.append(line);
		await writer.close();
		const expected = Buffer.from(body + appends.join(""));
		const partSizes = (
			(await client.unsafe(
				`SELECT length(cast(content AS blob)) AS len FROM omp_session_files_parts WHERE path = ? ORDER BY start_offset`,
				[path],
			)) as Array<{ len: number }>
		).map(part => part.len);

		const chunks = await Array.fromAsync(storage.readChunks(path));
		expect(chunks.map(chunk => chunk.byteLength)).toEqual(partSizes);
		expect(Buffer.concat(chunks).equals(expected)).toBe(true);

		const bodyBytes = Buffer.byteLength(body);
		const firstPart = partSizes[0] ?? 0;
		for (const offset of [
			1,
			firstPart - 1,
			firstPart,
			firstPart + 1,
			bodyBytes,
			bodyBytes + 3,
			expected.length - 1,
		]) {
			const read = Buffer.concat(await Array.fromAsync(storage.readChunks(path, offset)));
			expect({ offset, equal: read.equals(expected.subarray(offset)) }).toEqual({ offset, equal: true });
		}
		expect(await Array.fromAsync(storage.readChunks(path, expected.length))).toEqual([]);
		expect(await Array.fromAsync(storage.readChunks(path, expected.length + 5))).toEqual([]);
		await client.end();
	});

	it("readChunks lays the indexed title over the head as readTextFrom does, across small parts", async () => {
		const { client, storage } = await createSqlite();
		const path = "/sessions/p/titled-parts.jsonl";
		const slot = serializeTitleSlot({ title: "Old", source: "auto", updatedAt: "t1" });
		const header = `${JSON.stringify({ type: "session", id: "s", timestamp: "t1", cwd: "/repo" })}\n`;
		const writer = storage.openWriter(path);
		// The slot arrives as three parts, so the overlay spans chunks.
		for (const piece of [slot.slice(0, 100), slot.slice(100, 200), slot.slice(200), header, "tail\n"]) {
			await writer.append(piece);
		}
		await writer.close();
		await storage.updateSessionTitle(path, { title: "New", source: "user", updatedAt: "t2" });

		for (const offset of [0, 10, 150, 255, 256, 300]) {
			const chunks = Buffer.concat(await Array.fromAsync(storage.readChunks(path, offset))).toString("utf-8");
			expect({ offset, chunks }).toEqual({ offset, chunks: (await storage.readTextFrom(path, offset)).text });
		}
		const head = Buffer.concat(await Array.fromAsync(storage.readChunks(path))).toString("utf-8");
		expect(JSON.parse(head.split("\n")[0] ?? "")).toMatchObject({ title: "New", source: "user" });
		await client.end();
	});

	it("readChunks reads many small appended parts in a few queries, not one per few parts", async () => {
		const raw = new SQL("sqlite::memory:");
		const { client, queries } = capturingClient("sqlite", raw);
		const storage = await createLoaded({ client });
		const path = "/sessions/p/appended.jsonl";
		// About 4 MiB in 4,000 parts.
		const lines = Array.from({ length: 4000 }, (_, n) => `${JSON.stringify({ n, pad: "x".repeat(1000) })}\n`);
		const writer = storage.openWriter(path);
		for (const line of lines) await writer.append(line);
		await writer.close();

		queries.length = 0;
		const read = Buffer.concat(await Array.fromAsync(storage.readChunks(path)));
		expect(read.toString("utf-8")).toBe(lines.join(""));
		// The session's size, then pages spanning 1, 2 and 4 MiB: together past the 4 MiB stored.
		expect(queries.length).toBeLessThanOrEqual(4);
		await raw.end();
	});

	it("readChunks reads a batch of appends whose lines split a surrogate pair, at the size the batch recorded", async () => {
		// If this regresses, a writer's raw appends of a line ending in a lone high surrogate and of one starting with
		// the lone low one, stored in one batch, join into one character: the stored bytes fall 2 short of `byte_len`,
		// and every chunked read of the session (a load, a resume) fails with SessionReadConflictError.
		const { client, storage } = await createSqlite();
		const path = "/sessions/p/split-pair.jsonl";
		const writer = storage.openWriter(path);
		const appendSync = writer.appendSync?.bind(writer);
		if (!appendSync) throw new Error("the SQL store's writer appends synchronously");
		// Queued in one tick: both lines go to the database in one batch of appends.
		for (const line of ["x\uD83D", "\uDE00\n"]) appendSync(line);
		await writer.close();

		// Each line stores what its own UTF-8 encoding holds, a lone surrogate as U+FFFD: what appending the lines one
		// by one stores, at the size the batch added.
		const stored = "x\uFFFD\uFFFD\n";
		const read = Buffer.concat(await Array.fromAsync(storage.readChunks(path))).toString("utf-8");
		expect({ size: storage.statSync(path).size, read, text: await storage.readText(path) }).toEqual({
			size: Buffer.byteLength(stored),
			read: stored,
			text: stored,
		});
		await client.end();
	});

	it("readChunks fetches about the window a reader stops after, not a whole page of 12 MiB", async () => {
		const raw = new SQL("sqlite::memory:");
		let paged = 0;
		let pages = 0;
		const { client } = capturingClient("sqlite", raw, {}, (query, rows) => {
			if (!query.startsWith("SELECT start_offset, content, path FROM")) return;
			pages++;
			for (const row of rows as Array<{ content: string }>) paged += Buffer.byteLength(row.content);
		});
		const storage = await createLoaded({ client });
		const path = "/sessions/p/windowed.jsonl";
		const part = 100 * 1024;
		const writer = storage.openWriter(path);
		// 8 MiB in parts of 100 KiB.
		for (let n = 0; n < 82; n++) await writer.append(`${String(n).padStart(2, "0")}:${"x".repeat(part - 4)}\n`);
		await writer.close();

		// Reads that stop after 1 MiB: from the start, and from an offset inside a part.
		for (const offset of [0, 4 * MiB]) {
			paged = 0;
			pages = 0;
			let read = 0;
			for await (const chunk of storage.readChunks(path, offset)) {
				read += chunk.byteLength;
				if (read >= MiB) break;
			}
			// One page: the window, the part it ends in, and the head of the part it starts in.
			const bound = MiB + part + (offset % part);
			expect({ offset, pages, withinBound: paged <= bound }).toEqual({ offset, pages: 1, withinBound: true });
		}
		await raw.end();
	});

	// If this regresses, the history load of a resumed session fetches the parts past its cut, every one a page
	// holds, or a reader of a stored range gets bytes from outside it.
	it("readChunks with a limit yields the stored range from any offset and fetches no byte past the limit", async () => {
		const raw = new SQL("sqlite::memory:");
		const path = "/sessions/p/limited.jsonl";
		// Three-byte characters in the row an older version wrote, four-byte ones in the appended parts: limits and
		// part ends fall inside characters.
		const legacy = `${"€".repeat(40_000)}\n`;
		await SqlSessionStorage.create({ client: raw });
		await raw.unsafe(`INSERT INTO omp_session_files (path, content, mtime_ms, byte_len) VALUES (?, ?, ?, ?)`, [
			path,
			legacy,
			1,
			Buffer.byteLength(legacy),
		]);
		// Where the bytes the read's statements returned end: the row's own from the read's offset, a part's from its
		// start, whole or cut.
		let from = 0;
		let reach = 0;
		const { client } = capturingClient("sqlite", raw, {}, (query, rows) => {
			for (const row of rows as Array<Record<string, unknown>>) {
				// An empty head (a read from at or past the row's own bytes) returned no byte, so it reaches nowhere.
				if (query.startsWith("SELECT byte_len, ") && row.head instanceof Uint8Array && row.head.byteLength > 0) {
					reach = Math.max(reach, from + row.head.byteLength);
				}
				if (!query.startsWith("SELECT start_offset, ")) continue;
				// A part comes back whole as its content, or cut as its bytes before the limit.
				const returned =
					row.cut instanceof Uint8Array ? row.cut.byteLength : Buffer.byteLength(String(row.content));
				reach = Math.max(reach, Number(row.start_offset) + returned);
			}
		});
		// A synchronous call (`openWriter`) refuses a path the storage has not loaded, as every other case here loads it.
		const storage = await createLoaded({ client });
		const writer = storage.openWriter(path);
		for (let n = 0; n < 6; n++) await writer.append(`${n}:${"😀".repeat(30_000 + n * 7)}\n`);
		await writer.close();
		const expected = Buffer.from(await storage.readText(path));
		// The start record carries the row's revision: its size and the tag of the write that left it.
		const [{ write_id: writeId }] = (await raw.unsafe(`SELECT write_id FROM omp_session_files WHERE path = ?`, [
			path,
		])) as Array<{ write_id: string }>;
		const size = expected.length;
		const rowEnd = Buffer.byteLength(legacy);
		const starts = (
			(await raw.unsafe(`SELECT start_offset FROM omp_session_files_parts WHERE path = ? ORDER BY start_offset`, [
				path,
			])) as Array<{ start_offset: number }>
		).map(part => Number(part.start_offset));
		const secondPart = starts[1] ?? size;

		const results: unknown[] = [];
		const wanted: unknown[] = [];
		for (const [fromByte, limit] of [
			// No byte: the start record alone.
			[0, 0],
			// Inside the row's own bytes, and inside a character.
			[0, 50_001],
			// From the row's bytes into the first part.
			[0, rowEnd + 5],
			// To a part's end exactly: the next part is not fetched.
			[rowEnd + 5, secondPart - rowEnd - 5],
			// From inside one part to inside the next.
			[secondPart - 2, 70_001],
			// To the end exactly, and past it.
			[100, size - 100],
			[100, size + 1_000],
			// At the end, and past it.
			[size, 5],
			[size + 3, 5],
		] as const) {
			from = fromByte;
			reach = 0;
			const items = await Array.fromAsync(storage.readChunks(path, fromByte, "stored", limit));
			const bytes = Buffer.concat(items.filter((item): item is Uint8Array => item instanceof Uint8Array));
			results.push({
				fromByte,
				limit,
				start: items[0],
				equal: bytes.equals(expected.subarray(fromByte, fromByte + limit)),
				withinLimit: reach <= Math.min(size, fromByte + limit),
			});
			wanted.push({
				fromByte,
				limit,
				start: { title: undefined, journalRevision: { size, tag: `w:${writeId}` } },
				equal: true,
				withinLimit: true,
			});
		}
		expect(results).toEqual(wanted);
		await raw.end();
	});

	it("readChunks from inside a row an older version wrote fetches only the row's bytes from there on", async () => {
		const raw = new SQL("sqlite::memory:");
		const path = "/sessions/p/legacy.jsonl";
		const legacy = `${"€".repeat(50_000)}\n`;
		await createLoaded({ client: raw });
		await raw.unsafe(`INSERT INTO omp_session_files (path, content, mtime_ms, byte_len) VALUES (?, ?, ?, ?)`, [
			path,
			legacy,
			1,
			Buffer.byteLength(legacy),
		]);
		let fetched = 0;
		const { client } = capturingClient("sqlite", raw, {}, (_query, rows) => {
			for (const row of rows as Array<Record<string, unknown>>) {
				for (const [column, value] of Object.entries(row)) {
					// The path a row says it is stored under is no byte of the session.
					if (column === "path") continue;
					if (typeof value === "string") fetched += Buffer.byteLength(value);
					else if (value instanceof Uint8Array) fetched += value.byteLength;
				}
			}
		});
		const storage = await createLoaded({ client });
		const writer = storage.openWriter(path);
		await writer.append("tail\n");
		await writer.close();
		const expected = Buffer.from(`${legacy}tail\n`);
		// The read's first statement also fetches the row's tag, its `write_id`.
		const [{ write_id: writeId }] = (await raw.unsafe(`SELECT write_id FROM omp_session_files WHERE path = ?`, [
			path,
		])) as Array<{ write_id: string }>;

		for (const offset of [0, 1, 100_000, Buffer.byteLength(legacy) - 1]) {
			fetched = 0;
			const read = Buffer.concat(await Array.fromAsync(storage.readChunks(path, offset)));
			expect({ offset, equal: read.equals(expected.subarray(offset)), fetched }).toEqual({
				offset,
				equal: true,
				fetched: expected.length - offset + Buffer.byteLength(writeId),
			});
		}
		await raw.end();
	});

	/**
	 * Seeds `path` through one storage, takes the first chunk of its read,
	 * replaces the session with `replacement` through a second storage on the
	 * same database, and expects the rest of the read to fail.
	 */
	async function expectReadToFailWhenReplaced(
		path: string,
		seed: (reader: SqlSessionStorage) => Promise<void>,
		replacement: string,
	): Promise<void> {
		const client = new SQL("sqlite::memory:");
		const reader = await createLoaded({ client });
		const rewriter = await createLoaded({ client });
		await seed(reader);

		const chunks = reader.readChunks(path)[Symbol.asyncIterator]();
		expect((await chunks.next()).done).toBe(false);
		await rewriter.writeText(path, replacement);
		const rest = (async () => {
			let chunk = await chunks.next();
			while (!chunk.done) chunk = await chunks.next();
		})();
		await expect(rest).rejects.toBeInstanceOf(SessionReadConflictError);
		await client.end();
	}

	it("readChunks fails rather than mix two bodies when a full write replaces the session between pages", async () => {
		const path = "/sessions/p/replaced.jsonl";
		await expectReadToFailWhenReplaced(
			path,
			async reader => {
				const writer = reader.openWriter(path);
				// Parts of 2 MiB: the first page, which spans 1 MiB, holds only the first.
				for (let n = 0; n < 3; n++) await writer.append(`${n}:${"x".repeat(2 * MiB - 3)}\n`);
				await writer.close();
			},
			'{"n":"replaced"}\n',
		);
	});

	// SQLite gives the next insert one more than the largest rowid left, so a
	// full write that deleted the table's last parts would hand their rowids to
	// its own parts, and a reader checking the part it started at by rowid
	// would take the new body's parts for the old one's.
	it("readChunks fails rather than mix two bodies of one size when a full write replaces the table's last parts", async () => {
		const path = "/sessions/p/same-size.jsonl";
		// Three parts of 1 MiB: the first page, which spans 1 MiB, holds only the first.
		const body = (fill: string): string => `${fill.repeat(3 * MiB - 1)}\n`;
		await expectReadToFailWhenReplaced(path, reader => reader.writeText(path, body("a")).then(() => {}), body("b"));
	});

	// The windowed readers (RPC subagent reads, the Agent Hub viewer) read
	// through readTextFrom and read on from where its text ends; a size short
	// of that end reads as a rewrite to a shorter transcript and starts over.
	it("readTextFrom reads a titled session shorter than its title slot as readText reads it", async () => {
		const { client, storage } = await createSqlite();
		const path = "/sessions/p/short-titled.jsonl";
		await storage.writeText(path, "short header\n");
		await storage.updateSessionTitle(path, { title: "Renamed", source: "user", updatedAt: "t1" });
		const text = Buffer.from(await storage.readText(path), "utf-8");
		// From the start whole, a capped window inside the slot, and from where the slot ends.
		for (const [offset, maxBytes] of [
			[0, undefined],
			[5, 100],
			[text.length, undefined],
		] as const) {
			const end = maxBytes === undefined ? undefined : offset + maxBytes;
			expect({ offset, read: await storage.readTextFrom(path, offset, maxBytes) }).toEqual({
				offset,
				read: { text: text.subarray(offset, end).toString("utf-8"), size: text.length },
			});
		}
		await client.end();
	});

	it("copies a transcript of many parts with an append per MiB, not one per part", async () => {
		const client = new SQL("sqlite::memory:");
		const storage = await createLoaded({ client });
		const from = "/sessions/p/source/Child.jsonl";
		const to = "/sessions/p/copy/Child.jsonl";
		const lines = Array.from({ length: 3000 }, (_, n) => `${JSON.stringify({ n, pad: "x".repeat(1000) })}\n`);
		const writer = storage.openWriter(from);
		for (const line of lines) await writer.append(line);
		await writer.close();

		expect(await copyTranscriptTree(storage, "/sessions/p/source", "/sessions/p/copy")).toEqual([{ from, to }]);
		const body = lines.join("");
		expect(await readStoredSession(client, "omp_session_files", to)).toBe(body);
		// Each append holds about 1 MiB of whole lines and goes in parts of at most 1 MiB (r6 section 13, 03:57Z), so at
		// most two parts: a handful of parts, not one per line.
		expect((await readStoredParts(client, "omp_session_files", to)).length).toBeLessThanOrEqual(
			2 * Math.ceil(Buffer.byteLength(body) / MiB),
		);
		await client.end();
	});

	it("persists title updates as indexed fields across storage reloads", async () => {
		const { client, storage } = await createSqlite();
		const sessionPath = "/sessions/p/titled.jsonl";
		const header = `${JSON.stringify({ type: "session", id: "s", timestamp: "t1", cwd: "/repo" })}\n`;
		await storage.writeText(
			sessionPath,
			`${serializeTitleSlot({ title: "Old", source: "auto", updatedAt: "t1" })}${header}`,
		);

		await storage.updateSessionTitle(sessionPath, { title: "New", source: "user", updatedAt: "t2" });

		expect(JSON.parse((await storage.readText(sessionPath)).split("\n")[0])).toMatchObject({
			type: "title",
			title: "New",
			source: "user",
			updatedAt: "t2",
		});
		expect(JSON.parse((await storage.readTextSlices(sessionPath, 256, 0))[0].split("\n")[0])).toMatchObject({
			type: "title",
			title: "New",
			source: "user",
			updatedAt: "t2",
		});

		const reloaded = await createLoaded({ client });
		expect(JSON.parse((await reloaded.readText(sessionPath)).split("\n")[0])).toMatchObject({
			type: "title",
			title: "New",
			source: "user",
			updatedAt: "t2",
		});
		expect(JSON.parse((await reloaded.readTextSlices(sessionPath, 256, 0))[0].split("\n")[0])).toMatchObject({
			type: "title",
			title: "New",
			source: "user",
			updatedAt: "t2",
		});
		await client.end();
	});

	// If this regresses, a store that opened a session before another store renamed or cleared its title shows the
	// old title until it refreshes, a cleared title shows the one the stored head carries, or a row written before
	// title metadata existed shows a title it never had.
	it("reads another store's rename and clear without a refresh, and a row without title metadata as stored", async () => {
		await using cleanup = new AsyncDisposableStack();
		const { client, storage } = await openSqlite(cleanup);
		const peer = await createLoaded({ client });
		const sessionPath = "/s/peer.jsonl";
		const old: SessionTitleUpdate = { title: "Old", source: "auto", updatedAt: "t1" };
		await storage.writeText(sessionPath, `${serializeTitleSlot(old)}${SESSION_HEADER}`);
		await peer.refresh();
		const before = await headsOf(peer, sessionPath);
		const renamed: SessionTitleUpdate = { title: "New", source: "user", updatedAt: "t2" };
		await storage.updateSessionTitle(sessionPath, renamed);
		const afterRename = await headsOf(peer, sessionPath);
		const cleared: SessionTitleUpdate = { title: "", source: "user", updatedAt: "t3" };
		await storage.updateSessionTitle(sessionPath, cleared);
		const afterClear = await headsOf(peer, sessionPath);

		// Rows as a build before title metadata wrote them: NULL title columns, the content in the row itself, and
		// its byte_len, as start-up measures it.
		const storedSlot = serializeTitleSlot({ title: "Stored", source: "auto", updatedAt: "t0" });
		for (const [rowPath, content] of [
			["/s/stored-slot.jsonl", `${storedSlot}${SESSION_HEADER}`],
			["/s/legacy.jsonl", SESSION_HEADER],
		]) {
			await client.unsafe(`INSERT INTO omp_session_files (path, content, mtime_ms, byte_len) VALUES (?, ?, ?, ?)`, [
				rowPath,
				content,
				1,
				Buffer.byteLength(content),
			]);
		}
		await peer.refresh();
		expect({
			before,
			afterRename,
			afterClear,
			storedSlot: await headsOf(peer, "/s/stored-slot.jsonl"),
			legacy: await peer.readText("/s/legacy.jsonl"),
			legacyHeads: await headsOf(peer, "/s/legacy.jsonl"),
		}).toEqual({
			before: everywhere(slotLine(old)),
			afterRename: everywhere(slotLine(renamed)),
			afterClear: everywhere(slotLine(cleared)),
			storedSlot: everywhere(storedSlot.slice(0, -1)),
			legacy: SESSION_HEADER,
			legacyHeads: everywhere(SESSION_HEADER.slice(0, -1)),
		});
	}, 30_000);

	// If this regresses, the title of what a path held before shows over what it holds next: after a rewrite with
	// no title slot, after its writer empties it, or on the path a session was moved onto.
	it("carries no earlier title over a rewrite without one, a truncation, or a move onto a titled path", async () => {
		await using cleanup = new AsyncDisposableStack();
		const { client, storage } = await openSqlite(cleanup);
		const peer = await createLoaded({ client });
		const titled = `${serializeTitleSlot({ title: "Before", source: "user", updatedAt: "t1" })}${SESSION_HEADER}`;
		for (const sessionPath of ["/s/rewritten.jsonl", "/s/truncated.jsonl", "/s/target.jsonl"]) {
			await storage.writeText(sessionPath, titled);
			await storage.updateSessionTitle(sessionPath, { title: "Renamed before", source: "user", updatedAt: "t2" });
		}
		await storage.writeText("/s/moved.jsonl", SESSION_HEADER);

		await storage.writeText("/s/rewritten.jsonl", SESSION_HEADER);
		const writer = storage.openWriter("/s/truncated.jsonl", { flags: "w" });
		cleanup.defer(() => writer.close());
		await writer.append(SESSION_HEADER);
		await writer.close();
		await storage.rename("/s/moved.jsonl", "/s/target.jsonl");
		await storage.drain();

		await peer.refresh();
		const header = everywhere(SESSION_HEADER.slice(0, -1));
		for (const view of [storage, peer]) {
			expect({
				rewritten: await headsOf(view, "/s/rewritten.jsonl"),
				truncated: await headsOf(view, "/s/truncated.jsonl"),
				target: await headsOf(view, "/s/target.jsonl"),
			}).toEqual({ rewritten: header, truncated: header, target: header });
		}
	}, 30_000);

	// If this regresses, a title update the database never stored shows on this store (or its time does) until a
	// refresh, or a later update after a failed one is lost on another store.
	it("keeps the durable title and time on this store and another when a title write fails before it commits, and a later one wins", async () => {
		await using cleanup = new AsyncDisposableStack();
		const { client, storage } = await openSqlite(cleanup);
		const peer = await createLoaded({ client });
		const sessionPath = "/s/failed-title.jsonl";
		const durable: SessionTitleUpdate = { title: "Durable", source: "auto", updatedAt: "t1" };
		await storage.writeText(sessionPath, `${serializeTitleSlot(durable)}${SESSION_HEADER}`);
		await peer.refresh();
		const before = storage.statSync(sessionPath).mtimeMs;

		await client.unsafe(
			`CREATE TRIGGER reject_title_write BEFORE UPDATE OF title ON omp_session_files ` +
				`BEGIN SELECT RAISE(ABORT, 'title write refused'); END`,
		);
		await expect(
			storage.updateSessionTitle(sessionPath, { title: "Lost", source: "user", updatedAt: "t2" }),
		).rejects.toThrow("title write refused");
		const afterFailure = {
			local: await headsOf(storage, sessionPath),
			peer: await headsOf(peer, sessionPath),
			time: storage.statSync(sessionPath).mtimeMs,
		};
		await client.unsafe("DROP TRIGGER reject_title_write");
		const later: SessionTitleUpdate = { title: "Later", source: "user", updatedAt: "t3" };
		await storage.updateSessionTitle(sessionPath, later);
		expect({
			afterFailure,
			afterLater: { local: await headsOf(storage, sessionPath), peer: await headsOf(peer, sessionPath) },
		}).toEqual({
			afterFailure: { local: everywhere(slotLine(durable)), peer: everywhere(slotLine(durable)), time: before },
			afterLater: { local: everywhere(slotLine(later)), peer: everywhere(slotLine(later)) },
		});
	}, 30_000);

	it("warms the index and takes a slice in as many queries at 10,000 parts as at 10", async () => {
		const counts: Array<{ warm: number; slice: number }> = [];
		for (const partCount of [10, 10_000]) {
			const sqlite = newClient();
			await SqlSessionStorage.create({ client: sqlite });
			// Seed the same append layout directly: one real part per line, at its UTF-8 byte offset.
			// The query-count check below measures opening and slicing, not 10,000 append transactions.
			const file = "/sessions/p/long.jsonl";
			const parts: Array<{ offset: number; content: string }> = [];
			let bytes = 0;
			for (let part = 0; part < partCount; part++) {
				const content = `{"n":${part},"s":"😀"}\n`;
				parts.push({ offset: bytes, content });
				bytes += Buffer.byteLength(content);
			}
			await sqlite.transaction(async transaction => {
				await transaction.unsafe(
					"INSERT INTO omp_session_files (path, content, mtime_ms, byte_len) VALUES (?, '', ?, ?)",
					[file, Date.now(), bytes],
				);
				// Keep each statement below SQLite's conservative 999-parameter bound.
				for (let first = 0; first < parts.length; first += 256) {
					const batch = parts.slice(first, first + 256);
					await transaction.unsafe(
						`INSERT INTO omp_session_files_parts (path, start_offset, content) VALUES ${batch.map(() => "(?, ?, ?)").join(", ")}`,
						batch.flatMap(part => [file, part.offset, part.content]),
					);
				}
			});
			const [seeded] = (await sqlite.unsafe("SELECT count(*) AS count FROM omp_session_files_parts")) as Array<{
				count: number;
			}>;
			expect(Number(seeded.count)).toBe(partCount);

			const { client, queries } = capturingClient("sqlite", sqlite);
			const storage = await createLoaded({ client });
			const warm = queries.length;
			const [head, tail] = await storage.readTextSlices("/sessions/p/long.jsonl", 4096, 4096);
			expect(head.startsWith('{"n":0,"s":"😀"}\n{"n":1,')).toBe(true);
			expect(tail.endsWith(`{"n":${partCount - 2},"s":"😀"}\n{"n":${partCount - 1},"s":"😀"}\n`)).toBe(true);
			counts.push({ warm, slice: queries.length - warm });
		}
		expect(counts[1]).toEqual(counts[0]);
	});

	it("honors a custom table name and rejects unsafe identifiers", async () => {
		const client = newClient();
		const storage = await createLoaded({ client, table: "agent_sessions" });
		await storage.writeText("/sessions/p/x.jsonl", "hello\n");
		expect(await readStoredSessions(client, "agent_sessions")).toEqual([
			{ path: "/sessions/p/x.jsonl", content: "hello\n" },
		]);
		await expect(SqlSessionStorage.create({ client, table: "drop table users; --" })).rejects.toThrow(
			/table name must match/,
		);
	});

	it("refuses table names too long to leave room for the _parts table", async () => {
		const client = newClient();
		await expect(SqlSessionStorage.create({ client, table: "t".repeat(58) })).rejects.toThrow(
			/table name must match/,
		);
		const storage = await createLoaded({ client, table: "t".repeat(57) });
		await storage.writeText("/s/x.jsonl", "ok\n");
		expect(await readStoredSession(client, "t".repeat(57), "/s/x.jsonl")).toBe("ok\n");
	});
});

describe("SqlSessionStorage (blob size bounds)", () => {
	// Under 128 bytes, two part keys, a parted blob's list of parts can be exactly as long as the blob (64 bytes a part
	// at 64, for one), and the reader would give the list back as the blob.
	it.each([0, -1, 0.5, 1.5, 64, 127, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
		"rejects invalid maxBlobBytes (%s) before querying the database",
		async maxBlobBytes => {
			const { client, queries } = capturingClient("sqlite");
			await expect(SqlSessionStorage.create({ client, maxBlobBytes })).rejects.toThrow(
				/maxBlobBytes must be an integer of at least 128/,
			);
			expect(queries).toEqual([]);
		},
	);

	it.each([512 * 1024, 1024 * 1024, 1024 * 1024 + 127])(
		"refuses blob writes when MySQL max_allowed_packet (%s) leaves under 128 bytes for a chunk",
		async maxPacket => {
			const { client, queries } = capturingClient("mysql", undefined, { maxPacket });
			const storage = await createLoaded({ client });
			const writeStart = queries.length;
			const data = Buffer.from("blob");
			const hash = new Bun.SHA256().update(data).digest("hex");
			storage.blobTier.store(hash, data, "image/png");

			await expect(storage.writeText("/s/refused.jsonl", `blob:sha256:${hash}\n`)).rejects.toThrow(
				/max_allowed_packet must exceed 1048576 bytes.*blob chunk/,
			);
			expect(
				queries
					.slice(writeStart)
					.filter(query => /^INSERT INTO omp_session_files(?:_blobs|_parts)?\b/.test(query.sql)),
			).toEqual([]);
		},
	);
});

describe("SqlSessionStorage (SQLite concurrency)", () => {
	it("appends to two sessions at once on one store", async () => {
		const { client, storage } = await createSqlite();
		const first = storage.openWriter("/sessions/p/first.jsonl");
		const second = storage.openWriter("/sessions/p/second.jsonl");
		const lines = Array.from({ length: 20 }, (_, n) => `line ${n} 😀\n`);

		await Promise.all(lines.flatMap(line => [first.append(line), second.append(line)]));
		await first.close();
		await second.close();

		expect(await readStoredSessions(client, "omp_session_files")).toEqual([
			{ path: "/sessions/p/first.jsonl", content: lines.join("") },
			{ path: "/sessions/p/second.jsonl", content: lines.join("") },
		]);
	});

	it("keeps a title update that races a create-if-missing which conflicts and rolls back", async () => {
		const client = newClient();
		// `stale` loads before the sessions below exist, so each of its creates conflicts.
		const stale = await createLoaded({ client });
		const storage = await createLoaded({ client });
		const header = `${JSON.stringify({ type: "session", id: "s", timestamp: "t1", cwd: "/repo" })}\n`;
		const titled = `${serializeTitleSlot({ title: "Old", source: "auto", updatedAt: "t1" })}${header}`;
		const sessions = Array.from({ length: 10 }, (_, n) => n);
		for (const n of sessions) {
			await storage.writeText(`/sessions/p/titled-${n}.jsonl`, titled);
			await storage.writeText(`/sessions/p/taken-${n}.jsonl`, "taken\n");
		}

		const creates = sessions.map(n =>
			stale.writeTextAtomic(`/sessions/p/taken-${n}.jsonl`, "late\n", { expectedSize: null }).then(
				() => null,
				(error: unknown) => error,
			),
		);
		const titles = sessions.map(n =>
			storage.updateSessionTitle(`/sessions/p/titled-${n}.jsonl`, {
				title: `New ${n}`,
				source: "user",
				updatedAt: "t2",
			}),
		);
		await Promise.all(titles);
		for (const failure of await Promise.all(creates)) expect(failure).toBeInstanceOf(SessionWriteConflictError);

		const reloaded = await createLoaded({ client });
		for (const n of sessions) {
			const titleLine = (await reloaded.readText(`/sessions/p/titled-${n}.jsonl`)).split("\n")[0];
			expect(JSON.parse(titleLine)).toMatchObject({ type: "title", title: `New ${n}`, source: "user" });
			expect(await reloaded.readText(`/sessions/p/taken-${n}.jsonl`)).toBe("taken\n");
		}
	});

	it("lets clients of one file in one process take turns without waiting out the busy timeout", async () => {
		using dir = TempDir.createSync("@omp-sql-session-sqlite-clients-");
		const file = dir.join("sessions.sqlite");
		const replacerClient = new SQL(`sqlite:${file}`);
		const appenderClient = new SQL(`sqlite:${file}`);
		clients.push(replacerClient, appenderClient);
		const replacer = await createLoaded({ client: replacerClient });
		// A wrapper around the second client still shares the file's turn.
		const appender = await createLoaded({ client: capturingClient("sqlite", appenderClient).client });
		// The store set its busy timeout, so a collision here would block the thread for 5 s.
		const [busy] = (await replacerClient.unsafe("PRAGMA busy_timeout")) as Array<{ timeout: number }>;
		expect(busy?.timeout).toBe(5000);
		await replacer.writeText("/sessions/p/replaced.jsonl", "r0\n");
		const lines: string[] = [];
		let slowest = 0;

		for (let trial = 1; trial <= 20; trial++) {
			const body = `r${trial} ${"😀".repeat(trial)}\n`;
			const line = `a${trial}\n`;
			const writer = appender.openWriter("/sessions/p/appended.jsonl");
			const started = performance.now();
			await Promise.all([
				replacer.writeTextAtomic("/sessions/p/replaced.jsonl", body, {
					expectedSize: replacer.statSync("/sessions/p/replaced.jsonl").size,
				}),
				writer.append(line),
			]);
			await writer.close();
			slowest = Math.max(slowest, performance.now() - started);
			lines.push(line);
			expect(await readStoredSession(replacerClient, "omp_session_files", "/sessions/p/replaced.jsonl")).toBe(body);
		}

		expect(slowest).toBeLessThan(1000);
		expect(await readStoredSession(replacerClient, "omp_session_files", "/sessions/p/appended.jsonl")).toBe(
			lines.join(""),
		);
	});

	it("waits for another process's write lock on the same SQLite file instead of failing", async () => {
		using dir = TempDir.createSync("@omp-sql-session-sqlite-processes-");
		const url = `sqlite:${dir.join("sessions.sqlite")}`;
		const client = new SQL(url);
		clients.push(client);
		const storage = await createLoaded({ client });
		// A real delay: SQLite's busy timeout waits on the wall clock, and while
		// it waits this process's only thread is blocked, so it cannot tell the
		// lock holder when to let go.
		const holdMs = 1000;
		const script = dir.join("lock-holder.ts");
		await Bun.write(
			script,
			[
				'import { SQL } from "bun";',
				"const client = new SQL(process.argv[2]);",
				'await client.unsafe("BEGIN IMMEDIATE");',
				"await client.unsafe(\"INSERT INTO omp_session_files (path, content, mtime_ms, byte_len) VALUES ('/sessions/p/other.jsonl', 'other\\n', 1, 6)\");",
				'process.stdout.write("locked\\n");',
				"await Bun.sleep(Number(process.argv[3]));",
				'await client.unsafe("COMMIT");',
				"await client.end();",
			].join("\n"),
		);
		const child = Bun.spawn([process.execPath, script, url, String(holdMs)], { stdout: "pipe", stderr: "pipe" });
		const { value } = await child.stdout.getReader().read();
		expect(new TextDecoder().decode(value)).toBe("locked\n");

		const started = performance.now();
		const writer = storage.openWriter("/sessions/p/mine.jsonl");
		await writer.append("mine\n");
		await writer.close();
		// The append ran only once the other process committed.
		expect(performance.now() - started).toBeGreaterThan(holdMs / 2);
		expect({ exitCode: await child.exited, stderr: await new Response(child.stderr).text() }).toEqual({
			exitCode: 0,
			stderr: "",
		});

		await storage.refresh();
		expect(await storage.readText("/sessions/p/mine.jsonl")).toBe("mine\n");
		expect(await storage.readText("/sessions/p/other.jsonl")).toBe("other\n");
	});
});

// ---------------------------------------------------------------------------
// Dialect-specific statement coverage without a server: a stub client
// captures the rendered SQL, bound values and the transaction each statement
// ran in, catching dialect-specific regressions in the query builder on every
// run. (Live PostgreSQL/MySQL coverage is env-gated in
// sql-session-storage-dialects.test.ts.)
// ---------------------------------------------------------------------------

/** The statements of `queries`, after checking that one transaction, not the bare client, sent them all. */
function inOneTransaction(queries: CapturedQuery[]): string[] {
	const transaction = queries[0]?.transaction;
	expect(transaction).toEqual(expect.any(Number));
	expect(queries.map(query => query.transaction)).toEqual(queries.map(() => transaction));
	return queries.map(query => query.sql);
}

describe("SqlSessionStorage (dialect-specific SQL)", () => {
	it("PostgreSQL binds numbered placeholders and appends a part in one statement", async () => {
		const { client, queries } = capturingClient("postgres");
		const storage = await createLoaded({ client });

		// The stub has no tables, so start-up makes all six, with the reference and lease tables' indexes, in one statement
		// batch: the receipt table `<table>_reqs` is the sixth (CHAIN9 r6 section 4 and U5).
		const [made, ...more] = queries.filter(q => q.sql.includes("CREATE TABLE"));
		expect(more).toHaveLength(0);
		const tables = (made?.sql ?? "").split("; ").filter(sql => sql.startsWith("CREATE TABLE"));
		expect(tables).toHaveLength(6);
		expect(tables[0]).toContain("omp_session_files (path TEXT PRIMARY KEY");
		expect(tables[0]).toContain("mtime_ms BIGINT");
		expect(tables[0]).toContain("byte_len BIGINT");
		expect(tables[1]).toContain("omp_session_files_parts (path TEXT NOT NULL, start_offset BIGINT NOT NULL");
		expect(tables[1]).toContain("PRIMARY KEY (path, start_offset)");
		expect(tables[2]).toContain("omp_session_files_blobs (sha256 TEXT PRIMARY KEY, content BYTEA NOT NULL");
		expect(tables[3]).toContain(
			"omp_session_files_refs (path TEXT NOT NULL, sha256 TEXT NOT NULL, PRIMARY KEY (path, sha256))",
		);
		expect(made?.sql).toMatch(
			/CREATE INDEX IF NOT EXISTS omp_session_files_rhash ON \S*omp_session_files_refs \(sha256\)/,
		);
		expect(tables[4]).toContain(
			"omp_session_files_reqs (request_id TEXT PRIMARY KEY, state TEXT NOT NULL CHECK (state IN ('done', 'void')), result TEXT)",
		);
		expect(tables[5]).toContain("omp_session_leases (session_id TEXT PRIMARY KEY, holder TEXT NOT NULL");
		// One transaction behind the start-up opening, which takes the start-up lock, looks again and makes them.
		expect(inOneTransaction(queries.filter(query => query.transaction === made?.transaction))).toEqual([
			...START_UP_OPENING,
			expect.stringMatching(/^SELECT pg_catalog\.to_regclass\(\$1\) IS NOT NULL AS session, /),
			made?.sql,
			"COMMIT",
		]);
		// The look outside the lock came before it, alone in a read transaction whose opening locks search_path.
		const look = queries.find(query => query.sql.startsWith("SELECT pg_catalog.to_regclass("));
		expect(look?.transaction).toBeLessThan(made?.transaction ?? 0);
		expect(inOneTransaction(queries.filter(query => query.transaction === look?.transaction))).toEqual([
			READ_OPENING,
			expect.stringMatching(/^SELECT pg_catalog\.to_regclass\(\$1\) IS NOT NULL AS session, /),
			"COMMIT",
		]);

		const loadIndex = queries.find(q => q.sql.startsWith("SELECT path"));
		expect(loadIndex?.sql).toContain("byte_len");
		expect(loadIndex?.sql).not.toMatch(/\bcontent\b/);
		// It too runs in a read transaction of its own, behind the read opening.
		expect(queries.find(query => query.transaction === loadIndex?.transaction)?.sql).toBe(READ_OPENING);

		const appendStart = queries.length;
		const writer = storage.openWriter("/s/p.jsonl");
		await writer.append("chunk\n");
		await writer.close();
		// The append runs in one transaction: its opening and read-only check in one simple query, then one
		// statement that grows the row and inserts the part, binding only the appended line (its one slot) and never
		// concatenating onto stored content.
		const appended = queries.slice(appendStart);
		// The request's result goes last (CHAIN9 r6 section 4, step 4).
		expect(inOneTransaction(appended)).toEqual([
			GATED_APPEND_OPENING,
			expect.stringContaining('INSERT INTO "public".omp_session_files_parts'),
			RECEIPT_DONE,
			"COMMIT",
		]);
		const append = appended[1];
		expect(append?.sql).not.toContain("||");
		expect(append?.values).toEqual(["/s/p.jsonl", null, expect.any(Number), 6, 0, "chunk\n", []]);

		// A title update is one statement of the work, in a transaction behind the write opening. Around the update: the
		// receipt gate first; then the delete of the receipt the write before it released, inside this write's own
		// transaction (r6 section 4b; r6 section 13, 02:19Z); the row's revision under its lock (section 3: the request
		// freezes it at its first attempt), the revision the update left for its result (section 3, `RequestResult`),
		// and the result last (section 4).
		await storage.writeText("/s/titled.jsonl", "titled\n");
		const titleStart = queries.length;
		await storage.updateSessionTitle("/s/titled.jsonl", { title: "New", source: "user", updatedAt: "t2" });
		expect(inOneTransaction(queries.slice(titleStart))).toEqual([
			...WRITE_OPENING,
			RECEIPT_LOCK,
			RECEIPT_READ,
			expect.stringMatching(/^DELETE FROM "public"\.omp_session_files_reqs WHERE request_id IN \('[0-9a-f]{32}'\)$/),
			LOCK_REVISION,
			expect.stringMatching(/^UPDATE "public"\.omp_session_files SET title = /),
			LOCK_REVISION,
			RECEIPT_DONE,
			"COMMIT",
		]);

		for (const query of queries) {
			const numbers = [...query.sql.matchAll(/\$(\d+)/g)].map(match => Number(match[1]));
			expect(numbers.length === 0 ? 0 : Math.max(...numbers)).toBe(query.values?.length ?? 0);
			expect(query.sql).not.toContain("?");
		}
		expect(storage.adapter).toBe("postgres");
	});

	it("PostgreSQL refuses to write when the session keeps a read-only default it started with", async () => {
		const server: FakeServer = { setting: "on", resetVal: "on" };
		const { client, queries } = capturingClient("postgres", undefined, server);
		// Start-up refuses before it waits for the start-up lock or makes a table, and rolls its transaction back.
		await expect(SqlSessionStorage.create({ client })).rejects.toThrow("default_transaction_read_only");
		expect(inOneTransaction(queries.slice(queries.findIndex(query => query.sql === WRITE_OPENING[0])))).toEqual([
			...START_UP_OPENING.slice(0, -1),
			"ROLLBACK",
		]);

		server.resetVal = "off";
		const storage = await createLoaded({ client });
		server.resetVal = "on";

		const writeStart = queries.length;
		await expect(storage.writeText("/s/refused.jsonl", "body\n")).rejects.toThrow("default_transaction_read_only");
		expect(inOneTransaction(queries.slice(writeStart))).toEqual([...WRITE_OPENING, "ROLLBACK"]);

		const appendStart = queries.length;
		const writer = storage.openWriter("/s/refused-append.jsonl");
		await expect(writer.append("chunk\n")).rejects.toThrow("default_transaction_read_only");
		await expect(writer.close()).rejects.toThrow("default_transaction_read_only");
		// The COMMIT after the check's error ends the transaction it aborted, answering ROLLBACK.
		expect(inOneTransaction(queries.slice(appendStart))).toEqual([GATED_APPEND_OPENING, "COMMIT"]);
	});

	// Neither answer is a read-only default the session keeps, so the store
	// writes. The first is a session that turned such a default off: older
	// releases wrote there too. The second is a session `SET` over a default
	// that is off, which the store overrides.
	for (const server of [
		{ setting: "off", resetVal: "on" },
		{ setting: "on", resetVal: "off" },
	] satisfies FakeServer[]) {
		it(`PostgreSQL writes when setting is ${server.setting} and reset_val is ${server.resetVal}`, async () => {
			const { client, queries } = capturingClient("postgres", undefined, server);
			const storage = await createLoaded({ client });

			const [made, ...more] = queries.filter(q => q.sql.includes("CREATE TABLE"));
			expect(more).toHaveLength(0);
			// Six tables, the receipt table `<table>_reqs` among them (CHAIN9 r6 section 4 and U5).
			expect((made?.sql ?? "").split("; ").filter(sql => sql.startsWith("CREATE TABLE"))).toHaveLength(6);
			expect(inOneTransaction(queries.filter(query => query.transaction === made?.transaction))).toEqual([
				...START_UP_OPENING,
				expect.stringMatching(/^SELECT pg_catalog\.to_regclass\(\$1\) IS NOT NULL AS session, /),
				made?.sql,
				"COMMIT",
			]);

			const writeStart = queries.length;
			await storage.writeText("/s/written.jsonl", "body\n");
			// CHAIN9 r6 section 4: the receipt gate first (the lock on the request id, then the read of its receipt); the
			// row's revision under its lock, which the request freezes (section 3: a first attempt with no pin); the work;
			// the revision the write left, for its result (section 3, `RequestResult`); the result last (step 4).
			expect(inOneTransaction(queries.slice(writeStart))).toEqual([
				...WRITE_OPENING,
				RECEIPT_LOCK,
				RECEIPT_READ,
				LOCK_REVISION,
				expect.stringMatching(/^INSERT INTO "public"\.omp_session_files /),
				expect.stringMatching(/^DELETE FROM "public"\.omp_session_files_parts /),
				expect.stringMatching(/^INSERT INTO "public"\.omp_session_files_parts /),
				// A full write replaces the session's references too: it reads them first, to lock their blobs'
				// rows before it deletes them; it names no blob and the stub has none, so it locks, deletes and adds none.
				expect.stringMatching(/^SELECT sha256, path FROM "public"\.omp_session_files_refs WHERE path IN /),
				LOCK_REVISION,
				RECEIPT_DONE,
				"COMMIT",
			]);

			const appendStart = queries.length;
			const writer = storage.openWriter("/s/appended.jsonl");
			await writer.append("chunk\n");
			await writer.close();
			// The write above released its request, which got its terminal answer, so the append deletes its receipt
			// inside its own transaction, after the receipt gate (r6 section 4b; r6 section 13, 02:19Z).
			expect(inOneTransaction(queries.slice(appendStart))).toEqual([
				RELEASING_APPEND_OPENING,
				expect.stringContaining('INSERT INTO "public".omp_session_files_parts'),
				RECEIPT_DONE,
				"COMMIT",
			]);
		});
	}

	it("MySQL binds one value per `?` and no `VALUES(col)` in upserts", async () => {
		// The append grows a new row to the line's 6 bytes, which end where the stored bytes do.
		const { client, queries } = capturingClient("mysql", undefined, { sizes: { "/s/m.jsonl": 6 } });
		const storage = await createLoaded({ client });
		await storage.writeText("/s/replace.jsonl", "body\n");
		const writer = storage.openWriter("/s/m.jsonl");
		await writer.append("chunk\n");
		await writer.close();

		const tables = queries.filter(q => q.sql.startsWith("CREATE TABLE"));
		for (const table of tables.slice(0, 2)) {
			expect(table.sql).toContain("path VARCHAR(512) NOT NULL");
			expect(table.sql).toContain("LONGTEXT");
			expect(table.sql).toContain("ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin");
		}
		expect(tables[1]?.sql).toContain("PRIMARY KEY (path, start_offset)");
		const made = (name: string): string | undefined => tables.find(q => q.sql.includes(` ${name} (`))?.sql;
		expect(made("omp_session_files_blobs")).toContain(
			"sha256 CHAR(64) NOT NULL PRIMARY KEY, content LONGBLOB NOT NULL",
		);
		expect(made("omp_session_files_blobs")).toContain("ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin");
		expect(made("omp_session_leases")).toContain("omp_session_leases (session_id VARCHAR(512) NOT NULL PRIMARY KEY");
		expect(made("omp_session_leases")).toContain("ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin");

		const loadIndex = queries.find(q => q.sql.startsWith("SELECT path"));
		expect(loadIndex?.sql).toContain("byte_len");
		expect(loadIndex?.sql).not.toMatch(/\bcontent\b/);

		const upserts = queries.filter(q => q.sql.includes("ON DUPLICATE KEY UPDATE"));
		expect(upserts).toHaveLength(2);
		expect(upserts.every(query => !/VALUES\(\w+\)/i.test(query.sql))).toBe(true);
		const replace = upserts.find(q => q.sql.includes("title_updated_at"));
		// The insert and the update each bind the write's fresh `write_id` (22 base64url characters), the same id.
		expect(replace?.values).toEqual([
			"/s/replace.jsonl",
			expect.any(Number),
			null,
			null,
			null,
			5,
			expect.stringMatching(/^[A-Za-z0-9_-]{22}$/),
			expect.any(Number),
			null,
			null,
			null,
			5,
			replace?.values?.[6],
		]);

		const parts = queries.filter(q => q.sql.startsWith("INSERT INTO omp_session_files_parts"));
		expect(parts.map(q => q.values)).toEqual([
			["/s/replace.jsonl", 0, "body\n"],
			[6, "chunk\n", "/s/m.jsonl", 6],
		]);

		for (const query of queries) {
			expect(query.sql.split("?").length - 1).toBe(query.values?.length ?? 0);
			expect(query.sql).not.toContain("$1");
		}
		expect(storage.adapter).toBe("mysql");
	});

	it("rejects an unknown reported adapter unless `adapter` overrides it", async () => {
		await expect(SqlSessionStorage.create({ client: capturingClient("weirdb").client })).rejects.toThrow(
			/unable to infer adapter/,
		);
		const storage = await createLoaded({ client: capturingClient("").client, adapter: "postgres" });
		expect(storage.adapter).toBe("postgres");
	});
});
