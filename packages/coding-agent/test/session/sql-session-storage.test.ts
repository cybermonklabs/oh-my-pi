/**
 * Functional tests for {@link SqlSessionStorage}. Driven by a real
 * `Bun.SQL` SQLite instance (in-memory) so the storage exercises actual
 * SQL execution, not a hand-rolled mock. PostgreSQL/MySQL statements are
 * covered by the dialect-specific query suite below, which inspects the
 * statements built at construction, and live by
 * sql-session-storage-dialects.test.ts when a server is configured.
 */

import { dlopen, FFIType } from "bun:ffi";
import { describe, expect, it } from "bun:test";
import { listAllSessions } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionReadConflictError, SessionWriteConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { copyTranscriptTree } from "@oh-my-pi/pi-coding-agent/session/session-transcript-tree";
import { pgOpening } from "@oh-my-pi/pi-coding-agent/session/sql-session-postgres-settings";
import {
	SqlSessionStorage,
	type SqlSessionStorageClient,
	type SqlSessionStorageResult,
	type SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { readStoredParts, readStoredSession, readStoredSessions } from "../helpers/sql-session-storage";

const MiB = 1024 * 1024;

/** The SQLite schema docs/session.md gives `createTable: false` consumers. */
const SQLITE_SCHEMA = [
	`CREATE TABLE omp_session_files (path TEXT PRIMARY KEY, content TEXT NOT NULL, mtime_ms INTEGER NOT NULL, title TEXT, title_source TEXT, title_updated_at TEXT, byte_len INTEGER)`,
	`CREATE TABLE omp_session_files_parts (path TEXT NOT NULL, start_offset INTEGER NOT NULL, content TEXT NOT NULL, PRIMARY KEY (path, start_offset))`,
	`CREATE TABLE omp_session_files_blobs (sha256 TEXT PRIMARY KEY, content BLOB NOT NULL, byte_len INTEGER NOT NULL, mime_type TEXT, created_ms INTEGER NOT NULL)`,
	`CREATE TABLE omp_session_files_refs (path TEXT NOT NULL, sha256 TEXT NOT NULL, PRIMARY KEY (path, sha256))`,
	`CREATE INDEX omp_session_files_rhash ON omp_session_files_refs (sha256)`,
];

/** A store with every row loaded: a store loads none when it opens, and the cases read paths synchronously. */
async function createLoaded(options: Parameters<typeof SqlSessionStorage.create>[0]): Promise<SqlSessionStorage> {
	const storage = await SqlSessionStorage.create(options);
	await storage.refresh();
	return storage;
}

async function createSqlite(): Promise<{ client: InstanceType<typeof SQL>; storage: SqlSessionStorage }> {
	const client = new SQL("sqlite::memory:");
	const storage = await createLoaded({ client });
	return { client, storage };
}

/**
 * Wrap a SQLite client so every statement the storage issues is recorded;
 * `onRows` sees the rows of each statement run on the client itself, outside
 * a transaction.
 */
function recordQueries(
	client: InstanceType<typeof SQL>,
	onRows?: (query: string, rows: unknown[]) => void,
): { client: SqlSessionStorageClient; queries: string[] } {
	const queries: string[] = [];
	const wrapped: SqlSessionStorageClient = {
		options: client.options,
		async unsafe(query, values) {
			queries.push(query);
			const rows = await client.unsafe(query, values);
			onRows?.(query, rows);
			return rows;
		},
		transaction(callback) {
			return client.transaction(async transaction =>
				callback({
					unsafe(query, values) {
						queries.push(query);
						return transaction.unsafe(query, values);
					},
				}),
			);
		},
	};
	return { client: wrapped, queries };
}

/** Whether `error`, or an error it was caused by, is SQLite's `SQLITE_BUSY` ("database is locked"). */
function isSqliteBusy(error: unknown): boolean {
	let cause: unknown = error;
	for (let depth = 0; typeof cause === "object" && cause !== null && depth < 8; depth++) {
		if ("code" in cause && cause.code === "SQLITE_BUSY") return true;
		if ("message" in cause && /database is locked/i.test(String(cause.message))) return true;
		cause = "cause" in cause ? cause.cause : undefined;
	}
	return false;
}

/**
 * The first statement of a SQLite call as SQLite reads it, skipping the whitespace and comments SQLite allows before
 * and between its tokens: its tokens (a keyword or bare name with its ASCII letters upper-cased, as SQLite ignores
 * their case and no other's; a quoted name or string as written), its text from its first token, and how many
 * statements the call holds. A bare name is read as SQLite reads one: a letter, `_` or any character outside ASCII,
 * then those, digits and `$`, so `café` is one name (a number is read the same way); and SQLite's whitespace is ASCII
 * alone, with a byte-order mark where a token can start (`SQLITE_BOM`).
 */
function sqliteStatement(query: string): { tokens: string[]; text: string; statements: number } {
	const tokens: string[] = [];
	let statements = 0;
	let inStatement = false;
	let start = -1;
	let end = query.length;
	let at = 0;
	while (at < query.length) {
		const char = query[at] ?? "";
		if (SQLITE_SPACE.test(char) || char === SQLITE_BOM) {
			at++;
			continue;
		}
		if (query.startsWith("--", at)) {
			const newline = query.indexOf("\n", at);
			at = newline < 0 ? query.length : newline + 1;
			continue;
		}
		if (query.startsWith("/*", at)) {
			const close = query.indexOf("*/", at + 2);
			at = close < 0 ? query.length : close + 2;
			continue;
		}
		if (char === ";") {
			if (inStatement && statements === 0) end = at;
			if (inStatement) statements++;
			inStatement = false;
			at++;
			continue;
		}
		if (!inStatement && statements === 0) start = at;
		inStatement = true;
		let next = at + 1;
		const quote = QUOTE_ENDS[char];
		if (quote) {
			// A quote inside is doubled ('' in a string), except in a [bracketed] name.
			for (;;) {
				const close = query.indexOf(quote, next);
				next = close < 0 ? query.length : close + 1;
				if (close < 0 || quote === "]" || query[next] !== quote) break;
				next++;
			}
		} else if (SQLITE_WORD_START.test(char)) {
			while (next < query.length && SQLITE_WORD_PART.test(query[next] ?? "")) next++;
		}
		if (statements === 0) {
			const token = query.slice(at, next);
			tokens.push(quote ? token : asciiUpper(token));
		}
		at = next;
	}
	if (inStatement) statements++;
	return { tokens, text: start < 0 ? "" : query.slice(start, end).trim().replace(/\s+/g, " "), statements };
}

/**
 * The mode a SQLite `BEGIN` opens its transaction in, read from its tokens however it is spelled: SQLite's default,
 * `DEFERRED`, when it names none. SQLite reads `BEGIN [DEFERRED | IMMEDIATE | EXCLUSIVE] [TRANSACTION [name]]`.
 */
function beginMode(tokens: string[]): string {
	const named = ["DEFERRED", "IMMEDIATE", "EXCLUSIVE"].includes(tokens[1] ?? "") ? tokens[1] : undefined;
	const rest = tokens.slice(named ? 2 : 1);
	if (rest.length === 0 || (rest[0] === "TRANSACTION" && rest.length <= 2)) return named ?? "DEFERRED";
	return `not read: ${tokens.join(" ").slice(0, 60)}`;
}

/** The character that ends a quoted SQLite token, by the one that opens it. */
const QUOTE_ENDS: Record<string, string> = { "'": "'", '"': '"', "`": "`", "[": "]" };

/** What SQLite reads as whitespace between tokens, the start of a bare name or a number, and the rest of one. */
const SQLITE_SPACE = /[ \t\n\f\r]/;
const SQLITE_WORD_START = /[\w\u0080-\uffff]/;
const SQLITE_WORD_PART = /[\w$\u0080-\uffff]/;

/**
 * The UTF-8 byte-order mark. SQLite's tokenizer reads one as whitespace wherever a token can start, and a store may
 * send a statement that begins with one; inside a bare name it is one of the characters above, so a name that holds
 * one is one token, and `BEGIN<mark>IMMEDIATE` is a name SQLite cannot parse, not two keywords.
 */
const SQLITE_BOM = "\ufeff";

/** `text` with its ASCII letters upper-cased and every other character as it is, as SQLite compares names. */
function asciiUpper(text: string): string {
	return text.replace(/[a-z]+/g, letters => letters.toUpperCase());
}

/**
 * A name as SQLite matches a `RELEASE` to its `SAVEPOINT`: without its quotes (a doubled quote inside stands for
 * one), and with its ASCII letters upper-cased, as SQLite ignores their case and no other's. So `"Work"`, `work` and
 * `[wOrK]` name one savepoint, and `café` and `CAFÉ` two.
 */
function sqliteName(token: string): string {
	const close = QUOTE_ENDS[token[0] ?? ""];
	return asciiUpper(close ? token.slice(1, -1).replaceAll(close + close, close) : token);
}

/**
 * What a client may send with no transaction open, by its first keyword, that takes the write lock on its own and so
 * waits for another connection's: each write, and `WITH`, which may end in one.
 */
const WRITES_ALONE: Record<string, true> = {
	INSERT: true,
	UPDATE: true,
	DELETE: true,
	REPLACE: true,
	CREATE: true,
	ALTER: true,
	DROP: true,
	WITH: true,
	VACUUM: true,
	REINDEX: true,
	ANALYZE: true,
};

/** The pragmas a store sends that take no lock: the busy timeout is the connection's own, and `data_version` a read. */
const PRAGMAS_WITHOUT_LOCK: Record<string, true> = { BUSY_TIMEOUT: true, DATA_VERSION: true };

/**
 * Wrap clients of one SQLite file, each under its name, to see whether they take turns. A client's transaction is
 * open from its `BEGIN` (or `transaction()`, or a `SAVEPOINT` sent with none open) until its `COMMIT` or `ROLLBACK`
 * (or the `RELEASE` of that savepoint, matched to it by name as SQLite matches them; see `sqliteName`) has answered.
 * A `ROLLBACK TO` leaves the transaction open and cancels the savepoints opened after the one it names, as SQLite
 * does, so a cancelled savepoint no longer shadows an outer one of the same name.
 * Each call is recorded when it is made, before the wrapper awaits anything. Each statement is read as SQLite reads it,
 * past any comments and whitespace (see `sqliteStatement`).
 * `overlaps` holds each statement a client sent while another client's transaction was open: a collision, whether or
 * not it then waited. `busy` holds each statement that failed with `SQLITE_BUSY`. `transactions` counts each client's
 * transactions, so a row can see that the wrappers saw them, and `modes` holds the mode each of them opened in
 * (`IMMEDIATE`, `DEFERRED`, `EXCLUSIVE`, `DEFERRED (SAVEPOINT)`, or `transaction()`), read from its `BEGIN` however it
 * is spelled.
 * `busyTimeouts` holds the busy timeout a client had just before each statement it sent that waits for a lock, read on
 * its own connection: how long that statement waits for another connection's lock. Those statements are one that
 * opens a transaction, a `COMMIT` or `END` (or the `RELEASE` that ends one), a call of `transaction()`, and a write
 * sent with no transaction open (`WRITES_ALONE`), such as the `CREATE`, `ALTER` and `UPDATE` statements of a store's
 * start-up, which takes the write lock on its own. A write waits at `BEGIN IMMEDIATE`, or on its own, for another
 * connection's write lock, and at `COMMIT`, when the file keeps a rollback journal, for other connections' readers.
 * Nothing is read before a statement that takes no lock: a `SELECT`, or a `PRAGMA` of `PRAGMAS_WITHOUT_LOCK` (a store
 * sets the busy timeout with one at start-up, and a read before that is 0).
 * `unclassified` holds each statement sent with no transaction open that is none of these, and each call that holds
 * more than one statement: the wrapper cannot tell whether it waits for a lock, so it may be a write the wrapper read
 * nothing before.
 */
function journalTurns(named: Record<string, InstanceType<typeof SQL>>): {
	clients: Record<string, SqlSessionStorageClient>;
	overlaps: string[];
	busy: string[];
	transactions: Map<string, number>;
	modes: Map<string, Set<string>>;
	busyTimeouts: Array<{ who: string; before: string; timeout: unknown }>;
	unclassified: string[];
} {
	const open = new Set<string>();
	// The savepoints each client holds, in order, by name as SQLite matches them (`sqliteName`), and the clients whose
	// transaction a SAVEPOINT opened, which the RELEASE of that first savepoint commits.
	const savepoints = new Map<string, string[]>();
	const openedBySavepoint = new Set<string>();
	const overlaps: string[] = [];
	const busy: string[] = [];
	const transactions = new Map<string, number>();
	const modes = new Map<string, Set<string>>();
	const busyTimeouts: Array<{ who: string; before: string; timeout: unknown }> = [];
	const unclassified: string[] = [];
	// Bun's SQLite adapter gives a client one connection, so this reads the setting the client's next statement has.
	// Inside `transaction()` it runs on the transaction, which holds that connection.
	const readBusyTimeout = async (who: string, on: SqlSessionStorageTransaction, before: string): Promise<void> => {
		const [row] = (await on.unsafe("PRAGMA busy_timeout")) as Array<{ timeout: number }>;
		busyTimeouts.push({ who, before: before.trim().replace(/\s+/g, " ").slice(0, 60), timeout: row?.timeout });
	};
	const opens = (who: string, query: string): void => {
		const others = [...open].filter(name => name !== who);
		if (others.length > 0) overlaps.push(`${who} sent "${query.slice(0, 60)}" while ${others.join(", ")}'s was open`);
	};
	const begin = (who: string, mode: string): void => {
		open.add(who);
		transactions.set(who, (transactions.get(who) ?? 0) + 1);
		const seen = modes.get(who) ?? new Set<string>();
		seen.add(mode);
		modes.set(who, seen);
	};
	const close = (who: string): void => {
		open.delete(who);
		savepoints.delete(who);
		openedBySavepoint.delete(who);
	};
	const send = async (
		who: string,
		on: SqlSessionStorageTransaction,
		query: string,
		values?: unknown[],
	): Promise<SqlSessionStorageResult> => {
		// Recorded before the read below, so that the read cannot move the call after the other client's statements.
		opens(who, query);
		const { tokens, text, statements } = sqliteStatement(query);
		const [kind = ""] = tokens;
		const inside = open.has(who);
		const held = savepoints.get(who) ?? [];
		// What the statement does to the client's transaction, and whether it waits for a lock.
		let opensAs: string | undefined;
		let ends = false;
		let releasedTo = -1;
		let rolledBackTo = -1;
		if (statements > 1) {
			const call = query.trim().replace(/\s+/g, " ").slice(0, 60);
			unclassified.push(`${who} sent ${statements} statements in one call: "${call}"`);
		}
		// A RELEASE and a ROLLBACK TO each name `[SAVEPOINT] name` after their keyword.
		if (kind === "BEGIN") opensAs = beginMode(tokens);
		else if (kind === "SAVEPOINT" && !inside) opensAs = "DEFERRED (SAVEPOINT)";
		else if (kind === "COMMIT" || kind === "END") ends = true;
		else if (kind === "ROLLBACK") {
			// `ROLLBACK [TRANSACTION] TO [SAVEPOINT] name` keeps the transaction open, and SQLite cancels every
			// savepoint opened after the one it names, so a later savepoint of that name no longer shadows it.
			const to = tokens.indexOf("TO");
			ends = to < 0;
			if (to >= 0) {
				rolledBackTo = held.lastIndexOf(
					sqliteName((tokens[to + 1] === "SAVEPOINT" ? tokens[to + 2] : tokens[to + 1]) ?? ""),
				);
			}
		} else if (kind === "RELEASE") {
			releasedTo = held.lastIndexOf(sqliteName((tokens[1] === "SAVEPOINT" ? tokens[2] : tokens[1]) ?? ""));
			// The RELEASE of the savepoint that opened the transaction commits it.
			ends = releasedTo === 0 && openedBySavepoint.has(who);
		}
		const writesAlone = !inside && Object.hasOwn(WRITES_ALONE, kind);
		const readsAlone =
			kind === "SELECT" || (kind === "PRAGMA" && Object.hasOwn(PRAGMAS_WITHOUT_LOCK, tokens[1] ?? ""));
		const controls = ["BEGIN", "SAVEPOINT", "COMMIT", "END", "ROLLBACK", "RELEASE"].includes(kind);
		if (!inside && !writesAlone && !readsAlone && !controls) {
			unclassified.push(
				`${who} sent "${text.slice(0, 60)}" with no transaction open; journalTurns cannot classify it`,
			);
		}
		if (opensAs !== undefined) {
			begin(who, opensAs);
			savepoints.set(who, kind === "SAVEPOINT" ? [sqliteName(tokens[1] ?? "")] : []);
			if (kind === "SAVEPOINT") openedBySavepoint.add(who);
			else openedBySavepoint.delete(who);
		}
		const waits = opensAs !== undefined || writesAlone || (ends && kind !== "ROLLBACK");
		try {
			if (waits) await readBusyTimeout(who, on, text);
			const result = await on.unsafe(query, values);
			if (ends) close(who);
			else if (kind === "SAVEPOINT" && inside) savepoints.set(who, [...held, sqliteName(tokens[1] ?? "")]);
			else if (releasedTo >= 0) savepoints.set(who, held.slice(0, releasedTo));
			// A ROLLBACK TO keeps the savepoint it names and cancels those after it.
			else if (rolledBackTo >= 0) savepoints.set(who, held.slice(0, rolledBackTo + 1));
			return result;
		} catch (error) {
			if (isSqliteBusy(error)) busy.push(`${who}: "${query.slice(0, 60)}" failed with SQLITE_BUSY`);
			if (opensAs !== undefined) close(who);
			throw error;
		}
	};
	const clients: Record<string, SqlSessionStorageClient> = {};
	for (const [who, client] of Object.entries(named)) {
		clients[who] = {
			options: client.options,
			unsafe: (query, values) => send(who, client, query, values),
			async transaction(callback) {
				opens(who, "BEGIN (transaction())");
				begin(who, "transaction()");
				try {
					await readBusyTimeout(who, client, "transaction()");
					await client.transaction(transaction =>
						callback({ unsafe: (query, values) => send(who, transaction, query, values) }),
					);
				} catch (error) {
					if (isSqliteBusy(error)) busy.push(`${who}: transaction() failed with SQLITE_BUSY`);
					throw error;
				} finally {
					close(who);
				}
			},
		};
	}
	return { clients, overlaps, busy, transactions, modes, busyTimeouts, unclassified };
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

		const stat = storage.statSync("/sessions/p/a.jsonl");
		expect(stat.size).toBe(12);
		expect(typeof stat.mtimeMs).toBe("number");
		await client.end();
	});

	it("refresh() loads metadata without reading session content", async () => {
		const client = new SQL("sqlite::memory:");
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

		const { client: wrapped, queries } = recordQueries(client);
		const storage = await createLoaded({ client: wrapped, createTable: false });
		expect(storage.statSync("/sessions/p/huge.jsonl").size).toBe(10);
		expect(queries.filter(query => /\bcontent\b/i.test(query))).toEqual([]);
		await client.end();
	});

	it("listFilesSync returns only direct children matching the glob", async () => {
		const { client, storage } = await createSqlite();
		await storage.writeText("/dir/a.jsonl", "x");
		await storage.writeText("/dir/b.jsonl", "y");
		await storage.writeText("/dir/sub/c.jsonl", "z"); // nested — not a direct child
		await storage.writeText("/dir/note.bak", "skip");

		expect(storage.listFilesSync("/dir", "*.jsonl").sort()).toEqual(["/dir/a.jsonl", "/dir/b.jsonl"]);
		expect(storage.listFilesSync("/dir", "*.bak")).toEqual(["/dir/note.bak"]);
		await client.end();
	});

	it("listAllSessions finds SQL-only sessions across every project directory", async () => {
		const { client, storage } = await createSqlite();
		await storage.writeText("/sessions/projA/a.jsonl", '{"type":"session","id":"session-a","cwd":"/work/a"}\n');
		await storage.writeText("/sessions/projB/b.jsonl", '{"type":"session","id":"session-b","cwd":"/work/b"}\n');

		const sessions = await listAllSessions(storage, "/sessions");

		expect(sessions.map(session => session.id).sort()).toEqual(["session-a", "session-b"]);
		await client.end();
	});

	it("writer.append appends to SQL after drain", async () => {
		const { client, storage } = await createSqlite();
		const writer = storage.openWriter("/sessions/p/session.jsonl");
		await writer.append('{"type":"session"}\n');
		await writer.append('{"type":"message"}\n');

		// Reads await queued appends and fetch content from SQL.
		expect(await storage.readText("/sessions/p/session.jsonl")).toBe('{"type":"session"}\n{"type":"message"}\n');

		await storage.drain();
		expect(await readStoredSession(client, "omp_session_files", "/sessions/p/session.jsonl")).toBe(
			'{"type":"session"}\n{"type":"message"}\n',
		);

		await writer.close();
		await client.end();
	});

	it("flags='w' truncates both mirror and SQL row", async () => {
		const { client, storage } = await createSqlite();
		await storage.writeText("/sessions/p/keep.jsonl", "old content\n");

		const writer = storage.openWriter("/sessions/p/keep.jsonl", { flags: "w" });
		await writer.append("fresh\n");
		await writer.close();

		expect(await storage.readText("/sessions/p/keep.jsonl")).toBe("fresh\n");
		expect(await readStoredSession(client, "omp_session_files", "/sessions/p/keep.jsonl")).toBe("fresh\n");
		await client.end();
	});

	it("statSync mtimes are strictly monotonic across rapid writes", async () => {
		const { client, storage } = await createSqlite();
		await storage.writeText("/s/a", "1");
		await storage.writeText("/s/b", "2");
		await storage.writeText("/s/c", "3");
		const a = storage.statSync("/s/a").mtimeMs;
		const b = storage.statSync("/s/b").mtimeMs;
		const c = storage.statSync("/s/c").mtimeMs;
		expect(b).toBeGreaterThan(a);
		expect(c).toBeGreaterThan(b);
		await client.end();
	});

	it("drain() surfaces writer errors so background failures are observable", async () => {
		const client = new SQL("sqlite::memory:");
		const storage = await createLoaded({ client });
		const writer = storage.openWriter("/sessions/p/fail.jsonl");

		// Force a SQL error: drop the table so the next append throws.
		await client.unsafe("DROP TABLE omp_session_files");
		void writer.append("doomed\n").catch(() => {});

		await expect(storage.drain()).rejects.toThrow();
		expect(writer.getError()).toBeDefined();
		await client.end();
	});

	it("deleteSessionWithArtifacts removes JSONL plus any sidecar keys", async () => {
		const { client, storage } = await createSqlite();
		await storage.writeText("/sessions/p/s1.jsonl", "session\n");
		await storage.writeText("/sessions/p/s1/draft.txt", "draft body");
		await storage.writeText("/sessions/p/s1/sub/notes", "more");
		await storage.writeText("/sessions/p/other.jsonl", "untouched\n");

		await storage.deleteSessionWithArtifacts("/sessions/p/s1.jsonl");

		expect(storage.existsSync("/sessions/p/s1.jsonl")).toBe(false);
		expect(storage.existsSync("/sessions/p/s1/draft.txt")).toBe(false);
		expect(storage.existsSync("/sessions/p/s1/sub/notes")).toBe(false);
		expect(storage.existsSync("/sessions/p/other.jsonl")).toBe(true);

		const remaining = (await client.unsafe(`SELECT path FROM omp_session_files ORDER BY path`)) as Array<{
			path: string;
		}>;
		expect(remaining.map(r => r.path)).toEqual(["/sessions/p/other.jsonl"]);
		await client.end();
	});

	it("rename moves content and mtime atomically inside the mirror and the DB", async () => {
		const { client, storage } = await createSqlite();
		await storage.writeText("/sessions/p/orig.jsonl", "payload\n");
		const originalMtime = storage.statSync("/sessions/p/orig.jsonl").mtimeMs;

		await storage.rename("/sessions/p/orig.jsonl", "/sessions/p/renamed.jsonl");
		expect(storage.existsSync("/sessions/p/orig.jsonl")).toBe(false);
		expect(await storage.readText("/sessions/p/renamed.jsonl")).toBe("payload\n");
		expect(storage.statSync("/sessions/p/renamed.jsonl").mtimeMs).toBe(originalMtime);

		expect(await readStoredSessions(client, "omp_session_files")).toEqual([
			{ path: "/sessions/p/renamed.jsonl", content: "payload\n" },
		]);
		await client.end();
	});

	it("rename overwrites an existing destination (parity with fs.rename)", async () => {
		const { client, storage } = await createSqlite();
		await storage.writeText("/sessions/p/a.jsonl", "from-a\n");
		await storage.writeText("/sessions/p/b.jsonl", "from-b\n");

		await storage.rename("/sessions/p/a.jsonl", "/sessions/p/b.jsonl");
		expect(storage.existsSync("/sessions/p/a.jsonl")).toBe(false);
		expect(await storage.readText("/sessions/p/b.jsonl")).toBe("from-a\n");
		expect(await readStoredSessions(client, "omp_session_files")).toEqual([
			{ path: "/sessions/p/b.jsonl", content: "from-a\n" },
		]);
		await client.end();
	});

	it("rename to the same path preserves the row", async () => {
		const { client, storage } = await createSqlite();
		const sessionPath = "/sessions/p/same.jsonl";
		await storage.writeText(sessionPath, "keep-me\n");

		await storage.rename(sessionPath, sessionPath);

		expect(storage.existsSync(sessionPath)).toBe(true);
		expect(await storage.readText(sessionPath)).toBe("keep-me\n");

		await client.unsafe(`DELETE FROM omp_session_files WHERE path = ?`, [sessionPath]);
		await expect(storage.rename(sessionPath, sessionPath)).rejects.toMatchObject({ code: "ENOENT" });
		await client.end();
	});

	it("rename rolls back destination deletion when moving the source fails", async () => {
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
		await client.end();
	});

	it("rename rejects an externally deleted source without deleting the destination", async () => {
		const { client, storage } = await createSqlite();
		const source = "/sessions/p/source.jsonl";
		const destination = "/sessions/p/destination.jsonl";
		await storage.writeText(source, "source\n");
		await storage.writeText(destination, "destination\n");
		await client.unsafe(`DELETE FROM omp_session_files WHERE path = ?`, [source]);

		await expect(storage.rename(source, destination)).rejects.toMatchObject({ code: "ENOENT" });

		expect(await storage.readText(destination)).toBe("destination\n");
		expect(await readStoredSessions(client, "omp_session_files")).toEqual([
			{ path: destination, content: "destination\n" },
		]);
		await client.end();
	});

	it("rename rejects a missing source, including a same-path rename", async () => {
		const { client, storage } = await createSqlite();

		await expect(storage.rename("/sessions/p/missing.jsonl", "/sessions/p/new.jsonl")).rejects.toMatchObject({
			code: "ENOENT",
		});
		await expect(storage.rename("/sessions/p/missing.jsonl", "/sessions/p/missing.jsonl")).rejects.toMatchObject({
			code: "ENOENT",
		});
		await client.end();
	});

	it("refresh() reloads the mirror from SQL after out-of-band writes", async () => {
		const { client, storage } = await createSqlite();
		// Simulate a peer process inserting directly.
		await client.unsafe(`INSERT INTO omp_session_files (path, content, mtime_ms, byte_len) VALUES (?, ?, ?, ?)`, [
			"/peer/x.jsonl",
			"from peer\n",
			Date.now() + 5_000,
			10,
		]);
		expect(storage.existsSync("/peer/x.jsonl")).toBe(false);

		await storage.refresh();
		expect(storage.existsSync("/peer/x.jsonl")).toBe(true);
		expect(await storage.readText("/peer/x.jsonl")).toBe("from peer\n");
		await client.end();
	});

	it("readTextSlices returns byte windows from the head and tail", async () => {
		const { client, storage } = await createSqlite();
		await storage.writeText("/sessions/p/big.jsonl", "abcdefghij");

		expect((await storage.readTextSlices("/sessions/p/big.jsonl", 4, 0))[0]).toBe("abcd");
		expect((await storage.readTextSlices("/sessions/p/big.jsonl", 100, 0))[0]).toBe("abcdefghij");
		expect((await storage.readTextSlices("/sessions/p/big.jsonl", 0, 0))[0]).toBe("");
		expect((await storage.readTextSlices("/sessions/p/big.jsonl", 0, 3))[1]).toBe("hij");
		expect((await storage.readTextSlices("/sessions/p/big.jsonl", 0, 100))[1]).toBe("abcdefghij");
		expect(await storage.readTextSlices("/sessions/p/big.jsonl", 4, 3)).toEqual(["abcd", "hij"]);
		await client.end();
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
		const { client, queries } = recordQueries(raw);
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
		const { client } = recordQueries(raw, (query, rows) => {
			if (!query.startsWith("SELECT start_offset, content FROM")) return;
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
		const { client } = recordQueries(raw, (query, rows) => {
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
			wanted.push({ fromByte, limit, start: { title: undefined }, equal: true, withinLimit: true });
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
		const { client } = recordQueries(raw, (_query, rows) => {
			for (const row of rows as Array<Record<string, unknown>>) {
				for (const value of Object.values(row)) {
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

		for (const offset of [0, 1, 100_000, Buffer.byteLength(legacy) - 1]) {
			fetched = 0;
			const read = Buffer.concat(await Array.fromAsync(storage.readChunks(path, offset)));
			expect({ offset, equal: read.equals(expected.subarray(offset)), fetched }).toEqual({
				offset,
				equal: true,
				fetched: expected.length - offset,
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
		await expectReadToFailWhenReplaced(path, reader => reader.writeText(path, body("a")), body("b"));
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
		// Each append stores one part.
		expect((await readStoredParts(client, "omp_session_files", to)).length).toBeLessThanOrEqual(
			Math.ceil(Buffer.byteLength(body) / MiB),
		);
		await client.end();
	});

	it("persists title updates as indexed fields across storage reloads", async () => {
		const client = new SQL("sqlite::memory:");
		const storage = await createLoaded({ client });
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

	it("readTextSlices uses bounded SQL byte substrings instead of a full content select", async () => {
		const sqlite = new SQL("sqlite::memory:");
		const { client, queries } = recordQueries(sqlite);
		const storage = await createLoaded({ client });
		await storage.writeText("/sessions/p/big.jsonl", "abcdefghij");

		queries.length = 0;
		expect(await storage.readTextSlices("/sessions/p/big.jsonl", 4, 3)).toEqual(["abcd", "hij"]);
		expect(queries).toHaveLength(1);
		expect(queries[0]).toContain("substr(cast(content AS blob)");
		expect(queries[0]).not.toMatch(/SELECT\s+content\s+AS\s+content/i);
		await sqlite.end();
	});

	it("warms the index and takes a slice in as many queries at 10,000 parts as at 10", async () => {
		const counts: Array<{ warm: number; slice: number }> = [];
		for (const partCount of [10, 10_000]) {
			const sqlite = new SQL("sqlite::memory:");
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

			const { client, queries } = recordQueries(sqlite);
			const storage = await createLoaded({ client });
			const warm = queries.length;
			const [head, tail] = await storage.readTextSlices("/sessions/p/long.jsonl", 4096, 4096);
			expect(head.startsWith('{"n":0,"s":"😀"}\n{"n":1,')).toBe(true);
			expect(tail.endsWith(`{"n":${partCount - 2},"s":"😀"}\n{"n":${partCount - 1},"s":"😀"}\n`)).toBe(true);
			counts.push({ warm, slice: queries.length - warm });
			await sqlite.end();
		}
		expect(counts[1]).toEqual(counts[0]);
	});

	it("custom table name is honored", async () => {
		const client = new SQL("sqlite::memory:");
		const storage = await createLoaded({ client, table: "agent_sessions" });
		await storage.writeText("/sessions/p/x.jsonl", "hello\n");
		expect(await readStoredSessions(client, "agent_sessions")).toEqual([
			{ path: "/sessions/p/x.jsonl", content: "hello\n" },
		]);
		await client.end();
	});

	it("rejects table names that aren't safe identifiers", async () => {
		const client = new SQL("sqlite::memory:");
		await expect(SqlSessionStorage.create({ client, table: "drop table users; --" })).rejects.toThrow(
			/table name must match/,
		);
		await client.end();
	});

	it("refuses table names too long to leave room for the _parts table", async () => {
		const client = new SQL("sqlite::memory:");
		await expect(SqlSessionStorage.create({ client, table: "t".repeat(58) })).rejects.toThrow(
			/table name must match/,
		);
		const storage = await createLoaded({ client, table: "t".repeat(57) });
		await storage.writeText("/s/x.jsonl", "ok\n");
		expect(await readStoredSession(client, "t".repeat(57), "/s/x.jsonl")).toBe("ok\n");
		await client.end();
	});

	it("LIKE special chars in artifact paths don't blow up the prefix sweep", async () => {
		const { client, storage } = await createSqlite();
		// Path containing `%`, `_`, and the escape char `#`.
		await storage.writeText("/sessions/p/odd%_#name.jsonl", "session\n");
		await storage.writeText("/sessions/p/odd%_#name/draft.txt", "sidecar");
		await storage.writeText("/sessions/p/sibling.jsonl", "untouched");

		await storage.deleteSessionWithArtifacts("/sessions/p/odd%_#name.jsonl");
		expect(storage.existsSync("/sessions/p/odd%_#name.jsonl")).toBe(false);
		expect(storage.existsSync("/sessions/p/odd%_#name/draft.txt")).toBe(false);
		expect(storage.existsSync("/sessions/p/sibling.jsonl")).toBe(true);

		const remaining = (await client.unsafe(`SELECT path FROM omp_session_files`)) as Array<{ path: string }>;
		expect(remaining.map(r => r.path)).toEqual(["/sessions/p/sibling.jsonl"]);
		await client.end();
	});

	it("unlink on a missing key throws ENOENT", async () => {
		const { client, storage } = await createSqlite();
		await expect(storage.unlink("/sessions/p/ghost.jsonl")).rejects.toMatchObject({ code: "ENOENT" });
		await client.end();
	});

	it("createTable: false skips the DDL (consumer manages migrations)", async () => {
		const client = new SQL("sqlite::memory:");
		// Pre-create the tables with the documented schema.
		for (const ddl of SQLITE_SCHEMA) await client.unsafe(ddl);
		const storage = await createLoaded({ client, createTable: false });
		await storage.writeText("/s/x.jsonl", "ok");
		expect(await storage.readText("/s/x.jsonl")).toBe("ok");
		await client.end();
	});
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
		await client.end();
	});

	it("keeps a title update that races a create-if-missing which conflicts and rolls back", async () => {
		const client = new SQL("sqlite::memory:");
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
		await client.end();
	});

	// The next six rows check journalTurns, the take-turns row's instrument: it reports a collision, and only one; it
	// reads the busy timeout before every statement that waits for a lock, however it is spelled; it reads the mode a
	// BEGIN opens its transaction in as SQLite does; it ends a transaction a SAVEPOINT opened where SQLite does.
	it("journalTurns reports a BEGIN sent before the other client's COMMIT has answered", async () => {
		using dir = TempDir.createSync("@omp-sql-session-sqlite-journal-");
		const file = dir.join("turns.sqlite");
		const left = new SQL(`sqlite:${file}`);
		const right = new SQL(`sqlite:${file}`);
		await left.unsafe("CREATE TABLE witness (n INTEGER)");
		// So that the right client's BEGIN fails at once if SQLite runs it while the left client holds the lock.
		await right.unsafe("PRAGMA busy_timeout = 0");
		const turns = journalTurns({ left, right });
		await turns.clients.left.unsafe("BEGIN IMMEDIATE");
		await turns.clients.left.unsafe("INSERT INTO witness VALUES (1)");
		// Sent before the left client's COMMIT, and not awaited: a collision, whichever statement SQLite runs first.
		const rightBegin = turns.clients.right.unsafe("BEGIN IMMEDIATE").then(
			() => "began",
			(error: unknown) => {
				if (!isSqliteBusy(error)) throw error;
				return "busy";
			},
		);
		// Recorded before the wrapper awaits anything (such as its read of the busy timeout): else the left client's
		// transaction can end first, and the collision goes unseen.
		expect(turns.overlaps).toEqual([`right sent "BEGIN IMMEDIATE" while left's was open`]);
		await turns.clients.left.unsafe("COMMIT");
		if ((await rightBegin) === "began") await turns.clients.right.unsafe("ROLLBACK");
		expect({ transactions: [...turns.transactions], overlaps: turns.overlaps }).toEqual({
			transactions: [
				["left", 1],
				["right", 1],
			],
			overlaps: [`right sent "BEGIN IMMEDIATE" while left's was open`, `left sent "COMMIT" while right's was open`],
		});
		await left.end();
		await right.end();
	});

	it("journalTurns reports no overlap when a client waits for the other's COMMIT", async () => {
		using dir = TempDir.createSync("@omp-sql-session-sqlite-journal-");
		const file = dir.join("turns.sqlite");
		const left = new SQL(`sqlite:${file}`);
		const right = new SQL(`sqlite:${file}`);
		await left.unsafe("CREATE TABLE witness (n INTEGER)");
		await right.unsafe("PRAGMA busy_timeout = 0");
		const turns = journalTurns({ left, right });
		await turns.clients.left.unsafe("BEGIN IMMEDIATE");
		await turns.clients.left.unsafe("INSERT INTO witness VALUES (1)");
		await turns.clients.left.unsafe("COMMIT");
		await turns.clients.right.unsafe("BEGIN IMMEDIATE");
		await turns.clients.right.unsafe("ROLLBACK");
		expect({ transactions: [...turns.transactions], overlaps: turns.overlaps, busy: turns.busy }).toEqual({
			transactions: [
				["left", 1],
				["right", 1],
			],
			overlaps: [],
			busy: [],
		});
		await left.end();
		await right.end();
	});

	it("journalTurns keeps a transaction open until its COMMIT has answered", async () => {
		using dir = TempDir.createSync("@omp-sql-session-sqlite-journal-");
		const file = dir.join("turns.sqlite");
		const left = new SQL(`sqlite:${file}`);
		const right = new SQL(`sqlite:${file}`);
		await left.unsafe("CREATE TABLE witness (n INTEGER)");
		await right.unsafe("PRAGMA busy_timeout = 0");
		const turns = journalTurns({ left, right });
		await turns.clients.left.unsafe("BEGIN IMMEDIATE");
		await turns.clients.left.unsafe("INSERT INTO witness VALUES (1)");
		// The left client's COMMIT is sent and not awaited, and the right client's BEGIN follows it before it has
		// answered: a COMMIT can wait for a lock, so until it answers the transaction may still hold the file.
		const leftCommit = turns.clients.left.unsafe("COMMIT");
		const rightBegin = turns.clients.right.unsafe("BEGIN IMMEDIATE").then(
			() => "began",
			(error: unknown) => {
				if (!isSqliteBusy(error)) throw error;
				return "busy";
			},
		);
		// Read before the COMMIT can answer; checked once both calls have settled, so that none is left running.
		const overlapsBeforeCommitAnswered = [...turns.overlaps];
		await leftCommit;
		if ((await rightBegin) === "began") await turns.clients.right.unsafe("ROLLBACK");
		expect(overlapsBeforeCommitAnswered).toEqual([`right sent "BEGIN IMMEDIATE" while left's was open`]);
		await left.end();
		await right.end();
	});

	it("journalTurns reads the busy timeout before each write sent with no transaction open, however it is spelled, and names a statement it cannot classify", async () => {
		using dir = TempDir.createSync("@omp-sql-session-sqlite-journal-");
		const client = new SQL(`sqlite:${dir.join("census.sqlite")}`);
		await client.unsafe("PRAGMA busy_timeout = 4321");
		const turns = journalTurns({ store: client });
		for (const statement of [
			// SQLite runs each of these on its own and takes the write lock for it, so it waits on the busy timeout;
			// comments before or inside a statement change nothing.
			"/* a comment first */ CREATE TABLE witness (n INTEGER)",
			"-- a line comment first\nINSERT INTO witness VALUES (1)",
			"WITH one AS (SELECT 1) INSERT INTO witness SELECT * FROM one",
			"REPLACE INTO witness VALUES (2)",
			"UPDATE witness SET n = n + 1",
			"DELETE FROM witness WHERE n > 2",
			"CREATE INDEX witness_n ON witness (n)",
			"REINDEX witness_n",
			"ANALYZE",
			"VACUUM",
			"ALTER TABLE witness ADD COLUMN m INTEGER",
			"DROP INDEX witness_n",
			// Reads take no write lock.
			"SELECT count(*) AS n FROM witness",
			"PRAGMA busy_timeout",
			"PRAGMA data_version",
			// A SAVEPOINT sent with no transaction open opens one, deferred, and the RELEASE of that savepoint commits
			// it; the statements between them run inside it.
			"SAVEPOINT outer_work",
			"INSERT INTO witness (n) VALUES (3)",
			"SAVEPOINT inner_work",
			"RELEASE inner_work",
			"RELEASE SAVEPOINT outer_work",
			"BEGIN /* the mode: */ IMMEDIATE",
			"INSERT INTO witness (n) VALUES (4)",
			"COMMIT",
			"INSERT INTO witness (n) VALUES (5)",
		]) {
			await turns.clients.store.unsafe(statement);
		}
		// Whether these wait for a lock is not known to journalTurns: a PRAGMA that writes the file, and a call of two
		// statements, where a read before the call would read nothing before the second.
		for (const statement of ["PRAGMA user_version = 7", "SELECT 1; UPDATE witness SET n = 0"]) {
			await turns.clients.store.unsafe(statement).catch(() => undefined);
		}
		expect({
			readBefore: turns.busyTimeouts.map(read => read.before),
			timeouts: [...new Set(turns.busyTimeouts.map(read => read.timeout))],
			modes: [...(turns.modes.get("store") ?? [])],
			unclassified: turns.unclassified,
		}).toEqual({
			readBefore: [
				"CREATE TABLE witness (n INTEGER)",
				"INSERT INTO witness VALUES (1)",
				"WITH one AS (SELECT 1) INSERT INTO witness SELECT * FROM one",
				"REPLACE INTO witness VALUES (2)",
				"UPDATE witness SET n = n + 1",
				"DELETE FROM witness WHERE n > 2",
				"CREATE INDEX witness_n ON witness (n)",
				"REINDEX witness_n",
				"ANALYZE",
				"VACUUM",
				"ALTER TABLE witness ADD COLUMN m INTEGER",
				"DROP INDEX witness_n",
				"SAVEPOINT outer_work",
				"RELEASE SAVEPOINT outer_work",
				"BEGIN /* the mode: */ IMMEDIATE",
				"COMMIT",
				"INSERT INTO witness (n) VALUES (5)",
			],
			timeouts: [4321],
			modes: ["DEFERRED (SAVEPOINT)", "IMMEDIATE"],
			unclassified: [
				`store sent "PRAGMA user_version = 7" with no transaction open; journalTurns cannot classify it`,
				`store sent 2 statements in one call: "SELECT 1; UPDATE witness SET n = 0"`,
			],
		});
		await client.end();
	});

	it("journalTurns reads the mode a BEGIN opens its transaction in, however it is spelled, as SQLite takes the lock", async () => {
		using dir = TempDir.createSync("@omp-sql-session-sqlite-journal-");
		const file = dir.join("spelling.sqlite");
		const left = new SQL(`sqlite:${file}`);
		const right = new SQL(`sqlite:${file}`);
		await left.unsafe("CREATE TABLE witness (n INTEGER)");
		// So that the right client's BEGIN IMMEDIATE fails at once while the left client holds the write lock.
		await right.unsafe("PRAGMA busy_timeout = 0");
		const seen: Array<{ spelling: string; mode: string[]; locked: boolean }> = [];
		// SQLite reads a byte-order mark where a token can start as whitespace, so a BEGIN IMMEDIATE behind one takes
		// the write lock as a BEGIN IMMEDIATE behind a space does.
		for (const spelling of [
			"BEGIN IMMEDIATE",
			" \tBEGIN IMMEDIATE",
			`${SQLITE_BOM}BEGIN IMMEDIATE`,
			`${SQLITE_BOM}/* a write */ BEGIN IMMEDIATE`,
			"begin immediate transaction",
			"BEGIN IMMEDIATE TRANSACTION /* session write */",
			"/* a write */ BEGIN -- its mode:\n\tIMMEDIATE TRANSACTION;",
			"BEGIN IMMEDIATE TRANSACTION session_write",
			"BEGIN IMMEDIATE TRANSACTION café",
			'BEGIN IMMEDIATE TRANSACTION "café"',
			"BEGIN EXCLUSIVE",
			"BEGIN",
			"BEGIN DEFERRED TRANSACTION",
			"BEGIN DEFERRED TRANSACTION café",
			`${SQLITE_BOM}BEGIN DEFERRED TRANSACTION`,
			"BEGIN /* IMMEDIATE */ TRANSACTION",
		]) {
			const turns = journalTurns({ left });
			await turns.clients.left.unsafe(spelling);
			// Whether the left client's transaction holds the write lock: the right client's BEGIN IMMEDIATE fails
			// while it does.
			let locked = false;
			try {
				await right.unsafe("BEGIN IMMEDIATE");
				await right.unsafe("ROLLBACK");
			} catch (error) {
				if (!isSqliteBusy(error)) throw error;
				locked = true;
			}
			await turns.clients.left.unsafe("ROLLBACK");
			seen.push({ spelling, mode: [...(turns.modes.get("left") ?? [])], locked });
		}
		expect(seen).toEqual([
			{ spelling: "BEGIN IMMEDIATE", mode: ["IMMEDIATE"], locked: true },
			{ spelling: " \tBEGIN IMMEDIATE", mode: ["IMMEDIATE"], locked: true },
			{ spelling: `${SQLITE_BOM}BEGIN IMMEDIATE`, mode: ["IMMEDIATE"], locked: true },
			{ spelling: `${SQLITE_BOM}/* a write */ BEGIN IMMEDIATE`, mode: ["IMMEDIATE"], locked: true },
			{ spelling: "begin immediate transaction", mode: ["IMMEDIATE"], locked: true },
			{ spelling: "BEGIN IMMEDIATE TRANSACTION /* session write */", mode: ["IMMEDIATE"], locked: true },
			{ spelling: "/* a write */ BEGIN -- its mode:\n\tIMMEDIATE TRANSACTION;", mode: ["IMMEDIATE"], locked: true },
			{ spelling: "BEGIN IMMEDIATE TRANSACTION session_write", mode: ["IMMEDIATE"], locked: true },
			{ spelling: "BEGIN IMMEDIATE TRANSACTION café", mode: ["IMMEDIATE"], locked: true },
			{ spelling: 'BEGIN IMMEDIATE TRANSACTION "café"', mode: ["IMMEDIATE"], locked: true },
			{ spelling: "BEGIN EXCLUSIVE", mode: ["EXCLUSIVE"], locked: true },
			{ spelling: "BEGIN", mode: ["DEFERRED"], locked: false },
			{ spelling: "BEGIN DEFERRED TRANSACTION", mode: ["DEFERRED"], locked: false },
			{ spelling: "BEGIN DEFERRED TRANSACTION café", mode: ["DEFERRED"], locked: false },
			{ spelling: `${SQLITE_BOM}BEGIN DEFERRED TRANSACTION`, mode: ["DEFERRED"], locked: false },
			{ spelling: "BEGIN /* IMMEDIATE */ TRANSACTION", mode: ["DEFERRED"], locked: false },
		]);
		await left.end();
		await right.end();
	});

	it("journalTurns ends a transaction a SAVEPOINT opened at the RELEASE that SQLite ends it at, however the name is quoted or cased", async () => {
		using dir = TempDir.createSync("@omp-sql-session-sqlite-journal-");
		const file = dir.join("savepoint.sqlite");
		const left = new SQL(`sqlite:${file}`);
		const right = new SQL(`sqlite:${file}`);
		await left.unsafe("CREATE TABLE witness (n INTEGER)");
		// So that the right client's BEGIN IMMEDIATE fails at once while the left client's transaction holds the file.
		await right.unsafe("PRAGMA busy_timeout = 0");
		// SQLite matches a RELEASE to its SAVEPOINT by the name without its quotes, ignoring the case of ASCII letters.
		const spellings = [
			["SAVEPOINT work", "RELEASE work"],
			['SAVEPOINT "Work"', "RELEASE work"],
			['SAVEPOINT "Work"', "RELEASE SAVEPOINT [wOrK]"],
			["SAVEPOINT café", 'RELEASE "café"'],
		] as const;
		const seen: Array<{ save: string; release: string; ended: boolean; readBefore: string[] }> = [];
		for (const [save, release] of spellings) {
			const turns = journalTurns({ left });
			await turns.clients.left.unsafe(save);
			await turns.clients.left.unsafe("INSERT INTO witness VALUES (1)");
			await turns.clients.left.unsafe(release);
			// Whether SQLite ended the transaction: the right client's BEGIN IMMEDIATE fails while it is open.
			let ended = true;
			try {
				await right.unsafe("BEGIN IMMEDIATE");
				await right.unsafe("ROLLBACK");
			} catch (error) {
				if (!isSqliteBusy(error)) throw error;
				ended = false;
			}
			// A write sent once the transaction has ended takes the write lock on its own, so the wrapper reads the busy
			// timeout before it, as before the SAVEPOINT that opened the transaction and the RELEASE that ended it.
			await turns.clients.left.unsafe("/* after it */ DELETE FROM witness");
			if (!ended) await left.unsafe("ROLLBACK");
			seen.push({ save, release, ended, readBefore: turns.busyTimeouts.map(read => read.before) });
		}
		expect(seen).toEqual(
			spellings.map(([save, release]) => ({
				save,
				release,
				ended: true,
				readBefore: [save, release, "DELETE FROM witness"],
			})),
		);
		await left.end();
		await right.end();
	});

	it("journalTurns drops the savepoints a ROLLBACK TO cancelled, as SQLite drops them", async () => {
		using dir = TempDir.createSync("@omp-sql-session-sqlite-journal-");
		const file = dir.join("rollback.sqlite");
		const left = new SQL(`sqlite:${file}`);
		const right = new SQL(`sqlite:${file}`);
		await left.unsafe("CREATE TABLE witness (n INTEGER)");
		// So that the right client's BEGIN IMMEDIATE fails at once while the left client's transaction holds the file.
		await right.unsafe("PRAGMA busy_timeout = 0");
		// A later savepoint of the same name shadows the one that opened the transaction, so the RELEASE below ends
		// that inner savepoint and leaves the transaction open. SQLite cancels it at a ROLLBACK TO an earlier
		// savepoint, and then matches the same RELEASE to the savepoint that opened the transaction, which commits.
		const release = "RELEASE SAVEPOINT [wOrK]";
		const seen: Array<{ rolledBack: boolean; ended: boolean; readBefore: string[] }> = [];
		for (const rolledBack of [false, true]) {
			const turns = journalTurns({ left });
			await turns.clients.left.unsafe('SAVEPOINT "Work"');
			await turns.clients.left.unsafe("INSERT INTO witness VALUES (1)");
			await turns.clients.left.unsafe("SAVEPOINT keeper");
			await turns.clients.left.unsafe("SAVEPOINT `work`");
			if (rolledBack) await turns.clients.left.unsafe('ROLLBACK TRANSACTION TO SAVEPOINT "KEEPER"');
			await turns.clients.left.unsafe(release);
			// Whether SQLite ended the transaction: the right client's BEGIN IMMEDIATE fails while it is open.
			let ended = true;
			try {
				await right.unsafe("BEGIN IMMEDIATE");
				await right.unsafe("ROLLBACK");
			} catch (error) {
				if (!isSqliteBusy(error)) throw error;
				ended = false;
			}
			// A write sent once the transaction has ended takes the write lock on its own, so the wrapper reads the
			// busy timeout before it; one sent inside a transaction that holds the lock waits for nothing of its own.
			await turns.clients.left.unsafe("DELETE FROM witness");
			if (!ended) await turns.clients.left.unsafe("ROLLBACK");
			seen.push({ rolledBack, ended, readBefore: turns.busyTimeouts.map(read => read.before) });
		}
		expect(seen).toEqual([
			{ rolledBack: false, ended: false, readBefore: ['SAVEPOINT "Work"'] },
			{ rolledBack: true, ended: true, readBefore: ['SAVEPOINT "Work"', release, "DELETE FROM witness"] },
		]);
		await left.end();
		await right.end();
	});

	it("lets clients of one file in one process take turns without waiting out the busy timeout", async () => {
		using dir = TempDir.createSync("@omp-sql-session-sqlite-clients-");
		const file = dir.join("sessions.sqlite");
		const replacerClient = new SQL(`sqlite:${file}`);
		const appenderClient = new SQL(`sqlite:${file}`);
		// The row checks the order of the clients' turns, not what reaches the disk, so the clients skip their syncs to
		// disk: with them a trial's time follows the disk's, and beside three processes that fsync in a loop 5 trials
		// took up to 17.6 s (0.1 s without). Neither store reads or sets PRAGMA synchronous.
		await replacerClient.unsafe("PRAGMA synchronous = OFF");
		await appenderClient.unsafe("PRAGMA synchronous = OFF");
		// Both stores' clients are wrapped, and a wrapper still shares the file's turn.
		const turns = journalTurns({ replacer: replacerClient, appender: appenderClient });
		const replacer = await createLoaded({ client: turns.clients.replacer });
		const appender = await createLoaded({ client: turns.clients.appender });
		// A store gives a client that has no busy timeout 5 s (docs/session.md), so that a write waits out another
		// process's lock. Each client's setting is read now, by the wrappers just before each statement it sends that
		// waits for a lock (a writer's at BEGIN IMMEDIATE and at each start-up write sent with no transaction open,
		// readers' at COMMIT), and after the trials. All of them are checked after the trials, so that a store that
		// collides and also shortens the wait fails on the collision.
		const readBusyTimeouts = async (): Promise<Record<string, unknown>> => {
			const timeouts: Record<string, unknown> = {};
			for (const [who, client] of Object.entries({ replacer: replacerClient, appender: appenderClient })) {
				const [row] = (await client.unsafe("PRAGMA busy_timeout")) as Array<{ timeout: number }>;
				timeouts[who] = row?.timeout;
			}
			return timeouts;
		};
		const busyTimeoutsAtStart = await readBusyTimeouts();
		await replacer.writeText("/sessions/p/replaced.jsonl", "r0\n");
		const lines: string[] = [];
		const opened = (who: string): number => turns.transactions.get(who) ?? 0;

		// Each trial is checked by its order, not its time. Both clients run on this thread, so one that met the other's
		// lock would block the thread for its whole busy timeout and then fail with SQLITE_BUSY, or, with a retry, pass
		// late. Trials that took turns have taken up to 4.5 s on a CI node busy with disk writes, so no time bound tells
		// the two apart. A client that sends a statement while the other's transaction is open has collided, however
		// long it then waited. 20 trials took 62 s on a CI node beside three busy processes, past CI's 30 s per test; 5,
		// with no syncs to disk, keep well within it, and every store whose clients collided here did so in the first.
		for (let trial = 1; trial <= 5; trial++) {
			const body = `r${trial} ${"😀".repeat(trial)}\n`;
			const line = `a${trial}\n`;
			const writer = appender.openWriter("/sessions/p/appended.jsonl");
			const before = { replacer: opened("replacer"), appender: opened("appender") };
			await Promise.all([
				replacer.writeTextAtomic("/sessions/p/replaced.jsonl", body, {
					expectedSize: replacer.statSync("/sessions/p/replaced.jsonl").size,
				}),
				writer.append(line),
			]);
			await writer.close();
			expect({
				trial,
				// Else the wrappers saw no transaction of this trial, and an empty journal proves nothing.
				replacerOpened: opened("replacer") > before.replacer,
				appenderOpened: opened("appender") > before.appender,
				overlaps: turns.overlaps,
				busy: turns.busy,
			}).toEqual({ trial, replacerOpened: true, appenderOpened: true, overlaps: [], busy: [] });
			lines.push(line);
			expect(await readStoredSession(replacerClient, "omp_session_files", "/sessions/p/replaced.jsonl")).toBe(body);
		}

		// The store opens every write with BEGIN IMMEDIATE (docs/session.md), which takes the write lock at once. A
		// deferred BEGIN takes it at the transaction's first write, with whatever timeout the client has then.
		const modes = Object.fromEntries([...turns.modes].map(([who, seen]) => [who, [...seen]]));
		expect(modes).toEqual({ replacer: ["IMMEDIATE"], appender: ["IMMEDIATE"] });
		const beforeEachLock: Record<string, unknown[]> = { replacer: [], appender: [] };
		for (const { who, timeout } of turns.busyTimeouts) {
			if (!beforeEachLock[who]?.includes(timeout)) beforeEachLock[who]?.push(timeout);
		}
		// A statement sent with no transaction open that journalTurns cannot classify may be a write it read nothing
		// before.
		expect({
			atStart: busyTimeoutsAtStart,
			beforeEachLock,
			afterTrials: await readBusyTimeouts(),
			unclassified: turns.unclassified,
		}).toEqual({
			atStart: { replacer: 5000, appender: 5000 },
			beforeEachLock: { replacer: [5000], appender: [5000] },
			afterTrials: { replacer: 5000, appender: 5000 },
			unclassified: [],
		});
		expect(await readStoredSession(replacerClient, "omp_session_files", "/sessions/p/appended.jsonl")).toBe(
			lines.join(""),
		);
		await replacerClient.end();
		await appenderClient.end();
	});

	it("waits for another process's write lock on the same SQLite file instead of failing", async () => {
		using dir = TempDir.createSync("@omp-sql-session-sqlite-processes-");
		const url = `sqlite:${dir.join("sessions.sqlite")}`;
		const client = new SQL(url);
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
		await client.end();
	});

	// The row reads the host's monotonic clock in three processes through clock_gettime in libc.so.6 (below), for Bun's
	// own clocks count from each process's start. glibc's libc.so.6 has it; on musl (Alpine) the loader answers every
	// name that starts with "libc." with musl's own C library, which has it too, so the row runs there with no shim.
	// macOS and Windows give that clock otherwise, and the row has not been run there. Where libc.so.6 does not load
	// the row is skipped, never passed, and its title says why.
	const libcMissing = ((): string | undefined => {
		if (process.platform !== "linux") return `${process.platform} is not Linux`;
		try {
			dlopen("libc.so.6", { clock_gettime: { args: [FFIType.i32, FFIType.ptr], returns: FFIType.i32 } }).close();
			return undefined;
		} catch (error) {
			return `libc.so.6 did not load: ${String(error)}`;
		}
	})();
	const itWithLibc = (title: string, row: () => Promise<void>): void => {
		if (libcMissing === undefined) it(title, row);
		else it.skip(`${title} (skipped: ${libcMissing})`, row);
	};
	itWithLibc("waits at COMMIT for another process's reader on the same SQLite file instead of failing", async () => {
		using dir = TempDir.createSync("@omp-sql-session-sqlite-reader-");
		const url = `sqlite:${dir.join("sessions.sqlite")}`;
		const client = new SQL(url);
		// The row checks a wait for a lock, not what reaches the disk, so the client skips its syncs to disk: with them
		// the store's start-up took up to 12.3 s beside processes that fsync in a loop. A COMMIT still needs the file to
		// itself without them. Neither store reads or sets PRAGMA synchronous.
		await client.unsafe("PRAGMA synchronous = OFF");
		// SQLite reads END as COMMIT.
		const commits = (query: string): boolean => ["COMMIT", "END"].includes(sqliteStatement(query).tokens[0] ?? "");
		// Every bound below is a difference of two readings of the host's monotonic clock (CLOCK_MONOTONIC), mostly
		// from two processes: Linux keeps one such clock for every process on the host, and no step of the wall clock
		// moves it. NTP may slew its rate, as it slews the wall clock's (chrony by up to 8.3% by default, Linux by up to
		// 10%), and that moves no verdict: SQLite's busy wait sleeps in fixed steps until they add up to the busy
		// timeout, with nanosleep, which Linux times on this clock, and the reader holds the file by this clock, so the
		// hold, the store's wait and the bounds count the same clock. Bun's performance.now() and process.hrtime count
		// from each process's own start, so the test, the reader and the witness each read it through clock_gettime in
		// libc.so.6, from one module. No bound, deadline or wait of the row reads the wall clock.
		// Each process reads the wall clock beside the monotonic clock at the start and at the end of its part of the
		// trial, and an UNKNOWN on the hold reports how far the two moved apart in each: a step of the wall clock shows
		// there and moves no bound.
		const clockModule = dir.join("clock-pair.ts");
		await Bun.write(
			clockModule,
			[
				'import { dlopen, FFIType, ptr } from "bun:ffi";',
				'const libc = dlopen("libc.so.6", {',
				"\tclock_gettime: { args: [FFIType.i32, FFIType.ptr], returns: FFIType.i32 },",
				"});",
				"const spec = new BigInt64Array(2);",
				// CLOCK_MONOTONIC is 1 on Linux. The reading is in milliseconds.
				"export const monoNow = () => {",
				"\tif (libc.symbols.clock_gettime(1, ptr(spec)) !== 0) {",
				'\t\tthrow new Error("clock_gettime(CLOCK_MONOTONIC) failed");',
				"\t}",
				"\treturn Number(spec[0]) * 1000 + Number(spec[1]) / 1e6;",
				"};",
				'export const clockPair = () => monoNow() + " " + Date.now();',
			].join("\n"),
		);
		// The module is written into this trial's directory, so its path is known only at run time.
		const { clockPair, monoNow }: { clockPair: () => string; monoNow: () => number } = await import(clockModule);
		// How far the wall clock moved against the monotonic clock from one pair to another; NaN without both.
		const clockMoved = (from: string | undefined, to: string | undefined): number => {
			const [monoFrom, wallFrom] = (from ?? "").split(" ").map(Number);
			const [monoTo, wallTo] = (to ?? "").split(" ").map(Number);
			return Number(wallTo) - Number(wallFrom) - (Number(monoTo) - Number(monoFrom));
		};
		// When the store sent each statement to SQLite and when it answered, on the host's monotonic clock (above), which
		// the reader's and the witness's processes read too. Once the reader holds the file, the store's first COMMIT
		// tells it just before the COMMIT is sent. A statement reaches SQLite no sooner than this clock reads it and may
		// reach it later, so the row takes it for the end of the hold it bounds alone (below); the witness says when the
		// COMMIT reached SQLite. When the wrapper then handed the statement to the client is kept too: an UNKNOWN reports
		// it.
		type Statement = {
			query: string;
			sent?: number;
			called?: number;
			answered?: number;
			// Its place in the test process's own order of events (below): taken by the wrapper, then answered.
			takenEvent?: number;
			answeredEvent?: number;
			// The error SQLite answered it with, if any: the row fails on it by name (below).
			error?: string;
		};
		const statements: Statement[] = [];
		// One counter numbers the test process's own events in the order they happen: the wrapper's taking of each
		// statement, each answer, and the moment before it leaves the ready mark (below). The record check orders the
		// store's statements against the witness's free read by these numbers alone, never by two processes' clocks.
		let events = 0;
		let readyEvent = Number.POSITIVE_INFINITY;
		// Once the reader has been told, just before the COMMIT is sent, the wrapper leaves a mark; the witness's next
		// read that SQLite lets through leaves one back, and the wrapper waits for it, 5 s at most, before it reads
		// the send stamp. That read shows that no write held SQLite's pending lock by then, and between it and the
		// send the wrapper only wakes from that wait (below).
		const readyMark = dir.join("witness-ready");
		const freeMark = dir.join("witness-free");
		const sentMark = dir.join("witness-sent");
		const readFreely = async (): Promise<void> => {
			readyEvent = ++events;
			await Bun.write(readyMark, "ready\n");
			const until = monoNow() + 5000;
			while (!(await Bun.file(freeMark).exists()) && monoNow() < until) await Bun.sleep(1);
		};
		let tellReader: (() => Promise<void>) | undefined;
		// The busy timeout of the store's connection for the COMMIT the reader is told of, read once it answers (below).
		let busyAtCommit = Number.NaN;
		let busyUnread = "the row never read it";
		// Runs one call of the store's client inside transaction() (below) and records it as unsafe() records its own:
		// when it was handed over and answered, its answer's place in the test process's order of events, and its error.
		const recorded = async <T>(statement: Statement, call: () => Promise<T>): Promise<T> => {
			statement.called = monoNow();
			try {
				return await call();
			} catch (failure) {
				statement.error = String(failure);
				throw failure;
			} finally {
				statement.answered = monoNow();
				statement.answeredEvent = ++events;
			}
		};
		const timed: SqlSessionStorageClient = {
			options: client.options,
			async unsafe(query, values) {
				const statement: Statement = { query, takenEvent: ++events };
				statements.push(statement);
				const tell = tellReader;
				if (tell && commits(query)) {
					tellReader = undefined;
					await tell();
					await readFreely();
				}
				// Read once the reader has been told, as the statement is sent: the COMMIT reaches SQLite no sooner.
				statement.sent = monoNow();
				// The witness counts a refusal only from this reading on, so it is told it, before the COMMIT is sent.
				if (tell && commits(query)) await Bun.write(sentMark, String(statement.sent));
				statement.called = monoNow();
				try {
					return await client.unsafe(query, values);
				} catch (failure) {
					statement.error = String(failure);
					throw failure;
				} finally {
					statement.answered = monoNow();
					statement.answeredEvent = ++events;
					// The busy timeout this COMMIT waited on, read once it answered and before the store sends anything
					// more. A failed read must not hide the COMMIT's own answer, so it is kept for the check below.
					if (tell && commits(query)) {
						busyAtCommit = await client.unsafe("PRAGMA busy_timeout").then(
							rows => Number((rows as Array<{ timeout: number }>)[0]?.timeout),
							failure => {
								busyUnread = String(failure);
								return Number.NaN;
							},
						);
					}
				}
			},
			// The store opens its writes on SQLite through unsafe(), but a call of the client's transaction() is
			// recorded too: the call itself, as "transaction()", whose error is the transaction's (SQLite refuses its
			// BEGIN inside the store's open write), and each statement sent inside it. So the row names their errors,
			// even one the store swallowed, and the record check (below) orders them as it orders the others.
			transaction: callback => {
				const opened: Statement = { query: "transaction()", takenEvent: ++events, sent: monoNow() };
				statements.push(opened);
				return recorded(opened, () =>
					client.transaction(transaction =>
						callback({
							unsafe: (query, values) => {
								const statement: Statement = { query, takenEvent: ++events, sent: monoNow() };
								statements.push(statement);
								return recorded(statement, () => transaction.unsafe(query, values));
							},
						}),
					),
				);
			},
		};
		const storage = await createLoaded({ client: timed });
		// A write whose cache spills into the file before its COMMIT takes SQLite's pending lock then, while its
		// transaction is still open, and holds it until the transaction ends; the witness would date that lock as the
		// COMMIT's. The store's connection spills no cache here, and the row reads the setting back.
		await client.unsafe("PRAGMA cache_spill = OFF");
		const [spill] = (await client.unsafe("PRAGMA cache_spill")) as Array<{ cache_spill: number }>;
		expect(spill?.cache_spill).toBe(0);
		await storage.writeText("/sessions/p/seed.jsonl", "seed\n");
		// With a rollback journal, a COMMIT needs the file to itself, so it waits on the busy timeout for each reader in
		// another process. A real delay, as in the row above: the busy timeout sleeps in real time. The reader holds
		// the file for 3 s from when it hears that the COMMIT is about to reach SQLite, however late that is: within the
		// store's 5 s and past a shorter wait, such as 1.5 s. It stops waiting for the COMMIT when the test ends its
		// stdin, and after 10 s, so that a store that never sends one cannot hang the row.
		const [journal] = (await client.unsafe("PRAGMA journal_mode")) as Array<{ journal_mode: string }>;
		expect(journal?.journal_mode).toBe("delete");
		const holdMs = 3000;
		// The row proves that the store's COMMIT waits as long as the reader's hold had left when the COMMIT reached
		// SQLite. It requires more than provesWaitMs left then, the hold less a margin for the witness's free read and
		// for the store to reach SQLite once the reader is told, which a shorter busy timeout, such as 1.5 s, cannot
		// outwait while its process runs (the row reads the setting too, below); and less than the 5000 ms the store
		// waits, less the same margin, so that no fixture leaves a correct store too little to outwait.
		const marginMs = 100;
		const provesWaitMs = holdMs - marginMs;
		const storeBusyTimeoutMs = 5000;
		// From its free read until the refusal it counts, the witness may go this long without starting a read; a
		// pending lock taken and met within a longer pause went unseen until it was met, so the row reports UNKNOWN.
		// In the same 120 trials the longest pause was 18 ms, beside the CPU spinners, and 5 ms otherwise.
		const observeGapMs = 50;
		const script = dir.join("reader.ts");
		await Bun.write(
			script,
			[
				'import { SQL } from "bun";',
				'import { clockPair, monoNow } from "./clock-pair.ts";',
				"const clockFrom = clockPair();",
				"const client = new SQL(process.argv[2]);",
				"const holdMs = Number(process.argv[3]);",
				'await client.unsafe("BEGIN");',
				'const rows = await client.unsafe("SELECT count(*) AS n FROM omp_session_files");',
				'process.stdout.write("reading " + rows[0].n + "\\n");',
				"const told = Bun.stdin.stream().getReader();",
				"const heard = await Promise.race([",
				'\ttold.read().then(chunk => (chunk.done ? "end" : "commit")),',
				'\tBun.sleep(10_000).then(() => "nothing"),',
				"]);",
				"const heldFrom = monoNow();",
				'if (heard === "commit") {',
				"\twhile (monoNow() < heldFrom + holdMs) await Bun.sleep(heldFrom + holdMs - monoNow());",
				"}",
				"const releasing = monoNow();",
				'await client.unsafe("COMMIT");',
				// When the reader's lock was gone for certain: its COMMIT answered. Its lock went with that COMMIT,
				// so the hold ended between the two reads, whatever ran in between.
				"const unlocked = monoNow();",
				"const clockTo = clockPair();",
				"await client.end();",
				'await Bun.write(Bun.stdout, "released " + releasing + " after " + heard + " held " + heldFrom + " unlocked " + unlocked + "\\nclock " + clockFrom + " " + clockTo + "\\n");',
				"process.exit(0);",
			].join("\n"),
		);
		// This process's part of the trial starts here, before the reader's and the witness's do.
		const clockFrom = clockPair();
		const child = Bun.spawn([process.execPath, script, url, String(holdMs)], {
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		const output = child.stdout.getReader();
		const decoder = new TextDecoder();
		const { value } = await output.read();
		expect(decoder.decode(value)).toBe("reading 1\n");
		tellReader = async () => {
			try {
				child.stdin.write("commit\n");
				await child.stdin.flush();
			} catch {
				// The reader has gone; its report below says what it heard.
			}
		};
		// A third process, which neither the store nor the reader can hold up, says when the COMMIT reached SQLite: a
		// write that waits for a reader holds SQLite's pending lock while it waits, under which no other process may
		// start to read the file. So the witness reads the file over and over. It reads the clock as each attempt
		// starts, before the file is asked, and again when the error arrives; SQLite refused the read between the two.
		// It counts the first refusal whose attempt started at or after the store's send stamp, which the wrapper
		// hands it, and keeps reading past any refusal before that: a refused read takes no lock, so it holds up no
		// write. Once the wrapper's ready mark is there, it also reports when its first read that SQLite let through
		// started, and leaves its own mark, and it reports when the first refusal after that read arrived and the
		// longest time from that read on between the starts of two reads. The witness must be a process of its own: a
		// second connection in the reader's process is answered from the lock its first connection already holds,
		// without asking the file, and would see nothing. It stops at the refusal it counts.
		const watcher = dir.join("witness.ts");
		await Bun.write(
			watcher,
			[
				'import { SQL } from "bun";',
				'import { clockPair, monoNow } from "./clock-pair.ts";',
				"const clockFrom = clockPair();",
				"const client = new SQL(process.argv[2]);",
				'const read = "SELECT count(*) AS n FROM omp_session_files";',
				'await client.unsafe("PRAGMA busy_timeout = 0");',
				"await client.unsafe(read);",
				'process.stdout.write("watching\\n");',
				"let stop = false;",
				"const told = Bun.stdin.stream().getReader();",
				"const stopNow = () => {",
				"\tstop = true;",
				"};",
				"void told.read().then(stopNow, stopNow);",
				"let refused = 0;",
				"let attempted = 0;",
				"let free = 0;",
				"let afterFree = 0;",
				"let gap = 0;",
				"let previous = 0;",
				"let sentAt = 0;",
				"const early = [];",
				'const ready = import.meta.dir + "/witness-ready";',
				'const freeMark = import.meta.dir + "/witness-free";',
				'const sentMark = import.meta.dir + "/witness-sent";',
				"let reads = 0;",
				"const until = monoNow() + 12_000;",
				"while (!stop && monoNow() < until) {",
				// Once the send stamp is known, a refusal already seen whose attempt started at or after it counts.
				"\tif (sentAt === 0 && (await Bun.file(sentMark).exists())) {",
				"\t\tconst stamp = Number(await Bun.file(sentMark).text());",
				"\t\tif (stamp > 0) sentAt = stamp;",
				"\t\tconst counted = early.find(([began]) => sentAt > 0 && began >= sentAt);",
				"\t\tif (counted) {",
				"\t\t\t[attempted, refused] = counted;",
				"\t\t\tbreak;",
				"\t\t}",
				"\t}",
				"\treads++;",
				// The ready mark is looked for before the attempt starts, so a read let through after it was seen
				// started after the transaction's last statement returned.
				"\tconst marked = free === 0 && (await Bun.file(ready).exists());",
				"\tconst at = monoNow();",
				"\tif (free > 0) gap = Math.max(gap, at - previous);",
				"\tprevious = at;",
				"\ttry {",
				"\t\tawait client.unsafe(read);",
				"\t\tif (marked) {",
				"\t\t\tfree = at;",
				"\t\t\tawait Bun.write(freeMark, String(at));",
				"\t\t}",
				"\t} catch (error) {",
				'\t\tif (!String(error).includes("database is locked")) throw error;',
				"\t\tconst arrived = monoNow();",
				"\t\tif (free > 0 && afterFree === 0) afterFree = arrived;",
				"\t\tif (sentAt > 0 && at >= sentAt) {",
				"\t\t\tattempted = at;",
				"\t\t\trefused = arrived;",
				"\t\t\tbreak;",
				"\t\t}",
				"\t\tif (sentAt === 0) early.push([at, arrived]);",
				"\t}",
				"\tawait Bun.sleep(1);",
				"}",
				"const clockTo = clockPair();",
				"await client.end();",
				'await Bun.write(Bun.stdout, "refused " + refused + " attempted " + attempted + " free " + free + " afterFree " + afterFree + " of " + reads + " reads\\ngap " + gap + "\\nclock " + clockFrom + " " + clockTo + "\\n");',
				"process.exit(0);",
			].join("\n"),
		);
		const watch = Bun.spawn([process.execPath, watcher, url], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
		const watched = watch.stdout.getReader();
		expect(decoder.decode((await watched.read()).value)).toBe("watching\n");

		const sentFrom = statements.length;
		let error: unknown;
		try {
			const writer = storage.openWriter("/sessions/p/mine.jsonl");
			await writer.append("mine\n");
			await writer.close();
		} catch (err) {
			error = err;
		} finally {
			child.stdin.end();
			watch.stdin.end();
		}
		let rest = "";
		for (let chunk = await output.read(); !chunk.done; chunk = await output.read()) {
			rest += decoder.decode(chunk.value);
		}
		let seenByWitness = "";
		for (let chunk = await watched.read(); !chunk.done; chunk = await watched.read()) {
			seenByWitness += decoder.decode(chunk.value);
		}
		const clockTo = clockPair();
		const helpers = {
			reader: { exitCode: await child.exited, stderr: await new Response(child.stderr).text() },
			witness: { exitCode: await watch.exited, stderr: await new Response(watch.stderr).text() },
		};
		const released = /^released (\S+) after (\w+) held (\S+) unlocked (\S+)$/m.exec(rest);
		const releasing = Number(released?.[1]);
		const heldFrom = Number(released?.[3]);
		const unlocked = Number(released?.[4]);
		const refused = /^refused (\S+) attempted (\S+) free (\S+) afterFree (\S+) of (\d+) reads$/m.exec(seenByWitness);
		const refusedAt = Number(refused?.[1]);
		const attemptedAt = Number(refused?.[2]);
		const freeAt = Number(refused?.[3]);
		const refusedAfterFree = Number(refused?.[4]);
		const gap = Number(/^gap (\S+)$/m.exec(seenByWitness)?.[1]);
		const clockLine = /^clock (\S+ \S+) (\S+ \S+)$/m;
		const readerClock = clockLine.exec(rest);
		const witnessClock = clockLine.exec(seenByWitness);
		const append = statements.slice(sentFrom);
		const begin = append.find(statement => sqliteStatement(statement.query).tokens[0] === "BEGIN");
		const commit = append.find(statement => commits(statement.query));
		// Once the reader heard of the COMMIT, the row first checks that the witness saw a refusal. Then it checks that
		// the lock the witness met after the send was the COMMIT's. Whichever write holds SQLite's pending lock refuses a
		// read, and a refused read says only that some write held it between the attempt's start and the error's arrival.
		// The store's own transaction takes it before its COMMIT when its cache spills into the file, and keeps it until
		// the transaction ends. So the row requires a read that SQLite let through, attempted once the reader was told
		// and no later than the send: no write held the pending lock then. Between that read and the send the wrapper
		// only wakes from its wait, and the row requires that no statement of the store's but the COMMIT ran from that
		// read to the COMMIT's answer, in the test process's own order of events (above); while the store holds the write
		// lock no other connection can take the pending one. It requires that from that read on the witness never went
		// more than observeGapMs without starting a read, so that no lock was taken and met unseen; that no read was
		// refused after that read and before the send, for a refusal there is a pending lock taken before the COMMIT was
		// sent (one whose error arrived at the send's reading or later is no such lock: the COMMIT may have made it); and
		// that the refusal it counts was attempted at or after the send: one that started earlier may have met a lock
		// that was already held, whenever its error arrived, and dates nothing here. The witness skips such a refusal and
		// reads on, and the row re-checks the one it counted. Without each of these the row reports UNKNOWN.
		// How much of the hold the COMMIT met at SQLite is then known between two bounds, and the row requires both
		// inside the band: at least from when the witness heard its read refused, which the COMMIT was already waiting at
		// SQLite for, until the reader's own read before its COMMIT; at most from when the store sent the COMMIT, which
		// it cannot have reached SQLite before, until the reader's read after its COMMIT answered, by when its lock was
		// gone. The lower bound is taken from the error's arrival, the later of the witness's two readings, which cannot
		// be before the COMMIT reached SQLite. All four readings are of the one monotonic clock, and the refusal counted
		// was attempted no sooner than the send, so the two bounds cannot cross; the row still reports UNKNOWN on a least
		// above a most, which no fixture reaches.
		// Neither bound moves in a store's favour: a store whose COMMIT reaches SQLite late only lowers the first, and a
		// reader that starts its hold or lets go late only raises the second. Outside the band the fixture did not make
		// the wait the row proves — a short wait could outlast what the COMMIT met, or the store's own 5 s could not — so
		// the row reports UNKNOWN, never a pass, and blames no store; a short hold is reported with how long each step
		// from telling the reader to the refusal took, which names what made the trial late, and with how far the wall
		// clock moved in each process, which no bound reads.
		const leftAtLeast = releasing - refusedAt;
		const leftAtMost = unlocked - Number(commit?.sent);
		const clocksMoved = {
			test: clockMoved(clockFrom, clockTo),
			reader: clockMoved(readerClock?.[1], readerClock?.[2]),
			witness: clockMoved(witnessClock?.[1], witnessClock?.[2]),
		};
		// A statement of the store's other than the COMMIT that may have run between the free read and the COMMIT's
		// answer, in the test process's own order of events: answered after the wrapper was about to leave the ready
		// mark, which the free read follows, or never answered, and taken before the COMMIT was answered.
		const between = append.find(
			statement =>
				statement !== commit &&
				(statement.answeredEvent ?? Number.POSITIVE_INFINITY) > readyEvent &&
				Number(statement.takenEvent) < Number(commit?.answeredEvent),
		);
		const ms = (value: number): string => value.toFixed(1);
		// How far the wall clock moved against the monotonic clock in each process: a report, which no bound reads.
		const wallMoved = `the wall clock moved ${ms(clocksMoved.test)}, ${ms(clocksMoved.reader)} and
			${ms(clocksMoved.witness)} ms against the monotonic clock in the test's, the reader's and the witness's
			processes, which no bound reads`;
		const fixtureUnknown = (): string | undefined => {
			if (released?.[2] !== "commit") return undefined;
			if (!(refusedAt > 0 && attemptedAt > 0)) {
				return `UNKNOWN: no read of the file was refused while the reader held it (${refused?.[5]} reads), so
					nothing saw the COMMIT reach SQLite`.replace(/\s+/g, " ");
			}
			if (!(freeAt > 0 && freeAt <= Number(commit?.sent))) {
				return `UNKNOWN: no read of the file got through between the wrapper's ready mark, left once the reader
					was told, and the send (${ms(Number(commit?.sent))}); the witness's free read started at
					${ms(freeAt)}, so the pending lock it met may have been taken before the COMMIT`.replace(/\s+/g, " ");
			}
			if (between) {
				return `UNKNOWN: the store's statement ${between.query} ran from ${ms(Number(between.sent))} to
					${ms(Number(between.answered))}: in the test's process it was answered after the wrapper was about to
					leave the ready mark for the witness's free read (event ${between.answeredEvent} after event
					${readyEvent}) and taken before the COMMIT was answered (event ${between.takenEvent} before event
					${commit?.answeredEvent}), so the pending lock the witness met may have been its`.replace(/\s+/g, " ");
			}
			if (!(gap <= observeGapMs)) {
				return `UNKNOWN: the witness started no read for ${ms(gap)} ms between its free read and the refusal it
					counted, more than ${observeGapMs} ms, so a pending lock taken in that time went unseen until it
					was met`.replace(/\s+/g, " ");
			}
			if (refusedAfterFree > 0 && refusedAfterFree < Number(commit?.sent)) {
				return `UNKNOWN: the file refused a read after the free read and before the send (the error arrived
					${ms(Number(commit?.sent) - refusedAfterFree)} ms before it), so a write took the pending lock
					before the COMMIT was sent`.replace(/\s+/g, " ");
			}
			if (!(attemptedAt >= Number(commit?.sent))) {
				return `UNKNOWN: the refused read was attempted ${ms(Number(commit?.sent) - attemptedAt)} ms before the
					store sent its COMMIT, so the lock it met need not have been this COMMIT's`.replace(/\s+/g, " ");
			}
			if (!(leftAtLeast <= leftAtMost)) {
				return `UNKNOWN: the hold the COMMIT met reads as at least ${ms(leftAtLeast)} ms and at most
					${ms(leftAtMost)} ms, which is no range at all; ${wallMoved}`.replace(/\s+/g, " ");
			}
			if (!(leftAtLeast > provesWaitMs)) {
				return `UNKNOWN: ${ms(leftAtLeast)} ms of the reader's hold were left when the COMMIT reached SQLite, not
					more than ${provesWaitMs} ms: the reader held the file ${ms(releasing - heldFrom)} ms from when it
					was told, ${ms(Number(commit?.sent) - heldFrom)} ms before the send stamp; the store handed SQLite
					the COMMIT ${ms(Number(commit?.called) - Number(commit?.sent))} ms after the stamp; the witness
					started the read it counted ${ms(attemptedAt - Number(commit?.sent))} ms after the stamp, and its
					error arrived ${ms(refusedAt - attemptedAt)} ms later; the witness's longest pause between two reads
					was ${ms(gap)} ms, of ${refused?.[5]} reads; ${wallMoved}`.replace(/\s+/g, " ");
			}
			if (!(leftAtMost < storeBusyTimeoutMs - marginMs)) {
				return `UNKNOWN: the reader held the file for up to ${ms(leftAtMost)} ms after the store sent the
					COMMIT, not less than ${storeBusyTimeoutMs - marginMs} ms; ${wallMoved}`.replace(/\s+/g, " ");
			}
			return undefined;
		};
		// An append that failed, or a statement of it that SQLite answered with an error, comes first, whatever the
		// witness saw: a COMMIT that fails a deferred constraint fails at once, and the witness then saw no refusal. The
		// error is the store's or the database's, or, on a node so slow that the reader held the file past the store's
		// 5 s, the trial's; so the row fails with it by name before it reads the witness's checks, and reports what they
		// read beside it, which tells the last case from the others. A reader or a witness that failed is named after
		// it, so that neither hides an error the append already met. When the reader heard no COMMIT, the witness's
		// checks did not run, and the row says so.
		const failures = [
			...(error === undefined ? [] : [`the append failed: ${String(error)}`]),
			...append.flatMap(({ query, error: failed }) =>
				failed === undefined ? [] : [`SQLite failed the append's ${query}: ${failed}`],
			),
			...Object.entries(helpers).flatMap(([name, { exitCode, stderr }]) =>
				exitCode === 0 && stderr === "" ? [] : [`the ${name} exited ${exitCode}: ${stderr.trim() || "no stderr"}`],
			),
		];
		const besideThat =
			released?.[2] === "commit"
				? `the witness's checks read: ${fixtureUnknown() ?? "a pass"}`
				: `the witness's checks did not run, for the reader heard no COMMIT (${released ? `it heard ${released[2]}` : "it reported no release"})`;
		expect(failures.length === 0 ? "none" : `${failures.join("; ")}; beside that, ${besideThat}`).toBe("none");
		expect(fixtureUnknown()).toBeUndefined();
		// SQLite counts its busy wait as the sum of the sleeps it asks for, not as the time that passes
		// (sqliteDefaultBusyCallback), so a COMMIT whose process is stopped or descheduled during the wait outlasts a
		// hold longer than its busy timeout: with the test's process stopped from the witness's counted refusal until
		// the reader let go, a store with a 1500 ms busy timeout passed every check above (a reader's probe). So the row
		// also requires the busy timeout the store's connection held for its COMMIT to cover the most of the hold the
		// COMMIT may have met; one that covers only the least of it may or may not have, and reads UNKNOWN. The check
		// reads the two bounds, so it reads nothing when the witness's checks did not pass.
		const busyShort =
			fixtureUnknown() !== undefined || busyAtCommit >= leftAtMost
				? undefined
				: Number.isNaN(busyAtCommit)
					? `UNKNOWN: the busy timeout of the store's connection was not read (${busyUnread})`
					: busyAtCommit >= leftAtLeast
						? `UNKNOWN: the store's connection waits ${busyAtCommit} ms at COMMIT, between the ${ms(leftAtLeast)}
						and ${ms(leftAtMost)} ms of the reader's hold the COMMIT met`.replace(/\s+/g, " ")
						: `the store's connection waits ${busyAtCommit} ms at COMMIT (PRAGMA busy_timeout on its connection),
						less than the ${ms(leftAtLeast)} ms of the reader's hold the COMMIT met at least: SQLite counts the
						sleeps it asks for, not the time that passes, so the COMMIT outlasted the hold only by time SQLite
						did not count`.replace(/\s+/g, " ");
		expect(busyShort).toBeUndefined();
		// The append waited at its COMMIT, for the reader: its BEGIN IMMEDIATE answered while the reader still held the
		// file, the reader heard of the COMMIT, and the COMMIT answered only once the reader let go. Else the append met
		// no reader at COMMIT (it paused before COMMIT until the reader had gone, or the reader held nothing), and its
		// success proves nothing.
		expect({
			readerHeard: released?.[2],
			beginAnsweredBeforeRelease: Number(begin?.answered) < releasing,
			commitAnsweredAfterRelease: Number(commit?.answered) >= releasing,
		}).toEqual({
			readerHeard: "commit",
			beginAnsweredBeforeRelease: true,
			commitAnsweredAfterRelease: true,
		});
		await storage.refresh();
		expect(await storage.readText("/sessions/p/mine.jsonl")).toBe("mine\n");
		await client.end();
	});

	it("gives each write of a start-up on an older SQLite file the store's busy timeout", async () => {
		using dir = TempDir.createSync("@omp-sql-session-sqlite-older-");
		const client = new SQL(`sqlite:${dir.join("sessions.sqlite")}`);
		// The row reads settings, not what reaches the disk, so the client skips its syncs to disk: with them start-up
		// took up to 15.0 s beside processes that fsync in a loop. Neither store reads or sets PRAGMA synchronous.
		await client.unsafe("PRAGMA synchronous = OFF");
		// A session table as a build older than its title and byte_len columns made it, with a row.
		await client.unsafe(
			"CREATE TABLE omp_session_files (path TEXT PRIMARY KEY, content TEXT NOT NULL, mtime_ms INTEGER NOT NULL)",
		);
		await client.unsafe("INSERT INTO omp_session_files (path, content, mtime_ms) VALUES (?, ?, 1)", [
			"/sessions/p/older.jsonl",
			"older\n",
		]);
		const turns = journalTurns({ store: client });
		await createLoaded({ client: turns.clients.store });
		// Start-up makes the missing tables and indexes, adds the missing columns and measures the rows written before
		// byte_len, each statement on its own with no transaction open. Each takes the write lock, so each waits for
		// another process's write lock as long as the client's busy timeout: the 5 s the store gives a client with none.
		// A statement sent with no transaction open that journalTurns cannot classify may be a write it read nothing
		// before.
		const readsBefore = (statement: RegExp): unknown[] =>
			turns.busyTimeouts.filter(read => statement.test(read.before)).map(read => read.timeout);
		expect({
			create: [...new Set(readsBefore(/^CREATE /))],
			addColumn: readsBefore(/^ALTER TABLE omp_session_files ADD COLUMN /),
			backfill: readsBefore(/^UPDATE omp_session_files SET byte_len = /),
			every: [...new Set(readsBefore(/./))],
			unclassified: turns.unclassified,
		}).toEqual({
			create: [5000],
			addColumn: [5000, 5000, 5000, 5000],
			backfill: [5000],
			every: [5000],
			unclassified: [],
		});
		const byteLen = "SELECT byte_len FROM omp_session_files WHERE path = '/sessions/p/older.jsonl'";
		const [older] = (await client.unsafe(byteLen)) as Array<{ byte_len: number }>;
		expect(older?.byte_len).toBe(6);
		await client.end();
	});
});

// ---------------------------------------------------------------------------
// Dialect-specific statement coverage without a server: a stub client
// captures the rendered SQL, bound values and the transaction each statement
// ran in, catching dialect-specific regressions in the query builder on every
// run. (Live PostgreSQL/MySQL coverage is env-gated in
// sql-session-storage-dialects.test.ts.)
// ---------------------------------------------------------------------------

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

function capturingClient(
	adapter: "postgres" | "mysql",
	server: FakeServer = {},
): {
	client: SqlSessionStorageClient;
	queries: CapturedQuery[];
} {
	const queries: CapturedQuery[] = [];
	let transactions = 0;
	const handle = (transaction: number | null): SqlSessionStorageTransaction => {
		// Whether an error aborted this transaction: its COMMIT then answers ROLLBACK, as PostgreSQL's does.
		let aborted = false;
		return {
			async unsafe(sql, values) {
				queries.push({ sql, values, transaction });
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
				// A PostgreSQL title update answers the row it updated: the path it was bound.
				if (sql.startsWith('UPDATE "public".omp_session_files SET title = ') && sql.endsWith(" RETURNING path")) {
					return [{ path: values?.at(-1) }];
				}
				return [];
			},
		};
	};
	const bare = handle(null);
	const client: SqlSessionStorageClient = {
		options: { adapter },
		unsafe: (sql, values) => bare.unsafe(sql, values),
		async transaction(callback) {
			transactions += 1;
			return callback(handle(transactions));
		},
		// PostgreSQL: each connection the store reserves runs one of its transactions.
		async reserve() {
			transactions += 1;
			return { ...handle(transactions), release() {}, async close() {} };
		},
	};
	return { client, queries };
}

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

		// The stub has no tables, so start-up makes all five, with the reference and lease tables' indexes, in one statement batch.
		const [made, ...more] = queries.filter(q => q.sql.includes("CREATE TABLE"));
		expect(more).toHaveLength(0);
		const tables = (made?.sql ?? "").split("; ").filter(sql => sql.startsWith("CREATE TABLE"));
		expect(tables).toHaveLength(5);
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
		expect(tables[4]).toContain("omp_session_leases (session_id TEXT PRIMARY KEY, holder TEXT NOT NULL");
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
		expect(inOneTransaction(appended)).toEqual([
			APPEND_OPENING,
			expect.stringContaining('INSERT INTO "public".omp_session_files_parts'),
			"COMMIT",
		]);
		const append = appended[1];
		expect(append?.sql).not.toContain("||");
		expect(append?.values).toEqual(["/s/p.jsonl", null, expect.any(Number), 6, 0, "chunk\n", []]);

		// A title update is one statement, alone in a transaction behind the write opening.
		await storage.writeText("/s/titled.jsonl", "titled\n");
		const titleStart = queries.length;
		await storage.updateSessionTitle("/s/titled.jsonl", { title: "New", source: "user", updatedAt: "t2" });
		expect(inOneTransaction(queries.slice(titleStart))).toEqual([
			...WRITE_OPENING,
			expect.stringMatching(/^UPDATE "public"\.omp_session_files SET title = /),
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
		const { client, queries } = capturingClient("postgres", server);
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
		expect(inOneTransaction(queries.slice(appendStart))).toEqual([APPEND_OPENING, "COMMIT"]);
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
			const { client, queries } = capturingClient("postgres", server);
			const storage = await createLoaded({ client });

			const [made, ...more] = queries.filter(q => q.sql.includes("CREATE TABLE"));
			expect(more).toHaveLength(0);
			expect((made?.sql ?? "").split("; ").filter(sql => sql.startsWith("CREATE TABLE"))).toHaveLength(5);
			expect(inOneTransaction(queries.filter(query => query.transaction === made?.transaction))).toEqual([
				...START_UP_OPENING,
				expect.stringMatching(/^SELECT pg_catalog\.to_regclass\(\$1\) IS NOT NULL AS session, /),
				made?.sql,
				"COMMIT",
			]);

			const writeStart = queries.length;
			await storage.writeText("/s/written.jsonl", "body\n");
			expect(inOneTransaction(queries.slice(writeStart))).toEqual([
				...WRITE_OPENING,
				expect.stringMatching(/^INSERT INTO "public"\.omp_session_files /),
				expect.stringMatching(/^DELETE FROM "public"\.omp_session_files_parts /),
				expect.stringMatching(/^INSERT INTO "public"\.omp_session_files_parts /),
				// A full write replaces the session's references too: it reads them first, to lock their blobs'
				// rows before it deletes them; it names no blob and the stub has none, so it locks, deletes and adds none.
				expect.stringMatching(/^SELECT sha256, path FROM "public"\.omp_session_files_refs WHERE path IN /),
				"COMMIT",
			]);

			const appendStart = queries.length;
			const writer = storage.openWriter("/s/appended.jsonl");
			await writer.append("chunk\n");
			await writer.close();
			expect(inOneTransaction(queries.slice(appendStart))).toEqual([
				APPEND_OPENING,
				expect.stringContaining('INSERT INTO "public".omp_session_files_parts'),
				"COMMIT",
			]);
		});
	}

	it("MySQL binds one value per `?` and no `VALUES(col)` in upserts", async () => {
		const { client, queries } = capturingClient("mysql");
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
		expect(replace?.values).toEqual([
			"/s/replace.jsonl",
			expect.any(Number),
			null,
			null,
			null,
			5,
			expect.any(Number),
			null,
			null,
			null,
			5,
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

	it("rejects clients reporting an unknown adapter without an override", async () => {
		const client: SqlSessionStorageClient = {
			options: { adapter: "weirdb" },
			async unsafe() {
				return [];
			},
			async transaction(callback) {
				return callback(client);
			},
		};
		await expect(SqlSessionStorage.create({ client })).rejects.toThrow(/unable to infer adapter/);
	});

	it("explicit `adapter` option overrides the reported adapter", async () => {
		const client: SqlSessionStorageClient = {
			options: { adapter: "" }, // empty / missing
			async unsafe() {
				return [];
			},
			async transaction(callback) {
				return callback(client);
			},
			// The store runs every PostgreSQL statement on a reserved connection.
			async reserve() {
				return { unsafe: async () => [], release() {}, async close() {} };
			},
		};
		const storage = await createLoaded({ client, adapter: "postgres" });
		expect(storage.adapter).toBe("postgres");
	});
});
