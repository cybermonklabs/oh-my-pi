import { Database } from "bun:sqlite";
import { deepStrictEqual, ok, throws } from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { ensureSqliteOfdLocks } from "@oh-my-pi/pi-natives/sqlite-locks";
import { assertNotHeldOpen, assertSqliteRawReadSafe } from "@oh-my-pi/pi-utils/held-file";
import { observeLinuxRecordLocks } from "./linux-record-locks";

const [file, mode, scope] = process.argv.slice(2);
if (!file || (mode !== "wal" && mode !== "journal")) throw new Error("Expected a database path and sidecar mode");
if (scope !== "local" && !ensureSqliteOfdLocks()) {
	throw new Error("Could not require open-file-description locks in the SQLite holder");
}

const db = new Database(file);
try {
	db.run(mode === "wal" ? "PRAGMA journal_mode = WAL" : "PRAGMA journal_mode = DELETE");
	db.run("PRAGMA wal_autocheckpoint = 0");
	db.run("CREATE TABLE entries (value TEXT NOT NULL)");
	db.run("INSERT INTO entries VALUES ('checkpointed')");
	if (mode === "wal") {
		db.run("PRAGMA wal_checkpoint(TRUNCATE)");
		db.run("INSERT INTO entries VALUES ('committed in WAL')");
	} else {
		db.run("BEGIN IMMEDIATE");
		db.run("UPDATE entries SET value = 'uncommitted'");
	}
	if (scope === "local") {
		const sidecar = `${file}-${mode}`;
		const locks = await observeLinuxRecordLocks(file, sidecar);
		ok(locks.some(lock => lock.file === file && lock.ownerPid === process.pid));
		ok(locks.every(lock => lock.file !== sidecar));
		assertSqliteRawReadSafe(sidecar);
		ok((await readFile(sidecar)).length > 0);
		throws(() => assertNotHeldOpen(sidecar), { code: "EBUSY" });
		deepStrictEqual(await observeLinuxRecordLocks(file, sidecar), locks);
	} else {
		const rows = db.query("SELECT value FROM entries ORDER BY rowid");
		console.log(JSON.stringify(rows.all()));
		await new Response(Bun.stdin.stream()).text();
		if (mode === "journal") db.run("ROLLBACK");
		console.log(JSON.stringify(rows.all()));
	}
} finally {
	db.close();
}
