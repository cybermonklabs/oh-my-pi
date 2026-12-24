/**
 * Local cache of persisted subagent transcripts' direct cost (`AgentHistorySummary.directCost`), and of whether each
 * is a header-only journal (one the Agent Hub's roster lists only with a kill's tombstone), by the transcript's path
 * and its stamp: its size and mtime as `<size>:<mtimeMs>`, the stamp the roster's history hydration keys on. Every
 * write to a transcript changes its stamp, so an entry whose stamp matches answers for that transcript without
 * reading it, and the status line of a resumed session reads each unchanged transcript in full at most once while
 * its entry lasts (`PersistedSubagentCosts`).
 *
 * The status line asks it on the interactive thread, so it never waits for another connection's lock: the
 * connection's busy timeout is 0 and each write takes the lock without waiting ({@link writeIfUnlocked}). While
 * another process holds the lock, the open leaves its expiry sweep and a resume its seen marks to a later one, and a
 * recorded entry waits in this process's memory, where its reads find it, for the next write or a retry.
 *
 * ```text
 * subagent_transcripts (path PRIMARY KEY, stamp, direct_cost, header_only, seen_at)
 * ```
 *
 * (`transcript_costs`, an earlier build's table without the header-only bit, is left to that build.)
 */
import type { Database, Statement } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	checkpointWal,
	isBunTestRuntime,
	isSqliteBusyError,
	logger,
	openSqliteDatabaseSync,
	postmortem,
	writeIfUnlocked,
} from "@oh-my-pi/pi-utils";
import { getSubagentCostCacheDbPath } from "@oh-my-pi/pi-utils/dirs";

const SCHEMA = `
PRAGMA journal_mode=WAL;
PRAGMA synchronous=NORMAL;
CREATE TABLE IF NOT EXISTS subagent_transcripts (
	path TEXT PRIMARY KEY,
	stamp TEXT NOT NULL,
	direct_cost REAL NOT NULL,
	header_only INTEGER NOT NULL,
	seen_at INTEGER NOT NULL
) WITHOUT ROWID;
`;

/** An entry no read and no resume of its tree has met for this long is dropped when the cache opens. */
const UNSEEN_RETENTION_SECONDS = 90 * 24 * 60 * 60;
/** A resume marks its tree's entries seen only where the mark is older than this, so most resumes write nothing. */
const SEEN_REFRESH_SECONDS = 24 * 60 * 60;
/** After a write another connection's lock refused, the first retry of the entries it left pending; each next one doubles. */
const PENDING_RETRY_MS = 1000;
/** The longest wait between two retries of pending entries. */
const PENDING_RETRY_MAX_MS = 60_000;
/** After an open another connection's lock refused, how long until the shared cache is opened again. */
const BUSY_REOPEN_MS = 1000;

/** A transcript's cached direct cost and header-only bit, and the stamp of the transcript they were read from. */
export interface CachedTranscriptCost {
	stamp: string;
	cost: number;
	/** A header-only journal: no `session_init` and no message among its first records (see `readTranscriptCost`). */
	headerOnly: boolean;
}

interface CostRow {
	path: string;
	stamp: string;
	direct_cost: number;
	header_only: number;
}

function unixSeconds(): number {
	return Math.floor(Date.now() / 1000);
}

/** The paths `dir` holds, as the bounds of a range: `[dir/, dir0)` for the `/` separator. */
function treeBounds(dir: string): [string, string] {
	return [`${dir}${path.sep}`, `${dir}${String.fromCharCode(path.sep.charCodeAt(0) + 1)}`];
}

let shared: { dbPath: string; cache: SubagentCostCache | null; reopenAt?: number; unregister?: () => void } | undefined;

/**
 * Process-wide cache at {@link getSubagentCostCacheDbPath}, opened on first use and closed at exit; reopened when the
 * agent directory changes. `undefined` when the database cannot be opened (logged once per path; costs are then read
 * from the transcripts every time), for {@link BUSY_REOPEN_MS} after an open another connection's lock refused (a
 * call after that opens again), and under the test runner unless the test chose an agent directory (`setAgentDir`
 * exports `PI_CODING_AGENT_DIR`), so a test never reads or writes the user's cache.
 */
export function sharedSubagentCostCache(): SubagentCostCache | undefined {
	if (isBunTestRuntime() && !process.env.PI_CODING_AGENT_DIR) return undefined;
	const dbPath = getSubagentCostCacheDbPath();
	const moved = shared?.dbPath !== dbPath;
	if (moved || (shared?.cache === null && shared.reopenAt !== undefined && Date.now() >= shared.reopenAt)) {
		if (moved) {
			shared?.unregister?.();
			shared?.cache?.close();
		}
		try {
			const cache = SubagentCostCache.open(dbPath);
			shared = {
				dbPath,
				cache,
				unregister: postmortem.register("subagent-cost-cache", () => cache.close(), { exitOnly: true }),
			};
		} catch (error) {
			if (isSqliteBusyError(error)) {
				logger.debug("Subagent cost cache busy; opening it again later", { dbPath, error: String(error) });
				shared = { dbPath, cache: null, reopenAt: Date.now() + BUSY_REOPEN_MS };
			} else {
				logger.warn("Subagent cost cache unavailable; transcript costs are read uncached", {
					dbPath,
					error: String(error),
				});
				shared = { dbPath, cache: null };
			}
		}
	}
	return shared?.cache ?? undefined;
}

/** SQLite store of persisted subagent transcripts' direct cost, by path and stamp. Every method is best-effort. */
export class SubagentCostCache {
	readonly #db: Database;
	readonly #selectTree: Statement<CostRow, [string, string]>;
	readonly #touchTree: Statement<unknown, [number, string, string, number]>;
	readonly #select: Statement<CostRow, [string]>;
	readonly #upsert: Statement<unknown, [string, string, number, number, number]>;
	/** Recorded entries another connection's lock kept from the store, by path, with their seen mark. */
	readonly #pending = new Map<string, { entry: CachedTranscriptCost; seenAt: number }>();
	#retry: NodeJS.Timeout | undefined;
	#retryMs = PENDING_RETRY_MS;
	#closed = false;

	private constructor(db: Database) {
		this.#db = db;
		// Before any statement that can meet a lock: this cache answers the interactive thread.
		db.run("PRAGMA busy_timeout = 0");
		db.run(SCHEMA);
		// Left to a later open while another connection holds the lock.
		writeIfUnlocked(db, () => {
			db.run("DELETE FROM subagent_transcripts WHERE seen_at < ?", [unixSeconds() - UNSEEN_RETENTION_SECONDS]);
		});
		this.#selectTree = db.prepare(
			"SELECT path, stamp, direct_cost, header_only FROM subagent_transcripts WHERE path >= ? AND path < ?",
		);
		this.#touchTree = db.prepare(
			"UPDATE subagent_transcripts SET seen_at = ? WHERE path >= ? AND path < ? AND seen_at < ?",
		);
		this.#select = db.prepare(
			"SELECT path, stamp, direct_cost, header_only FROM subagent_transcripts WHERE path = ?",
		);
		this.#upsert = db.prepare(`
INSERT INTO subagent_transcripts (path, stamp, direct_cost, header_only, seen_at) VALUES (?, ?, ?, ?, ?)
ON CONFLICT (path) DO UPDATE SET stamp = excluded.stamp, direct_cost = excluded.direct_cost,
header_only = excluded.header_only, seen_at = excluded.seen_at`);
	}

	/**
	 * Open (creating if needed) the cache at `dbPath`, quarantining a corrupt store once.
	 * @throws when the directory or database cannot be created, and with an `SQLITE_BUSY` code when another
	 * connection holds a lock the open needs (it waits for none).
	 */
	static open(dbPath: string = getSubagentCostCacheDbPath()): SubagentCostCache {
		fs.mkdirSync(path.dirname(dbPath), { recursive: true });
		return openSqliteDatabaseSync(dbPath, db => new SubagentCostCache(db), { recoverCorruption: true });
	}

	/** Every entry for a transcript inside `dir`, by path, marking them seen. Empty when the read fails. */
	tree(dir: string): Map<string, CachedTranscriptCost> {
		const entries = new Map<string, CachedTranscriptCost>();
		const [from, to] = treeBounds(dir);
		try {
			for (const row of this.#selectTree.all(from, to)) {
				entries.set(row.path, { stamp: row.stamp, cost: row.direct_cost, headerOnly: row.header_only !== 0 });
			}
			const now = unixSeconds();
			// Left to a later resume while another connection holds the lock.
			if (entries.size > 0) {
				writeIfUnlocked(this.#db, () => this.#touchTree.run(now, from, to, now - SEEN_REFRESH_SECONDS));
			}
		} catch (error) {
			this.#readFailed(error, { dir });
		}
		for (const [sessionFile, { entry }] of this.#pending) {
			if (sessionFile >= from && sessionFile < to) entries.set(sessionFile, entry);
		}
		return entries;
	}

	/** The entry for `sessionFile`, or undefined when there is none or the read fails. */
	get(sessionFile: string): CachedTranscriptCost | undefined {
		const pending = this.#pending.get(sessionFile);
		if (pending) return pending.entry;
		try {
			const row = this.#select.get(sessionFile);
			return row ? { stamp: row.stamp, cost: row.direct_cost, headerOnly: row.header_only !== 0 } : undefined;
		} catch (error) {
			this.#readFailed(error, { sessionFile });
			return undefined;
		}
	}

	/**
	 * Record `cost` and `headerOnly` for `sessionFile` while its stamp is `stamp`. Kept in memory while another
	 * connection holds the lock, and written with the next record or a retry.
	 */
	record(sessionFile: string, stamp: string, cost: number, headerOnly: boolean): void {
		if (this.#closed || !Number.isFinite(cost)) return;
		this.#pending.set(sessionFile, { entry: { stamp, cost, headerOnly }, seenAt: unixSeconds() });
		this.#flush();
	}

	/** Write any pending entries without waiting, checkpoint and close the database; the cache must not be used afterwards. */
	close(): void {
		if (this.#closed) return;
		clearTimeout(this.#retry);
		this.#retry = undefined;
		this.#flush();
		this.#closed = true;
		this.#pending.clear();
		checkpointWal(this.#db);
		this.#db.close();
	}

	/** Write the pending entries in one transaction that takes the lock without waiting, or retry later. */
	#flush(): void {
		if (this.#closed || this.#pending.size === 0) return;
		let written: boolean;
		try {
			written = writeIfUnlocked(this.#db, () => {
				for (const [sessionFile, { entry, seenAt }] of this.#pending) {
					this.#upsert.run(sessionFile, entry.stamp, entry.cost, entry.headerOnly ? 1 : 0, seenAt);
				}
			});
		} catch (error) {
			// Not a lock: the store refuses the write (a full disk, a damaged page). Best-effort, as every method.
			logger.warn("Subagent cost cache write failed", { entries: this.#pending.size, error: String(error) });
			this.#pending.clear();
			return;
		}
		if (written) {
			this.#pending.clear();
			this.#retryMs = PENDING_RETRY_MS;
			return;
		}
		if (this.#retry) return;
		this.#retry = setTimeout(() => {
			this.#retry = undefined;
			this.#flush();
		}, this.#retryMs);
		this.#retry.unref?.();
		this.#retryMs = Math.min(this.#retryMs * 2, PENDING_RETRY_MAX_MS);
	}

	#readFailed(error: unknown, context: Record<string, string>): void {
		if (isSqliteBusyError(error)) logger.debug("Subagent cost cache busy; read as a miss", { ...context });
		else logger.warn("Subagent cost cache read failed", { ...context, error: String(error) });
	}
}
