/**
 * SQLite-backed model cache for atomic cross-process access.
 * Replaces per-provider JSON files with a single cache.db.
 */
import type { Database } from "bun:sqlite";
import * as path from "node:path";
import {
	getModelDbPath,
	isSqliteCorruptionError,
	logger,
	openSqliteDatabaseSync,
	runInSlices,
	runToCompletion,
	VERSION,
} from "@oh-my-pi/pi-utils";
import RULES from "./compat/rules.json" with { type: "json" };
import {
	hasModelHeaders,
	headersEqual,
	isMaterializedModel,
	type PersistedModel,
	parseMaterializedModels,
	parseModelIds,
	toCachedModel,
} from "./model-cache-codec";
import type { Api, Model } from "./types";

// Rows persist fully materialized Models so compatible warm-cache reads do not
// rerun the compat cascade. Request headers are intentionally omitted:
// arbitrary provider-defined header names can carry credentials. v15
// invalidates unbundled OpenAI-compatible rows that ignored provider-reported
// token limits. v14 invalidates Antigravity rows predating per-SKU
// `antigravityWireProfiles` (model_enum label, output cap, SKU thinking). v13 replaces
// sparse ModelSpec rows with materialized rows and records the exact app/rules/
// builder policy that produced them. v12 invalidated Kimi Code rows carrying the blanket
// maxTokens: 32000 that predate per-family output caps (k3/k3-256k -> 131072,
// kimi-for-coding[-highspeed] -> 32768, #6711); v11 invalidates rows that may
// persist derived computer-use
// headers and records which model ids lost headers or cannot be rebuilt.
// v9 invalidated Kimi Code rows predating live effort and protocol metadata;
// v8 invalidated Codex discovery rows predating provider-native V2 compaction
// metadata; v7 invalidated rows predating the Antigravity Gemini budget-mode
// migration (cached specs still carrying `thinking.mode: "google-level"` and
// the old 3.5-flash effort routing); v6 invalidated rows that may contain the
// retired unknown-limit sentinels (222222/8888); v5 invalidated rows predating
// effort-tier variant collapsing (raw `-low`/`-high`/`-thinking` member ids);
// v4 dropped the pre-efforts ThinkingConfig shape.
const CACHE_SCHEMA_VERSION = 15;
/** Oldest schema whose rows are guaranteed never to carry request headers. */
const FIRST_HEADERLESS_SCHEMA_VERSION = 11;
const HEADER_RESTORE_VERSION = 1;
/**
 * Explicit compatibility gate for materialized rows. Bump whenever buildModel
 * semantics change without an app-version change. The compiled-rules content
 * hash catches every KDL policy edit even when the package version is unchanged;
 * computed lazily on first cache access and memoized, so processes that never
 * touch the model cache skip the stringify entirely.
 */
const MODEL_MATERIALIZATION_VERSION = 2;
let cachedMaterializationPolicy: string | undefined;
function materializationPolicy(): string {
	if (cachedMaterializationPolicy === undefined) {
		cachedMaterializationPolicy =
			`app-${VERSION}:builder-${MODEL_MATERIALIZATION_VERSION}:rules-${RULES.version}-` +
			Bun.hash(JSON.stringify(RULES)).toString(36);
	}
	return cachedMaterializationPolicy;
}

interface CacheRowMeta {
	provider_id: string;
	version: number;
	materialization_policy: string;
	updated_at: number;
	authoritative: number;
	static_fingerprint: string;
	/**
	 * `Bun.hash` of `models`; empty for rows written before the column existed
	 * (never equal). An in-place `UPDATE` of `models` that leaves the hash
	 * untouched resets it to empty (`model_cache_models_hash_reset` trigger).
	 */
	models_hash: string;
	header_omitted_model_ids: string;
	unrestorable_header_model_ids: string;
	header_restore_version: number;
	/** `model_cache_listed` columns joined onto the payload row (`rowListed`); null when absent. */
	listed_mark: number | null;
	listed_payload_updated_at: number | null;
	/** `model_cache_refresh` columns joined onto the payload row; null when absent. */
	refresh_payload_updated_at: number | null;
	refresh_updated_at: number | null;
	refresh_authoritative: number | null;
}

interface CacheRow extends CacheRowMeta {
	models: string;
}

/**
 * Payload rows are multi-MB and SQLite rewrites a whole record (including its
 * overflow pages) on any column update. Freshness that advances without a
 * payload change therefore lives in `model_cache_refresh`, a small side row
 * keyed by provider. It applies only while `payload_updated_at` still matches
 * the payload row's `updated_at`, so a payload rewritten by another binary
 * silently invalidates it.
 *
 * Whether a successful listing stands behind a row lives in `model_cache_listed`, another
 * side row keyed by provider (`rowListed`). A binary that predates it rewrites the payload row
 * with `INSERT OR REPLACE` and never touches this table, so its writes cannot erase the mark.
 */
const CACHE_ROW_FROM = `
	FROM model_cache m
	LEFT JOIN model_cache_refresh r ON r.provider_id = m.provider_id
	LEFT JOIN model_cache_listed l ON l.provider_id = m.provider_id
	WHERE m.provider_id = ?
`;
const CACHE_ROW_REFRESH_COLUMNS = `
		r.payload_updated_at AS refresh_payload_updated_at,
		r.updated_at AS refresh_updated_at,
		r.authoritative AS refresh_authoritative`;
const CACHE_ROW_LISTED_COLUMNS = `
		l.listed AS listed_mark,
		l.payload_updated_at AS listed_payload_updated_at`;
const SELECT_CACHE_ROW = `SELECT m.*, ${CACHE_ROW_REFRESH_COLUMNS}, ${CACHE_ROW_LISTED_COLUMNS} ${CACHE_ROW_FROM}`;
/** Scalar columns plus `models_hash`: validates a memoized parse without reading the multi-MB payload. */
const SELECT_CACHE_ROW_META = `
	SELECT m.provider_id, m.version, m.materialization_policy, m.updated_at, m.authoritative,
		m.static_fingerprint, m.models_hash, m.header_omitted_model_ids,
		m.unrestorable_header_model_ids, m.header_restore_version, ${CACHE_ROW_REFRESH_COLUMNS},
		${CACHE_ROW_LISTED_COLUMNS}
	${CACHE_ROW_FROM}
`;

/** Cumulative model-cache write counters for this process. */
export interface ModelCacheWriteStats {
	/** Payload rows (re)written because their stored content changed. */
	payloadWrites: number;
	/** Serialized model bytes written by `payloadWrites`. */
	payloadBytes: number;
	/** Unchanged payloads whose freshness/authority advanced via the side table. */
	refreshWrites: number;
	/** Writes that matched the stored row exactly and touched nothing. */
	skippedWrites: number;
	/** Provider ids of the most recent payload writes (bounded). */
	recentPayloadProviders: readonly string[];
}

const writeStats = { payloadWrites: 0, payloadBytes: 0, refreshWrites: 0, skippedWrites: 0 };
const recentPayloadProviders: string[] = [];
const RECENT_PAYLOAD_PROVIDERS_MAX = 64;

/** Snapshot of this process's model-cache write counters. */
export function getModelCacheWriteStats(): ModelCacheWriteStats {
	return { ...writeStats, recentPayloadProviders: [...recentPayloadProviders] };
}

type StoredRowState = Pick<
	CacheRow,
	"updated_at" | "authoritative" | "refresh_payload_updated_at" | "refresh_updated_at" | "refresh_authoritative"
>;

interface TableInfoRow {
	name: string;
}

/** Materialized provider snapshot with freshness and header-restoration provenance. */
export interface CacheEntry<TApi extends Api = Api> {
	/** Trusted, fully materialized rows; request headers remain omitted. */
	models: Model<TApi>[];
	fresh: boolean;
	authoritative: boolean;
	/**
	 * `authoritative` of the payload row itself, ignoring the
	 * `model_cache_refresh` side row. A failed refresh flips only the side row
	 * (freshness plus retry backoff), so this keeps answering "were `models`
	 * written by an authoritative discovery result?" after such a write.
	 */
	payloadAuthoritative: boolean;
	/**
	 * Whether a successful listing of the endpoint stands behind `models` (`rowListed`): a
	 * snapshot written after a failed first list is not one. Rows without a mark count as
	 * listed when their payload is authoritative.
	 */
	listed: boolean;
	updatedAt: number;
	/** Model ids whose live headers were intentionally omitted from disk. */
	headerOmittedModelIds: readonly string[];
	/** Header-bearing model ids that cannot be rebuilt from the static source. */
	unrestorableHeaderModelIds: readonly string[];
	/** Whether unrestorable markers predate request-model header matching. */
	legacyHeaderRestoreMarkers: boolean;
	/**
	 * Hash of the static catalog slice that was merged into `models` when this
	 * row was written. `resolveProviderModels` compares against the current
	 * static fingerprint and bypasses the static+cache re-merge when they
	 * match — the cache already incorporates the same static state.
	 */
	staticFingerprint: string;
}

let sharedDb: Database | null = null;
let sharedDbPath: string | null = null;

/** Connection to a non-default cache path, held open while any retain is outstanding. */
interface PinnedDb {
	db: Database | null;
	refs: number;
}

const pinnedDbs = new Map<string, PinnedDb>();

interface ReadRowCacheEntry {
	/** `PRAGMA data_version` of the shared connection when validated; null for per-call connections. */
	dataVersion: number | null;
	/**
	 * Scalar columns (plus `models_hash`) of the row the entry was parsed from;
	 * null when the row was absent or rejected. Never the multi-MB payload itself.
	 */
	meta: CacheRowMeta | null;
	entry: CacheEntry<Api> | null;
}

const readRowCache = new Map<string, ReadRowCacheEntry>();
const READ_ROW_CACHE_MAX = 64;

function readCacheKey(resolvedPath: string, providerId: string): string {
	return `${resolvedPath} ${providerId}`;
}

function dbDataVersion(db: Database): number | null {
	try {
		const row = db.query<{ data_version: number }, []>("PRAGMA data_version").get();
		return typeof row?.data_version === "number" ? row.data_version : null;
	} catch {
		return null;
	}
}

function withFreshness<TApi extends Api>(
	entry: CacheEntry<TApi> | null,
	ttlMs: number,
	now: () => number,
): CacheEntry<TApi> | null {
	if (entry === null) return null;
	const ageMs = now() - entry.updatedAt;
	const fresh = Number.isFinite(ageMs) && ageMs >= 0 && ageMs <= ttlMs;
	return fresh === entry.fresh ? entry : { ...entry, fresh };
}
/**
 * Bumped by every invalidation. A sliced read memoizes its parse only if none ran
 * since its row was read: a write from this process clears the memo but does not
 * move the shared connection's `data_version`, so a parse of the row read before
 * the write would otherwise sit in the memo as current.
 */
let readRowGeneration = 0;

function invalidateReadRow(providerId: string, dbPath?: string): void {
	readRowGeneration++;
	try {
		readRowCache.delete(readCacheKey(resolveCacheDb(dbPath).resolvedPath, providerId));
	} catch {
		// Best-effort only; a missed invalidation just costs one extra parse.
	}
}

function invalidateReadPath(resolvedPath: string): void {
	readRowGeneration++;
	for (const key of readRowCache.keys()) {
		if (key.startsWith(`${resolvedPath} `)) readRowCache.delete(key);
	}
}

function initializeDb(db: Database): void {
	// The shared opener installs the busy handler before any lock-taking
	// statement. Current rows never persist request headers, so routine
	// replacements do not need freed overflow pages zero-filled (that doubled
	// the I/O of every multi-MB refresh). The legacy credential purge (#5780)
	// re-enables ON just around its DELETE.
	db.run("PRAGMA secure_delete = FAST");
	db.run("PRAGMA journal_mode = WAL");
	// The cache is regenerable, so WAL's NORMAL sync (fsync at checkpoints, not
	// at every commit) is safe: a crash can drop the newest rows, which the next
	// refresh writes again. FULL made each multi-MB commit fsync on the main
	// thread, tens of milliseconds the event loop waited for.
	db.run("PRAGMA synchronous = NORMAL");
	db.run(`
		CREATE TABLE IF NOT EXISTS model_cache (
			provider_id TEXT PRIMARY KEY,
			version INTEGER NOT NULL,
			materialization_policy TEXT NOT NULL DEFAULT '',
			updated_at INTEGER NOT NULL,
			authoritative INTEGER NOT NULL DEFAULT 0,
			static_fingerprint TEXT NOT NULL DEFAULT '',
			header_omitted_model_ids TEXT NOT NULL DEFAULT '[]',
			unrestorable_header_model_ids TEXT NOT NULL DEFAULT '[]',
			header_restore_version INTEGER NOT NULL DEFAULT 0,
			models_hash TEXT NOT NULL DEFAULT '',
			models TEXT NOT NULL
		)
	`);
	db.run(`
		CREATE TABLE IF NOT EXISTS model_cache_refresh (
			provider_id TEXT PRIMARY KEY,
			payload_updated_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL,
			authoritative INTEGER NOT NULL
		)
	`);
	// The list mark (`rowListed`). `payload_updated_at` is the payload row's `updated_at` when the
	// mark was written; a 0 holds only while it still names that payload.
	db.run(`
		CREATE TABLE IF NOT EXISTS model_cache_listed (
			provider_id TEXT PRIMARY KEY,
			payload_updated_at INTEGER NOT NULL,
			listed INTEGER NOT NULL
		)
	`);
	migrateCacheSchema(db);
	// `models_hash` is the only payload-change detector for the read memo and the
	// unchanged-write skip. Writers here replace whole rows; this keeps an
	// in-place edit of `models` by any other tool or binary from reusing a stale hash.
	db.run(`
		CREATE TRIGGER IF NOT EXISTS model_cache_models_hash_reset
		AFTER UPDATE OF models ON model_cache
		WHEN NEW.models_hash = OLD.models_hash
		BEGIN
			UPDATE model_cache SET models_hash = '' WHERE provider_id = NEW.provider_id;
		END
	`);
}

function closeSharedDb(): void {
	if (!sharedDb) return;
	sharedDb.close();
	sharedDb = null;
	sharedDbPath = null;
}

/**
 * Closes the shared handle to the default `<agent-dir>/models.db`; the next
 * default-path access reopens it. Call before deleting an agent directory the
 * cache was opened under — Windows cannot remove a database that is still open.
 */
export function closeModelCache(): void {
	if (sharedDbPath) invalidateReadPath(sharedDbPath);
	closeSharedDb();
}

/**
 * Keeps one connection to a non-default cache path open until the returned
 * handle is disposed. The default `models.db` already shares a long-lived
 * connection; other paths otherwise open, initialize and close the database on
 * every read and write, which a refresh pass repeats once per provider.
 * Retains nest: the connection closes when the last one is disposed.
 */
export function retainModelCacheConnection(dbPath: string | undefined): Disposable {
	const { resolvedPath, shared } = resolveCacheDb(dbPath);
	if (shared) return { [Symbol.dispose]() {} };
	let pin = pinnedDbs.get(resolvedPath);
	if (!pin) {
		pin = { db: null, refs: 0 };
		pinnedDbs.set(resolvedPath, pin);
	}
	pin.refs++;
	const held = pin;
	let released = false;
	return {
		[Symbol.dispose]() {
			if (released) return;
			released = true;
			held.refs--;
			if (held.refs > 0) return;
			pinnedDbs.delete(resolvedPath);
			held.db?.close();
			held.db = null;
		},
	};
}

/** A place in the order of one cache row's writes, from {@link takeModelCacheRowTurn}. */
export interface ModelCacheRowTurn extends Disposable {
	/** Resolves when every turn taken before this one on the row has been released. */
	readonly ready: Promise<void>;
}

const lastTurnByRow = new Map<string, Promise<void>>();

/**
 * Takes the next turn to read, merge and write a provider's cache row in this
 * process. Turns come ready in the order they were taken; release one by
 * disposing it, after its write (or on any error), so the next can start.
 * A resolution takes its turn when its fetches resolve: the step in which an
 * unsliced resolution read, merged and wrote the row.
 */
export function takeModelCacheRowTurn(providerId: string, dbPath?: string): ModelCacheRowTurn {
	const key = readCacheKey(path.resolve(resolveCacheDb(dbPath).resolvedPath), providerId);
	const earlier = lastTurnByRow.get(key) ?? Promise.resolve();
	const { promise: released, resolve: release } = Promise.withResolvers<void>();
	const tail = earlier.then(() => released);
	lastTurnByRow.set(key, tail);
	void tail.then(() => {
		if (lastTurnByRow.get(key) === tail) lastTurnByRow.delete(key);
	});
	return {
		ready: earlier,
		[Symbol.dispose]: release,
	};
}

function runModelCacheDb<T>(resolvedPath: string, shared: boolean, useDb: (db: Database) => T): T {
	if (shared && sharedDb && sharedDbPath !== resolvedPath) closeSharedDb();
	const pin = shared ? undefined : pinnedDbs.get(resolvedPath);
	const heldDb = shared ? sharedDb : pin?.db;
	if (heldDb) {
		try {
			return useDb(heldDb);
		} catch (error) {
			if (!isSqliteCorruptionError(error)) throw error;
			// The opener owns recovery for new handles. Drop this stale handle
			// first so its WAL cannot remain attached to the replacement.
			if (pin) {
				heldDb.close();
				pin.db = null;
			} else {
				closeSharedDb();
			}
			invalidateReadPath(resolvedPath);
			return runModelCacheDb(resolvedPath, shared, useDb);
		}
	}

	return openSqliteDatabaseSync(
		resolvedPath,
		db => {
			initializeDb(db);
			const result = useDb(db);
			if (shared) {
				sharedDb = db;
				sharedDbPath = resolvedPath;
			} else if (pin) {
				pin.db = db;
			} else {
				db.close();
			}
			return result;
		},
		{
			recoverCorruption: true,
			onCorruptionPreserved: () => invalidateReadPath(resolvedPath),
		},
	);
}

function withModelCacheDb<T>(dbPath: string | undefined, useDb: (db: Database) => T): T {
	const { resolvedPath, shared } = resolveCacheDb(dbPath);
	return runModelCacheDb(resolvedPath, shared, useDb);
}

/**
 * An explicit path naming the default `models.db` (e.g. the SDK passing
 * `getModelDbPath(agentDir)` for the default agent dir) shares the long-lived
 * handle, so it gets the `data_version` fast path instead of opening,
 * initializing and re-reading the row on every call.
 */
function resolveCacheDb(dbPath: string | undefined): { resolvedPath: string; shared: boolean } {
	const defaultPath = getModelDbPath();
	if (dbPath === undefined || dbPath === defaultPath || path.resolve(dbPath) === path.resolve(defaultPath)) {
		return { resolvedPath: defaultPath, shared: true };
	}
	return { resolvedPath: dbPath, shared: false };
}

function migrateCacheSchema(db: Database): void {
	const stmt = db.prepare("PRAGMA table_info(model_cache)");
	try {
		const columns = stmt.all() as TableInfoRow[];
		if (!columns.some(column => column.name === "materialization_policy")) {
			db.run("ALTER TABLE model_cache ADD COLUMN materialization_policy TEXT NOT NULL DEFAULT ''");
		}
		if (!columns.some(column => column.name === "static_fingerprint")) {
			db.run("ALTER TABLE model_cache ADD COLUMN static_fingerprint TEXT NOT NULL DEFAULT ''");
		}
		if (!columns.some(column => column.name === "header_omitted_model_ids")) {
			db.run("ALTER TABLE model_cache ADD COLUMN header_omitted_model_ids TEXT NOT NULL DEFAULT '[]'");
		}
		if (!columns.some(column => column.name === "unrestorable_header_model_ids")) {
			db.run("ALTER TABLE model_cache ADD COLUMN unrestorable_header_model_ids TEXT NOT NULL DEFAULT '[]'");
		}
		if (!columns.some(column => column.name === "header_restore_version")) {
			// Existing v10 rows get 0, distinguishing markers produced by the
			// old id-only header matcher from rows written after request-model
			// header matching was introduced.
			db.run("ALTER TABLE model_cache ADD COLUMN header_restore_version INTEGER NOT NULL DEFAULT 0");
		}
		if (!columns.some(column => column.name === "models_hash")) {
			// Rows from older binaries keep '' (never equal), so they are re-read in
			// full until the next write records their hash; no version bump needed.
			// Older binaries rewriting a row via INSERT OR REPLACE reset it to ''.
			db.run("ALTER TABLE model_cache ADD COLUMN models_hash TEXT NOT NULL DEFAULT ''");
		}
	} finally {
		stmt.finalize();
	}
	// Rows predating v11 may carry credential-bearing request headers (v10 could
	// still persist derived computer-use headers), so purge them and scrub the
	// freed cells (#5780). Every other non-current row (v11/v12, a newer schema,
	// or another materialization policy from a different app version sharing
	// this file) never persisted headers: readers gate on the exact version and
	// policy, treat it as absent, and the next write for that provider replaces
	// it lazily, so switching versions does not wipe and re-download every
	// provider. Never promote old rows in place: the legacy `UPDATE ... WHERE
	// version = 2` migration did, defeating every later invalidation (#4146).
	const legacyStmt = db.prepare("SELECT 1 AS found FROM model_cache WHERE version < ? LIMIT 1");
	let hasLegacyRows: boolean;
	try {
		hasLegacyRows = legacyStmt.get(FIRST_HEADERLESS_SCHEMA_VERSION) !== null;
	} finally {
		legacyStmt.finalize();
	}
	if (!hasLegacyRows) return;
	db.run("PRAGMA secure_delete = ON");
	try {
		db.run("DELETE FROM model_cache WHERE version < ?", [FIRST_HEADERLESS_SCHEMA_VERSION]);
	} finally {
		db.run("PRAGMA secure_delete = FAST");
	}
}

export function readModelCache<TApi extends Api>(
	providerId: string,
	ttlMs: number,
	now: () => number,
	dbPath?: string,
): CacheEntry<TApi> | null {
	return runToCompletion(readModelCacheSteps<TApi>(providerId, ttlMs, now, dbPath));
}

/**
 * {@link readModelCache} with the row's read and its parse as two slice units: a
 * provider's multi-MB row costs tens of milliseconds to read and again to parse.
 */
export function* readModelCacheSteps<TApi extends Api>(
	providerId: string,
	ttlMs: number,
	now: () => number,
	dbPath?: string,
): Generator<void, CacheEntry<TApi> | null, undefined> {
	let read: CacheRowRead<TApi>;
	try {
		read = readCacheRow<TApi>(providerId, ttlMs, now, dbPath);
	} catch {
		return null;
	}
	if (read.kind === "entry") return read.entry;
	yield;
	try {
		return parseReadRow<TApi>(providerId, read, ttlMs, now);
	} catch {
		return null;
	}
}

/**
 * Whether a list stands behind `providerId`'s row (`rowListed`), read from its scalar columns
 * alone. A list is a fact about the endpoint, not about how a build materialises rows, so a row
 * under another schema version or materialization policy (another app version's, which
 * {@link readModelCache} reads as absent) answers too. False with no row, or when the cache
 * cannot be read.
 */
export function readModelCacheListed(providerId: string, dbPath?: string): boolean {
	try {
		const { resolvedPath, shared } = resolveCacheDb(dbPath);
		const row = runModelCacheDb(resolvedPath, shared, db =>
			queryRow<CacheRowMeta>(db, SELECT_CACHE_ROW_META, providerId),
		);
		return row !== null && rowListed(row);
	} catch {
		return false;
	}
}

/** A cache read's first unit: the entry itself, or the row its second unit parses. */
type CacheRowRead<TApi extends Api> =
	| { kind: "entry"; entry: CacheEntry<TApi> | null }
	| {
			kind: "row";
			row: CacheRow | null;
			key: string;
			dataVersion: number | null;
			/** {@link readRowGeneration} when the row was read. */
			generation: number;
			resolvedPath: string;
			shared: boolean;
	  };

function readCacheRow<TApi extends Api>(
	providerId: string,
	ttlMs: number,
	now: () => number,
	dbPath: string | undefined,
): CacheRowRead<TApi> {
	// Monotonic change signal: same-shaped WAL overwrites after checkpoint
	// can leave every size:mtime pair identical, so file metadata alone
	// cannot invalidate. PRAGMA data_version increments on each committed
	// write transaction visible to a new reader. It is only comparable
	// across calls on the same connection, so it gates the no-query fast
	// path for the shared handle only.
	const { resolvedPath, shared } = resolveCacheDb(dbPath);
	const key = readCacheKey(resolvedPath, providerId);
	return runModelCacheDb(resolvedPath, shared, db => {
		const dataVersion = shared ? dbDataVersion(db) : null;
		const cached = readRowCache.get(key);
		if (dataVersion !== null && cached?.dataVersion === dataVersion) {
			// Freshness is time-relative: recompute per call from the
			// cached row's updatedAt so a long-lived process goes stale.
			return { kind: "entry", entry: withFreshness(cached.entry as CacheEntry<TApi> | null, ttlMs, now) };
		}
		// Any commit (to any provider's row) bumps data_version. Validate the
		// memoized parse against the row's scalar columns and payload hash
		// first; only a changed payload pays for the multi-MB `models` read.
		if (cached?.entry && cached.meta) {
			const meta = queryRow<CacheRowMeta>(db, SELECT_CACHE_ROW_META, providerId);
			if (meta && meta.materialization_policy === materializationPolicy() && cacheRowsEqual(cached.meta, meta)) {
				// Payload unchanged; only side-table freshness may have moved.
				const entry = withFreshness(withRowState(cached.entry as CacheEntry<TApi>, meta), ttlMs, now);
				rememberReadRow(key, { dataVersion, meta, entry });
				return { kind: "entry", entry };
			}
		}
		// One statement reads payload and scalars from the same snapshot.
		const row = queryRow<CacheRow>(db, SELECT_CACHE_ROW, providerId);
		return { kind: "row", row, key, dataVersion, generation: readRowGeneration, resolvedPath, shared };
	});
}

function parseReadRow<TApi extends Api>(
	providerId: string,
	read: Extract<CacheRowRead<TApi>, { kind: "row" }>,
	ttlMs: number,
	now: () => number,
): CacheEntry<TApi> | null {
	const { row, key, dataVersion } = read;
	const parsed = parseCacheRow<TApi>(row, ttlMs, now);
	if (parsed === "corrupt" && row) {
		// Fail closed on corrupt header provenance: treating malformed
		// markers as empty could return a model with required credentials
		// silently absent. Current-schema rows never persist headers, so the
		// rejected payload needs no secure scrub. The row is deleted only if
		// it is still the one read: a write since then replaced it.
		runModelCacheDb(read.resolvedPath, read.shared, db =>
			db.run("DELETE FROM model_cache WHERE provider_id = ? AND updated_at = ? AND models_hash = ?", [
				providerId,
				row.updated_at,
				row.models_hash,
			]),
		);
	}
	const entry = parsed === "corrupt" ? null : parsed;
	let meta: CacheRowMeta | null = null;
	if (entry !== null && row !== null) {
		// Drop the payload so the memo never pins the multi-MB `models` string.
		const { models: _models, ...rowScalars } = row;
		meta = rowScalars;
	}
	// A write from this process since the read cleared the memo; this parse is of the row before it.
	if (read.generation === readRowGeneration) {
		rememberReadRow(key, { dataVersion, meta, entry: entry as CacheEntry<Api> | null });
	}
	return entry;
}

function rememberReadRow(key: string, read: ReadRowCacheEntry): void {
	if (readRowCache.size >= READ_ROW_CACHE_MAX) readRowCache.clear();
	readRowCache.set(key, read);
}

function queryRow<T>(db: Database, sql: string, providerId: string): T | null {
	const stmt = db.query<T, [string]>(sql);
	try {
		return stmt.get(providerId);
	} finally {
		stmt.finalize();
	}
}

/**
 * Whether two rows carry the same payload record and list mark (refresh side-row columns
 * excluded). Payloads compare by `models_hash`; rows without one never match.
 */
function cacheRowsEqual(left: CacheRowMeta, right: CacheRowMeta): boolean {
	return (
		left.version === right.version &&
		left.materialization_policy === right.materialization_policy &&
		left.updated_at === right.updated_at &&
		left.authoritative === right.authoritative &&
		left.static_fingerprint === right.static_fingerprint &&
		left.header_omitted_model_ids === right.header_omitted_model_ids &&
		left.unrestorable_header_model_ids === right.unrestorable_header_model_ids &&
		left.header_restore_version === right.header_restore_version &&
		left.listed_mark === right.listed_mark &&
		left.listed_payload_updated_at === right.listed_payload_updated_at &&
		left.models_hash !== "" &&
		left.models_hash === right.models_hash
	);
}

/**
 * Whether a successful listing stands behind the row, by its `model_cache_listed` mark, which
 * only this binary's writes set (`writeModelCacheSteps`).
 * - A 1 holds through every write by a binary without the mark, which rewrites only the payload
 *   row: the key had a list, and such a write cannot erase it.
 * - A 0 holds only while it names the row's payload. Once another binary rewrote the payload,
 *   as with no mark at all, the row counts as listed when its payload is authoritative: only
 *   a successful listing writes an authoritative payload, and a fallback snapshot is not one.
 */
function rowListed(
	row: Pick<CacheRowMeta, "listed_mark" | "listed_payload_updated_at" | "updated_at" | "authoritative">,
): boolean {
	if (row.listed_mark === 1) return true;
	if (row.listed_mark === 0 && row.listed_payload_updated_at === row.updated_at) return false;
	return row.authoritative === 1;
}

/** Effective freshness/authority: the side row wins while it refers to this payload. */
function rowState(row: StoredRowState): { updatedAt: number; authoritative: boolean } {
	if (
		row.refresh_updated_at !== null &&
		row.refresh_payload_updated_at === row.updated_at &&
		row.refresh_authoritative !== null
	) {
		return { updatedAt: row.refresh_updated_at, authoritative: row.refresh_authoritative === 1 };
	}
	return { updatedAt: row.updated_at, authoritative: row.authoritative === 1 };
}

function withRowState<TApi extends Api>(entry: CacheEntry<TApi>, row: StoredRowState): CacheEntry<TApi> {
	const { updatedAt, authoritative } = rowState(row);
	return entry.updatedAt === updatedAt && entry.authoritative === authoritative
		? entry
		: { ...entry, updatedAt, authoritative };
}

function parseCacheRow<TApi extends Api>(
	row: CacheRow | null,
	ttlMs: number,
	now: () => number,
): CacheEntry<TApi> | null | "corrupt" {
	if (!row || row.version !== CACHE_SCHEMA_VERSION || row.materialization_policy !== materializationPolicy()) {
		return null;
	}
	const models = parseMaterializedModels<TApi>(row.models);
	const headerOmittedModelIds = parseModelIds(row.header_omitted_model_ids);
	const unrestorableHeaderModelIds = parseModelIds(row.unrestorable_header_model_ids);
	if (models === null || headerOmittedModelIds === null || unrestorableHeaderModelIds === null) return "corrupt";
	const { updatedAt, authoritative } = rowState(row);
	const ageMs = now() - updatedAt;
	const fresh = Number.isFinite(ageMs) && ageMs >= 0 && ageMs <= ttlMs;
	return {
		models,
		fresh,
		authoritative,
		payloadAuthoritative: row.authoritative === 1,
		listed: rowListed(row),
		updatedAt,
		headerOmittedModelIds,
		unrestorableHeaderModelIds,
		legacyHeaderRestoreMarkers: row.header_restore_version < HEADER_RESTORE_VERSION,
		staticFingerprint: row.static_fingerprint ?? "",
	};
}

/**
 * Persist a provider snapshot.
 *
 * When the stored payload (models, header provenance, fingerprint, schema and
 * materialization policy) is byte-identical, the multi-MB row is left alone and
 * only `model_cache_refresh` records the new freshness and authority; a write
 * that changes nothing at all is skipped. Every model persisted here is
 * validated with the reader's own predicate, so a row this writes is never
 * rejected (and deleted) by `readModelCache`. `listed` records in `model_cache_listed`
 * whether a successful listing stands behind the snapshot (`CacheEntry.listed`); undefined
 * leaves the mark as it is.
 */
export function writeModelCache<TApi extends Api>(
	providerId: string,
	updatedAt: number,
	models: Model<TApi>[],
	authoritative: boolean,
	staticFingerprint: string,
	dbPath?: string,
	staticHeaderSources: readonly Model<TApi>[] = [],
	restorableHeaderFallback?: Record<string, string>,
	listed?: boolean,
): void {
	try {
		runToCompletion(
			writeModelCacheSteps(
				providerId,
				updatedAt,
				models,
				authoritative,
				staticFingerprint,
				dbPath,
				staticHeaderSources,
				restorableHeaderFallback,
				undefined,
				listed,
			),
		);
	} catch {
		// Cache writes are best-effort; failures should not break model resolution.
	}
}

/**
 * {@link writeModelCache} for a pass that must not hold the event loop: it
 * validates the models in slices and returns to the loop before it serializes
 * the row and before the write transaction, which runs in one step.
 */
export async function writeModelCacheInSlices<TApi extends Api>(
	providerId: string,
	updatedAt: number,
	models: Model<TApi>[],
	authoritative: boolean,
	staticFingerprint: string,
	dbPath?: string,
	staticHeaderSources: readonly Model<TApi>[] = [],
	restorableHeaderFallback?: Record<string, string>,
	shouldWrite?: () => boolean,
	listed?: boolean,
): Promise<void> {
	try {
		await runInSlices(
			writeModelCacheSteps(
				providerId,
				updatedAt,
				models,
				authoritative,
				staticFingerprint,
				dbPath,
				staticHeaderSources,
				restorableHeaderFallback,
				shouldWrite,
				listed,
			),
		);
	} catch {
		// Cache writes are best-effort; failures should not break model resolution.
	}
}

/** The work of one cache write; each `yield` ends a unit that a sliced caller may return to the event loop after. */
function* writeModelCacheSteps<TApi extends Api>(
	providerId: string,
	updatedAt: number,
	models: Model<TApi>[],
	authoritative: boolean,
	staticFingerprint: string,
	dbPath: string | undefined,
	staticHeaderSources: readonly Model<TApi>[],
	restorableHeaderFallback: Record<string, string> | undefined,
	shouldWrite?: () => boolean,
	listed?: boolean,
): Generator<void, void, undefined> {
	const headerOmittedModelIds: string[] = [];
	const unrestorableHeaderModelIds: string[] = [];
	const cachedModels: PersistedModel<TApi>[] = [];
	const rejectedModelIds: string[] = [];
	const staticById = new Map(staticHeaderSources.map(model => [model.id, model]));
	for (const model of models) {
		yield;
		const cachedModel = toCachedModel(model);
		if (!isMaterializedModel(cachedModel)) {
			// One unreadable model must not make the whole row fail
			// validation on read (which deletes it and refetches forever).
			rejectedModelIds.push(model.id);
			continue;
		}
		if (hasModelHeaders(model)) {
			headerOmittedModelIds.push(model.id);
			// Synthesized variants (e.g. Copilot `-1m`) have no same-id static
			// entry; their headers come from the `requestModelId` base. Match
			// against that source too, else they are wrongly flagged
			// unrestorable and dropped on the next offline read (#6037, #6284).
			const staticHeaderSource =
				staticById.get(model.id) ?? (model.requestModelId ? staticById.get(model.requestModelId) : undefined);
			// A model with no static source is still restorable when its live
			// headers equal a trusted provider-wide fallback that the reader can
			// re-derive without persisting it. This keeps reference-less models
			// with constant or configured headers alive offline.
			const matchesStatic = model.resolveHeaders
				? staticHeaderSource?.resolveHeaders === model.resolveHeaders
				: staticHeaderSource
					? headersEqual(model.headers, staticHeaderSource.headers)
					: headersEqual(model.headers, restorableHeaderFallback);
			if (!matchesStatic) {
				unrestorableHeaderModelIds.push(model.id);
			}
		}
		cachedModels.push(cachedModel);
	}
	if (rejectedModelIds.length > 0) {
		logger.debug("model cache skipped models that would fail cache validation", {
			provider: providerId,
			models: rejectedModelIds,
		});
	}
	yield;
	const policy = materializationPolicy();
	const authoritativeFlag = authoritative ? 1 : 0;
	const listedFlag = listed === undefined ? undefined : listed ? 1 : 0;
	const serializedHeaderOmitted = JSON.stringify(headerOmittedModelIds);
	const serializedUnrestorable = JSON.stringify(unrestorableHeaderModelIds);
	const serializedModels = JSON.stringify(cachedModels);
	yield;
	// Length prefix: a collision would also need an equal payload size.
	const modelsHash = `${serializedModels.length.toString(36)}:${Bun.hash(serializedModels).toString(36)}`;
	yield;
	// Ownership may change during any of the preceding slices. Check in the
	// same synchronous step as the transaction, not merely before serialization.
	if (shouldWrite && !shouldWrite()) return;
	// A commit on the shared connection leaves its own `PRAGMA data_version`
	// unchanged, so drop the read memo in the step that writes: a reader may
	// have memoized the old row while this write was in slices.
	invalidateReadRow(providerId, dbPath);
	withModelCacheDb(dbPath, db => {
		const outcome = db
			.transaction((): "skipped" | "refreshed" | "written" => {
				const matchStmt = db.prepare<
					StoredRowState,
					[string, number, string, string, string, string, number, string]
				>(
					`SELECT m.updated_at, m.authoritative,
						r.payload_updated_at AS refresh_payload_updated_at,
						r.updated_at AS refresh_updated_at,
						r.authoritative AS refresh_authoritative
					FROM model_cache m
					LEFT JOIN model_cache_refresh r ON r.provider_id = m.provider_id
					WHERE m.provider_id = ? AND m.version = ? AND m.materialization_policy = ?
						AND m.static_fingerprint = ? AND m.header_omitted_model_ids = ?
						AND m.unrestorable_header_model_ids = ? AND m.header_restore_version = ? AND m.models_hash = ?`,
				);
				let stored: StoredRowState | null;
				try {
					stored = matchStmt.get(
						providerId,
						CACHE_SCHEMA_VERSION,
						policy,
						staticFingerprint,
						serializedHeaderOmitted,
						serializedUnrestorable,
						HEADER_RESTORE_VERSION,
						modelsHash,
					);
				} finally {
					matchStmt.finalize();
				}
				let outcome: "skipped" | "refreshed" | "written";
				if (stored) {
					const state = rowState(stored);
					if (state.updatedAt === updatedAt && state.authoritative === authoritative) {
						outcome = "skipped";
					} else {
						db.run(
							`INSERT INTO model_cache_refresh (provider_id, payload_updated_at, updated_at, authoritative)
							VALUES (?, ?, ?, ?)
							ON CONFLICT(provider_id) DO UPDATE SET
								payload_updated_at = excluded.payload_updated_at,
								updated_at = excluded.updated_at,
								authoritative = excluded.authoritative`,
							[providerId, stored.updated_at, updatedAt, authoritativeFlag],
						);
						outcome = "refreshed";
					}
				} else {
					db.run(
						`INSERT OR REPLACE INTO model_cache (
							provider_id, version, materialization_policy, updated_at, authoritative, static_fingerprint,
							header_omitted_model_ids, unrestorable_header_model_ids,
							header_restore_version, models_hash, models
						) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
						[
							providerId,
							CACHE_SCHEMA_VERSION,
							policy,
							updatedAt,
							authoritativeFlag,
							staticFingerprint,
							serializedHeaderOmitted,
							serializedUnrestorable,
							HEADER_RESTORE_VERSION,
							modelsHash,
							serializedModels,
						],
					);
					db.run("DELETE FROM model_cache_refresh WHERE provider_id = ?", [providerId]);
					outcome = "written";
				}
				// The mark names the payload row it describes (`rowListed`); an unchanged mark is left alone.
				if (listedFlag !== undefined) {
					db.run(
						`INSERT INTO model_cache_listed (provider_id, payload_updated_at, listed)
						VALUES (?, ?, ?)
						ON CONFLICT(provider_id) DO UPDATE SET
							payload_updated_at = excluded.payload_updated_at,
							listed = excluded.listed
						WHERE payload_updated_at IS NOT excluded.payload_updated_at OR listed IS NOT excluded.listed`,
						[providerId, stored ? stored.updated_at : updatedAt, listedFlag],
					);
				}
				return outcome;
			})
			.immediate();
		if (outcome === "skipped") {
			writeStats.skippedWrites++;
		} else if (outcome === "refreshed") {
			writeStats.refreshWrites++;
		} else {
			writeStats.payloadWrites++;
			writeStats.payloadBytes += serializedModels.length;
			if (recentPayloadProviders.length >= RECENT_PAYLOAD_PROVIDERS_MAX) recentPayloadProviders.shift();
			recentPayloadProviders.push(providerId);
		}
	});
}
