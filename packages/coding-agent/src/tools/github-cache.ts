/**
 * SQLite-backed cache for rendered `github` issue/PR view output, plus a
 * generic cache-aware wrapper that the tool ops and the `issue://`/`pr://`
 * protocol handlers share.
 *
 * Storage:
 *   One process-wide connection opens lazily on first hit and stays open. All
 *   helpers swallow open/IO failures and degrade to "no cache" so a corrupt or
 *   unreadable DB never blocks a `gh` call.
 *
 *   Concurrent lookups of one row share one fetch. A caller's abort ends its
 *   own wait; the fetch aborts when its last waiter leaves. Warm reads of an
 *   unchanged stored row share one decoded copy while a caller holds its
 *   payload, so lookup results are read-only.
 *
 *   Soft TTL → return cached row directly.
 *   Stateful issue/PR rows past soft TTL but within hard TTL → refresh
 *     synchronously, falling back to the cached row if the live fetch fails.
 *   Expensive PR diff rows past soft TTL but within hard TTL → return cached
 *     row AND schedule a background refresh (errors logged, never thrown).
 *     Only `/review` stores the snapshot it froze, keyed by `fetched_at`.
 *     Cache writes do not. A published generation is insert-only: a later
 *     snapshot that collides on the same millisecond gets a new id.
 *   Past hard TTL → treat as miss and fetch fresh. Pinned generation reads
 *     use that same hard TTL, counted from when `/review` retained the
 *     snapshot, and honor the cache kill switch.
 */

import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getGithubCacheDbPath, logger, untilAborted } from "@oh-my-pi/pi-utils";
import { WeakValueMap } from "@oh-my-pi/pi-utils/weak-value-map";
import type { Settings } from "../config/settings";
import { defaultGhHost, parseRepoRef } from "./gh-common";
import { cfgGithubCacheEnabled, cfgGithubCacheHardTtlSec, cfgGithubCacheSoftTtlSec } from "./settings";
import { ToolAbortError, throwIfAborted } from "./tool-errors";

// ────────────────────────────────────────────────────────────────────────────
// Storage layer
// ────────────────────────────────────────────────────────────────────────────

export type CacheKind = "issue" | "pr" | "pr-diff" | "mr-diff";

const DEFAULT_CACHE_AUTH_KEY = "default";

// A mapped type over `unknown` produces `{}`; untyped payloads must stay `unknown`.
type ReadonlyPayload<T> = Readonly<T> | (unknown extends T ? T : never);

export interface CachedView<T = unknown> {
	authKey: string;
	repo: string;
	kind: CacheKind;
	number: number;
	includeComments: boolean;
	fetchedAt: number;
	readonly payload: ReadonlyPayload<T>;
	rendered: string;
	sourceUrl: string | undefined;
}

interface Row {
	auth_key: string;
	repo: string;
	kind: CacheKind;
	number: number;
	include_comments: number;
	fetched_at: number;
	payload: string;
	rendered: string;
	source_url: string | null;
}

let cachedDb: Database | null = null;
let openAttempted = false;

/**
 * Bumped by every invalidation. A fetch that started before a bump returns its
 * result but does not cache it, so a pre-mutation response cannot repopulate a
 * row the mutation just dropped. Fencing every in-flight fetch, not only the
 * matching rows, is deliberate: a skipped store costs one refetch.
 */
let invalidationEpoch = 0;

function ensureParentDir(filePath: string): void {
	try {
		const dir = path.dirname(filePath);
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	} catch (err) {
		logger.debug("github cache: failed to create private parent dir", { err: String(err) });
	}
}

function chmodIfExists(filePath: string, mode: number): void {
	try {
		fs.chmodSync(filePath, mode);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
			logger.debug("github cache: chmod failed", { err: String(err), path: filePath });
		}
	}
}

function protectDbFiles(dbPath: string): void {
	chmodIfExists(dbPath, 0o600);
	chmodIfExists(`${dbPath}-wal`, 0o600);
	chmodIfExists(`${dbPath}-shm`, 0o600);
}

export function openDb(): Database | null {
	if (cachedDb) return cachedDb;
	if (openAttempted) return null;
	openAttempted = true;
	try {
		const dbPath = getGithubCacheDbPath();
		ensureParentDir(dbPath);
		const db = new Database(dbPath);
		// Install the busy handler BEFORE any lock-taking statement. See #2421.
		db.run("PRAGMA busy_timeout = 5000");
		db.run(`
			PRAGMA journal_mode=WAL;
			PRAGMA synchronous=NORMAL;
		`);
		// One write transaction from reading the version to writing it, so another opener's
		// newer version cannot land between the two and be lowered.
		db.transaction(() => {
			// Migrate any pre-existing table whose key/check constraint predates
			// the current schema. The cache is regenerable, so we drop rows rather
			// than running an in-place ALTER dance.
			// Statements go through the query cache that close() finalizes; an unfinalized
			// prepare() keeps the closed connection alive and the file locked on Windows.
			const userVersion = (db.query("PRAGMA user_version").get() as { user_version?: number } | undefined)
				?.user_version;
			if (userVersion !== undefined && userVersion < 4) {
				db.run("DROP TABLE IF EXISTS github_view_cache");
			}
			db.run(`
				CREATE TABLE IF NOT EXISTS github_view_cache (
					auth_key        TEXT    NOT NULL,
					repo             TEXT    NOT NULL,
					kind             TEXT    NOT NULL CHECK (kind IN ('issue','pr','pr-diff','mr-diff')),
					number           INTEGER NOT NULL,
					include_comments INTEGER NOT NULL,
					fetched_at       INTEGER NOT NULL,
					payload          TEXT    NOT NULL,
					rendered         TEXT    NOT NULL,
					source_url       TEXT,
					PRIMARY KEY (auth_key, repo, kind, number, include_comments)
				);
				CREATE TABLE IF NOT EXISTS github_view_cache_generation (
					auth_key        TEXT    NOT NULL,
					repo             TEXT    NOT NULL,
					kind             TEXT    NOT NULL CHECK (kind IN ('issue','pr','pr-diff')),
					number           INTEGER NOT NULL,
					include_comments INTEGER NOT NULL,
					fetched_at       INTEGER NOT NULL,
					retained_at      INTEGER NOT NULL,
					payload          TEXT    NOT NULL,
					rendered         TEXT    NOT NULL,
					source_url       TEXT,
					PRIMARY KEY (auth_key, repo, kind, number, include_comments, fetched_at)
				);
				CREATE TABLE IF NOT EXISTS github_pr_diff_revision (
					auth_key   TEXT    NOT NULL,
					repo       TEXT    NOT NULL,
					number     INTEGER NOT NULL,
					account    TEXT    NOT NULL,
					base_sha   TEXT    NOT NULL,
					head_sha   TEXT    NOT NULL,
					fetched_at INTEGER NOT NULL,
					rendered   TEXT    NOT NULL,
					PRIMARY KEY (auth_key, repo, number)
				);
				CREATE INDEX IF NOT EXISTS idx_github_view_cache_fetched ON github_view_cache(fetched_at);
				CREATE INDEX IF NOT EXISTS idx_github_view_cache_generation_retained ON github_view_cache_generation(retained_at);
				CREATE INDEX IF NOT EXISTS idx_github_pr_diff_revision_fetched ON github_pr_diff_revision(fetched_at);
			`);
			// Never lower the version: a newer omp sharing this file drops its live
			// table, every session's rows with it, when it finds a version below its own.
			if (userVersion === undefined || userVersion < 4) db.run("PRAGMA user_version = 4");
		}).immediate();
		protectDbFiles(dbPath);
		cachedDb = db;
		// No eviction on open: the default hard TTL is a coarse
		// backstop that runs before user settings load, so applying it here
		// would nuke rows still valid under a stricter-or-laxer configured
		// `github.cache.hardTtlSec`. The per-lookup `sweepIfDue()` in
		// `getOrFetchView()` enforces the *configured* retention instead.
		return db;
	} catch (err) {
		logger.warn("github cache: failed to open DB; cache disabled", { err: String(err) });
		return null;
	}
}

function evictExpired(db: Database, hardTtlMs: number): void {
	try {
		const cutoff = Date.now() - hardTtlMs;
		db.query("DELETE FROM github_view_cache WHERE fetched_at < ?").run(cutoff);
		db.query("DELETE FROM github_view_cache_generation WHERE retained_at < ?").run(cutoff);
		db.query("DELETE FROM github_pr_diff_revision WHERE fetched_at < ?").run(cutoff);
	} catch (err) {
		logger.debug("github cache: eviction failed", { err: String(err) });
	}
}

/**
 * A pull request diff too large for `gh pr diff`, with the base and head
 * commits it was read between and the GitHub account gh read it as. Push
 * invalidation leaves these rows alone: a diff between two commits stays true,
 * so a reader checks the live commits and account and reuses the row instead
 * of reading every file page again.
 */
export interface PrDiffAtRevision {
	account: string;
	baseSha: string;
	headSha: string;
	rendered: string;
}

/** The stored diff of a PR, if one was written within `maxAgeMs` (the configured hard TTL). */
export function getPrDiffAtRevision(
	authKey: string,
	repo: string,
	number: number,
	maxAgeMs: number,
): PrDiffAtRevision | null {
	const db = openDb();
	if (!db) return null;
	try {
		const row = db
			.query(
				"SELECT account, base_sha, head_sha, rendered FROM github_pr_diff_revision WHERE auth_key = ? AND repo = ? AND number = ? AND fetched_at >= ?",
			)
			.get(authKey, normalizeRepo(repo), number, Date.now() - maxAgeMs) as
			| { account: string; base_sha: string; head_sha: string; rendered: string }
			| undefined;
		return row
			? { account: row.account, baseSha: row.base_sha, headSha: row.head_sha, rendered: row.rendered }
			: null;
	} catch (err) {
		logger.debug("github cache: revision diff read failed", { err: String(err) });
		return null;
	}
}

export function putPrDiffAtRevision(authKey: string, repo: string, number: number, diff: PrDiffAtRevision): void {
	const db = openDb();
	if (!db) return;
	try {
		db.query(
			"INSERT OR REPLACE INTO github_pr_diff_revision (auth_key, repo, number, account, base_sha, head_sha, fetched_at, rendered) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
		).run(authKey, normalizeRepo(repo), number, diff.account, diff.baseSha, diff.headSha, Date.now(), diff.rendered);
		protectDbFiles(getGithubCacheDbPath());
	} catch (err) {
		logger.debug("github cache: revision diff write failed", { err: String(err) });
	}
}

/**
 * Throttle for the per-lookup configured-TTL sweep. We don't want every
 * cached read to issue a DELETE; once per `SWEEP_INTERVAL_MS` is enough to
 * cap the on-disk exposure window at roughly `hardTtlMs + SWEEP_INTERVAL_MS`.
 */
const SWEEP_INTERVAL_MS = 60_000;
let lastSweepAt = 0;

function sweepIfDue(hardTtlMs: number): void {
	const now = Date.now();
	if (now - lastSweepAt < SWEEP_INTERVAL_MS) return;
	const db = openDb();
	if (!db) return;
	lastSweepAt = now;
	evictExpired(db, hardTtlMs);
}

function getGhConfigDir(): string {
	const override = process.env.GH_CONFIG_DIR;
	if (override) return override;
	const xdg = process.env.XDG_CONFIG_HOME;
	if (xdg) return path.join(xdg, "gh");
	return path.join(os.homedir(), ".config", "gh");
}

function hashCacheIdentity(parts: string[]): string {
	return Bun.hash(parts.map(part => `${part.length}:${part}`).join("|")).toString(36);
}

/**
 * glab config file, following glab's search order: `GLAB_CONFIG_DIR` wins
 * outright; otherwise the legacy `~/.config/glab-cli` path, then the
 * XDG/platform config dir. Returns the first existing candidate, else the first.
 */
export function getGlabConfigPath(): string {
	const override = process.env.GLAB_CONFIG_DIR;
	if (override) return path.join(override, "config.yml");
	const home = os.homedir();
	const candidates = [path.join(home, ".config", "glab-cli", "config.yml")];
	const xdg = process.env.XDG_CONFIG_HOME;
	if (xdg) {
		candidates.push(path.join(xdg, "glab-cli", "config.yml"));
	} else if (process.platform === "darwin") {
		candidates.push(path.join(home, "Library", "Application Support", "glab-cli", "config.yml"));
	} else if (process.platform === "win32") {
		const localAppData = process.env.LOCALAPPDATA ?? path.join(home, "AppData", "Local");
		candidates.push(path.join(localAppData, "glab-cli", "config.yml"));
	}
	for (const candidate of candidates) {
		try {
			if (fs.statSync(candidate, { throwIfNoEntry: false })) return candidate;
		} catch (err) {
			logger.debug("github cache: failed to stat glab config candidate", { err: String(err), path: candidate });
		}
	}
	return candidates[0]!;
}

/**
 * Memo for {@link resolveCliCacheAuthKey}. Recomputed only when the token
 * env vars or the config path/mtime change, so the per-lookup cost on the
 * cache hot path is a few env reads plus one `stat` instead of a full file
 * read + hash.
 */
interface AuthKeyMemoEntry {
	envSig: string;
	configPath: string;
	configMtimeMs: number;
	value: string | undefined;
}
const AUTH_KEY_TOKEN_ENV_VARS = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"];
/** Env vars glab reads tokens from; they apply to every host glab talks to. */
export const GITLAB_TOKEN_ENV_VARS = ["GITLAB_TOKEN", "GITLAB_ACCESS_TOKEN", "OAUTH_TOKEN"];
const authKeyMemo = new Map<string, AuthKeyMemoEntry>();

function resolveCliCacheAuthKey(
	memoKey: string,
	host: string,
	tokenEnvVars: readonly string[],
	configPath: string,
	configLabel: string,
): string | undefined {
	let envSig = "";
	for (const name of tokenEnvVars) {
		const value = process.env[name];
		if (value) envSig += `${name}=${value.length}:${value}\0`;
	}
	let configMtimeMs = -1;
	try {
		configMtimeMs = fs.statSync(configPath, { throwIfNoEntry: false })?.mtimeMs ?? -1;
	} catch (err) {
		logger.debug("github cache: failed to stat CLI config for cache identity", { err: String(err) });
	}
	const memo = authKeyMemo.get(memoKey);
	if (memo && memo.envSig === envSig && memo.configPath === configPath && memo.configMtimeMs === configMtimeMs) {
		return memo.value;
	}

	const parts: string[] = [`host:${host}`];
	let hasCredentialMaterial = false;
	for (const name of tokenEnvVars) {
		const value = process.env[name];
		if (!value) continue;
		hasCredentialMaterial = true;
		parts.push(`${name}:${value}`);
	}
	try {
		const contents = fs.readFileSync(configPath, "utf8");
		hasCredentialMaterial = true;
		parts.push(`${configLabel}:${contents}`);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
			logger.debug("github cache: failed to read CLI config for cache identity", { err: String(err) });
		}
	}
	const value = hasCredentialMaterial ? `${host}:${hashCacheIdentity(parts)}` : undefined;
	authKeyMemo.set(memoKey, { envSig, configPath, configMtimeMs, value });
	return value;
}

/**
 * Best-effort local fingerprint for the active GitHub CLI credentials.
 *
 * Cache hits must not cross account/token boundaries, but doing a `gh api user`
 * probe before every cached read would defeat the soft-TTL contract that cache
 * hits avoid a gh round-trip. Instead, key rows by credential material that the
 * GitHub CLI itself consumes: token environment variables and/or hosts.yml.
 * The DB stores only a hash, never the token or hosts.yml contents. If no
 * credential source is visible, callers should pass `null` to bypass caching.
 */
export function resolveGithubCacheAuthKey(host: string = defaultGhHost()): string | undefined {
	return resolveCliCacheAuthKey(
		`github:${host}`,
		host,
		AUTH_KEY_TOKEN_ENV_VARS,
		path.join(getGhConfigDir(), "hosts.yml"),
		"hosts",
	);
}

/** GitLab counterpart of {@link resolveGithubCacheAuthKey}: glab token env vars and/or glab's config.yml. */
export function resolveGitlabCacheAuthKey(host: string): string | undefined {
	return resolveCliCacheAuthKey(`gitlab:${host}`, host, GITLAB_TOKEN_ENV_VARS, getGlabConfigPath(), "glab-config");
}

/**
 * Row identity for a repo, relative to the host `gh` defaults to. A prefix
 * naming that same host is dropped so `github.com/owner/repo` and `owner/repo`
 * share one row — but under `GH_HOST` the bare form means the configured
 * instance, so an explicit `github.com/` prefix then stays and keeps its own
 * rows instead of answering with another host's issue.
 */
function normalizeRepo(repo: string): string {
	const ref = parseRepoRef(repo.toLowerCase());
	return ref.host && ref.host !== defaultGhHost() ? `${ref.host}/${ref.slug}` : ref.slug;
}

/** Identity of a live row: its primary-key columns, with the repo as the row stores it. */
function rowKey(
	authKey: string,
	normalizedRepo: string,
	kind: CacheKind,
	number: number,
	includeComments: boolean,
): string {
	return `${authKey}|${normalizedRepo}|${kind}|${number}|${includeComments ? 1 : 0}`;
}

/**
 * The payload of each live row that {@link getCached} last returned, by row
 * key. Warm reads share its decoded copy while a caller holds the payload
 * and the row's `rowid` and `fetched_at` still match. Writes from this
 * process drop the entry, and multi-row invalidations drop every entry.
 */
const decodedRows = new WeakValueMap<string, object>();

/** The decoded view and row stamp stay reachable only while the payload does. */
const decodedViews = new WeakMap<object, { view: CachedView; stamp: { rowid: number; fetchedAt: number } }>();

const SHARED_COPY = Symbol("sharedCopy");

/**
 * Keeps the shared decoded copy alive while `holder` is reachable. An enumerable
 * symbol property survives object spreads but is omitted from JSON and structured clones.
 */
export function keepSharedCopy<T extends object>(holder: T, shared: unknown): T {
	Reflect.set(holder, SHARED_COPY, shared);
	return holder;
}

/**
 * Read a live row. Warm reads of an unchanged row return one shared decoded
 * copy while a caller holds its payload, so the result is read-only. A payload
 * that is not an object is returned unshared.
 */
export function getCached<T = unknown>(
	repo: string,
	kind: CacheKind,
	number: number,
	includeComments: boolean,
	authKey: string = DEFAULT_CACHE_AUTH_KEY,
): CachedView<T> | null {
	const db = openDb();
	if (!db) return null;
	try {
		const normalizedRepo = normalizeRepo(repo);
		const includeFlag = includeComments ? 1 : 0;
		const stamp = db
			.query(
				"SELECT rowid, fetched_at FROM github_view_cache WHERE auth_key = ? AND repo = ? AND kind = ? AND number = ? AND include_comments = ?",
			)
			.get(authKey, normalizedRepo, kind, number, includeFlag) as { rowid: number; fetched_at: number } | undefined;
		if (!stamp) return null;
		const key = rowKey(authKey, normalizedRepo, kind, number, includeComments);
		const payloadHeld = decodedRows.get(key);
		const decoded = payloadHeld && decodedViews.get(payloadHeld);
		if (decoded && decoded.stamp.rowid === stamp.rowid && decoded.stamp.fetchedAt === stamp.fetched_at) {
			return decoded.view as CachedView<T>;
		}
		const row = db
			.query(
				"SELECT rowid, auth_key, repo, kind, number, include_comments, fetched_at, payload, rendered, source_url FROM github_view_cache WHERE auth_key = ? AND repo = ? AND kind = ? AND number = ? AND include_comments = ?",
			)
			.get(authKey, normalizedRepo, kind, number, includeFlag) as (Row & { rowid: number }) | undefined;
		if (!row) return null;
		let payload: ReadonlyPayload<T>;
		try {
			payload = JSON.parse(row.payload) as ReadonlyPayload<T>;
		} catch (err) {
			logger.debug("github cache: corrupt payload row, ignoring", { err: String(err), repo, kind, number });
			return null;
		}
		const view: CachedView<T> = {
			authKey: row.auth_key,
			repo: row.repo,
			kind: row.kind,
			number: row.number,
			includeComments: row.include_comments === 1,
			fetchedAt: row.fetched_at,
			payload,
			rendered: row.rendered,
			sourceUrl: row.source_url ?? undefined,
		};
		if (typeof payload === "object" && payload !== null) {
			decodedRows.set(key, payload);
			decodedViews.set(payload, { view, stamp: { rowid: row.rowid, fetchedAt: row.fetched_at } });
		}
		return view;
	} catch (err) {
		logger.debug("github cache: read failed", { err: String(err) });
		return null;
	}
}

export interface PutCachedInput<T = unknown> {
	authKey?: string;
	repo: string;
	kind: CacheKind;
	number: number;
	includeComments: boolean;
	payload: T;
	rendered: string;
	sourceUrl?: string;
	fetchedAt?: number;
}

/** Caps a pathological run of distinct snapshots claiming the same millisecond. */
const MAX_GENERATION_ID_STEPS = 1000;

function isSqliteConstraint(err: unknown): boolean {
	if (!(err instanceof Error)) return false;
	const code = (err as { code?: string }).code;
	return (
		code === "SQLITE_CONSTRAINT_PRIMARYKEY" ||
		code === "SQLITE_CONSTRAINT" ||
		err.message.includes("UNIQUE constraint failed")
	);
}

/**
 * Keep one immutable pr-diff generation. The live row is still one-per-PR and
 * a background refresh replaces it; review URLs address this copy by `fetchedAt`
 * so that refresh cannot retarget a file index. Does not write the live row.
 *
 * A published id is never overwritten. Storing the same snapshot again returns
 * its existing id and restarts its retention clock. A different snapshot that
 * lands on the same millisecond gets the next free id, which the caller must
 * publish. Retention runs from `retained_at` (when `/review` saved it), not from
 * `fetched_at`, so a stale live row pinned by `/review` keeps its full hard TTL.
 * Returns that id, or null when the database is unavailable.
 */
export function retainCachedGeneration<T = unknown>(input: PutCachedInput<T>): number | null {
	const db = openDb();
	if (!db) return null;
	const authKey = input.authKey ?? DEFAULT_CACHE_AUTH_KEY;
	const repo = normalizeRepo(input.repo);
	const includeComments = input.includeComments ? 1 : 0;
	const payloadJson = JSON.stringify(input.payload);
	let fetchedAt = input.fetchedAt ?? Date.now();
	const retainedAt = Date.now();
	try {
		for (let step = 0; step < MAX_GENERATION_ID_STEPS; step++) {
			const existing = db
				.query(
					"SELECT (payload = ? AND rendered = ?) AS same FROM github_view_cache_generation WHERE auth_key = ? AND repo = ? AND kind = ? AND number = ? AND include_comments = ? AND fetched_at = ?",
				)
				.get(payloadJson, input.rendered, authKey, repo, input.kind, input.number, includeComments, fetchedAt) as
				| { same: number }
				| undefined;
			if (existing?.same === 1) {
				db.query(
					"UPDATE github_view_cache_generation SET retained_at = ? WHERE auth_key = ? AND repo = ? AND kind = ? AND number = ? AND include_comments = ? AND fetched_at = ?",
				).run(retainedAt, authKey, repo, input.kind, input.number, includeComments, fetchedAt);
				return fetchedAt;
			}
			if (existing) {
				fetchedAt += 1;
				continue;
			}
			try {
				db.query(
					"INSERT INTO github_view_cache_generation (auth_key, repo, kind, number, include_comments, fetched_at, retained_at, payload, rendered, source_url) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				).run(
					authKey,
					repo,
					input.kind,
					input.number,
					includeComments,
					fetchedAt,
					retainedAt,
					payloadJson,
					input.rendered,
					input.sourceUrl ?? null,
				);
				protectDbFiles(getGithubCacheDbPath());
				return fetchedAt;
			} catch (err) {
				if (!isSqliteConstraint(err)) throw err;
				fetchedAt += 1;
			}
		}
		logger.debug("github cache: generation id retries exhausted", {
			repo,
			kind: input.kind,
			number: input.number,
		});
		return null;
	} catch (err) {
		logger.debug("github cache: generation write failed", { err: String(err) });
		return null;
	}
}

/** A generation stored by {@link retainCachedGeneration}, with the time it was saved. */
export interface CachedGeneration<T = unknown> extends CachedView<T> {
	retainedAt: number;
}

/** Read a pr-diff generation stored by {@link retainCachedGeneration}. */
export function getCachedGeneration<T = unknown>(
	repo: string,
	kind: CacheKind,
	number: number,
	includeComments: boolean,
	fetchedAt: number,
	authKey: string = DEFAULT_CACHE_AUTH_KEY,
): CachedGeneration<T> | null {
	const db = openDb();
	if (!db) return null;
	try {
		const row = db
			.query(
				"SELECT auth_key, repo, kind, number, include_comments, fetched_at, retained_at, payload, rendered, source_url FROM github_view_cache_generation WHERE auth_key = ? AND repo = ? AND kind = ? AND number = ? AND include_comments = ? AND fetched_at = ?",
			)
			.get(authKey, normalizeRepo(repo), kind, number, includeComments ? 1 : 0, fetchedAt) as
			| (Row & { retained_at: number })
			| undefined;
		if (!row) return null;
		let payload: ReadonlyPayload<T>;
		try {
			payload = JSON.parse(row.payload) as ReadonlyPayload<T>;
		} catch (err) {
			logger.debug("github cache: corrupt generation row, ignoring", { err: String(err), repo, kind, number });
			return null;
		}
		return {
			authKey: row.auth_key,
			repo: row.repo,
			kind: row.kind,
			number: row.number,
			includeComments: row.include_comments === 1,
			fetchedAt: row.fetched_at,
			retainedAt: row.retained_at,
			payload,
			rendered: row.rendered,
			sourceUrl: row.source_url ?? undefined,
		};
	} catch (err) {
		logger.debug("github cache: generation read failed", { err: String(err) });
		return null;
	}
}

function deleteCachedGeneration(
	repo: string,
	kind: CacheKind,
	number: number,
	includeComments: boolean,
	fetchedAt: number,
	authKey: string,
): void {
	const db = openDb();
	if (!db) return;
	try {
		db.query(
			"DELETE FROM github_view_cache_generation WHERE auth_key = ? AND repo = ? AND kind = ? AND number = ? AND include_comments = ? AND fetched_at = ?",
		).run(authKey, normalizeRepo(repo), kind, number, includeComments ? 1 : 0, fetchedAt);
	} catch (err) {
		logger.debug("github cache: generation delete failed", { err: String(err) });
	}
}

/**
 * Read one immutable generation, enforcing the cache kill switch and hard TTL
 * (measured from when the generation was retained). An expired generation is
 * deleted. Does not read or refresh the live row.
 */
export function getRetainedGeneration<T = unknown>(
	repo: string,
	kind: CacheKind,
	number: number,
	includeComments: boolean,
	fetchedAt: number,
	authKey: string = DEFAULT_CACHE_AUTH_KEY,
	settings?: Settings,
): CachedGeneration<T> | null {
	const ttl = resolveCacheTtl(settings);
	// Pinned-only sessions never enter `getOrFetchView`, so the sweep has to
	// run here too. Disabled lookups sweep as well; they just refuse the read.
	sweepIfDue(ttl.hardMs);
	if (!ttl.enabled) return null;
	const row = getCachedGeneration<T>(repo, kind, number, includeComments, fetchedAt, authKey);
	if (!row) return null;
	if (Date.now() - row.retainedAt > ttl.hardMs) {
		deleteCachedGeneration(repo, kind, number, includeComments, fetchedAt, authKey);
		return null;
	}
	return row;
}

export function putCached<T = unknown>(input: PutCachedInput<T>): void {
	const db = openDb();
	if (!db) return;
	try {
		const authKey = input.authKey ?? DEFAULT_CACHE_AUTH_KEY;
		const repo = normalizeRepo(input.repo);
		const fetchedAt = input.fetchedAt ?? Date.now();
		const payloadJson = JSON.stringify(input.payload);
		db.query(
			"INSERT OR REPLACE INTO github_view_cache (auth_key, repo, kind, number, include_comments, fetched_at, payload, rendered, source_url) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
		).run(
			authKey,
			repo,
			input.kind,
			input.number,
			input.includeComments ? 1 : 0,
			fetchedAt,
			payloadJson,
			input.rendered,
			input.sourceUrl ?? null,
		);
		decodedRows.delete(rowKey(authKey, repo, input.kind, input.number, input.includeComments));
		protectDbFiles(getGithubCacheDbPath());
	} catch (err) {
		logger.debug("github cache: write failed", { err: String(err) });
	}
}

/** Drop a specific cache entry. */
export function invalidate(
	repo: string,
	kind: CacheKind,
	number: number,
	includeComments?: boolean,
	authKey: string = DEFAULT_CACHE_AUTH_KEY,
): void {
	invalidationEpoch++;
	const db = openDb();
	if (!db) return;
	try {
		const normalized = normalizeRepo(repo);
		if (includeComments === undefined) {
			db.query("DELETE FROM github_view_cache WHERE auth_key = ? AND repo = ? AND kind = ? AND number = ?").run(
				authKey,
				normalized,
				kind,
				number,
			);
			decodedRows.delete(rowKey(authKey, normalized, kind, number, false));
			decodedRows.delete(rowKey(authKey, normalized, kind, number, true));
		} else {
			db.query(
				"DELETE FROM github_view_cache WHERE auth_key = ? AND repo = ? AND kind = ? AND number = ? AND include_comments = ?",
			).run(authKey, normalized, kind, number, includeComments ? 1 : 0);
			decodedRows.delete(rowKey(authKey, normalized, kind, number, includeComments));
		}
	} catch (err) {
		logger.debug("github cache: invalidate failed", { err: String(err) });
	}
}

/**
 * Drop every cached row for a given issue/PR number, regardless of repo,
 * auth key, include_comments flag, or row kind ({@link CacheKind}). Best-effort:
 * swallows DB failures the same way {@link invalidate} does.
 *
 * Used by the bash-side detector that reacts to `gh issue close` / `gh pr merge`
 * style mutations. Repo + auth-key narrowing is intentionally skipped because
 * the bash command often does not name the repo (defaults to cwd's `gh`
 * config) and resolving the *current* repo from `cwd` for every bash call would
 * be far more expensive than a write-amplified DELETE.
 */
export function invalidateAllForNumber(number: number, repo?: string): void {
	invalidationEpoch++;
	decodedRows.clear();
	const db = openDb();
	if (!db) return;
	try {
		if (repo === undefined) {
			db.query("DELETE FROM github_view_cache WHERE number = ?").run(number);
		} else {
			db.query("DELETE FROM github_view_cache WHERE number = ? AND repo = ?").run(number, normalizeRepo(repo));
		}
	} catch (err) {
		logger.debug("github cache: invalidateAllForNumber failed", { err: String(err) });
	}
}

/** Drop every cached row. Test helper. */
export function clearAll(): void {
	invalidationEpoch++;
	decodedRows.clear();
	const db = openDb();
	if (!db) return;
	try {
		db.query("DELETE FROM github_view_cache").run();
		db.query("DELETE FROM github_view_cache_generation").run();
		db.query("DELETE FROM github_pr_diff_revision").run();
	} catch (err) {
		logger.debug("github cache: clear failed", { err: String(err) });
	}
}

/**
 * Drop every cached row for a repo, or all rows when the repo is unknown.
 * Fallback for current-branch `gh pr merge`/`gh pr close`-style mutations
 * where the bash command names no PR number or URL, so the target row cannot
 * be identified. Over-invalidation is deliberate (see module header).
 */
export function invalidateAllForRepo(repo?: string): void {
	invalidationEpoch++;
	decodedRows.clear();
	const db = openDb();
	if (!db) return;
	try {
		if (repo === undefined) {
			db.query("DELETE FROM github_view_cache").run();
		} else {
			db.query("DELETE FROM github_view_cache WHERE repo = ?").run(normalizeRepo(repo));
		}
	} catch (err) {
		logger.debug("github cache: invalidateAllForRepo failed", { err: String(err) });
	}
}

/** Drop live PR rows after a push, leaving issues and retained snapshots alone. */
export function invalidatePullRequestsForRepo(repo: string): void {
	invalidationEpoch++;
	decodedRows.clear();
	const normalized = normalizeRepo(repo);
	const db = openDb();
	if (!db) return;
	try {
		db.query("DELETE FROM github_view_cache WHERE repo = ? AND kind IN ('pr', 'pr-diff')").run(normalized);
	} catch (err) {
		logger.debug("github cache: invalidatePullRequestsForRepo failed", { err: String(err) });
	}
}

/**
 * Test/maintenance helper. Closes and forgets the cached connection so the
 * next access reopens against (possibly) a different DB path.
 */
export function resetForTests(): void {
	invalidationEpoch++;
	decodedRows.clear();
	if (cachedDb) {
		try {
			cachedDb.close();
		} catch {
			// Closing failures are non-fatal.
		}
	}
	cachedDb = null;
	openAttempted = false;
	lastSweepAt = 0;
	authKeyMemo.clear();
}

// ────────────────────────────────────────────────────────────────────────────
// Cache-aware lookup wrapper
// ────────────────────────────────────────────────────────────────────────────

export type FreshResult<T> = Pick<CachedView<T>, "rendered" | "sourceUrl" | "payload">;

export interface CacheLookupOptions<T> {
	repo: string;
	kind: CacheKind;
	number: number;
	includeComments: boolean;
	/**
	 * Auth/credential namespace for cache rows. Omit only in storage-layer
	 * tests; pass `null` when production code cannot determine an identity and
	 * must bypass persistent cache reads/writes.
	 */
	authKey?: string | null;
	/** Fetches the live view using only the signal supplied by the lookup. */
	fetchFresh: (signal?: AbortSignal) => Promise<FreshResult<T>>;
	/** The caller's signal ends its own wait. A shared fetch aborts when its last waiter leaves. */
	signal?: AbortSignal;
	settings?: Settings | undefined;
	now?: number;
}

export type CacheStatus = "miss" | "fresh" | "refreshed" | "stale" | "disabled";

export interface CacheLookupResult<T> extends FreshResult<T> {
	status: CacheStatus;
	fetchedAt: number;
}

export interface CacheTtl {
	softMs: number;
	hardMs: number;
	enabled: boolean;
}

export function resolveCacheTtl(settings?: Settings): CacheTtl {
	if (!settings) {
		return {
			softMs: cfgGithubCacheSoftTtlSec.default * 1000,
			hardMs: cfgGithubCacheHardTtlSec.default * 1000,
			enabled: cfgGithubCacheEnabled.default,
		};
	}
	return {
		softMs: Math.max(0, cfgGithubCacheSoftTtlSec.get(settings)) * 1000,
		hardMs: Math.max(0, cfgGithubCacheHardTtlSec.get(settings)) * 1000,
		enabled: cfgGithubCacheEnabled.get(settings),
	};
}

function storeResult<T>(
	authKey: string,
	repo: string,
	kind: CacheKind,
	number: number,
	includeComments: boolean,
	result: FreshResult<T>,
	fetchedAt: number,
): void {
	putCached({
		authKey,
		repo,
		kind,
		number,
		includeComments,
		payload: result.payload,
		rendered: result.rendered,
		sourceUrl: result.sourceUrl,
		fetchedAt,
	});
}

/** An aborted shared fetch stores nothing, even if the fetcher ignored its signal. */
async function fetchAndStore<T>(
	options: CacheLookupOptions<T>,
	authKey: string,
	status: "miss" | "refreshed",
	signal: AbortSignal,
): Promise<CacheLookupResult<T>> {
	const epoch = invalidationEpoch;
	const fresh = await options.fetchFresh(signal);
	throwIfAborted(signal);
	const fetchedAt = Date.now();
	if (epoch === invalidationEpoch) {
		storeResult(authKey, options.repo, options.kind, options.number, options.includeComments, fresh, fetchedAt);
	}
	return { ...fresh, status, fetchedAt };
}

interface InflightLookup {
	promise: Promise<CacheLookupResult<unknown>>;
	controller: AbortController;
	waiters: number;
}

/**
 * Lookups in flight, by row identity plus the invalidation epoch they started
 * in, so concurrent misses and refreshes of one row run one fetch and a call
 * that starts after an invalidation never joins a fetch from before it.
 * A lookup leaves the map when it settles or its last waiter aborts.
 */
const inflightLookups = new Map<string, InflightLookup>();

function inflightKey<T>(options: CacheLookupOptions<T>, authKey: string): string {
	const row = rowKey(authKey, normalizeRepo(options.repo), options.kind, options.number, options.includeComments);
	return `${row}|${invalidationEpoch}`;
}

function trackInflight(key: string, lookup: InflightLookup): void {
	inflightLookups.set(key, lookup);
	const settled = () => {
		if (inflightLookups.get(key) === lookup) inflightLookups.delete(key);
	};
	void lookup.promise.then(settled, settled);
}

/**
 * Join or start the row's lookup. Each caller waits under its own signal;
 * the fetch uses a separate signal so it can continue for the other waiters.
 */
async function sharedFetchAndStore<T>(
	options: CacheLookupOptions<T>,
	authKey: string,
	status: "miss" | "refreshed",
): Promise<CacheLookupResult<T>> {
	throwIfAborted(options.signal);
	const key = inflightKey(options, authKey);
	let lookup = inflightLookups.get(key);
	if (!lookup) {
		const controller = new AbortController();
		lookup = { promise: fetchAndStore(options, authKey, status, controller.signal), controller, waiters: 0 };
		trackInflight(key, lookup);
	}
	lookup.waiters += 1;
	try {
		return await untilAborted(options.signal, lookup.promise as Promise<CacheLookupResult<T>>);
	} catch (err) {
		if (options.signal?.aborted && inflightLookups.get(key) === lookup && --lookup.waiters === 0) {
			inflightLookups.delete(key);
			lookup.controller.abort();
		}
		throwIfAborted(options.signal);
		throw err;
	}
}

/** Refresh a stale row in the background through the in-flight map, unless its lookup is already running. */
function scheduleBackgroundRefresh<T>(options: CacheLookupOptions<T>, authKey: string): void {
	const key = inflightKey(options, authKey);
	if (inflightLookups.has(key)) return;
	const controller = new AbortController();
	const lookup = Promise.resolve().then(() => fetchAndStore(options, authKey, "refreshed", controller.signal));
	// A background refresh counts as a waiter until it settles.
	trackInflight(key, { promise: lookup, controller, waiters: 1 });
	lookup.catch(err => {
		logger.debug("github cache: background refresh failed", {
			err: String(err),
			repo: options.repo,
			kind: options.kind,
			number: options.number,
		});
	});
}

export async function getOrFetchView<T>(options: CacheLookupOptions<T>): Promise<CacheLookupResult<T>> {
	const ttl = resolveCacheTtl(options.settings);
	const now = options.now ?? Date.now();
	const authKey = options.authKey === undefined ? DEFAULT_CACHE_AUTH_KEY : options.authKey;

	if (!ttl.enabled || authKey === null) {
		const fresh = await options.fetchFresh(options.signal);
		return { ...fresh, status: "disabled", fetchedAt: now };
	}

	// Enforce the *configured* hard TTL against on-disk rows. This is what
	// makes `github.cache.hardTtlSec` a real retention cap rather than a soft
	// suggestion the next `openDb()` call eventually honors.
	sweepIfDue(ttl.hardMs);

	const cached: CachedView<T> | null = getCached<T>(
		options.repo,
		options.kind,
		options.number,
		options.includeComments,
		authKey,
	);

	if (cached) {
		const age = now - cached.fetchedAt;
		if (age > ttl.hardMs) {
			// Past hard TTL: drop the row eagerly so the on-disk exposure window
			// is bounded even if `fetchFresh()` then fails (network down, gh
			// auth lapse, etc.) and we never get to overwrite it.
			invalidate(options.repo, options.kind, options.number, options.includeComments, authKey);
		} else if (age <= ttl.softMs) {
			return {
				rendered: cached.rendered,
				sourceUrl: cached.sourceUrl,
				payload: cached.payload,
				status: "fresh",
				fetchedAt: cached.fetchedAt,
			};
		} else if (options.kind === "pr-diff" || options.kind === "mr-diff") {
			scheduleBackgroundRefresh(options, authKey);
			return {
				rendered: cached.rendered,
				sourceUrl: cached.sourceUrl,
				payload: cached.payload,
				status: "stale",
				fetchedAt: cached.fetchedAt,
			};
		} else {
			try {
				return await sharedFetchAndStore(options, authKey, "refreshed");
			} catch (err) {
				if (err instanceof ToolAbortError) throw err;
				logger.debug("github cache: synchronous refresh failed; returning stale view", {
					err: String(err),
					repo: options.repo,
					kind: options.kind,
					number: options.number,
				});
				return {
					rendered: cached.rendered,
					sourceUrl: cached.sourceUrl,
					payload: cached.payload,
					status: "stale",
					fetchedAt: cached.fetchedAt,
				};
			}
		}
	}

	return sharedFetchAndStore(options, authKey, "miss");
}

/**
 * Human-friendly freshness note for protocol-handler `notes[]` rendering.
 */
export function formatFreshnessNote(status: CacheStatus, fetchedAtMs: number, now: number = Date.now()): string {
	if (status === "miss" || status === "refreshed") return "Fetched live";
	if (status === "disabled") return "Cache disabled; fetched live";
	const ageSec = Math.max(0, Math.round((now - fetchedAtMs) / 1000));
	const human =
		ageSec < 60
			? `${ageSec}s ago`
			: ageSec < 3600
				? `${Math.round(ageSec / 60)}m ago`
				: `${Math.round(ageSec / 3600)}h ago`;
	if (status === "stale")
		return `WARNING: showing cached content from ${human}; live refresh failed or is still running`;
	return `Cached: ${human}`;
}
