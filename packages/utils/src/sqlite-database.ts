import { Database as BunDatabase, type DatabaseOptions } from "bun:sqlite";
import { ensureSqliteOfdLocks, heldFileKind } from "@oh-my-pi/pi-natives/sqlite-locks";
import { type GuardFileKind, HeldFileError, HeldSqliteRawReadError } from "./held-file";

export type { SQLQueryBindings, Statement } from "bun:sqlite";

export class SqliteLockProtectionError extends HeldFileError {
	constructor(
		filename: string,
		message: string,
		options?: ErrorOptions,
		refusal?: { code: string; kind: GuardFileKind },
	) {
		super(message, { path: filename, code: refusal?.code ?? "ENOTSUP", kind: refusal?.kind }, options);
	}
}

export class SqliteLegacyConnectionError extends SqliteLockProtectionError {
	constructor(filename: string, label: string, kind: GuardFileKind) {
		const explanation =
			kind === "unknown"
				? "the SQLite lock check could not establish that opening it is safe."
				: "this process may have opened it before SQLite lock protection was installed. Close those connections and retry.";
		super(filename, `Cannot open SQLite database "${label}": ${explanation}`, undefined, {
			code: "SQLITE_IOERR_LOCK",
			kind,
		});
	}
}

/** Protect a Bun SQL SQLite connection before its constructor can open the file. */
export function requireSqliteLocksForDsn(dsn: string): void {
	if (process.platform !== "linux") return;
	const url = dsn.trim();
	const prefix = /^(?:sqlite|file):(?:\/\/)?/i.exec(url)?.[0];
	if (url !== ":memory:" && !prefix) return;
	const [target = ""] = url.split("?", 1);
	if (!prefix || target.toLowerCase() === "sqlite:memory") {
		requireSqliteLocks(":memory:", "session storage");
		return;
	}
	// Match Bun.SQL's filename handling, including decoding file URLs.
	let filename = target.slice(prefix.length);
	if (prefix.toLowerCase() === "file://") {
		try {
			filename = Bun.fileURLToPath(target);
		} catch {
			// Bun.SQL uses the text after file:// when it is not a file URL.
		}
	}
	filename = filename.trim();
	requireSqliteLocks(filename, "session storage");
	assertNoLegacyConnection(filename, "session storage");
}

function requireSqliteLocks(filename: string, label = filename): void {
	if (process.platform !== "linux") return;
	let cause: unknown;
	try {
		if (ensureSqliteOfdLocks()) return;
	} catch (error) {
		cause = error;
	}
	throw new SqliteLockProtectionError(
		filename,
		`Cannot open SQLite database "${label}": open-file-description lock protection is unavailable. Use a supported Bun build and rebuild the Oh My Pi native addon.`,
		{ cause },
	);
}

function assertNoLegacyConnection(filename: string, label: string): void {
	if (process.platform !== "linux" || !filename || filename === ":memory:") return;
	// SQLite can reuse a legacy WAL index without a lock call on the new database descriptor.
	const kind = heldFileKind(filename, true);
	if (!kind) return;
	if (kind === "probe-denied") throw new HeldSqliteRawReadError(filename, kind);
	throw new SqliteLegacyConnectionError(filename, label, kind);
}

/** A Bun database whose persistent connections never fall back to POSIX locks on Linux. */
export class Database extends BunDatabase {
	constructor(filename?: string, options?: number | DatabaseOptions) {
		// An in-memory connection can still ATTACH files. Install before
		// any connection is usable, not just when opening its main database.
		requireSqliteLocks(filename ?? ":memory:");
		if (typeof filename === "string") assertNoLegacyConnection(filename.trim(), filename);
		super(filename, options);
	}

	static override open(filename: string, options?: number | DatabaseOptions): Database {
		return new Database(filename, options);
	}

	static override deserialize(
		serialized: NodeJS.TypedArray | ArrayBufferLike,
		options?: boolean | { readonly?: boolean; strict?: boolean; safeIntegers?: boolean },
	): Database {
		requireSqliteLocks(":memory:");
		return BunDatabase.deserialize(serialized, typeof options === "boolean" ? { readonly: options } : options);
	}
}
