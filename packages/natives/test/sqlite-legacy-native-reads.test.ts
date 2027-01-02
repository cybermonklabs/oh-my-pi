import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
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
	"tracked removal",
	"eval touch snapshot",
	"eval gitignore snapshot",
	"eval gitfile snapshot",
	"eval commondir snapshot",
	"eval excludes snapshot",
	"eval Git config snapshot",
	"eval unused Git config snapshot",
] as const;
type Mode = (typeof cases)[number];

function holdReadLock(db: Database): void {
	db.run("CREATE TABLE entries (value TEXT)");
	db.run("INSERT INTO entries VALUES ('read-witness')");
	db.run("BEGIN");
	assert.deepEqual(db.query("SELECT value FROM entries").get(), { value: "read-witness" });
}

async function snapshotInChild(path: string) {
	const { dev, ino } = await stat(path, { bigint: true });
	// A read from this process would release the pre-shim connection's locks.
	const read = Bun.spawnSync(["/bin/cat", path]);
	assert.equal(read.exitCode, 0, read.stderr.toString());
	return { dev, ino, bytes: read.stdout };
}

async function runCase(mode: Mode, cwd: string): Promise<void> {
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

		if (
			mode === "eval touch snapshot" ||
			mode === "eval gitignore snapshot" ||
			mode === "eval gitfile snapshot" ||
			mode === "eval commondir snapshot" ||
			mode === "eval excludes snapshot" ||
			mode === "eval Git config snapshot" ||
			mode === "eval unused Git config snapshot"
		) {
			const git = Bun.spawnSync(["git", "init", "-q", cwd]);
			assert.equal(git.exitCode, 0, git.stderr.toString());
			if (mode === "eval unused Git config snapshot") {
				await mkdir(join(cwd, "home"), { recursive: true });
				await symlink(".gitconfig", join(cwd, "home", ".gitconfig"));
				await writeFile(join(cwd, "global-ignore"), "ignored.txt\n");
				await writeFile(join(cwd, "global.gitconfig"), `[core]\nexcludesFile = ${join(cwd, "global-ignore")}\n`);
			}
			const aliases = {
				"eval touch snapshot": undefined,
				"eval gitignore snapshot": join(cwd, ".gitignore"),
				"eval gitfile snapshot": join(cwd, "ordinary", ".git"),
				"eval commondir snapshot": join(cwd, ".git", "commondir"),
				"eval excludes snapshot": join(cwd, ".git", "info", "exclude"),
				"eval Git config snapshot": join(cwd, "global.gitconfig"),
				"eval unused Git config snapshot": undefined,
			} as const;
			const alias = aliases[mode];
			if (alias) {
				await rm(alias, { force: true });
				await link(legacyPath, alias);
			}
			try {
				const guarded = await native.TouchSession.snapshot(alias ? ordinaryPath : legacyPath);
				try {
					assert.deepEqual(await observeLinuxRecordLocks(legacyPath), before, mode);
				} finally {
					await guarded.close();
				}
			} finally {
				if (alias) await unlink(alias);
			}
			const ordinary = await native.TouchSession.snapshot(ordinaryPath);
			await writeFile(ordinaryPath, "changed\n");
			const changes = await ordinary.close();
			assert.equal(changes.length, 1);
			assert.equal(changes[0]?.before?.toString(), "read-witness\n");
			assert.equal(changes[0]?.after?.toString(), "changed\n");
		} else if (mode === "tracked removal") {
			const git = Bun.spawnSync(["git", "init", "-q", cwd]);
			assert.equal(git.exitCode, 0, git.stderr.toString());
			const session = new native.Shell({ sessionEnv: { PATH: "/nonexistent", LC_ALL: "C" } });
			const change = Promise.withResolvers<Native.ShellFileChange>();
			const filesystem = {
				nativeLocalPaths: true,
				handler: async () => ({ error: { code: "ENOTSUP" } }),
				onFileChange: (_error: Error | null, event: Native.ShellFileChange) => {
					if (event.path === ordinaryPath) change.resolve(event);
				},
			};
			const original = await snapshotInChild(legacyPath);
			let output = "";
			const blocked = await session.run(
				{ command: "rm -rf legacy", cwd, filesystem, timeoutMs: 3000 },
				(_error, chunk) => {
					output += chunk;
				},
			);
			assert.notEqual(blocked.exitCode, 0, output);
			// The shell exposes output and status, with no separate errno field.
			assert.match(output, /Device or resource busy/);
			assert.deepEqual(await snapshotInChild(legacyPath), original);
			assert.deepEqual(await observeLinuxRecordLocks(legacyPath), before, mode);
			const ordinary = await session.run({ command: "rm -rf ordinary", cwd, filesystem, timeoutMs: 3000 });
			assert.equal(ordinary.exitCode, 0);
			await assert.rejects(stat(ordinaryPath), { code: "ENOENT" });
			const removed = await change.promise;
			assert.equal(removed.before?.toString(), "read-witness\n");
			assert.equal(removed.after, undefined);
		} else if (mode === "native grep file" || mode === "native grep tree") {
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
			const original = await snapshotInChild(legacyPath);
			const blocked = await run("legacy", legacyPath);
			assert.deepEqual(await observeLinuxRecordLocks(legacyPath), before, mode);
			assert.notEqual(blocked.exitCode, 0, blocked.output);
			// The shell exposes output and status, with no separate errno field.
			assert.match(blocked.output, /Device or resource busy/);
			assert.deepEqual(await snapshotInChild(legacyPath), original);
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
	const cwd = process.argv[4];
	assert.ok(mode && cwd);
	await runCase(mode, cwd);
} else {
	// The subprocess runs this file without the test runner.
	const { expect, test } = await import("bun:test");
	for (const mode of cases) {
		test.skipIf(process.platform !== "linux")(
			`native ${mode} cannot release a pre-shim SQLite lock`,
			async () => {
				const cwd = await mkdtemp(join(tmpdir(), "pi-native-legacy-read-"));
				const env: typeof process.env | undefined =
					mode === "eval Git config snapshot" || mode === "eval unused Git config snapshot"
						? { ...process.env, GIT_CONFIG_GLOBAL: join(cwd, "global.gitconfig") }
						: undefined;
				if (env && mode === "eval unused Git config snapshot") env.HOME = join(cwd, "home");
				const child = Bun.spawn([process.execPath, import.meta.path, "--sqlite-read-worker", mode, cwd], {
					env,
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
