import { constants, Database, type SQLQueryBindings, type Statement } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import {
	AsyncDrain,
	type BackgroundSqliteSteps,
	checkpointWal,
	createIndexesIfUnlocked,
	getHistoryDbPath,
	isSqliteCorruptionError,
	logger,
	openSqliteDatabaseSync,
	postmortem,
	readSalvageableRows,
	type SqliteFileIdentity,
	sqliteFileIdentity,
	startBackgroundSqliteSteps,
	writeIfUnlocked,
} from "@oh-my-pi/pi-utils";
import { matchingExcerpt, type WordQuery, wordQuery } from "./search-query";
import { closeSessionIndex, salvageSessionIndex } from "./session-index";
import { inWindow, type TimeWindow } from "./time-window";

/** A unique prompt with provenance from its most recent submission. */
export interface HistoryEntry {
	/** Stable row identifier used by the full-text index. */
	id: number;
	/** Trimmed prompt text, unique across the history database. */
	prompt: string;
	/** Unix timestamp of the most recent submission. */
	created_at: number;
	/** Project working directory of the most recent submission. */
	cwd?: string;
	/** Session ID of the most recent submission, if known. */
	sessionId?: string;
	/** Number of times this prompt has been submitted, including the first. */
	useCount: number;
}

/** Narrows history reads; omitted fields match every prompt. */
export interface HistoryFilter {
	/** Exact project working directory of the prompt's latest submission. */
	cwd?: string;
	/** Exact session id of the prompt's latest submission. */
	sessionId?: string;
	/** Window holding the prompt's latest submission. */
	window?: TimeWindow;
}

type HistoryRow = {
	id: number;
	prompt: string;
	created_at: number;
	cwd: string | null;
	session_id: string | null;
	use_count: number;
};

/** A submitted prompt awaiting the deferred write, with its provenance bound at submission. */
interface QueuedPrompt {
	prompt: string;
	cwd: string | undefined;
	sessionId: string | undefined;
	/** Unix seconds at submission, written as `created_at` so the row keeps its submission time. */
	createdAt: number;
}

/**
 * Delay before submitted prompts are written. The write is a disk-bound
 * transaction; deferring it past the submit keystroke lets the frame answering
 * Enter paint first and coalesces prompts submitted in quick succession.
 * {@link HistoryStorage.close} and the exit-only postmortem hook flush the
 * queue, so only a hard kill inside this window loses a prompt.
 */
const HISTORY_FLUSH_DELAY_MS = 100;

const SQLITE_NOW_EPOCH = "CAST(strftime('%s','now') AS INTEGER)";

/**
 * Rows a reader may hand to callers. A damaged page cross-linked into
 * `history` decodes foreign bytes as rows (BLOB prompts and counters), which
 * would reach the editor as `Uint8Array`s.
 */
function readableRowClause(table: string): string {
	return `typeof(${table}prompt) = 'text' AND typeof(${table}created_at) = 'integer' AND typeof(${table}use_count) = 'integer'`;
}

/**
 * Whether a queued `prompt` answers a query as {@link HistoryStorage.search}
 * matches stored rows: every term as an FTS phrase prefix (`words`), or every
 * term as a literal substring under LIKE's ASCII-only case folding.
 */
function promptMatchesTerms(prompt: string, terms: string[], words: WordQuery): boolean {
	const likeText = prompt.replace(/[A-Z]+/g, run => run.toLowerCase());
	return terms.every(term => likeText.includes(term)) || words.test(prompt);
}

// Escape LIKE wildcards so user input is treated as literal text.
// Matches the `ESCAPE '\\'` clause used by substring-search statements.
function escapeLikePattern(text: string): string {
	return text.replace(/[\\%_]/g, "\\$&");
}

/** An FTS5 phrase matching `token` literally. */
function ftsPhrase(token: string): string {
	return `"${token.replace(/"/g, '""')}"`;
}

/** The conditions `filter` puts on `history h`, and their parameters in order; an omitted field puts none. */
function filterConditions(filter: HistoryFilter): { where: string[]; params: SQLQueryBindings[] } {
	const where: string[] = [];
	const params: SQLQueryBindings[] = [];
	const add = (condition: string, value: SQLQueryBindings | undefined): void => {
		if (value === undefined) return;
		where.push(condition);
		params.push(value);
	};
	add("h.cwd = ?", filter.cwd);
	add("h.session_id = ?", filter.sessionId);
	// Window bounds are Unix milliseconds; `created_at` holds seconds.
	const { since, until } = filter.window ?? {};
	add("h.created_at >= ?", since === undefined ? undefined : since / 1000);
	add("h.created_at < ?", until === undefined ? undefined : until / 1000);
	return { where, params };
}

/** Whether an index of `filter`'s own gives its rows newest first ({@link HISTORY_FILTER_INDEXES}). */
function filterHasIndex(filter: HistoryFilter): boolean {
	return filter.cwd !== undefined || filter.sessionId !== undefined;
}

/** The FROM of a read that walks the rows of `filter` newest first, by an index. */
function orderedHistory(filter: HistoryFilter): string {
	return filterHasIndex(filter) ? "history h" : "history h INDEXED BY idx_history_created_at";
}

/** The order of history reads. Ids are 64-bit integers in decimal text, which a JS number rounds past 2^53. */
function newestFirst(a: ScanMatch, b: ScanMatch): number {
	if (a.created_at !== b.created_at) return b.created_at - a.created_at;
	const [first, second] = [BigInt(a.row_id), BigInt(b.row_id)];
	return first === second ? 0 : first < second ? 1 : -1;
}

/**
 * Canonical stored form of a prompt: CRLF/CR folded to LF, trailing whitespace
 * stripped from every line, outer whitespace trimmed. Terminal copies pad each
 * line with spaces to the screen width, so without this a resubmitted copy of
 * an existing prompt lands as a byte-distinct duplicate row.
 */
function normalizePrompt(prompt: string): string {
	return prompt
		.replace(/\r\n?/g, "\n")
		.replace(/[^\S\n]+\n/g, "\n")
		.trim();
}
/**
 * Bumped only when stored rows need the one-time dump-and-rebuild pass on open;
 * see `#rebuildHistory`. Purely additive columns go through `#ensureColumn`
 * instead so existing stores are never rewritten for them.
 */
const HISTORY_DATA_VERSION = 1;

/** Canonical `history` schema; `#rebuildHistory` recreates the table from this exact DDL. */
const HISTORY_TABLE_DDL = `
CREATE TABLE IF NOT EXISTS history (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	prompt TEXT NOT NULL UNIQUE,
	created_at INTEGER NOT NULL DEFAULT (${SQLITE_NOW_EPOCH}),
	cwd TEXT,
	session_id TEXT,
	use_count INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_history_created_at ON history(created_at DESC);
`;

/**
 * Indexes of the reads filtered by project or by session, walked newest first. Made after the rebuild pass, which
 * gives a store older than `session_id` that column, and without waiting for the write lock: while another process
 * holds it the open goes on without them, the filtered reads walk `idx_history_created_at` as they did before them,
 * and a later open makes them.
 */
const HISTORY_FILTER_INDEXES = [
	["idx_history_cwd_created_at", "CREATE INDEX IF NOT EXISTS idx_history_cwd_created_at ON history(cwd, created_at)"],
	[
		"idx_history_session_created_at",
		"CREATE INDEX IF NOT EXISTS idx_history_session_created_at ON history(session_id, created_at)",
	],
] as const;

/**
 * Removes a deleted prompt from the trigram index, only when the index holds it: FTS5 keeps one
 * `history_trigram_docsize` row per indexed row, and a row the background build has not reached yet has none. A
 * `delete` of a row the index does not hold would corrupt it. The trigger does not read the build's range, since
 * whichever process ends the build drops that table, and this trigger has to outlive it.
 */
const HISTORY_TRIGRAM_DELETE_DDL = `
CREATE TRIGGER history_trigram_ad AFTER DELETE ON history
WHEN EXISTS (SELECT 1 FROM history_trigram_docsize WHERE id = old.id)
BEGIN
	INSERT INTO history_trigram(history_trigram, rowid, prompt) VALUES ('delete', old.id, old.prompt);
END;
`;

/**
 * Trigram full-text index of `history`, which finds the prompts that contain a substring search token. A store made
 * before it gets it empty, with `history_trigram_build` holding the id range a background build still has to index,
 * `(next_id, end_id]`; the insert trigger indexes every other new row, so each row is indexed exactly once. The build
 * fills the range in short write transactions, from whatever process holds the store, and resumes on a later open.
 * Positions are left out (`detail=none`): a token is searched as its trigrams, and `LIKE` re-checks each row found.
 */
const HISTORY_TRIGRAM_BUILD_DDL = `
CREATE VIRTUAL TABLE history_trigram USING fts5(prompt, content='history', content_rowid='id', tokenize='trigram', detail='none');
CREATE TABLE history_trigram_build (id INTEGER PRIMARY KEY CHECK (id = 1), next_id INTEGER NOT NULL, end_id INTEGER NOT NULL);
INSERT INTO history_trigram_build (id, next_id, end_id) SELECT 1, coalesce(min(id), 1) - 1, coalesce(max(id), 0) FROM history;
CREATE TRIGGER history_trigram_ai AFTER INSERT ON history
WHEN new.id > (SELECT end_id FROM history_trigram_build) OR new.id <= (SELECT next_id FROM history_trigram_build)
BEGIN
	INSERT INTO history_trigram(rowid, prompt) VALUES (new.id, new.prompt);
END;
${HISTORY_TRIGRAM_DELETE_DDL}
`;

/** Run in the transaction that indexes the last row of the build's range. */
const HISTORY_TRIGRAM_BUILT_DDL = `
DROP TRIGGER history_trigram_ai;
CREATE TRIGGER history_trigram_ai AFTER INSERT ON history BEGIN
	INSERT INTO history_trigram(rowid, prompt) VALUES (new.id, new.prompt);
END;
DROP TABLE history_trigram_build;
`;

/**
 * Makes the trigram index, empty, with its build pending over every stored row, in place of whatever trigram objects
 * the store holds. An index without `history_trigram_ad` is replaced, not repaired: a delete fires only the triggers
 * the store has, so deletes made while it had no delete trigger left their prompts in it.
 */
const HISTORY_TRIGRAM_REMAKE_DDL = `
DROP TRIGGER IF EXISTS history_trigram_ai;
DROP TRIGGER IF EXISTS history_trigram_ad;
DROP TABLE IF EXISTS history_trigram_build;
DROP TABLE IF EXISTS history_trigram;
${HISTORY_TRIGRAM_BUILD_DDL}
`;

/**
 * Whether `db` holds a trigram index this store may read: one with `history_trigram_ad`, which every index this store
 * makes gets in the transaction that makes it. Another writer can make the index without that trigger, and deletes may
 * then have left prompts in it.
 */
function trigramIndexTrusted(db: Database): boolean {
	return (
		db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='history_trigram'").get() !== null &&
		db.query("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='history_trigram_ad'").get() !== null
	);
}

/** Bytes of prompt text one build step indexes at most (and at least one row), which keeps its write lock short. */
const TRIGRAM_BUILD_STEP_BYTES = 64 * 1024;

/** Rows one build step reads the sizes of. */
const TRIGRAM_BUILD_STEP_ROWS = 256;

/** Shortest token the trigram index can find: a shorter one holds no trigram. */
const TRIGRAM_MIN_TOKEN_CHARS = 3;

/** The distinct trigrams of `token`, as the `detail=none` index's MATCH query of single-trigram terms. */
function trigramQuery(token: string): string {
	const chars = [...token];
	const trigrams = new Set<string>();
	for (let i = 0; i + TRIGRAM_MIN_TOKEN_CHARS <= chars.length; i++) {
		trigrams.add(chars.slice(i, i + TRIGRAM_MIN_TOKEN_CHARS).join(""));
	}
	return [...trigrams].map(ftsPhrase).join(" ");
}

/** One read of `history`, newest first; see `HistoryStorage.#readRows`. */
interface HistoryRead {
	/** The words each returned prompt must hold, looked up in the full-text index. */
	words?: WordQuery;
	filter: HistoryFilter;
	limit: number;
}

/** One search scan of `history`, newest first; see `HistoryStorage.#scan`. */
interface HistoryScan {
	/** A full-text index and the query each match must match in it. */
	match?: { index: "history_fts" | "history_trigram"; query: string };
	/** `LIKE` patterns each match must match (ASCII case folded). */
	likePatterns?: string[];
	filter: HistoryFilter;
	/** Only rows whose `created_at` is at least this. */
	since?: number;
	limit: number;
}

/** A stored prompt a search scan found: its id as decimal text, and its time. */
type ScanMatch = { row_id: string; created_at: number };

/** Rows {@link HistoryStorage.getRecent} reads first; checked on open for decoded foreign rows. */
const RECENT_WINDOW = 100;

/**
 * Stored prompts a {@link HistoryStorage.searchSteps} scan reads between two
 * steps, give or take: every prompt whose id it divides comes back as a beat,
 * so a scan matching nothing still returns control while it reads.
 */
const SCAN_BEAT = 256;

/** A row of a {@link HistoryStorage.searchSteps} scan: a match (`hit` 1) or a beat. */
type ScanRow = ScanMatch & { hit: number };

let cancelExitCleanup: (() => void) | undefined;

/** An integrity-check failure as SQLITE_CORRUPT, which hands the store to quarantine and salvage. */
function corruptStoreError(detail: string): Error {
	return Object.assign(new Error(`database disk image is malformed (${detail})`), { code: "SQLITE_CORRUPT" });
}

/** Every prompt of the damaged store `db` that can still be read. */
function readablePrompts(db: Database): HistoryRow[] {
	return readSalvageableRows<Record<keyof HistoryRow, unknown>>(
		db,
		"history",
		"id, prompt, created_at, cwd, session_id, use_count",
	)
		.filter(
			(row): row is typeof row & Pick<HistoryRow, "id" | "prompt" | "created_at" | "use_count"> =>
				Number.isSafeInteger(row.id) &&
				typeof row.prompt === "string" &&
				row.prompt.trim() !== "" &&
				Number.isSafeInteger(row.created_at) &&
				Number.isSafeInteger(row.use_count),
		)
		.map(row => ({
			...row,
			cwd: typeof row.cwd === "string" ? row.cwd : null,
			session_id: typeof row.session_id === "string" ? row.session_id : null,
		}));
}

/** The prompts in the main file of a damaged store, without its write-ahead log; none when it cannot be read. */
function promptsWithoutLog(dbPath: string): HistoryRow[] {
	try {
		// Immutable: SQLite ignores the log.
		using db = new Database(
			`${pathToFileURL(dbPath).href}?immutable=1`,
			constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI,
		);
		return readablePrompts(db);
	} catch (error) {
		logger.warn("HistoryStorage could not read history.db without its log", { dbPath, error: String(error) });
		return [];
	}
}

/**
 * The rows of `saved` that the damaged store `db` lost with their table page: `readable` lacks them, but every
 * index that can be read still lists them. All change in the same transaction as the table, so a row missing
 * from one was deleted. The unique index must also hold the same text: after an unfinished checkpoint, a long
 * prompt in the main file can continue with the text of another. Without that index, none count as lost.
 * The row takes the newest time the chronological index lists, as an outdated page can still list an older one.
 * When that differs from the saved time, the log held a later submission, so the row drops its outdated project
 * and session.
 */
function lostPrompts(db: Database, readable: HistoryRow[], saved: HistoryRow[]): HistoryRow[] {
	const known = new Set(readable.map(row => row.id));
	const missing = saved.filter(row => !known.has(row.id));
	if (missing.length === 0) return [];
	const listings: Map<number, { prompt?: string; created_at?: number }[]>[] = [];
	for (const listing of [
		"id, prompt FROM history INDEXED BY sqlite_autoindex_history_1",
		"id, created_at FROM history INDEXED BY idx_history_created_at ORDER BY created_at DESC",
		"id FROM history_fts_docsize",
	]) {
		try {
			const rows = db.query<{ id: number; prompt?: string; created_at?: number }, []>(`SELECT ${listing}`).all();
			listings.push(Map.groupBy(rows, row => row.id));
		} catch {}
	}
	const recovered: HistoryRow[] = [];
	for (const row of missing) {
		let promptMatches = false;
		let time = -Infinity;
		let inAll = true;
		for (const ids of listings) {
			const entries = ids.get(row.id);
			if (!entries) {
				inAll = false;
				break;
			}
			for (const entry of entries) {
				if (entry.prompt === row.prompt) promptMatches = true;
				if (typeof entry.created_at === "number" && entry.created_at > time) time = entry.created_at;
			}
		}
		if (!inAll || !promptMatches) continue;
		const resolvedTime = time === -Infinity ? row.created_at : time;
		// A row over about 4000 bytes continues on other pages, where its project and session can be mixed up too.
		const long =
			Buffer.byteLength(row.prompt) +
				(row.cwd ? Buffer.byteLength(row.cwd) : 0) +
				(row.session_id ? Buffer.byteLength(row.session_id) : 0) >
			4000;
		recovered.push(
			resolvedTime === row.created_at && !long
				? row
				: { ...row, created_at: resolvedTime, cwd: null, session_id: null },
		);
	}
	return recovered;
}

/**
 * Rebuilds `history`'s b-tree indexes: quick_check does not compare index entries with the table, so a
 * stale index passes it and fails the next write that updates its row. A stale unique index can also
 * have let a prompt in twice; rebuilding then fails, and the store goes to quarantine, whose salvage
 * merges the copies.
 */
function reindexHistory(db: Database): void {
	try {
		db.run("REINDEX main.history");
	} catch (error) {
		const constraint =
			error instanceof Error && "code" in error && String(error.code).startsWith("SQLITE_CONSTRAINT");
		if (!constraint) throw error;
		throw corruptStoreError(error.message);
	}
}

/** Statements prepared on one connection; replaced together when the store is repaired. */
interface HistoryStatements {
	upsertRow: Statement;
	sessionMatches: Statement<{ id: number; session_id: string; created_at: number }, [string]>;
	row: Statement<HistoryRow, [string]>;
}

/** Stores searchable prompts with only their latest project and session metadata. */
export class HistoryStorage {
	#db: Database;
	static #instance?: HistoryStorage;
	#sessionResolver?: () => string | undefined;
	#addListener?: () => void;
	#errorListener?: (error: unknown) => void;
	#writeFailureReported = false;
	/** Prompts accepted by {@link add} and not yet written, oldest first: always the drain's pending batch. */
	#queued: QueuedPrompt[] = [];
	/** Coalesces submitted prompts into one deferred transaction off the submit keystroke. */
	#drain = new AsyncDrain<QueuedPrompt>(HISTORY_FLUSH_DELAY_MS, { unref: true });
	/** Negative stand-in ids handed out for queued prompts without a stored row, keyed by prompt. */
	#provisionalIds = new Map<string, number>();

	readonly #dbPath: string;
	/** Whether `#db` and `#stmts` are open; false after a repair that could not reattach to any store. */
	#connected = false;
	/** The file `#db` was opened on; another process's quarantine replaces the file behind `#dbPath`. */
	#identity: SqliteFileIdentity = undefined;

	// Prepared statements, made by #attach for each connection
	#stmts: HistoryStatements;
	// Ordered reads and search scans, prepared on first use and keyed by their SQL; closed with the connection.
	#readStmts = new Map<string, Statement>();
	// Until a trigram index this store may read is built, every substring term is matched by LIKE alone, as before the
	// index; #attach sets it per connection.
	#hasTrigram = false;
	// The background build of the trigram index on the current connection; stopped with the connection.
	#trigramBuild?: BackgroundSqliteSteps;
	// Set while another process's write lock kept this connection from making or replacing the trigram index; each
	// write of this store tries again.
	#trigramRetry = false;

	private constructor(db: Database, dbPath: string) {
		this.#dbPath = dbPath;
		this.#db = db;
		this.#stmts = this.#attach();
		this.#connected = true;
	}

	/** Initializes the schema on the current connection and prepares this store's statements on it. */
	#attach(): HistoryStatements {
		this.#identity = sqliteFileIdentity(this.#dbPath);
		// One-shot statements go through the query cache, which close() finalizes; a
		// stray prepare() would turn close() into a zombie that keeps the files open.
		const hadFts = this.#hasTable("history_fts");
		this.#db.run(`
PRAGMA journal_mode=WAL;
PRAGMA synchronous=NORMAL;
${HISTORY_TABLE_DDL}
		`);

		// Additive column on stores created before the counter existed; runs before
		// the rebuild so the dump below always sees it.
		this.#ensureColumn("use_count", "INTEGER NOT NULL DEFAULT 1");
		const rebuilt = this.#rebuildHistory();
		createIndexesIfUnlocked(this.#db, HISTORY_FILTER_INDEXES);

		this.#db.run(`
CREATE VIRTUAL TABLE IF NOT EXISTS history_fts USING fts5(prompt, content='history', content_rowid='id');

CREATE TRIGGER IF NOT EXISTS history_ai AFTER INSERT ON history BEGIN
	INSERT INTO history_fts(rowid, prompt) VALUES (new.id, new.prompt);
END;
CREATE TRIGGER IF NOT EXISTS history_ad AFTER DELETE ON history BEGIN
	INSERT INTO history_fts(history_fts, rowid, prompt) VALUES ('delete', old.id, old.prompt);
END;
		`);

		if (rebuilt || !hadFts) {
			try {
				this.#db.run("INSERT INTO history_fts(history_fts) VALUES('rebuild')");
			} catch (error) {
				logger.warn("HistoryStorage FTS rebuild failed", { error: String(error) });
			}
		}
		this.#assertRecentWindowReadable();
		const sessionMatches = this.#db.prepare<{ id: number; session_id: string; created_at: number }, [string]>(`
			SELECT h.id, h.session_id, h.created_at
			FROM history_fts JOIN history h ON h.id = history_fts.rowid
			WHERE history_fts MATCH ?1 AND ${readableRowClause("h.")}
				AND typeof(h.session_id) = 'text' AND h.session_id != ''
			ORDER BY h.created_at DESC, h.id DESC
		`);
		const upsertRow = this.#db.prepare(`
INSERT INTO history (prompt, created_at, cwd, session_id)
VALUES (?, ?, ?, ?)
ON CONFLICT(prompt) DO UPDATE SET
	created_at = excluded.created_at,
	cwd = excluded.cwd,
	session_id = excluded.session_id,
	use_count = history.use_count + 1
		`);
		const row = this.#db.prepare<HistoryRow, [string]>(
			`SELECT id, prompt, created_at, cwd, session_id, use_count FROM history WHERE id = CAST(?1 AS INTEGER) AND ${readableRowClause("")}`,
		);
		// Last, so an open that throws on a corrupt store leaves no build timer behind on its handle.
		this.#startTrigramIndex();
		return { upsertRow, sessionMatches, row };
	}

	/**
	 * Opens the process-wide prompt history database. A corrupt store is
	 * quarantined once and the rows it can still decode are copied into the
	 * replacement.
	 */
	static open(dbPath: string = getHistoryDbPath()): HistoryStorage {
		const existing = HistoryStorage.#instance;
		if (existing) return existing;

		fs.mkdirSync(path.dirname(dbPath), { recursive: true });
		// Windows cannot move history.db aside while the session index holds it open.
		closeSessionIndex();
		const { result: instance, backupPath } = HistoryStorage.#openRecovering(dbPath, db => {
			const instance = new HistoryStorage(db, dbPath);
			// Exit-only: a keep-alive cleanup leaves the handle valid so the editor can
			// keep submitting prompts; the real exit closes. Register before publishing
			// so a real-exit-in-progress late registration cannot close this instance.
			cancelExitCleanup = postmortem.register("history-storage", () => HistoryStorage.close(), {
				exitOnly: true,
			});
			HistoryStorage.#instance = instance;
			return instance;
		});
		if (backupPath) instance.#salvage(backupPath);
		return instance;
	}

	/**
	 * Opens `dbPath` through the open-time recovery: a damaged store is quarantined and `init` runs
	 * on its replacement. Returns what `init` returned and the quarantined copy, if one was made.
	 */
	static #openRecovering<T>(dbPath: string, init: (db: Database) => T): { result: T; backupPath?: string } {
		let backupPath: string | undefined;
		const result = openSqliteDatabaseSync(dbPath, init, {
			recoverCorruption: true,
			onCorruptionPreserved: preserved => {
				backupPath = preserved;
			},
		});
		return { result, backupPath };
	}

	/** Writes queued prompts, checkpoints and closes the process-wide database, and permits reopening it. */
	static close(): void {
		const instance = HistoryStorage.#instance;
		HistoryStorage.#instance = undefined;
		cancelExitCleanup?.();
		cancelExitCleanup = undefined;
		if (instance) instance.#close();
	}

	#close(): void {
		// The drain handler runs synchronously, so queued prompts are committed
		// before the checkpoint and before their statement is finalized, including
		// in process.on("exit").
		void this.#drain.flush();
		if (!this.#connected) return;
		checkpointWal(this.#db);
		this.#closeConnection();
	}

	/** Finalizes the prepared statements and closes the connection, if one is open. */
	#closeConnection(): void {
		if (!this.#connected) return;
		this.#connected = false;
		this.#trigramBuild?.stop();
		this.#trigramBuild = undefined;
		for (const stmt of this.#readStmts.values()) stmt.finalize();
		this.#readStmts.clear();
		this.#stmts.upsertRow.finalize();
		this.#stmts.sessionMatches.finalize();
		this.#stmts.row.finalize();
		this.#db.close();
	}

	#insertBatch(rows: QueuedPrompt[]): void {
		this.#db.transaction((rows: QueuedPrompt[]) => {
			for (const row of rows) {
				this.#stmts.upsertRow.run(row.prompt, row.createdAt, row.cwd ?? null, row.sessionId ?? null);
			}
		})(rows);
	}

	/** Writes one drained batch in a single transaction; failures are logged and reported once per outage. */
	#write(rows: QueuedPrompt[]): void {
		this.#queued = [];
		// Another process quarantined the store and recreated it at the same path (POSIX keeps this
		// handle on the moved-aside file): writing there would lose the batch.
		if (this.#connected) {
			const identity = sqliteFileIdentity(this.#dbPath);
			if (identity !== undefined && this.#identity !== undefined && identity !== this.#identity) {
				this.#closeConnection();
				this.#reopenUnrepaired();
			}
		}
		// A store left without a connection by a failed repair is repaired again, like a damaged one.
		let error = this.#connected ? this.#tryInsertBatch(rows) : undefined;
		if (!this.#connected || isSqliteCorruptionError(error))
			error = this.#reopenRepaired() ?? this.#tryInsertBatch(rows);
		if (error !== undefined) {
			logger.error("HistoryStorage add failed", { error: String(error) });
			if (!this.#writeFailureReported) {
				this.#writeFailureReported = true;
				this.#errorListener?.(error);
			}
			return;
		}
		this.#writeFailureReported = false;
		if (this.#trigramRetry) this.#startTrigramIndex();
		this.#addListener?.();
	}

	/** The error writing `rows` failed with, or undefined once they are stored. */
	#tryInsertBatch(rows: QueuedPrompt[]): unknown {
		try {
			this.#insertBatch(rows);
			return undefined;
		} catch (error) {
			return error;
		}
	}

	/**
	 * A write found the store damaged where opening it does not look, such as the
	 * full-text index. Reopens it through the open-time recovery, made to run an
	 * integrity check first: a damaged store is quarantined and its readable rows
	 * are copied into the replacement. Returns the error when the store could not be
	 * repaired; the instance then reopens the store as it is, so recall keeps working.
	 */
	#reopenRepaired(): unknown {
		// Read first: closing the last connection writes damaged pages of the log over good ones in history.db.
		const saved = promptsWithoutLog(this.#dbPath);
		// Closed first: Windows cannot move history.db aside while this handle holds it.
		this.#closeConnection();
		// Windows cannot move history.db aside while the session index holds it open.
		closeSessionIndex();
		let backupPath: string | undefined;
		try {
			({ backupPath } = HistoryStorage.#openRecovering(this.#dbPath, db => {
				const check = db.query("PRAGMA quick_check(1)").get() as { quick_check: string };
				if (check.quick_check !== "ok") throw corruptStoreError(check.quick_check);
				if (db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='history'").get()) reindexHistory(db);
				// quick_check passes some full-text index damage (a lost averages record) that fails every
				// insert; the indexes are derived from `history`, so rebuild them. The rebuilt trigram index
				// holds every row, so a background build still pending on it is over. One this store may not
				// read is replaced instead, as an open replaces it.
				db.transaction(() => {
					if (db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='history_fts'").get())
						db.run("INSERT INTO history_fts(history_fts) VALUES('rebuild')");
					if (trigramIndexTrusted(db)) {
						db.run("INSERT INTO history_trigram(history_trigram) VALUES('rebuild')");
						if (db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='history_trigram_build'").get())
							db.run(HISTORY_TRIGRAM_BUILT_DDL);
					} else if (db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='history_trigram'").get()) {
						db.run(HISTORY_TRIGRAM_REMAKE_DDL);
					}
				}).immediate();
				this.#db = db;
				this.#stmts = this.#attach();
				this.#connected = true;
			}));
		} catch (error) {
			logger.error("HistoryStorage could not reopen the damaged store", { error: String(error) });
			this.#reopenUnrepaired();
			return error;
		}
		if (backupPath) this.#salvage(backupPath, saved);
		return undefined;
	}

	/** Reattaches to the store left in place by a failed repair, as {@link open} would. */
	#reopenUnrepaired(): void {
		try {
			openSqliteDatabaseSync(this.#dbPath, db => {
				this.#db = db;
				this.#stmts = this.#attach();
				this.#connected = true;
			});
		} catch (error) {
			logger.error("HistoryStorage could not reopen the store", { error: String(error) });
		}
	}

	/**
	 * Register a resolver that supplies the current session ID for prompts added
	 * without an explicit `sessionId`. Evaluated synchronously at `add()` time so
	 * each write captures the session active when the prompt was submitted.
	 */
	setSessionResolver(resolver: () => string | undefined): void {
		this.#sessionResolver = resolver;
	}

	/** Register a callback run after each successful write of queued prompts, once their rows are durable. */
	setAddListener(listener: () => void): void {
		this.#addListener = listener;
	}

	/** Register a callback for the first failed write in each outage, reset by a successful write. */
	setErrorListener(listener: (error: unknown) => void): void {
		this.#errorListener = listener;
	}

	/**
	 * Stores a prompt, replaces its provenance with the latest submission, and
	 * bumps its use count on resubmission.
	 * Recall and search see the prompt as soon as `add()` returns, but the write
	 * is queued so the submit keystroke never waits on disk: queued prompts are
	 * written in one transaction {@link HISTORY_FLUSH_DELAY_MS} later, or at once
	 * by {@link flush}, {@link delete}, {@link HistoryStorage.close}, and the
	 * exit-only postmortem hook. Resolves once the write is done. Failures are
	 * logged, not thrown; the error listener is notified once per outage until a
	 * write succeeds.
	 */
	add(prompt: string, cwd?: string, sessionId?: string): Promise<void> {
		const trimmed = normalizePrompt(prompt);
		if (!trimmed) return Promise.resolve();
		const session = sessionId ?? this.#sessionResolver?.();
		const row: QueuedPrompt = {
			prompt: trimmed,
			cwd,
			sessionId: session || undefined,
			createdAt: Math.floor(Date.now() / 1000),
		};
		this.#queued.push(row);
		return this.#drain.push(row, rows => this.#write(rows));
	}

	/** Writes every queued prompt now; resolves once they are persisted or their failure is reported. */
	flush(): Promise<void> {
		return this.#drain.flush();
	}

	/**
	 * Deletes a stored prompt and its search index entry. Queued prompts are
	 * written first, so a queued resubmission cannot re-insert the prompt, and a
	 * provisional id from {@link getRecent} or {@link search} deletes the row its
	 * queued write created.
	 */
	delete(id: number): void {
		void this.#drain.flush();
		// A failed repair leaves no store to delete from; the next write repairs it again.
		if (!this.#connected) {
			logger.warn("HistoryStorage delete skipped: the store is not open", { id });
			return;
		}
		if (id >= 0) {
			this.#db.query("DELETE FROM history WHERE id = ?").run(id);
		} else {
			for (const [prompt, provisional] of this.#provisionalIds) {
				if (provisional !== id) continue;
				this.#db.query("DELETE FROM history WHERE prompt = ?").run(prompt);
				break;
			}
		}
		if (this.#trigramRetry) this.#startTrigramIndex();
	}

	/** Returns unique prompts ordered by their most recent submission. */
	getRecent(limit: number, filter: HistoryFilter = {}): HistoryEntry[] {
		const safeLimit = this.#normalizeLimit(limit);
		if (safeLimit === 0) return [];

		try {
			const queued = this.#queuedEntries();
			// Each queued prompt can displace its own stored row, so read that many more.
			const rows = this.#readRows({ filter, limit: safeLimit + queued.length });
			return this.#withQueued(queued, rows, filter, safeLimit);
		} catch (error) {
			logger.error("HistoryStorage getRecent failed", { error: String(error) });
			return [];
		}
	}

	/**
	 * Finds unique prompts matching every whitespace-delimited query term, newest
	 * first: each term as a literal substring (so "mit" finds "commit"), or every
	 * term as a word prefix in the full-text index (which folds case and accents).
	 */
	search(query: string, limit: number, filter: HistoryFilter = {}): HistoryEntry[] {
		const steps = this.searchSteps(query, limit, filter);
		for (;;) {
			const step = steps.next();
			if (step.done) return step.value;
		}
	}

	/**
	 * {@link search} in steps, for a caller that keeps its event loop responsive
	 * while a scan reads a large history: each `next()` reads about
	 * {@link SCAN_BEAT} stored prompts or fetches one matching row, and the last
	 * returns the result. `return()` abandons the scan; so does starting another,
	 * whose statement it shares.
	 */
	*searchSteps(query: string, limit: number, filter: HistoryFilter = {}): Generator<void, HistoryEntry[], void> {
		const safeLimit = this.#normalizeLimit(limit);
		if (safeLimit === 0) return [];

		const terms = this.#terms(query);
		// Both drop the terms without a letter or digit.
		const words = wordQuery(query);
		if (terms.length === 0 || !words) return [];
		const queued = this.#queuedEntries().filter(entry => promptMatchesTerms(entry.prompt, terms, words));
		// Each matching queued prompt can displace its own stored row, so read that many more.
		const read = { filter, limit: safeLimit + queued.length };

		// 1. FTS5 prefix match (term AND); a malformed expression leaves only the substring path.
		const wordMatches = yield* this.#wordMatches(words, read);

		// 2. Substring match (term-AND, each term literal, ASCII case-insensitive).
		//    Catches infix matches FTS5's prefix-only wildcard cannot reach (e.g.
		//    "mit" -> "commit"). When step 1 filled the limit, a match older than
		//    its oldest row cannot reach the result, so only rows at least as new
		//    are read; the merge below orders the ties.
		const since = wordMatches.length === read.limit ? wordMatches[read.limit - 1].created_at : undefined;
		const substringMatches = yield* this.#substringMatches(terms, { ...read, since });

		const matches = new Map([...wordMatches, ...substringMatches].map(match => [match.row_id, match]));
		const newest = [...matches.values()].sort(newestFirst).slice(0, read.limit);
		// The scans read only ids: whole prompts (some megabytes) are fetched for the winners alone.
		const rows: HistoryRow[] = [];
		try {
			for (const match of newest) {
				yield;
				const row = this.#stmts.row.get(match.row_id);
				if (row) rows.push(row);
			}
		} catch (error) {
			logger.error("HistoryStorage search row fetch failed", { error: String(error) });
		}
		return this.#withQueued(queued, rows, filter, safeLimit);
	}

	/** Stored prompts matching `words` in the full-text index; a failed query (a damaged index) finds none. */
	*#wordMatches(words: WordQuery, read: HistoryRead): Generator<void, ScanMatch[], void> {
		try {
			return yield* this.#scan({ match: { index: "history_fts", query: words.match }, ...read });
		} catch (error) {
			logger.debug("HistoryStorage full-text scan failed", { error: String(error) });
			return [];
		}
	}

	/**
	 * Stored prompts holding every term as a substring, ASCII case folded as
	 * `LIKE` folds. Once the trigram index is built, it finds the rows holding
	 * every trigram of each term of 3 or more characters; it folds case by
	 * Unicode rules and keeps no positions, so `LIKE` still tests every term on
	 * the rows it finds. With no such term, or while the index is being built,
	 * `LIKE` alone decides. Another process may have finished the build, or
	 * replaced an index this store may not read, since this one looked, so an
	 * index not in use is looked at again.
	 */
	*#substringMatches(
		terms: string[],
		read: Pick<HistoryScan, "filter" | "since" | "limit">,
	): Generator<void, ScanMatch[], void> {
		try {
			if (!this.#hasTrigram) this.#hasTrigram = this.#trigramBuilt();
			const indexed = this.#hasTrigram ? terms.filter(term => [...term].length >= TRIGRAM_MIN_TOKEN_CHARS) : [];
			return yield* this.#scan({
				match:
					indexed.length > 0
						? { index: "history_trigram", query: indexed.map(trigramQuery).join(" ") }
						: undefined,
				likePatterns: terms.map(term => `%${escapeLikePattern(term)}%`),
				...read,
			});
		} catch (error) {
			logger.error("HistoryStorage substring scan failed", { error: String(error) });
			return [];
		}
	}

	/**
	 * The newest `limit` stored prompts that match, newest first, yielding at
	 * every {@link SCAN_BEAT} beat. The scan walks the rows in that order by an
	 * index and looks each id up in the full-text matches, read once at the first
	 * row, so `LIKE` reads only the prompts among them. Stopping early, by
	 * `limit` or by the caller's `return()`, resets the statement, which releases
	 * its read snapshot.
	 */
	*#scan({ match, likePatterns = [], filter, since, limit }: HistoryScan): Generator<void, ScanMatch[], void> {
		const hit = [
			...(match ? ["h.id IN found"] : []),
			...likePatterns.map(() => "h.prompt LIKE ? ESCAPE '\\' COLLATE NOCASE"),
		].join(" AND ");
		const conditions = filterConditions(filter);
		const where = [`(hit OR h.id % ? = 0)`, readableRowClause("h."), ...conditions.where];
		const params = [...(match ? [match.query] : []), ...likePatterns, SCAN_BEAT, ...conditions.params];
		if (since !== undefined) {
			where.push("h.created_at >= ?");
			params.push(since);
		}
		const found = match
			? `WITH found(id) AS MATERIALIZED (SELECT rowid FROM ${match.index} WHERE ${match.index} MATCH ?) `
			: "";
		const stmt = this.#readStmt(
			`${found}SELECT CAST(h.id AS TEXT) AS row_id, h.created_at, (${hit}) AS hit FROM ${orderedHistory(filter)} WHERE ${where.join(" AND ")} ORDER BY h.created_at DESC, h.id DESC`,
		);
		const matches: ScanMatch[] = [];
		for (const row of stmt.iterate(...params) as IterableIterator<ScanRow>) {
			if (!row.hit) {
				yield;
				continue;
			}
			matches.push(row);
			if (matches.length === limit) break;
		}
		return matches;
	}

	/**
	 * Finds unique prompts holding every query term as words ({@link WordQuery}),
	 * newest first. Unlike {@link search} it never matches inside a word ("mit"
	 * misses "commit"), so the full-text index answers it alone instead of a
	 * scan over every stored prompt.
	 */
	searchWords(words: WordQuery, limit: number, filter: HistoryFilter = {}): HistoryEntry[] {
		const safeLimit = this.#normalizeLimit(limit);
		if (safeLimit === 0) return [];
		const queued = this.#queuedEntries().filter(entry => words.test(entry.prompt));
		// Each matching queued prompt can displace its own stored row, so read that many more.
		const rows = this.#ftsRows(words, safeLimit + queued.length, filter);
		return this.#withQueued(queued, rows, filter, safeLimit);
	}

	/** Stored rows matching `words` in the full-text index, newest first; a failed query yields none. */
	#ftsRows(words: WordQuery, limit: number, filter: HistoryFilter): HistoryRow[] {
		try {
			return this.#readRows({ words, filter, limit });
		} catch (error) {
			logger.debug("HistoryStorage FTS query failed", { error: String(error) });
			return [];
		}
	}

	/**
	 * Queued prompts as recall lists them once written: one entry per prompt,
	 * newest submission first, with its latest provenance and its stored use
	 * count plus the queued submissions. A prompt without a stored row gets a
	 * negative provisional id that {@link delete} accepts.
	 */
	#queuedEntries(): HistoryEntry[] {
		const entries = new Map<string, HistoryEntry>();
		for (let index = this.#queued.length - 1; index >= 0; index--) {
			const row = this.#queued[index];
			const entry = entries.get(row.prompt);
			if (entry) {
				entry.useCount++;
				continue;
			}
			const stored = this.#storedRow(row.prompt);
			entries.set(row.prompt, {
				id: stored?.id ?? this.#provisionalId(row.prompt),
				prompt: row.prompt,
				created_at: row.createdAt,
				cwd: row.cwd,
				sessionId: row.sessionId,
				useCount: (stored?.use_count ?? 0) + 1,
			});
		}
		return [...entries.values()];
	}

	/** Id and use count of the readable stored row for `prompt`, which the queued upsert will update in place. */
	#storedRow(prompt: string): { id: number; use_count: number } | null {
		try {
			return this.#db
				.query<{ id: number; use_count: number }, [string]>(
					"SELECT id, use_count FROM history WHERE prompt = ?1 AND typeof(use_count) = 'integer'",
				)
				.get(prompt);
		} catch (error) {
			logger.debug("HistoryStorage stored-row lookup failed", { error: String(error) });
			return null;
		}
	}

	#provisionalId(prompt: string): number {
		let id = this.#provisionalIds.get(prompt);
		if (id === undefined) {
			id = -(this.#provisionalIds.size + 1);
			this.#provisionalIds.set(prompt, id);
		}
		return id;
	}

	/**
	 * Stored `rows` (newest first) with the `queued` entries merged in as their
	 * write will leave them: a queued prompt replaces its stored row, which drops
	 * out even when the queued provenance no longer matches `filter`.
	 */
	#withQueued(queued: HistoryEntry[], rows: HistoryRow[], filter: HistoryFilter, limit: number): HistoryEntry[] {
		if (queued.length === 0) return rows.slice(0, limit).map(row => this.#toEntry(row));
		const queuedPrompts = new Set<string>();
		const entries: HistoryEntry[] = [];
		for (const entry of queued) {
			queuedPrompts.add(entry.prompt);
			// The JS form of the #readRows filter: an omitted field matches every prompt.
			if (
				(filter.cwd === undefined || entry.cwd === filter.cwd) &&
				(filter.sessionId === undefined || entry.sessionId === filter.sessionId) &&
				inWindow(entry.created_at * 1000, filter.window)
			) {
				entries.push(entry);
			}
		}
		for (const row of rows) {
			if (!queuedPrompts.has(row.prompt)) entries.push(this.#toEntry(row));
		}
		// Stable sort: within one second, queued submissions stay ahead of stored rows.
		return entries.sort((a, b) => b.created_at - a.created_at).slice(0, limit);
	}

	/**
	 * The newest distinct sessions with a prompt holding every query term as words.
	 * Uses the FTS5 prefix index (never {@link search}'s infix scan), optionally
	 * limited to `sessionIds` so folder-scoped pickers never read prompts from
	 * other projects, then fetches only the winning rows by primary key.
	 */
	matchingSessionExcerpts(query: string, limit = 500, sessionIds?: ReadonlySet<string>): Map<string, string> {
		const excerpts = new Map<string, string>();
		const safeLimit = this.#normalizeLimit(limit);
		if (!safeLimit || sessionIds?.size === 0) return excerpts;
		const words = wordQuery(query);
		if (!words) return excerpts;

		const queued = this.#queued.length
			? this.#queuedEntries()
					.filter(
						entry =>
							(!sessionIds || (entry.sessionId !== undefined && sessionIds.has(entry.sessionId))) &&
							words.test(entry.prompt),
					)
					.sort((a, b) => b.created_at - a.created_at)
			: [];
		const overridden = queued.length ? new Set(queued.map(entry => entry.id)) : undefined;
		// A queued passage or the rowid of the newest matching stored prompt, in rank order.
		const winners = new Map<string, number | string>();
		const stored: number[] = [];
		let next = 0;
		// Equal timestamps favor pending submissions, in reverse submission order.
		const takeQueuedSince = (since: number) => {
			while (next < queued.length && queued[next].created_at >= since && winners.size < safeLimit) {
				const { sessionId, prompt } = queued[next++];
				if (sessionId && !winners.has(sessionId)) winners.set(sessionId, matchingExcerpt(prompt, words));
			}
		};
		try {
			for (const row of this.#stmts.sessionMatches.iterate(words.match)) {
				takeQueuedSince(row.created_at);
				if (
					winners.size < safeLimit &&
					(!sessionIds || sessionIds.has(row.session_id)) &&
					!overridden?.has(row.id) &&
					!winners.has(row.session_id)
				) {
					winners.set(row.session_id, row.id);
					stored.push(row.id);
				}
				if (winners.size === safeLimit) break;
			}
		} catch (error) {
			logger.debug("HistoryStorage matching session lookup failed", { error: String(error) });
		}
		takeQueuedSince(-Infinity);
		const snippets = new Map<number, string>();
		if (stored.length) {
			try {
				// Look up winning rows by primary key; FTS5 `snippet()` with a subquery
				// `rowid IN (...)` cannot seek and rescans/retokenizes every FTS match.
				const stmt = this.#db.query<{ id: number; prompt: string }, [string]>(
					"SELECT id, prompt FROM history WHERE id IN (SELECT value FROM json_each(?1))",
				);
				for (const row of stmt.iterate(JSON.stringify(stored))) {
					snippets.set(row.id, matchingExcerpt(row.prompt, words));
				}
			} catch (error) {
				logger.debug("HistoryStorage matching passage lookup failed", { error: String(error) });
			}
		}
		for (const [sessionId, winner] of winners) {
			const text = typeof winner === "string" ? winner : snippets.get(winner);
			if (text !== undefined) excerpts.set(sessionId, text);
		}
		return excerpts;
	}

	#historySchemaHasColumn(column: string): boolean {
		const columns = this.#db.query("PRAGMA table_info(history)").all() as Array<{ name: string }>;
		return columns.some(col => col.name === column);
	}

	#hasTable(name: string): boolean {
		return this.#db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) !== null;
	}

	/** Adds `column` to `history` when absent; `definition` must carry a default so existing rows stay valid. */
	#ensureColumn(column: string, definition: string): void {
		if (this.#historySchemaHasColumn(column)) return;
		this.#db.run(`ALTER TABLE history ADD COLUMN ${column} ${definition}`);
	}

	/**
	 * Makes the trigram index of a store that lacks one, or replaces one this store may not read
	 * ({@link trigramIndexTrusted}), empty, with the build range of the rows already stored, and starts or resumes the
	 * build in the background. It does so without waiting for the write lock: while another process holds it the open
	 * goes on with the LIKE reads, and each later write of this store tries again. The transaction checks again, so a
	 * store another process set up first is not set up twice. A SQLite without the trigram tokenizer keeps the LIKE
	 * reads.
	 */
	#startTrigramIndex(): void {
		this.#hasTrigram = false;
		this.#trigramRetry = false;
		try {
			if (
				!trigramIndexTrusted(this.#db) &&
				!writeIfUnlocked(this.#db, () => {
					if (!trigramIndexTrusted(this.#db)) this.#db.run(HISTORY_TRIGRAM_REMAKE_DDL);
				})
			) {
				this.#trigramRetry = true;
				return;
			}
		} catch (error) {
			logger.warn("HistoryStorage trigram index could not be made", { error: String(error) });
			return;
		}
		if (this.#trigramBuilt()) {
			this.#hasTrigram = true;
			return;
		}
		this.#trigramBuild = startBackgroundSqliteSteps({
			db: this.#db,
			label: "HistoryStorage trigram index build",
			hasWork: () => this.#hasTable("history_trigram_build"),
			step: () => this.#trigramBuildStep(),
			onDone: () => {
				this.#hasTrigram = this.#trigramBuilt();
			},
		});
	}

	#trigramBuilt(): boolean {
		return trigramIndexTrusted(this.#db) && !this.#hasTable("history_trigram_build");
	}

	/**
	 * Indexes the next rows of the build range, up to {@link TRIGRAM_BUILD_STEP_BYTES} of prompt text, inside the write
	 * transaction of one background step, and returns whether rows remain. The step that empties the range swaps in
	 * the trigger that indexes every row and drops the range; one that finds the range gone (another process finished
	 * the build) is done. Ids travel as decimal text: a row id is a signed 64-bit integer, which a JS number rounds past
	 * 2^53. The text column is not named `id`, since `ORDER BY id` would then sort by the text.
	 */
	#trigramBuildStep(): boolean {
		if (!this.#hasTable("history_trigram_build")) return false;
		const range = this.#db
			.query("SELECT CAST(next_id AS TEXT) AS next_id, CAST(end_id AS TEXT) AS end_id FROM history_trigram_build")
			.get() as { next_id: string; end_id: string } | null;
		if (!range) return false;
		const rows = this.#db
			.query(
				"SELECT CAST(id AS TEXT) AS row_id, length(CAST(prompt AS BLOB)) AS bytes FROM history WHERE id > CAST(?1 AS INTEGER) AND id <= CAST(?2 AS INTEGER) ORDER BY id LIMIT ?3",
			)
			.all(range.next_id, range.end_id, TRIGRAM_BUILD_STEP_ROWS) as Array<{ row_id: string; bytes: number }>;
		if (rows.length === 0) {
			this.#db.run(HISTORY_TRIGRAM_BUILT_DDL);
			return false;
		}
		let last = rows[0].row_id;
		let bytes = rows[0].bytes;
		for (const row of rows.slice(1)) {
			if (bytes + row.bytes > TRIGRAM_BUILD_STEP_BYTES) break;
			bytes += row.bytes;
			last = row.row_id;
		}
		this.#db.run(
			"INSERT INTO history_trigram(rowid, prompt) SELECT id, prompt FROM history WHERE id > CAST(?1 AS INTEGER) AND id <= CAST(?2 AS INTEGER)",
			[range.next_id, last],
		);
		this.#db.run("UPDATE history_trigram_build SET next_id = CAST(? AS INTEGER)", [last]);
		return true;
	}

	/** @internal Runs the trigram index build to its end now, for tests and measurements. */
	finishTrigramBuild(): void {
		this.#trigramBuild?.runToEnd();
	}

	/**
	 * One-time dump-and-rebuild pass, gated by `PRAGMA user_version` (owned by
	 * this pass — nothing else versions history.db). Dumps every row, folds each
	 * prompt through {@link normalizePrompt} in JS, keeps the most recent
	 * submission per normalized prompt (the upsert's "latest wins" rule) with
	 * the use counts of every collapsed row summed, and recreates the table from
	 * {@link HISTORY_TABLE_DDL}. Subsumes every legacy shape at once — unixepoch
	 * defaults, missing session_id, non-unique prompt, per-line trailing
	 * padding — without per-shape SQL migrations. It drops both full-text
	 * indexes; returns whether it ran so the caller can rebuild the FTS index
	 * (the trigram index is built again because it is missing).
	 */
	#rebuildHistory(): boolean {
		const versionRow = this.#db.query("PRAGMA user_version").get() as { user_version: number };
		if (versionRow.user_version >= HISTORY_DATA_VERSION) return false;
		let rows: HistoryRow[];
		try {
			const sessionIdSelection = this.#historySchemaHasColumn("session_id") ? "session_id" : "NULL AS session_id";
			rows = this.#db
				.query(
					`SELECT id, prompt, created_at, cwd, ${sessionIdSelection}, use_count FROM history WHERE typeof(prompt) = 'text'`,
				)
				.all() as HistoryRow[];
		} catch (error) {
			logger.error("HistoryStorage rebuild dump failed", { error: String(error) });
			return false;
		}
		const winners = new Map<string, HistoryRow>();
		for (const row of rows) {
			const prompt = normalizePrompt(row.prompt);
			if (!prompt) continue;
			const incumbent = winners.get(prompt);
			if (!incumbent) {
				winners.set(prompt, { ...row, prompt });
				continue;
			}
			// Most recent submission wins, matching the upsert's "latest provenance" rule;
			// every collapsed row still counts as a submission.
			const useCount = incumbent.use_count + row.use_count;
			const rowWins =
				row.created_at > incumbent.created_at || (row.created_at === incumbent.created_at && row.id > incumbent.id);
			winners.set(prompt, rowWins ? { ...row, prompt, use_count: useCount } : { ...incumbent, use_count: useCount });
		}
		this.#db.transaction(() => {
			this.#db.run("DROP INDEX IF EXISTS idx_history_created_at");
			this.#db.run("DROP TRIGGER IF EXISTS history_ai");
			this.#db.run("DROP TABLE IF EXISTS history_fts");
			this.#db.run("DROP TRIGGER IF EXISTS history_trigram_ai");
			this.#db.run("DROP TABLE IF EXISTS history_trigram");
			this.#db.run("DROP TABLE IF EXISTS history_trigram_build");
			this.#db.run("DROP TABLE history");
			this.#db.run(HISTORY_TABLE_DDL);
			const insert = this.#db.query(
				"INSERT INTO history (id, prompt, created_at, cwd, session_id, use_count) VALUES (?, ?, ?, ?, ?, ?)",
			);
			for (const row of winners.values()) {
				insert.run(row.id, row.prompt, row.created_at, row.cwd, row.session_id, row.use_count);
			}
			this.#db.run(`PRAGMA user_version = ${HISTORY_DATA_VERSION}`);
		})();
		if (winners.size < rows.length) {
			logger.debug("HistoryStorage collapsed rows during rebuild", { before: rows.length, after: winners.size });
		}
		return true;
	}

	/**
	 * Recall reads the newest window first, so foreign rows there are what crash
	 * the editor. When the window holds any and `quick_check` confirms damage,
	 * failing with SQLITE_CORRUPT hands the store to quarantine and salvage.
	 * A clean check means only odd but intact values, which reads filter.
	 */
	#assertRecentWindowReadable(): void {
		const window = this.#db
			.query(
				`SELECT count(*) AS foreign_rows FROM (SELECT prompt, created_at, use_count FROM history ORDER BY created_at DESC, id DESC LIMIT ${RECENT_WINDOW}) WHERE NOT (${readableRowClause("")})`,
			)
			.get() as { foreign_rows: number };
		if (window.foreign_rows === 0) return;
		const check = this.#db.query("PRAGMA quick_check(1)").get() as { quick_check: string };
		if (check.quick_check === "ok") return;
		throw corruptStoreError(check.quick_check);
	}

	/**
	 * Copies every prompt, session title, recap, and prediction the quarantined store at
	 * `backupPath` can still decode into this replacement. Runs once per
	 * quarantine; a peer that wrote to the replacement first keeps its rows, and
	 * a prompt both hold merges like a resubmission. Prompts of `saved` that
	 * the store lost are added too. Best-effort: the backup stays on disk
	 * whatever happens here.
	 */
	#salvage(backupPath: string, saved: HistoryRow[] = []): void {
		let source: Database | undefined;
		try {
			source = new Database(backupPath, { readonly: true });
			const prompts = readablePrompts(source);
			let sequence: number | undefined;
			try {
				sequence = source
					.query<{ seq: number }, []>("SELECT seq FROM sqlite_sequence WHERE name = 'history'")
					.get()?.seq;
			} catch {}
			const target = this.#db;
			const salvageRows = target.transaction((rows: HistoryRow[]) => {
				using insert = target.prepare(`
INSERT INTO history (id, prompt, created_at, cwd, session_id, use_count)
VALUES (CASE WHEN EXISTS (SELECT 1 FROM history WHERE id = ?1) THEN NULL ELSE ?1 END, ?2, ?3, ?4, ?5, ?6)
ON CONFLICT(prompt) DO UPDATE SET
	use_count = history.use_count + excluded.use_count,
	created_at = max(history.created_at, excluded.created_at),
	cwd = iif(excluded.created_at > history.created_at, excluded.cwd, history.cwd),
	session_id = iif(excluded.created_at > history.created_at, excluded.session_id, history.session_id)
				`);
				for (const row of rows) {
					insert.run(row.id, row.prompt, row.created_at, row.cwd, row.session_id, row.use_count);
				}
				// Keep ids above every id the damaged store handed out: the prediction
				// daemon's cursor reads `id > cursor` and would skip lower new ids.
				if (Number.isSafeInteger(sequence)) {
					target.run("UPDATE sqlite_sequence SET seq = max(seq, ?) WHERE name = 'history'", [sequence as number]);
				}
				return { prompts: rows.length, ...salvageSessionIndex(source as Database, target) };
			});
			const lost = lostPrompts(source, prompts, saved);
			// Together: added later, they could bring back what another process deleted in between.
			const salvage = (rows: HistoryRow[]): void => {
				const counts = salvageRows(rows);
				logger.warn("Salvaged readable rows from a damaged history database", { backupPath, ...counts });
			};
			try {
				salvage([...prompts, ...lost]);
			} catch (error) {
				// The lost prompts can be what did not fit on the disk.
				if (lost.length === 0) throw error;
				salvage(prompts);
			}
		} catch (error) {
			logger.error("HistoryStorage salvage failed; the damaged store is preserved", {
				backupPath,
				error: String(error),
			});
		} finally {
			source?.close();
		}
	}

	#normalizeLimit(limit: number): number {
		if (!Number.isFinite(limit)) return 0;
		const clamped = Math.max(0, Math.floor(limit));
		return Math.min(clamped, 1000);
	}

	/**
	 * Whitespace-delimited query terms, lowercased for stable substring matching.
	 * A term without a letter or digit matches nothing and is dropped.
	 */
	#terms(query: string): string[] {
		return query
			.toLowerCase()
			.split(/\s+/u)
			.filter(term => /[\p{L}\p{N}]/u.test(term));
	}

	/**
	 * One ordered read of readable rows, newest first. A project or session
	 * filter is a plain equality, served by the `(cwd, created_at)` or
	 * `(session_id, created_at)` index, which also gives the order and bounds
	 * a time window; a full-text match is then a set its rows must belong to
	 * (`+` keeps the planner on that index). With neither filter the full-text
	 * index drives the read and the matches are sorted; with no match either,
	 * the read walks the `created_at` index, which SQLite would trade for a
	 * scan and a sort at a small limit.
	 */
	#readRows({ words, filter, limit }: HistoryRead): HistoryRow[] {
		const conditions = filterConditions(filter);
		const where = [readableRowClause("h."), ...conditions.where];
		const params = [...conditions.params];
		let from = orderedHistory(filter);
		if (words) {
			if (filterHasIndex(filter)) {
				where.push("+h.id IN (SELECT rowid FROM history_fts WHERE history_fts MATCH ?)");
			} else {
				from = "history_fts JOIN history h ON h.id = history_fts.rowid";
				where.push("history_fts MATCH ?");
			}
			params.push(words.match);
		}
		const sql = `SELECT h.id, h.prompt, h.created_at, h.cwd, h.session_id, h.use_count FROM ${from} WHERE ${where.join(" AND ")} ORDER BY h.created_at DESC, h.id DESC LIMIT ?`;
		return this.#readStmt(sql).all(...params, limit) as HistoryRow[];
	}

	/** The statement of `sql`, prepared on first use. */
	#readStmt(sql: string): Statement {
		let stmt = this.#readStmts.get(sql);
		if (!stmt) {
			stmt = this.#db.prepare(sql);
			this.#readStmts.set(sql, stmt);
		}
		return stmt;
	}

	#toEntry(row: HistoryRow): HistoryEntry {
		return {
			id: row.id,
			prompt: row.prompt,
			created_at: row.created_at,
			cwd: row.cwd ?? undefined,
			sessionId: row.session_id ?? undefined,
			useCount: row.use_count,
		};
	}
}
