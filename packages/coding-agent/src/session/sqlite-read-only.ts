/**
 * A SQLite session database opened so that it writes nothing: no row, no table, and no file beside the database.
 * `omp gc` without `--apply` opens its store this way (`resolveSessionStorage` with `readOnly`).
 *
 * `Bun.SQL` opened with `readonly` still makes files for a database in WAL mode: SQLite reads such a database
 * through its `-wal` and `-shm` files, and makes each one that is absent. This client is `bun:sqlite` opened through
 * a URI, which `Bun.SQL` does not pass to SQLite, in the mode the files beside the database allow:
 * - a `-wal` file that holds bytes, and a `-shm` file: `mode=ro&readonly_shm=1`. SQLite reads the `-shm` without
 *   writing it, or builds the WAL index in memory when no writer holds the `-shm`. (A connection of this process
 *   that already has the `-shm` open to write shares it with this one, which can then write its read mark there.)
 * - a `-wal` file that holds bytes, and no `-shm` file: SQLite cannot read the database without making the `-shm`,
 *   so the open refuses and makes nothing.
 * - any other database (no `-wal` file, or an empty one, in WAL mode or in rollback-journal mode): the database
 *   file holds every committed transaction, and is read `immutable=1`, without a lock and without the WAL, an open
 *   that cannot make a file. `mode=ro` can: another connection may switch the database to WAL mode after this one
 *   read its header and before its first statement, and SQLite then opens the WAL, making `-wal` and `-shm`. A
 *   writer that starts during the read (a checkpoint into the file, a rollback-journal commit, that switch) changes
 *   the file under it, so each statement fails when the file changed since the open. A rollback journal that holds
 *   an unfinished write (its header is there: a writer is committing, or one died mid-write) refuses the open,
 *   since the database file alone is not then a committed state.
 */
import { constants, Database, type SQLQueryBindings } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageResult,
	SqlSessionStorageTransaction,
} from "./sql-session-storage";

/** The first 8 bytes of a rollback journal that holds a write SQLite has not finished (its header). */
const JOURNAL_MAGIC = Buffer.from([0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7]);

/** Whether the rollback journal `file` holds an unfinished write: it starts with {@link JOURNAL_MAGIC}. */
function journalHoldsWrite(file: string): boolean {
	let fd: number;
	try {
		fd = fs.openSync(file, "r");
	} catch (err) {
		if (err instanceof Error && "code" in err && err.code === "ENOENT") return false;
		throw err;
	}
	const header = Buffer.alloc(JOURNAL_MAGIC.length);
	try {
		return fs.readSync(fd, header, 0, header.length, 0) === header.length && header.equals(JOURNAL_MAGIC);
	} finally {
		fs.closeSync(fd);
	}
}

/** The size of `file`, or `undefined` when it does not exist. */
function sizeIfPresent(file: string): number | undefined {
	try {
		return fs.statSync(file).size;
	} catch (err) {
		if (err instanceof Error && "code" in err && err.code === "ENOENT") return undefined;
		throw err;
	}
}

/** What identifies one state of a file's bytes: a write moves its size, modification time or change time. */
function fileState(file: string): string {
	const stat = fs.statSync(file, { bigint: true });
	return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

/**
 * Open the SQLite database `filename`, which exists, to read it without writing any file (see the module doc).
 * Throws, and makes nothing, when SQLite cannot read it without making its `-shm` file.
 */
export function openSqliteReadOnly(filename: string): SqlSessionStorageClient {
	const file = path.resolve(filename);
	const walBytes = sizeIfPresent(`${file}-wal`);
	let query: string;
	let immutableState: string | undefined;
	if (walBytes !== undefined && walBytes > 0) {
		if (sizeIfPresent(`${file}-shm`) === undefined) {
			throw new Error(
				`${file}-wal holds transactions and ${file}-shm is absent: SQLite cannot read the database without making ${file}-shm, and a dry run makes no file. Opening a session, or \`omp gc --apply\`, makes it.`,
			);
		}
		query = "mode=ro&readonly_shm=1";
	} else {
		// Read before the journal is: a write from here on, a switch to WAL mode too, fails the statement after it.
		const state = fileState(file);
		if (journalHoldsWrite(`${file}-journal`)) {
			throw new Error(
				`${file}-journal holds a write SQLite has not finished (a writer is committing, or one stopped mid-write): the database file alone is not a committed state, and a dry run makes no file and finishes no write. Run the dry run again once no session writes the database; opening a session, or \`omp gc --apply\`, finishes it.`,
			);
		}
		query = "immutable=1";
		immutableState = state;
	}
	const db = new Database(
		`${pathToFileURL(file).href}?${query}`,
		constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI,
	);
	const unsafe = async (sql: string, values: unknown[] = []): Promise<SqlSessionStorageResult> => {
		// The store binds only what `Bun.SQL` binds: text, numbers, bigints, booleans, bytes and null.
		const bindings = values as SQLQueryBindings[];
		const rows = db.query(sql).all(...bindings);
		// Checked after the statement: SQLite reads an immutable file without a lock, and keeps the pages it read.
		if (immutableState !== undefined && fileState(file) !== immutableState) {
			throw new Error(
				`${file} changed while it was read without a lock (it has no WAL file, so it is read as immutable): a writer started meanwhile. Nothing was written; run the dry run again once no session writes the database.`,
			);
		}
		return rows;
	};
	return {
		options: { adapter: "sqlite", filename: file },
		unsafe,
		async transaction(callback: (transaction: SqlSessionStorageTransaction) => Promise<void>): Promise<void> {
			await unsafe("BEGIN");
			try {
				await callback({ unsafe });
			} catch (err) {
				await unsafe("ROLLBACK").catch(() => undefined);
				throw err;
			}
			await unsafe("COMMIT");
		},
		async end(): Promise<void> {
			db.close();
		},
	};
}
