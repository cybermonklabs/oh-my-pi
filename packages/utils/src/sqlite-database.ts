import { Database as BunDatabase, type DatabaseOptions } from "bun:sqlite";
import { ensureSqliteOfdLocks } from "@oh-my-pi/pi-natives/sqlite-locks";

export type { SQLQueryBindings, Statement } from "bun:sqlite";

export class SqliteLockProtectionError extends Error {}

/** Protect a Bun SQL SQLite connection before its constructor can open the file. */
export function requireSqliteLocksForDsn(dsn: string): void {
	const url = dsn.trim();
	if (url === ":memory:" || /^(?:sqlite|file):/i.test(url)) requireSqliteLocks("session storage");
}

function requireSqliteLocks(filename: string): void {
	if (process.platform !== "linux") return;
	let cause: unknown;
	try {
		if (ensureSqliteOfdLocks()) return;
	} catch (error) {
		cause = error;
	}
	throw new SqliteLockProtectionError(
		`Cannot open SQLite database "${filename}": open-file-description lock protection is unavailable. Use a supported Bun build and rebuild the Oh My Pi native addon.`,
		{ cause },
	);
}

/** A Bun database whose persistent connections never fall back to POSIX locks on Linux. */
export class Database extends BunDatabase {
	constructor(filename?: string, options?: number | DatabaseOptions) {
		// An in-memory connection can still ATTACH files. Install before
		// any connection is usable, not just when opening its main database.
		requireSqliteLocks(filename ?? ":memory:");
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
