import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { dbPath } from "./config";
import { expiryMs, normalizeExpiry } from "./util/datetime";

/**
 * `Database.prototype.function(name, options, fn)` of bun:sqlite, which registers a SQL
 * function on one connection. Bun 1.4.4 (this package's `engines.bun`) ships it; @types/bun
 * 1.4.2 does not declare it yet.
 */
type DatabaseWithFunctions = Database & {
	function(name: string, options: { deterministic?: boolean }, fn: (value: unknown) => string | number | null): void;
};

/** Connections the expiry functions are registered on. */
const expiryFunctionConnections = new WeakSet<Database>();

/**
 * SQL functions over a stored memory expiry, by `normalizeExpiry`'s policy and its parser:
 * - `mnemopi_expiry_ms(value)`: the instant in ms; NULL for NULL; 0 (long past) for a value
 *   that does not parse, so it counts as expired;
 * - `mnemopi_normalize_expiry(value)`: the stored form `normalizeExpiry` writes.
 * Every expiry comparison in SQL goes through `mnemopi_expiry_ms` (beam/source-lifecycle.ts).
 * Registers once per connection. `openDatabase` and `initBeam` call it; so does each exported
 * function or class that runs an expiry predicate on a connection it was given, so a caller's
 * own connection works too.
 */
export function registerExpiryFunctions(db: Database): void {
	if (expiryFunctionConnections.has(db)) return;
	const withFunctions = db as DatabaseWithFunctions;
	withFunctions.function("mnemopi_expiry_ms", { deterministic: true }, value => {
		if (value === null || value === undefined) return null;
		const ms = expiryMs(String(value));
		return Number.isNaN(ms) ? 0 : ms;
	});
	withFunctions.function("mnemopi_normalize_expiry", { deterministic: true }, value =>
		value === null || value === undefined ? null : normalizeExpiry(String(value)),
	);
	expiryFunctionConnections.add(db);
}

export type SqlitePageSize = number | "os";

const MIN_SQLITE_PAGE_SIZE = 512;
const MAX_SQLITE_PAGE_SIZE = 65536;
let detectedSystemPageSize: number | null | undefined;

function isValidPageSize(size: number): boolean {
	return (
		Number.isInteger(size) &&
		size >= MIN_SQLITE_PAGE_SIZE &&
		size <= MAX_SQLITE_PAGE_SIZE &&
		(size & (size - 1)) === 0
	);
}

function detectSystemPageSize(): number | undefined {
	if (detectedSystemPageSize !== undefined) return detectedSystemPageSize ?? undefined;
	try {
		const proc = Bun.spawnSync(["getconf", "PAGE_SIZE"], { stdout: "pipe" });
		if (proc.exitCode === 0) {
			const size = Number(proc.stdout.toString().trim());
			if (isValidPageSize(size)) {
				detectedSystemPageSize = size;
				return size;
			}
		}
	} catch {
		/* fall through */
	}
	detectedSystemPageSize = null;
	return undefined;
}

function configuredPageSize(): SqlitePageSize | undefined {
	const raw = process.env.MNEMOPI_DB_PAGE_SIZE?.trim();
	if (!raw) return undefined;
	if (raw.toLowerCase() === "os") return "os";
	const size = Number(raw);
	return isValidPageSize(size) ? size : undefined;
}

function resolvePageSize(requested?: SqlitePageSize): number | undefined {
	const pageSize = requested ?? configuredPageSize();
	if (pageSize === "os") return detectSystemPageSize();
	return pageSize !== undefined && isValidPageSize(pageSize) ? pageSize : undefined;
}

function applyPageSize(db: Database, path: DatabasePath, requested?: SqlitePageSize): void {
	if (path === ":memory:") return;
	const pageSize = resolvePageSize(requested);
	if (pageSize !== undefined) db.exec(`PRAGMA page_size=${pageSize}`);
}

export type DatabasePath = string | ":memory:";

export interface OpenDatabaseOptions {
	readonly create?: boolean;
	readonly readwrite?: boolean;
	readonly strict?: boolean;
	readonly loadExtension?: string | readonly string[];
	readonly pragmas?: boolean;
	readonly pageSize?: SqlitePageSize;
}

interface TxState {
	depth: number;
}

const TX_STATE = Symbol("mnemopi.txState");

type TxDatabase = Database & { [TX_STATE]?: TxState };
type ExtensionDatabase = Database & { loadExtension(path: string): void };

export function openDatabase(path: DatabasePath = dbPath(), options: OpenDatabaseOptions = {}): Database {
	if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
	const db = new Database(path, {
		create: options.create ?? true,
		readwrite: options.readwrite ?? true,
		strict: options.strict ?? true,
	});
	if (options.pragmas !== false) enablePragmas(db, path, options.pageSize);
	else if (options.readwrite !== false) applyPageSize(db, path, options.pageSize);
	if (options.loadExtension !== undefined) loadExtensions(db, options.loadExtension);
	registerExpiryFunctions(db);
	return db;
}

export function enablePragmas(db: Database, path?: DatabasePath, pageSize?: SqlitePageSize): void {
	db.exec("PRAGMA foreign_keys=ON");
	db.exec("PRAGMA busy_timeout=5000");
	if (path !== ":memory:") {
		applyPageSize(db, path ?? dbPath(), pageSize);
		// WAL keeps every commit across a process crash without syncing it. NORMAL syncs the WAL only
		// when a new WAL starts and at checkpoints (the default FULL synced it on every commit), as
		// omp's other stores do. A power loss can drop the newest commits, never corrupt the bank.
		// Only under WAL: a database that cannot use it (an in-memory one) keeps SQLite's default.
		const journal = db.query<{ journal_mode: string }, []>("PRAGMA journal_mode=WAL").get();
		if (journal?.journal_mode === "wal") db.exec("PRAGMA synchronous=NORMAL");
	}
}

export function loadExtensions(db: Database, extensions: string | readonly string[]): void {
	if (typeof extensions === "string") {
		if (extensions) (db as ExtensionDatabase).loadExtension(extensions);
		return;
	}
	for (const extension of extensions) {
		if (extension) (db as ExtensionDatabase).loadExtension(extension);
	}
}

/** Opens a transaction this helper owns with `begin` and marks `db` as inside it. */
function beginOwnedTransaction(db: TxDatabase, begin: "BEGIN DEFERRED" | "BEGIN IMMEDIATE"): TxState {
	db.exec(begin);
	const state = { depth: 1 };
	db[TX_STATE] = state;
	return state;
}

/** Rolls back an owned transaction, keeping the caller's error when SQLite already ended it. */
function rollbackOwnedTransaction(db: Database, state: TxState): void {
	state.depth = 0;
	try {
		db.exec("ROLLBACK");
	} catch {
		// Preserve the original error; rollback can fail if SQLite already closed the transaction.
	}
}

export function transaction<T>(db: Database, fn: () => T): T {
	return runTransaction(db, fn, "BEGIN DEFERRED");
}

/**
 * {@link transaction}, but it takes the write lock as it begins (`BEGIN IMMEDIATE`, waiting up to the busy timeout),
 * for work that reads and then writes: what `fn` reads stays true until it commits, since no other connection commits
 * in between. A deferred one that read first cannot take the lock once another process committed meanwhile, and fails
 * with `database is locked` at once. Nested in another transaction it joins that one.
 */
export function immediateTransaction<T>(db: Database, fn: () => T): T {
	return runTransaction(db, fn, "BEGIN IMMEDIATE");
}

function runTransaction<T>(db: Database, fn: () => T, begin: "BEGIN DEFERRED" | "BEGIN IMMEDIATE"): T {
	const txDb = db as TxDatabase;
	const state = txDb[TX_STATE];
	if (state !== undefined && state.depth > 0) {
		state.depth++;
		try {
			return fn();
		} finally {
			state.depth--;
		}
	}
	// Caller-owned Bun/SQLite transactions already batch these writes; do not
	// commit or roll them back from this helper.
	if (db.inTransaction) return fn();
	const owned = beginOwnedTransaction(txDb, begin);
	try {
		const result = fn();
		owned.depth = 0;
		db.exec("COMMIT");
		return result;
	} catch (error) {
		rollbackOwnedTransaction(db, owned);
		throw error;
	} finally {
		delete txDb[TX_STATE];
	}
}

export function closeQuietly(db: Database | undefined | null): void {
	if (db === undefined || db === null) return;
	try {
		db.close();
	} catch {
		// Best-effort cleanup.
	}
}
