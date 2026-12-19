import { Database, type SQLQueryBindings, type Statement } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	type BackgroundSqliteSteps,
	checkpointWal,
	getHistoryDbPath,
	logger,
	openSqliteDatabaseSync,
	postmortem,
	readSalvageableRows,
	startBackgroundSqliteSteps,
	writeIfUnlocked,
} from "@oh-my-pi/pi-utils";
import { closeSessionIndex, salvageSessionIndex } from "./session-index";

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
}

type HistoryRow = {
	id: number;
	prompt: string;
	created_at: number;
	cwd: string | null;
	session_id: string | null;
	use_count: number;
};

const SQLITE_NOW_EPOCH = "CAST(strftime('%s','now') AS INTEGER)";

/**
 * Rows a reader may hand to callers. A damaged page cross-linked into
 * `history` decodes foreign bytes as rows (BLOB prompts and counters), which
 * would reach the editor as `Uint8Array`s.
 */
function readableRowClause(table: string): string {
	return `typeof(${table}prompt) = 'text' AND typeof(${table}created_at) = 'integer' AND typeof(${table}use_count) = 'integer'`;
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
const HISTORY_FILTER_INDEXES = ["idx_history_cwd_created_at", "idx_history_session_created_at"] as const;
const HISTORY_FILTER_INDEX_DDL = `
CREATE INDEX IF NOT EXISTS idx_history_cwd_created_at ON history(cwd, created_at);
CREATE INDEX IF NOT EXISTS idx_history_session_created_at ON history(session_id, created_at);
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
`;

/** Run in the transaction that indexes the last row of the build's range. */
const HISTORY_TRIGRAM_BUILT_DDL = `
DROP TRIGGER history_trigram_ai;
CREATE TRIGGER history_trigram_ai AFTER INSERT ON history BEGIN
	INSERT INTO history_trigram(rowid, prompt) VALUES (new.id, new.prompt);
END;
DROP TABLE history_trigram_build;
`;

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
	/** A full-text index and the query each returned row must match in it. */
	match?: { index: "history_fts" | "history_trigram"; query: string };
	/** `LIKE` patterns each returned prompt must match (ASCII case folded). */
	likePatterns?: string[];
	filter: HistoryFilter;
	/** Only rows whose `created_at` is at least this. */
	since?: number;
	limit: number;
}

/** Rows {@link HistoryStorage.getRecent} reads first; checked on open for decoded foreign rows. */
const RECENT_WINDOW = 100;

let cancelExitCleanup: (() => void) | undefined;

/** Stores searchable prompts with only their latest project and session metadata. */
export class HistoryStorage {
	#db: Database;
	static #instance?: HistoryStorage;
	#sessionResolver?: () => string | undefined;
	#addListener?: () => void;
	#errorListener?: (error: unknown) => void;
	#writeFailureReported = false;

	// Prepared statements
	#upsertRowStmt: Statement;
	// Ordered reads, prepared on first use and keyed by their SQL.
	#readStmts = new Map<string, Statement>();
	// Until the trigram index is built every substring token is matched by LIKE alone, as before the index.
	#hasTrigram = false;
	#trigramBuild?: BackgroundSqliteSteps;

	private constructor(db: Database) {
		this.#db = db;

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
		if (!HISTORY_FILTER_INDEXES.every(name => this.#hasIndex(name))) {
			writeIfUnlocked(this.#db, () => this.#db.run(HISTORY_FILTER_INDEX_DDL));
		}

		this.#db.run(`
CREATE VIRTUAL TABLE IF NOT EXISTS history_fts USING fts5(prompt, content='history', content_rowid='id');

CREATE TRIGGER IF NOT EXISTS history_ai AFTER INSERT ON history BEGIN
	INSERT INTO history_fts(rowid, prompt) VALUES (new.id, new.prompt);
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
		this.#upsertRowStmt = this.#db.prepare(`
INSERT INTO history (prompt, created_at, cwd, session_id)
VALUES (?, ${SQLITE_NOW_EPOCH}, ?, ?)
ON CONFLICT(prompt) DO UPDATE SET
	created_at = excluded.created_at,
	cwd = excluded.cwd,
	session_id = excluded.session_id,
	use_count = history.use_count + 1
		`);
		// Last, so a constructor that throws on a corrupt store leaves no build timer behind on its handle.
		this.#startTrigramIndex();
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
		let backupPath = undefined as string | undefined;
		const instance = openSqliteDatabaseSync(
			dbPath,
			db => {
				const instance = new HistoryStorage(db);
				// Exit-only: a keep-alive cleanup leaves the handle valid so the editor can
				// keep submitting prompts; the real exit closes. Register before publishing
				// so a real-exit-in-progress late registration cannot close this instance.
				cancelExitCleanup = postmortem.register("history-storage", () => HistoryStorage.close(), {
					exitOnly: true,
				});
				HistoryStorage.#instance = instance;
				return instance;
			},
			{
				recoverCorruption: true,
				onCorruptionPreserved: preserved => {
					backupPath = preserved;
				},
			},
		);
		if (backupPath) instance.#salvage(backupPath);
		return instance;
	}

	/** Checkpoints and closes the process-wide database, and permits reopening it. */
	static close(): void {
		const instance = HistoryStorage.#instance;
		HistoryStorage.#instance = undefined;
		cancelExitCleanup?.();
		cancelExitCleanup = undefined;
		if (instance) instance.#close();
	}

	#close(): void {
		this.#trigramBuild?.stop();
		checkpointWal(this.#db);
		for (const stmt of this.#readStmts.values()) stmt.finalize();
		this.#readStmts.clear();
		this.#upsertRowStmt.finalize();
		this.#db.close();
	}

	#insertBatch(rows: Array<Pick<HistoryEntry, "prompt" | "cwd" | "sessionId">>): void {
		this.#db.transaction((rows: Array<Pick<HistoryEntry, "prompt" | "cwd" | "sessionId">>) => {
			for (const row of rows) {
				this.#upsertRowStmt.run(row.prompt, row.cwd ?? null, row.sessionId ?? null);
			}
		})(rows);
	}

	/**
	 * Register a resolver that supplies the current session ID for prompts added
	 * without an explicit `sessionId`. Evaluated synchronously at `add()` time so
	 * each write captures the session active when the prompt was submitted.
	 */
	setSessionResolver(resolver: () => string | undefined): void {
		this.#sessionResolver = resolver;
	}

	/** Register a callback run after each successful {@link add}, once the row is durable. */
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
	 * The write is synchronous: prompt submission is human-paced, not a hot
	 * path. On success the row is durable the moment `add()` returns and cannot
	 * be lost to an exit racing a deferred flush. Failures are logged, not thrown;
	 * the error listener is notified once per outage until a write succeeds.
	 */
	add(prompt: string, cwd?: string, sessionId?: string): Promise<void> {
		const trimmed = normalizePrompt(prompt);
		if (!trimmed) return Promise.resolve();
		const session = sessionId ?? this.#sessionResolver?.();
		try {
			this.#insertBatch([{ prompt: trimmed, cwd: cwd ?? undefined, sessionId: session || undefined }]);
		} catch (error) {
			logger.error("HistoryStorage add failed", { error: String(error) });
			if (!this.#writeFailureReported) {
				this.#writeFailureReported = true;
				this.#errorListener?.(error);
			}
			return Promise.resolve();
		}
		this.#writeFailureReported = false;
		this.#addListener?.();
		return Promise.resolve();
	}

	/** Returns unique prompts ordered by their most recent submission. */
	getRecent(limit: number, filter: HistoryFilter = {}): HistoryEntry[] {
		const safeLimit = this.#normalizeLimit(limit);
		if (safeLimit === 0) return [];

		try {
			const rows = this.#readRows({ filter, limit: safeLimit });
			return rows.map(row => this.#toEntry(row));
		} catch (error) {
			logger.error("HistoryStorage getRecent failed", { error: String(error) });
			return [];
		}
	}

	/** Finds unique prompts matching every query token, newest first. */
	search(query: string, limit: number, filter: HistoryFilter = {}): HistoryEntry[] {
		const safeLimit = this.#normalizeLimit(limit);
		if (safeLimit === 0) return [];

		const tokens = this.#tokenize(query);
		if (tokens.length === 0) return [];

		// 1. FTS5 prefix match (token AND, prefix-wildcard per token).
		//    Handles punctuation by tokenizing query the same way unicode61 tokenizer
		//    indexed the stored text, so "git-commit" -> "git"* "commit"*.
		const ftsQuery = tokens.map(tok => `${ftsPhrase(tok)}*`).join(" ");
		let ftsRows: HistoryRow[] = [];
		try {
			ftsRows = this.#readRows({ match: { index: "history_fts", query: ftsQuery }, filter, limit: safeLimit });
		} catch (error) {
			// Malformed FTS expression - fall through to substring path.
			logger.debug("HistoryStorage FTS query failed, using substring only", { error: String(error) });
		}

		// 2. Substring match (token-AND, ASCII case-insensitive). Catches infix
		//    matches FTS5's prefix-only wildcard cannot reach (e.g. "mit" ->
		//    "commit"). Bounded by safeLimit, ordered by recency - no full-table
		//    load into JS. When step 1 filled the limit, a match older than its
		//    oldest row cannot reach the result, so only rows at least as new
		//    are read; the merge below orders the ties.
		let subRows: HistoryRow[] = [];
		try {
			const since = ftsRows.length === safeLimit ? ftsRows[safeLimit - 1].created_at : undefined;
			subRows = this.#searchSubstring(tokens, { filter, since, limit: safeLimit });
		} catch (error) {
			logger.error("HistoryStorage substring search failed", { error: String(error) });
		}

		if (ftsRows.length === 0) {
			return subRows.map(row => this.#toEntry(row));
		}

		const rowsById = new Map<number, HistoryRow>();
		for (const row of ftsRows) {
			rowsById.set(row.id, row);
		}
		for (const row of subRows) {
			if (!rowsById.has(row.id)) rowsById.set(row.id, row);
		}

		return [...rowsById.values()]
			.sort((a, b) => b.created_at - a.created_at || b.id - a.id)
			.slice(0, safeLimit)
			.map(row => this.#toEntry(row));
	}

	/**
	 * IDs of the sessions whose stored prompts match `query`, ordered by prompt
	 * recency and de-duplicated. Used to augment session ranking in the resume
	 * picker with prompts that the 4KB session-list prefix never sees.
	 */
	matchingSessionIds(query: string, limit = 500): string[] {
		const seen = new Set<string>();
		const ids: string[] = [];
		for (const entry of this.search(query, limit)) {
			const id = entry.sessionId;
			if (!id || seen.has(id)) continue;
			seen.add(id);
			ids.push(id);
		}
		return ids;
	}

	#historySchemaHasColumn(column: string): boolean {
		const columns = this.#db.query("PRAGMA table_info(history)").all() as Array<{ name: string }>;
		return columns.some(col => col.name === column);
	}

	#hasTable(name: string): boolean {
		return this.#db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) !== null;
	}

	#hasIndex(name: string): boolean {
		return this.#db.query("SELECT 1 FROM sqlite_master WHERE type='index' AND name=?").get(name) !== null;
	}

	/** Adds `column` to `history` when absent; `definition` must carry a default so existing rows stay valid. */
	#ensureColumn(column: string, definition: string): void {
		if (this.#historySchemaHasColumn(column)) return;
		this.#db.run(`ALTER TABLE history ADD COLUMN ${column} ${definition}`);
	}

	/**
	 * Makes the trigram index of a store that lacks it, empty, with the build range of the rows already stored, and
	 * starts or resumes the build in the background. It is made without waiting for the write lock: while another
	 * process holds it the open goes on with the LIKE reads and a later open makes it. The transaction checks again for
	 * the index, so a store another process opened first is not set up twice. A SQLite without the trigram tokenizer
	 * keeps the LIKE reads.
	 */
	#startTrigramIndex(): void {
		try {
			if (
				!this.#hasTable("history_trigram") &&
				!writeIfUnlocked(this.#db, () => {
					if (!this.#hasTable("history_trigram")) this.#db.run(HISTORY_TRIGRAM_BUILD_DDL);
				})
			) {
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
		return this.#hasTable("history_trigram") && !this.#hasTable("history_trigram_build");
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
		throw Object.assign(new Error(`database disk image is malformed (${check.quick_check})`), {
			code: "SQLITE_CORRUPT",
		});
	}

	/**
	 * Copies every prompt, session title, and recap the quarantined store at
	 * `backupPath` can still decode into this replacement. Runs once per
	 * quarantine; a peer that wrote to the replacement first keeps its rows, and
	 * a prompt both hold merges like a resubmission. Best-effort: the backup
	 * stays on disk whatever happens here.
	 */
	#salvage(backupPath: string): void {
		let source: Database | undefined;
		try {
			source = new Database(backupPath, { readonly: true });
			const prompts = readSalvageableRows<Record<keyof HistoryRow, unknown>>(
				source,
				"history",
				"id, prompt, created_at, cwd, session_id, use_count",
			).filter(
				row =>
					Number.isSafeInteger(row.id) &&
					typeof row.prompt === "string" &&
					row.prompt.trim() !== "" &&
					Number.isSafeInteger(row.created_at) &&
					Number.isSafeInteger(row.use_count),
			);
			let sequence: number | undefined;
			try {
				sequence = source
					.query<{ seq: number }, []>("SELECT seq FROM sqlite_sequence WHERE name = 'history'")
					.get()?.seq;
			} catch {}
			const target = this.#db;
			const counts = target.transaction(() => {
				using insert = target.prepare(`
INSERT INTO history (id, prompt, created_at, cwd, session_id, use_count)
VALUES (CASE WHEN EXISTS (SELECT 1 FROM history WHERE id = ?1) THEN NULL ELSE ?1 END, ?2, ?3, ?4, ?5, ?6)
ON CONFLICT(prompt) DO UPDATE SET
	use_count = history.use_count + excluded.use_count,
	created_at = max(history.created_at, excluded.created_at),
	cwd = iif(excluded.created_at > history.created_at, excluded.cwd, history.cwd),
	session_id = iif(excluded.created_at > history.created_at, excluded.session_id, history.session_id)
				`);
				for (const row of prompts) {
					insert.run(
						row.id as number,
						row.prompt as string,
						row.created_at as number,
						typeof row.cwd === "string" ? row.cwd : null,
						typeof row.session_id === "string" ? row.session_id : null,
						row.use_count as number,
					);
				}
				// Keep ids above every id the damaged store handed out: the prediction
				// daemon's cursor reads `id > cursor` and would skip lower new ids.
				if (Number.isSafeInteger(sequence)) {
					target.run("UPDATE sqlite_sequence SET seq = max(seq, ?) WHERE name = 'history'", [sequence as number]);
				}
				return { prompts: prompts.length, ...salvageSessionIndex(source as Database, target) };
			})();
			logger.warn("Salvaged readable rows from a damaged history database", { backupPath, ...counts });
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
	 * Split on non-alphanumeric runs, mirroring FTS5's `unicode61` tokenizer so
	 * query tokens align with how stored prompts were indexed. Lowercases for
	 * stable substring matching.
	 */
	#tokenize(query: string): string[] {
		return query
			.toLowerCase()
			.split(/[^\p{L}\p{N}]+/u)
			.filter(tok => tok.length > 0);
	}

	/**
	 * Rows holding every token as a substring, ASCII case folded as `LIKE`
	 * folds. Once the trigram index is built, it finds the rows holding every
	 * trigram of each token of 3 or more characters; it folds case by Unicode
	 * rules and keeps no positions, so `LIKE` still tests every token on the rows
	 * it finds. With no such token, or while the index is being built, `LIKE`
	 * alone decides. Another process may have finished the build since this one
	 * looked, so an unbuilt index is looked at again.
	 */
	#searchSubstring(tokens: string[], read: Pick<HistoryRead, "filter" | "since" | "limit">): HistoryRow[] {
		if (!this.#hasTrigram) this.#hasTrigram = this.#trigramBuilt();
		const indexed = this.#hasTrigram ? tokens.filter(tok => [...tok].length >= TRIGRAM_MIN_TOKEN_CHARS) : [];
		return this.#readRows({
			match:
				indexed.length > 0 ? { index: "history_trigram", query: indexed.map(trigramQuery).join(" ") } : undefined,
			likePatterns: tokens.map(tok => `%${escapeLikePattern(tok)}%`),
			...read,
		});
	}

	/**
	 * One ordered read of readable rows, newest first. A filter is plain
	 * equalities, served by the `(cwd, created_at)` or `(session_id,
	 * created_at)` index, which also gives the order; a full-text match is then
	 * a set its rows must belong to (`+` keeps the planner on that index). With
	 * no filter the full-text index drives the read and the matches are sorted;
	 * with neither, the read walks the `created_at` index, which SQLite would
	 * trade for a scan and a sort at a small limit.
	 */
	#readRows(read: HistoryRead): HistoryRow[] {
		const where = [readableRowClause("h.")];
		const params: SQLQueryBindings[] = [];
		const cwd = read.filter.cwd ?? null;
		const sessionId = read.filter.sessionId ?? null;
		if (cwd !== null) {
			where.push("h.cwd = ?");
			params.push(cwd);
		}
		if (sessionId !== null) {
			where.push("h.session_id = ?");
			params.push(sessionId);
		}
		let from = cwd === null && sessionId === null ? "history h INDEXED BY idx_history_created_at" : "history h";
		if (read.match) {
			const { index, query } = read.match;
			if (cwd === null && sessionId === null) {
				from = `${index} JOIN history h ON h.id = ${index}.rowid`;
				where.push(`${index} MATCH ?`);
			} else {
				where.push(`+h.id IN (SELECT rowid FROM ${index} WHERE ${index} MATCH ?)`);
			}
			params.push(query);
		}
		for (const pattern of read.likePatterns ?? []) {
			where.push("h.prompt LIKE ? ESCAPE '\\' COLLATE NOCASE");
			params.push(pattern);
		}
		if (read.since !== undefined) {
			where.push("h.created_at >= ?");
			params.push(read.since);
		}
		params.push(read.limit);
		const sql = `SELECT h.id, h.prompt, h.created_at, h.cwd, h.session_id, h.use_count FROM ${from} WHERE ${where.join(" AND ")} ORDER BY h.created_at DESC, h.id DESC LIMIT ?`;
		let stmt = this.#readStmts.get(sql);
		if (!stmt) {
			stmt = this.#db.prepare(sql);
			this.#readStmts.set(sql, stmt);
		}
		return stmt.all(...params) as HistoryRow[];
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
