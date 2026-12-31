import { Database as BunDatabase, type DatabaseOptions } from "bun:sqlite";
import { guardSqliteOpen } from "./sqlite-guard";

export type { SQLQueryBindings, Statement } from "bun:sqlite";
export { requireSqliteLocksForDsn, SqliteLegacyConnectionError, SqliteLockProtectionError } from "./sqlite-guard";

/** A Bun database whose persistent connections never fall back to POSIX locks on Linux. */
export class Database extends BunDatabase {
	constructor(filename?: string, options?: number | DatabaseOptions) {
		guardSqliteOpen(filename);
		super(filename, options);
	}

	static override open(filename: string, options?: number | DatabaseOptions): Database {
		return new Database(filename, options);
	}

	static override deserialize(
		serialized: NodeJS.TypedArray | ArrayBufferLike,
		options?: boolean | { readonly?: boolean; strict?: boolean; safeIntegers?: boolean },
	): Database {
		guardSqliteOpen();
		return BunDatabase.deserialize(serialized, typeof options === "boolean" ? { readonly: options } : options);
	}
}
