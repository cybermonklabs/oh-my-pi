import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { observeLinuxRecordLocks } from "../../coding-agent/test/fixtures/linux-record-locks";
import type * as Native from "../native/index.js";

const cases = [
	"cat",
	"redirection",
	"grep",
	"grep recursive",
	"rg",
	"rg recursive",
	"native grep file",
	"native grep tree",
	"native glob ignore",
	"provider redirect",
	"rsync operator read",
	"rsync source read",
] as const;
type Mode = (typeof cases)[number];

function holdReadLock(db: Database): void {
	db.run("CREATE TABLE entries (value TEXT)");
	db.run("INSERT INTO entries VALUES ('read-witness')");
	db.run("BEGIN");
	assert.deepEqual(db.query("SELECT value FROM entries").get(), { value: "read-witness" });
}

async function runCase(mode: Mode): Promise<void> {
	const cwd = await mkdtemp(join(tmpdir(), "pi-native-legacy-read-"));
	try {
		const legacyPath = join(cwd, "legacy", "store");
		const freshPath = join(cwd, "fresh", "store");
		const ordinaryPath = join(cwd, "ordinary", "store");
		for (const dir of ["legacy", "fresh", "ordinary", "ignore"]) await mkdir(join(cwd, dir));
		await writeFile(ordinaryPath, "read-witness\n");
		await writeFile(join(cwd, "ignore", "visible.txt"), "ordinary\n");
		if (mode === "rsync operator read") {
			await mkdir(join(cwd, "source"));
			await writeFile(join(cwd, "source", "read-witness"), "ordinary\n");
		}
		using legacy = new Database(legacyPath);
		holdReadLock(legacy);
		const before = await observeLinuxRecordLocks(legacyPath);
		assert.ok(before.length > 0 && before.every(lock => lock.ownerPid === process.pid), "expected a live POSIX lock");

		// No addon may install the process-wide shim before the legacy open.
		const override = process.env.SQLITE_LOCK_TEST_ADDON;
		const native: typeof Native = override ? require(override) : await import("../native/index.js");
		assert.equal(native.ensureSqliteOfdLocks(), true);
		using fresh = new Database(freshPath);
		holdReadLock(fresh);
		const freshBefore = await observeLinuxRecordLocks(freshPath);
		assert.ok(freshBefore.length > 0 && freshBefore.every(lock => lock.ownerPid === -1), "expected a live OFD lock");

		if (mode === "native grep file" || mode === "native grep tree") {
			const scan = (path: string, dir: string) =>
				native.grep({
					pattern: "read-witness",
					path: mode === "native grep file" ? path : join(cwd, dir),
					gitignore: false,
				});
			const blocked = await scan(legacyPath, "legacy");
			assert.deepEqual(await observeLinuxRecordLocks(legacyPath), before, mode);
			assert.equal(blocked.filesSearched, 0);
			assert.deepEqual(blocked.matches, []);
			const ordinary = await scan(ordinaryPath, "ordinary");
			assert.equal(ordinary.filesSearched, 1);
			assert.deepEqual(
				ordinary.matches.map(match => match.line),
				["read-witness"],
			);
			assert.equal((await scan(freshPath, "fresh")).filesSearched, 1);
		} else if (mode === "native glob ignore") {
			const ignorePath = join(cwd, "ignore", ".ignore");
			await link(legacyPath, ignorePath);
			const scan = () => native.glob({ pattern: "*.txt", path: join(cwd, "ignore"), gitignore: true });
			assert.deepEqual(
				(await scan()).matches.map(match => match.path),
				["visible.txt"],
			);
			assert.deepEqual(await observeLinuxRecordLocks(legacyPath), before, mode);
			await writeFile(join(cwd, "ordinary", "visible.txt"), "ordinary\n");
			await writeFile(join(cwd, "ordinary", ".ignore"), "visible.txt\n");
			assert.deepEqual(
				(await native.glob({ pattern: "*.txt", path: join(cwd, "ordinary"), gitignore: true })).matches,
				[],
			);
		} else {
			const session = new native.Shell({ sessionEnv: { PATH: "/nonexistent", LC_ALL: "C" } });
			const run = async (dir: string, local: string) => {
				let output = "";
				const commands = {
					cat: `cat ${dir}/store >/dev/null`,
					redirection: `cat <${dir}/store >/dev/null`,
					grep: `grep -al read-witness ${dir}/store`,
					"grep recursive": `grep -Ral read-witness ${dir}`,
					rg: `rg -al read-witness ${dir}/store`,
					"rg recursive": `rg -al read-witness ${dir}`,
					"provider redirect": "cat fixture://store >/dev/null",
					"rsync operator read": `rsync --files-from=${dir}/store source/ ${dir}-copy/`,
					"rsync source read": `rsync ${dir}/store ${dir}-copy`,
				};
				const filesystem =
					mode === "provider redirect"
						? { nativeLocalPaths: true, handler: async () => ({ local, readonly: true }) }
						: undefined;
				const result = await session.run(
					{ command: commands[mode], cwd, timeoutMs: 3000, filesystem },
					(_error, chunk) => {
						output += chunk;
					},
				);
				return { exitCode: result.exitCode, output };
			};
			const blocked = await run("legacy", legacyPath);
			assert.deepEqual(await observeLinuxRecordLocks(legacyPath), before, mode);
			assert.notEqual(blocked.exitCode, 0, blocked.output);
			assert.match(blocked.output, /Device or resource busy/);
			for (const [dir, path] of [
				["ordinary", ordinaryPath],
				["fresh", freshPath],
			] as const) {
				// A SQLite database is not a valid --files-from list. The data
				// source case covers a shimmed SQLite connection with rsync.
				if (mode === "rsync operator read" && dir === "fresh") continue;
				const allowed = await run(dir, path);
				assert.equal(allowed.exitCode, 0, allowed.output);
				if (mode.startsWith("grep") || mode.startsWith("rg")) assert.ok(allowed.output.includes(`${dir}/store`));
			}
		}
		assert.deepEqual(await observeLinuxRecordLocks(freshPath), freshBefore);
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
}

if (process.argv[2] === "--sqlite-read-worker") {
	const mode = cases.find(mode => mode === process.argv[3]);
	assert.ok(mode);
	await runCase(mode);
} else {
	// The subprocess runs this file without the test runner.
	const { expect, test } = await import("bun:test");
	for (const mode of cases) {
		test.skipIf(process.platform !== "linux")(
			`native ${mode} cannot release a pre-shim SQLite lock`,
			async () => {
				const child = Bun.spawn([process.execPath, import.meta.path, "--sqlite-read-worker", mode], {
					stdout: "pipe",
					stderr: "pipe",
				});
				const [status, stdout, stderr] = await Promise.all([
					child.exited,
					child.stdout.text(),
					child.stderr.text(),
				]);
				expect(status, `${stdout}\n${stderr}`).toBe(0);
			},
			30_000,
		);
	}
}
