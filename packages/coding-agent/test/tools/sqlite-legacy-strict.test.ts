import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { chmodSync, constants, copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as sqliteLocks from "@oh-my-pi/pi-natives/sqlite-locks";
import { observeLinuxRecordLocks } from "../fixtures/linux-record-locks";

const cases = {
	compat: "compatibility install preserves a pre-install WAL connection",
	legacy: "strict install preserves a pre-install WAL connection",
	managed: "a new WAL connection keeps OFD locks after a raw read in a process with a legacy connection",
	"same-inode": "a new SQLite descriptor cannot take POSIX locks on a legacy inode in strict mode",
} as const;

type Mode = keyof typeof cases;
type LockApi = typeof sqliteLocks;

function seed(db: Database, wal: boolean): void {
	if (wal) db.run("PRAGMA journal_mode = WAL");
	db.run("CREATE TABLE entries (value TEXT)");
	db.run("INSERT INTO entries VALUES ('before')");
}

async function runCase(mode: Mode): Promise<void> {
	const directory = mkdtempSync(join(tmpdir(), "omp-sqlite-legacy-strict-"));
	try {
		const file = join(directory, "legacy.db");
		const wal = mode !== "same-inode";
		using legacy = new Database(file);
		seed(legacy, wal);
		if (!wal) {
			legacy.run("BEGIN");
			assert.deepEqual(legacy.query("SELECT value FROM entries").get(), { value: "before" });
		}
		const paths = wal ? [file, `${file}-shm`] : [file];
		const before = await observeLinuxRecordLocks(...paths);
		assert.deepEqual(
			before.map(lock => lock.file),
			paths,
			"the legacy connection must already hold SQLite locks",
		);
		assert.ok(
			before.every(lock => lock.ownerPid === process.pid),
			"the legacy locks must be POSIX locks",
		);

		// A fresh worker is necessary because the native syscall table is shared
		// by the whole process and never reset. Load the addon only after seeding.
		const addon = process.env.SQLITE_LOCK_TEST_ADDON;
		const locks: LockApi = addon ? require(addon) : sqliteLocks;
		assert.equal(mode === "compat" ? locks.installSqliteLockShim() : locks.ensureSqliteOfdLocks(), true);

		if (mode === "same-inode") {
			{
				using fresh = new Database(file);
				// The legacy reader only holds SHARED. A second connection can
				// normally reserve the inode to write, so strict must refuse it.
				assert.throws(() => fresh.run("BEGIN IMMEDIATE"), { code: "SQLITE_IOERR_LOCK" });
			}
			assert.deepEqual(await observeLinuxRecordLocks(file), before);
			legacy.run("ROLLBACK");
			assert.deepEqual(
				await observeLinuxRecordLocks(file),
				[],
				"the old descriptor must still release its POSIX lock",
			);
			return;
		}
		if (mode === "managed") {
			const managedPath = join(directory, "managed.db");
			using managed = new Database(managedPath);
			seed(managed, true);
			const managedPaths = [managedPath, `${managedPath}-shm`];
			const managedBefore = await observeLinuxRecordLocks(...managedPaths);
			assert.deepEqual(
				managedBefore.map(lock => lock.file),
				managedPaths,
			);
			assert.deepEqual(
				managedBefore.map(lock => lock.ownerPid),
				[-1, -1],
			);
			for (const path of managedPaths) assert.ok((await Bun.file(path).arrayBuffer()).byteLength > 0);
			assert.deepEqual(await observeLinuxRecordLocks(...managedPaths), managedBefore);
		} else {
			assert.deepEqual(legacy.query("SELECT count(*) AS n FROM entries").get(), { n: 1 });
			legacy.run("INSERT INTO entries VALUES ('after')");
			assert.deepEqual(legacy.query("SELECT count(*) AS n FROM entries").get(), { n: 2 });
		}
		assert.deepEqual(await observeLinuxRecordLocks(...paths), before);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

async function runWorker(executable: string, mode: string) {
	const child = Bun.spawn([executable, import.meta.path, "--sqlite-lock-worker", mode], {
		stdout: "pipe",
		stderr: "pipe",
	});
	const [status, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
	return { status, stdout, stderr };
}

if (process.argv[2] === "--sqlite-lock-worker") {
	const mode = process.argv[3];
	assert.ok(mode === "compat" || mode === "legacy" || mode === "managed" || mode === "same-inode");
	await runCase(mode);
} else {
	// The subprocess runs this file as a script, without the Bun test runner.
	const { expect, test } = await import("bun:test");
	for (const [mode, name] of Object.entries(cases)) {
		test.skipIf(process.platform !== "linux")(name, async () => {
			const result = await runWorker(process.execPath, mode);
			expect(result).toEqual({ status: 0, stdout: "", stderr: "" });
		});
	}
	test.skipIf(process.platform !== "linux")(
		"strict install finds the SQLite table when Bun's executable path contains spaces",
		async () => {
			const directory = mkdtempSync(join(tmpdir(), "omp-sqlite-bun-executable-"));
			try {
				for (const name of ["bun", "bun with spaces"]) {
					const executable = join(directory, name);
					copyFileSync(process.execPath, executable, constants.COPYFILE_FICLONE);
					chmodSync(executable, 0o700);
					const result = await runWorker(executable, "managed");
					expect({ name, ...result }).toEqual({ name, status: 0, stdout: "", stderr: "" });
				}
			} finally {
				rmSync(directory, { recursive: true, force: true });
			}
		},
		120_000,
	);
}
