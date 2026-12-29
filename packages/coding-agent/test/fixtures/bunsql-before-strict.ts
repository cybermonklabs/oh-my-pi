import { SQL } from "bun";
import { deepStrictEqual, rejects, strictEqual } from "node:assert/strict";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	resolveSessionStorage,
	SessionStorageConfigError,
} from "@oh-my-pi/pi-coding-agent/session/session-storage-config";
import { Database, requireSqliteLocksForDsn, SqliteLegacyConnectionError } from "@oh-my-pi/pi-utils/sqlite-database";
import { observeLinuxRecordLocks } from "./linux-record-locks";

const [, , directory, scheme, mode] = process.argv;
if (!directory || !scheme) throw new Error("expected a temporary directory and SQLite URL scheme");

const database = path.join(directory, mode === "legacy-wal" ? "sessions with spaces.db" : "sessions.db");
const dsn = mode === "legacy-wal" ? `${pathToFileURL(database).href}?mode=rwc` : `${scheme}://${database}`;
if (mode === "direct") {
	requireSqliteLocksForDsn(dsn);
	const first = new SQL(dsn);
	await first`CREATE TABLE entries (value TEXT)`;
	await first`INSERT INTO entries VALUES ('first')`;
	new Database(":memory:").close();
	const second = new SQL(dsn);
	const [entry] = await second`SELECT value FROM entries`;
	strictEqual(entry?.value, "first");
	await Promise.all([first.close(), second.close()]);
} else {
	const dsnFile = path.join(directory, "dsn");
	await Bun.write(dsnFile, dsn);
	const input = {
		settings: Settings.isolated(),
		env: { OMP_SESSION_STORAGE: "sql", OMP_SESSION_SQL_DSN_FILE: dsnFile },
	};
	if (mode === "legacy" || mode === "legacy-wal") {
		const legacy = new SQL(dsn);
		try {
			if (mode === "legacy-wal") await legacy`PRAGMA journal_mode = WAL`;
			strictEqual((await legacy`PRAGMA journal_mode`)[0]?.journal_mode, mode === "legacy-wal" ? "wal" : "delete");
			await legacy`CREATE TABLE witness (value TEXT)`;
			await legacy`INSERT INTO witness VALUES ('legacy connection survived')`;
			await legacy`BEGIN`;
			strictEqual((await legacy`SELECT value FROM witness`)[0]?.value, "legacy connection survived");
			const paths = mode === "legacy-wal" ? [database, `${database}-shm`] : [database];
			const locks = await observeLinuxRecordLocks(...paths);
			// SQLite may hold more than one lock range on a file (a WAL reader's read-mark slot varies).
			deepStrictEqual(new Set(locks.map(lock => lock.file)), new Set(paths));
			deepStrictEqual(new Set(locks.map(lock => lock.ownerPid)), new Set([process.pid]));
			await rejects(
				() => resolveSessionStorage(input),
				(error: unknown) => {
					if (!(error instanceof SessionStorageConfigError)) throw error;
					if (!(error.cause instanceof SqliteLegacyConnectionError)) throw error;
					strictEqual(error.cause.code, "SQLITE_IOERR_LOCK");
					return true;
				},
			);
			deepStrictEqual(await observeLinuxRecordLocks(...paths), locks);
			strictEqual((await legacy`SELECT value FROM witness`)[0]?.value, "legacy connection survived");
			await legacy`ROLLBACK`;
		} finally {
			await legacy.close();
		}
		const reopened = await resolveSessionStorage(input);
		const file = "/sessions/project/recovered.jsonl";
		const text = '{"type":"session","id":"recovered"}\n';
		await reopened.writeText(file, text);
		strictEqual(await reopened.readText(file), text);
		process.exit(0);
	}
	const first = await resolveSessionStorage(input);
	const sessionDir = "/sessions/project";
	const session = `${sessionDir}/a.jsonl`;
	const text = '{"type":"session","id":"a"}\n';
	await first.load?.({ dirs: [sessionDir] });
	first.writeTextSync(session, text);
	await first.drain();

	// A later guarded open must not leave the original session client on legacy locks.
	new Database(":memory:").close();
	const second = await resolveSessionStorage(input);
	strictEqual(await second.readText(session), text);
}
