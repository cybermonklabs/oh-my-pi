import { Database as BunDatabase } from "bun:sqlite";
import { deepStrictEqual, ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Database, SqliteLockProtectionError } from "@oh-my-pi/pi-utils/sqlite-database";
import { observeLinuxRecordLocks } from "./linux-record-locks";

const [mode, file] = process.argv.slice(2);
if (!file || mode === undefined) throw new Error("expected connection mode and database path");
using seed = new BunDatabase(":memory:");
const unshimmed = mode === "raw-control";
function connect(): BunDatabase {
	try {
		if (unshimmed) return new BunDatabase(":memory:");
		if (mode === "deserialize") return Database.deserialize(seed.serialize());
		return new Database(mode === "default" ? undefined : mode);
	} catch (error) {
		if (error instanceof SqliteLockProtectionError) process.exit(78);
		throw error;
	}
}
using db = connect();
db.run("ATTACH DATABASE ? AS attached", [file]);
db.run("CREATE TABLE attached.entries (value TEXT)");
db.run("INSERT INTO attached.entries VALUES ('attached')");
db.run("BEGIN IMMEDIATE");
// Independently inspect the attached inode while SQLite holds its writer lock.
const locks = await observeLinuxRecordLocks(file);
ok(
	locks.some(lock => lock.type === 1),
	"expected SQLite's write lock on the attached inode",
);
// Closing a second descriptor clears process-owned locks, but must leave
// open-file-description locks intact. gVisor can report an owner PID for
// a write conflict even when POSIX close semantics do not apply.
ok(readFileSync(file).subarray(0, 16).equals(Buffer.from("SQLite format 3\0")));
deepStrictEqual(await observeLinuxRecordLocks(file), unshimmed ? [] : locks);
db.run("ROLLBACK");
