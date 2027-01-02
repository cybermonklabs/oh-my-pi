import { Database } from "bun:sqlite";
import { deepStrictEqual, notStrictEqual, strictEqual, throws } from "node:assert/strict";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Shell } from "@oh-my-pi/pi-natives";
import { heldFileKind } from "@oh-my-pi/pi-natives/sqlite-locks";
import { assertNotHeldOpen, assertSqliteRawReadSafe } from "@oh-my-pi/pi-utils/held-file";
import { observeLinuxRecordLocks } from "./linux-record-locks";

// Run with the native addon for the revision under test, from the repository root:
// unshare -Ur -m sh -c 'mount -t tmpfs -o mode=000 tmpfs /proc/$$/fd && exec setpriv --bounding-set=-dac_override,-dac_read_search bun packages/coding-agent/test/fixtures/sqlite-proc-hidden.ts'

strictEqual(process.platform, "linux");
// The gVisor job denies the addon's opendir call via LD_PRELOAD; Bun's
// own directory reader does not use that libc entry point.
if (process.argv[2] !== "injected-opendir-failure") {
	throws(() => fs.readdirSync("/proc/self/fd"), { code: "EACCES" });
}
const directory = fs.mkdtempSync(join(tmpdir(), "omp-sqlite-proc-hidden-"));
const dbPath = join(directory, "legacy.db");
const walIndexPath = `${dbPath}-shm`;
try {
	// Do not install the shim: the parent must own POSIX locks before the probe.
	const db = new Database(dbPath);
	try {
		db.run("PRAGMA journal_mode = WAL");
		db.run("CREATE TABLE entries (value TEXT)");
		db.run("INSERT INTO entries VALUES ('live')");
		const before = await observeLinuxRecordLocks(dbPath, walIndexPath);
		for (const path of [dbPath, walIndexPath]) {
			notStrictEqual(before.filter(lock => lock.file === path && lock.ownerPid === process.pid).length, 0);
		}

		const ordinary = join(directory, "ordinary.db");
		fs.writeFileSync(ordinary, "not a SQLite header");
		const shell = new Shell({ sessionEnv: { PATH: "/nonexistent", LC_ALL: "C" } });
		const run = (command: string) => shell.run({ command, cwd: directory, timeoutMs: 15_000 }, () => {});
		strictEqual((await run("rsync ordinary.db copy && rm ordinary.db")).exitCode, 0);
		strictEqual(fs.readFileSync(join(directory, "copy"), "utf8"), "not a SQLite header");
		strictEqual(fs.existsSync(ordinary), false);
		strictEqual((await run("mkdir tree && cp copy tree/plain && rm -r tree")).exitCode, 0);
		strictEqual(fs.existsSync(join(directory, "tree")), false);
		notStrictEqual((await run("rm legacy.db")).exitCode, 0);
		notStrictEqual((await run("rsync legacy.db copy")).exitCode, 0);
		strictEqual(fs.readFileSync(join(directory, "copy"), "utf8"), "not a SQLite header");
		deepStrictEqual(await observeLinuxRecordLocks(dbPath, walIndexPath), before);
		fs.writeFileSync(ordinary, "not a SQLite header");
		// The old addon throws on this ordinary file solely because proc is hidden.
		assertNotHeldOpen(ordinary);
		assertSqliteRawReadSafe(ordinary);
		for (const path of [dbPath, walIndexPath]) {
			const refusal = { code: "EBUSY", path, kind: "unknown" };
			throws(() => assertNotHeldOpen(path), { ...refusal, reason: "fd-table-unreadable" });
			throws(() => assertSqliteRawReadSafe(path), refusal);
		}
		const closedPath = join(directory, "closed");
		const closed = new Database(closedPath);
		try {
			closed.run("CREATE TABLE entries (value TEXT)");
		} finally {
			closed.close();
		}
		throws(() => assertNotHeldOpen(closedPath), {
			code: "EBUSY",
			path: closedPath,
			kind: "unknown",
			reason: "fd-table-unreadable",
		});
		// Checking from a different process proves the parent did not release the locks.
		deepStrictEqual(await observeLinuxRecordLocks(dbPath, walIndexPath), before);

		const emptyPath = join(directory, "empty");
		using empty = new Database(emptyPath);
		empty.run("BEGIN EXCLUSIVE");
		strictEqual(fs.statSync(emptyPath).size, 0);
		const emptyLocks = await observeLinuxRecordLocks(emptyPath);
		notStrictEqual(emptyLocks.filter(lock => lock.ownerPid === process.pid).length, 0);
		throws(() => assertNotHeldOpen(emptyPath), { code: "EBUSY" });
		throws(() => assertSqliteRawReadSafe(emptyPath), { code: "EBUSY" });
		deepStrictEqual(await observeLinuxRecordLocks(emptyPath), emptyLocks);

		fs.chmodSync(ordinary, 0o200);
		strictEqual(heldFileKind(ordinary), null, "an unlocked write-only file stays writable");
		fs.chmodSync(ordinary, 0o000);
		strictEqual(heldFileKind(ordinary), "probe-denied", "target permission failures stay probe-denied");
	} finally {
		db.close();
	}
} finally {
	fs.rmSync(directory, { recursive: true, force: true });
}
console.log(
	"Hidden proc: ordinary files allowed; SQLite database, WAL index, and headerless locked file refused without releasing POSIX locks",
);
