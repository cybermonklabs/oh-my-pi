import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { distinctDirectories } from "../../../scripts/test-temp-guard";

// scripts/test-temp-guard.ts, through the preload every `bun test` here runs. Each case runs `bun test` on files
// of its own, with a directory of the case's own as the system's temporary directory (OMP_TEST_SYSTEM_TMPDIRS),
// so what the files leave there reaches no other process.
const preload = path.join(import.meta.dir, "../../../scripts/test-preload.ts");

/** The guard itself, which a case's own preload loads instead of the repository's. */
const guardSource = path.join(import.meta.dir, "../../../scripts/test-temp-guard.ts");

interface GuardedRun {
	exitCode: number;
	output: string;
}

/**
 * The parts every file here starts with: the system's temporary directory, and a wait for a file to appear. Two
 * parallel files run in two processes, which share no event, so each polls for the other's file.
 */
const HEADER = `import { test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
const system = process.env.OMP_TEST_SYSTEM_TMPDIRS!;
const rendezvous = process.env.OMP_TEST_GUARD_RENDEZVOUS!;
async function until(name: string) {
	const deadline = Date.now() + 20_000;
	while (!fs.existsSync(path.join(rendezvous, name))) {
		if (Date.now() > deadline) throw new Error("no " + name);
		await Bun.sleep(10);
	}
}
`;

/** `system` and a rendezvous directory beside it, in `root`. */
function directories(root: string): { system: string; rendezvous: string } {
	const system = path.join(root, "system");
	const rendezvous = path.join(root, "rendezvous");
	fs.mkdirSync(system);
	fs.mkdirSync(rendezvous);
	return { system, rendezvous };
}

/**
 * Writes `files` (name and body, after {@link HEADER}) to `root`/files, beside a bunfig.toml that preloads
 * `preloadFile`: the repository's preload, or one a case wrote of its own.
 */
function writeFiles(root: string, files: Record<string, string>, preloadFile: string = preload): void {
	const cwd = path.join(root, "files");
	fs.mkdirSync(cwd, { recursive: true });
	fs.writeFileSync(path.join(cwd, "bunfig.toml"), `[test]\npreload = [${JSON.stringify(preloadFile)}]\n`);
	for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(cwd, name), HEADER + body);
}

/** The user every entry a process makes belongs to, as the guard must read it: the effective one. */
const OWN_USER = process.geteuid?.() ?? process.getuid?.();

/** The guard's own directory in `system`, named after the user this process's entries belong to. */
function guardDirIn(system: string): string {
	return path.join(system, `omp-test-tmp-${OWN_USER ?? "user"}`);
}

/** The files' own directories in the guard's own directory, by name; the window log is not one. */
function ownDirectoriesIn(guardDir: string): string[] {
	return fs
		.readdirSync(guardDir, { withFileTypes: true })
		.filter(entry => entry.isDirectory() && entry.name !== "windows")
		.map(entry => entry.name);
}

/**
 * Runs `bun test args` in `root`/files, with the check on unless `env` says. Its output is kept, never passed
 * through, and each of its lines is quoted (`| ` before it): an assertion that prints it does not print a line
 * that reads as one of this file's own run, such as its count of passed and failed tests.
 */
async function runBunTest(root: string, args: string[], env: Record<string, string> = {}): Promise<GuardedRun> {
	const proc = Bun.spawn([process.execPath, "test", ...args], {
		cwd: path.join(root, "files"),
		env: {
			...process.env,
			OMP_TEST_SYSTEM_TMPDIRS: path.join(root, "system"),
			OMP_TEST_GUARD_RENDEZVOUS: path.join(root, "rendezvous"),
			OMP_TEST_TEMP_GUARD: "1",
			...env,
		},
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	const output = `${stdout}\n${stderr}`
		.split("\n")
		.map(line => `| ${line}`)
		.join("\n");
	return { exitCode, output };
}

/** Runs `bun test args` on `files` (name and body, after {@link HEADER}) in `root`, with the check on unless `env` says. */
async function runGuarded(
	root: string,
	files: Record<string, string>,
	args: string[],
	env: Record<string, string> = {},
): Promise<GuardedRun> {
	writeFiles(root, files);
	return runBunTest(root, args, env);
}

/** The changes the guard's failures in `run` list, each once and sorted, as "made <path> (<kind>)" and the like. */
function changesIn(run: GuardedRun): string[] {
	const found = new Set<string>();
	for (const line of run.output.split("\n")) {
		const change = /^\| {3}(made|removed|replaced|changed) +(.*)$/.exec(line);
		if (change) found.add(`${change[1]} ${change[2]}`);
	}
	return [...found].sort();
}

/** The other files' windows the guard's failures in `run` name, each once and sorted, with their times as `<time>`. */
function windowsNamed(run: GuardedRun): string[] {
	const found = new Set<string>();
	for (const failure of run.output.split("ran in the same window").slice(1)) {
		for (const line of failure.split("\n")) {
			const named = /^\| {3}(\S.* \(process \d+, .*\))$/.exec(line);
			if (named) found.add(named[1]!.replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, "<time>"));
		}
	}
	return [...found].sort();
}

/** Waits in this process for `name` in `dir`, as a file's `until` does. */
async function arrival(dir: string, name: string): Promise<void> {
	const deadline = Date.now() + 20_000;
	while (!fs.existsSync(path.join(dir, name))) {
		if (Date.now() > deadline) throw new Error(`no ${name}`);
		await Bun.sleep(10);
	}
}

describe("the test temp guard", () => {
	it("fails a file that leaves an entry in the system's temporary directory, and names the entry", async () => {
		using tmp = TempDir.createSync("@omp-temp-guard-");
		const { system } = directories(tmp.path());
		const run = await runGuarded(
			tmp.path(),
			{ "leaves.test.ts": `test("leaves a file", () => fs.writeFileSync(path.join(system, "left.txt"), "x"));\n` },
			["--isolate", "./leaves.test.ts"],
		);
		expect(run.output).toContain("test temp guard:");
		expect(run.output).toContain(`made     ${path.join(system, "left.txt")} (file, 1 bytes)`);
		expect(run.exitCode).toBe(1);
	}, 60_000);

	// What is gone by the check leaves nothing behind, and another process may have removed it.
	it("does not fail a file that removes an entry another process left there", async () => {
		using tmp = TempDir.createSync("@omp-temp-guard-");
		const { system } = directories(tmp.path());
		fs.writeFileSync(path.join(system, "planted.txt"), "another process's");
		const run = await runGuarded(
			tmp.path(),
			{ "sweeps.test.ts": `test("sweeps", () => fs.rmSync(path.join(system, "planted.txt")));\n` },
			["--isolate", "./sweeps.test.ts"],
		);
		expect({
			exitCode: run.exitCode,
			changes: changesIn(run),
			planted: fs.existsSync(path.join(system, "planted.txt")),
		}).toEqual({ exitCode: 0, changes: [], planted: false });
	}, 60_000);

	it("does not fail a file that makes an entry and removes it again, in the directory or in one below it", async () => {
		using tmp = TempDir.createSync("@omp-temp-guard-");
		const { system } = directories(tmp.path());
		fs.mkdirSync(path.join(system, "below"));
		const run = await runGuarded(
			tmp.path(),
			{
				"blips.test.ts": `test("blips", () => {
	for (const dir of [system, path.join(system, "below")]) {
		fs.writeFileSync(path.join(dir, "blip"), "");
		fs.rmSync(path.join(dir, "blip"));
	}
});
`,
			},
			["--isolate", "./blips.test.ts"],
		);
		expect({ exitCode: run.exitCode, changes: changesIn(run) }).toEqual({ exitCode: 0, changes: [] });
	}, 60_000);

	// A runner's services make and remove directories in /tmp while the tests run: systemd's
	// systemd-private-* on GitHub Actions.
	it("does not fail a file for a directory another process removes while it runs, and still fails it for an entry it leaves", async () => {
		const outcome = async (leaves: boolean) => {
			using tmp = TempDir.createSync("@omp-temp-guard-");
			const { system, rendezvous } = directories(tmp.path());
			const service = path.join(system, "systemd-private-0123-systemd-timedated.service-AbCd");
			fs.mkdirSync(service);
			writeFiles(tmp.path(), {
				"bystander.test.ts": `test("runs while a service's directory goes", async () => {
	fs.writeFileSync(path.join(rendezvous, "started"), "");
	await until("removed");
	${leaves ? `fs.writeFileSync(path.join(system, "left.txt"), "x");` : ""}
}, 30_000);
`,
			});
			const running = runBunTest(tmp.path(), ["--isolate", "./bystander.test.ts"]);
			await arrival(rendezvous, "started");
			fs.rmdirSync(service);
			fs.writeFileSync(path.join(rendezvous, "removed"), "");
			const run = await running;
			return { exitCode: run.exitCode, changes: changesIn(run).map(change => change.replace(system, "<system>")) };
		};
		expect({ quiet: await outcome(false), leaves: await outcome(true) }).toEqual({
			quiet: { exitCode: 0, changes: [] },
			leaves: { exitCode: 1, changes: [`made <system>${path.sep}left.txt (file, 1 bytes)`] },
		});
	}, 60_000);

	// A test runs as one user and cannot make an entry of another, so OMP_TEST_TEMP_GUARD_UID names another user id
	// as the one whose entries count: the file's own entries are then another user's.
	it("does not fail a file for entries another user owns, and fails it for the same entries as its own user's", async () => {
		const leaves = {
			"leaves.test.ts": `test("leaves an entry and changes one", () => {
	fs.writeFileSync(path.join(system, "left.txt"), "x");
	fs.appendFileSync(path.join(system, "planted.txt"), "y");
});
`,
		};
		const outcome = async (env: Record<string, string>) => {
			using tmp = TempDir.createSync("@omp-temp-guard-");
			const { system } = directories(tmp.path());
			fs.writeFileSync(path.join(system, "planted.txt"), "x");
			const run = await runGuarded(tmp.path(), leaves, ["--isolate", "./leaves.test.ts"], env);
			return { exitCode: run.exitCode, changes: changesIn(run).map(change => change.replace(system, "<system>")) };
		};
		const own = OWN_USER ?? 0;
		expect({
			another: await outcome({ OMP_TEST_TEMP_GUARD_UID: String(own + 1) }),
			own: await outcome({ OMP_TEST_TEMP_GUARD_UID: "" }),
		}).toEqual({
			another: { exitCode: 0, changes: [] },
			own: {
				exitCode: 1,
				changes: [
					`changed <system>${path.sep}planted.txt (file, 1 bytes, now file, 2 bytes)`,
					`made <system>${path.sep}left.txt (file, 1 bytes)`,
				],
			},
		});
	}, 60_000);

	it("gives each file a temporary directory of its own, which TMPDIR names to its children and which goes when it ends", async () => {
		using tmp = TempDir.createSync("@omp-temp-guard-");
		const { system } = directories(tmp.path());
		const own = `test("uses its own", () => {
	const own = os.tmpdir();
	const guardDir = path.dirname(own);
	if (path.dirname(guardDir) !== system || !path.basename(guardDir).startsWith("omp-test-tmp-")) throw new Error("tmpdir " + own);
	const child = Bun.spawnSync([process.execPath, "-e", "process.stdout.write(require('node:os').tmpdir())"]);
	if (child.stdout.toString() !== own) throw new Error("child tmpdir " + child.stdout.toString());
	fs.writeFileSync(path.join(own, "mine.txt"), "x");
	fs.writeFileSync(path.join(rendezvous, path.basename(Bun.main) + ".dir"), own);
});
`;
		const run = await runGuarded(tmp.path(), { "one.test.ts": own, "two.test.ts": own }, [
			"--isolate",
			"./one.test.ts",
			"./two.test.ts",
		]);
		expect(run.output).not.toContain("test temp guard:");
		expect(run.exitCode).toBe(0);
		const dirs = ["one", "two"].map(name =>
			fs.readFileSync(path.join(tmp.path(), "rendezvous", `${name}.test.ts.dir`), "utf8"),
		);
		expect(new Set(dirs).size).toBe(2);
		for (const dir of dirs) expect(fs.existsSync(dir)).toBe(false);
		// What stays is the guard's own directory, holding the windows the files recorded.
		const left = fs.readdirSync(system);
		expect(left).toHaveLength(1);
		expect(left[0]).toStartWith("omp-test-tmp-");
		expect(fs.readdirSync(path.join(system, left[0]!))).toEqual(["windows"]);
	}, 60_000);

	it("does not check with OMP_TEST_TEMP_GUARD=0", async () => {
		using tmp = TempDir.createSync("@omp-temp-guard-");
		const { system } = directories(tmp.path());
		const run = await runGuarded(
			tmp.path(),
			{ "leaves.test.ts": `test("leaves a file", () => fs.writeFileSync(path.join(system, "left.txt"), "x"));\n` },
			["--isolate", "./leaves.test.ts"],
			{ OMP_TEST_TEMP_GUARD: "0" },
		);
		expect(run.output).not.toContain("test temp guard:");
		expect(run.exitCode).toBe(0);
		expect(fs.existsSync(path.join(system, "left.txt"))).toBe(true);
	}, 60_000);

	it("does not fail a file for the own directory of a `bun test` it starts, made and removed while it runs", async () => {
		using tmp = TempDir.createSync("@omp-temp-guard-");
		directories(tmp.path());
		const run = await runGuarded(
			tmp.path(),
			{
				"parent.test.ts": `test("starts a bun test", () => {
	const child = Bun.spawnSync([process.execPath, "test", "./child.test.ts"], { cwd: path.dirname(Bun.main) });
	if (child.exitCode !== 0) throw new Error("child: " + child.stdout.toString() + child.stderr.toString());
}, 30_000);
`,
				"child.test.ts": `test("runs inside the other's window", () => {});\n`,
			},
			["--isolate", "./parent.test.ts"],
		);
		expect(run.output).not.toContain("test temp guard:");
		expect(run.exitCode).toBe(0);
	}, 60_000);

	it("fails both of two parallel files whose windows hold a change, each naming the other", async () => {
		using tmp = TempDir.createSync("@omp-temp-guard-");
		const { system } = directories(tmp.path());
		const run = await runGuarded(
			tmp.path(),
			{
				"writer.test.ts": `test("writes while the other runs", async () => {
	await until("bystander-started");
	fs.writeFileSync(path.join(system, "from-writer.txt"), "w");
	fs.writeFileSync(path.join(rendezvous, "writer-wrote"), "");
}, 30_000);
`,
				"bystander.test.ts": `test("runs while the other writes", async () => {
	fs.writeFileSync(path.join(rendezvous, "bystander-started"), "");
	await until("writer-wrote");
}, 30_000);
`,
			},
			["--parallel=2", "--parallel-delay=0", "./writer.test.ts", "./bystander.test.ts"],
		);
		const failures = run.output.split("test temp guard:").slice(1);
		expect(failures).toHaveLength(2);
		const named = failures.map(failure => {
			expect(failure).toContain(`made     ${path.join(system, "from-writer.txt")}`);
			const others = failure.split("ran in the same window")[1] ?? "";
			return ["writer.test.ts", "bystander.test.ts"].filter(file => others.includes(`${file} (process `));
		});
		expect(named.flat().sort()).toEqual(["bystander.test.ts", "writer.test.ts"]);
		expect(run.exitCode).toBe(1);
	}, 60_000);

	it("fails a file that leaves an entry whose name starts as the guard's own directory's does", async () => {
		using tmp = TempDir.createSync("@omp-temp-guard-");
		const { system } = directories(tmp.path());
		const run = await runGuarded(
			tmp.path(),
			{
				"leaves.test.ts": `test("leaves entries named like the guard's own directory", () => {
	fs.writeFileSync(path.join(system, "omp-test-tmp-planted.txt"), "x");
	fs.mkdirSync(path.join(system, "omp-test-tmp-planted"));
	fs.writeFileSync(path.join(system, "omp-test-tmp-planted", "left.txt"), "x");
});
`,
			},
			["--isolate", "./leaves.test.ts"],
		);
		expect(changesIn(run)).toEqual(
			[
				`made ${path.join(system, "omp-test-tmp-planted.txt")} (file, 1 bytes)`,
				`made ${path.join(system, "omp-test-tmp-planted")} (directory)`,
				`made ${path.join(system, "omp-test-tmp-planted", "left.txt")} (file, 1 bytes)`,
			].sort(),
		);
		expect(run.exitCode).toBe(1);
	}, 60_000);

	// The socket relocation directory is `omp-<euid>` in the last listed directory, which stands for /tmp: here the
	// case's own system directory.
	it.skipIf(process.geteuid === undefined)(
		"does not fail a file for a relocated socket's bind lock that another process makes or removes while it runs",
		async () => {
			using tmp = TempDir.createSync("@omp-temp-guard-");
			const { system, rendezvous } = directories(tmp.path());
			const relocated = path.join(system, `omp-${process.geteuid!()}`);
			fs.mkdirSync(relocated, { mode: 0o700 });
			const ending = path.join(relocated, `${"a".repeat(16)}.sock.bind.lock`);
			const starting = path.join(relocated, `${"b".repeat(16)}.sock.bind.lock`);
			fs.writeFileSync(ending, "");
			writeFiles(tmp.path(), {
				"bystander.test.ts": `test("runs while another process binds", async () => {
	fs.writeFileSync(path.join(rendezvous, "started"), "");
	await until("bound");
}, 30_000);
`,
			});
			const running = runBunTest(tmp.path(), ["--isolate", "./bystander.test.ts"]);
			await arrival(rendezvous, "started");
			// While the file runs, one bind ends and removes its lock, and another starts and makes one: the first
			// lock is in the file's first listing and the second in its last.
			fs.rmSync(ending);
			fs.writeFileSync(starting, "");
			fs.writeFileSync(path.join(rendezvous, "bound"), "");
			const run = await running;
			fs.rmSync(starting);
			expect(changesIn(run)).toEqual([]);
			expect(run.exitCode).toBe(0);
		},
		60_000,
	);

	it.skipIf(process.geteuid === undefined)(
		"fails a file for any other entry it leaves in the socket relocation directory, a link at a lock's path included",
		async () => {
			using tmp = TempDir.createSync("@omp-temp-guard-");
			const { system } = directories(tmp.path());
			const relocated = path.join(system, `omp-${process.geteuid!()}`);
			fs.mkdirSync(relocated, { mode: 0o700 });
			const lockPath = path.join(relocated, `${"c".repeat(16)}.sock.bind.lock`);
			const run = await runGuarded(
				tmp.path(),
				{
					"leaves.test.ts": `test("leaves entries beside the sockets", () => {
	const relocated = ${JSON.stringify(relocated)};
	fs.writeFileSync(path.join(relocated, "left.txt"), "x");
	fs.writeFileSync(path.join(relocated, "left.bind.lock"), "");
	fs.symlinkSync("left.bind.lock", ${JSON.stringify(lockPath)});
});
`,
				},
				["--isolate", "./leaves.test.ts"],
			);
			expect(changesIn(run)).toEqual(
				[
					`made ${path.join(relocated, "left.txt")} (file, 1 bytes)`,
					`made ${path.join(relocated, "left.bind.lock")} (file, 0 bytes)`,
					`made ${lockPath} (symlink)`,
				].sort(),
			);
			expect(run.exitCode).toBe(1);
		},
		60_000,
	);

	it.skipIf(process.platform === "win32")(
		"names a file killed before its last hook as killed, and only in the failures of the windows that overlap it",
		async () => {
			using tmp = TempDir.createSync("@omp-temp-guard-");
			const { system, rendezvous } = directories(tmp.path());
			writeFiles(tmp.path(), {
				"killed.test.ts": `test("is killed while another file runs", async () => {
	fs.writeFileSync(path.join(rendezvous, "killed-pid"), String(process.pid));
	await until("leaver-started");
	process.kill(process.pid, "SIGKILL");
}, 30_000);
`,
				"leaver.test.ts": `test("leaves a file once the other is gone", async () => {
	fs.writeFileSync(path.join(rendezvous, "leaver-started"), "");
	await until("killed-pid");
	const pid = Number(fs.readFileSync(path.join(rendezvous, "killed-pid"), "utf8"));
	const deadline = Date.now() + 20_000;
	for (;;) {
		try {
			process.kill(pid, 0);
		} catch {
			break;
		}
		if (Date.now() > deadline) throw new Error("not killed");
		await Bun.sleep(10);
	}
	fs.writeFileSync(path.join(system, "from-leaver.txt"), "x");
}, 30_000);
`,
				"later.test.ts": `test("leaves a file after both", () => fs.writeFileSync(path.join(system, "from-later.txt"), "x"));\n`,
			});
			// Two runs at once, of one ledger: the killed file's window overlaps the leaver's.
			const [, leaver] = await Promise.all([
				runBunTest(tmp.path(), ["--isolate", "./killed.test.ts"]),
				runBunTest(tmp.path(), ["--isolate", "./leaver.test.ts"]),
			]);
			const later = await runBunTest(tmp.path(), ["--isolate", "./later.test.ts"]);
			const killedPid = fs.readFileSync(path.join(rendezvous, "killed-pid"), "utf8");
			expect(changesIn(leaver)).toEqual([`made ${path.join(system, "from-leaver.txt")} (file, 1 bytes)`]);
			expect(windowsNamed(leaver)).toEqual([
				`killed.test.ts (process ${killedPid}, <time> to killed before its last hook, gone by <time>)`,
			]);
			// The later file starts after the killed one was found gone: no window overlaps its own.
			expect(changesIn(later)).toEqual([`made ${path.join(system, "from-later.txt")} (file, 1 bytes)`]);
			expect(windowsNamed(later)).toEqual([]);
		},
		60_000,
	);

	it("removes from the window log each record that can overlap no window still running or yet to start", async () => {
		using tmp = TempDir.createSync("@omp-temp-guard-");
		const { system } = directories(tmp.path());
		const ledger = path.join(guardDirIn(system), "windows");
		fs.mkdirSync(ledger, { recursive: true });
		const now = Date.now();
		const minute = 60_000;
		// A process that has ended, and this one, which runs while the file does.
		const ended = Bun.spawnSync([process.execPath, "-e", ""]).pid;
		const plant = (name: string, window: { pid: number; start: number; end?: number }) =>
			fs.writeFileSync(
				path.join(ledger, `${name}.json`),
				JSON.stringify({ file: `/planted/${name}.test.ts`, ...window }),
			);
		plant("ended-before-running", { pid: ended, start: now - 11 * minute, end: now - 10 * minute });
		plant("day-old", { pid: process.pid, start: now - 25 * 60 * minute });
		plant("running", { pid: process.pid, start: now - 5 * minute });
		plant("ended-while-running", { pid: ended, start: now - 4 * minute, end: now - 3 * minute });
		const run = await runGuarded(tmp.path(), { "quiet.test.ts": `test("leaves nothing", () => {});\n` }, [
			"--isolate",
			"./quiet.test.ts",
		]);
		const left = fs
			.readdirSync(ledger)
			.map(name => {
				const record: { file: string } = JSON.parse(fs.readFileSync(path.join(ledger, name), "utf8"));
				return path.basename(record.file);
			})
			.sort();
		expect(left).toEqual(["ended-while-running.test.ts", "quiet.test.ts", "running.test.ts"]);
		expect(run.exitCode).toBe(0);
	}, 60_000);

	// omp exports CI=true and AGENT=1 to every command an agent runs, and agents share the machine's temporary
	// directory, so another agent's entry there would fail a correct file. The check reads neither.
	it("does not check in an omp agent's shell, and checks with OMP_TEST_TEMP_GUARD=1 or on GitHub Actions", async () => {
		const leaves = {
			"leaves.test.ts": `test("leaves an entry", () => fs.writeFileSync(path.join(system, "left.txt"), "x"));\n`,
		};
		const outcome = async (env: Record<string, string>) => {
			using tmp = TempDir.createSync("@omp-temp-guard-");
			const { system } = directories(tmp.path());
			const run = await runGuarded(tmp.path(), leaves, ["--isolate", "./leaves.test.ts"], env);
			return { exitCode: run.exitCode, changes: changesIn(run).map(change => change.replace(system, "<system>")) };
		};
		const checked = { exitCode: 1, changes: [`made <system>${path.sep}left.txt (file, 1 bytes)`] };
		expect({
			agent: await outcome({ OMP_TEST_TEMP_GUARD: "", GITHUB_ACTIONS: "", CI: "true", AGENT: "1" }),
			forced: await outcome({ OMP_TEST_TEMP_GUARD: "1", GITHUB_ACTIONS: "", CI: "" }),
			github: await outcome({ OMP_TEST_TEMP_GUARD: "", GITHUB_ACTIONS: "true", CI: "" }),
		}).toEqual({ agent: { exitCode: 0, changes: [] }, forced: checked, github: checked });
	}, 60_000);

	// Kills happen most in an agent's shell and on a developer's machine, where the check does not run.
	it.skipIf(process.platform === "win32")(
		"removes the directory of its own that a file killed before its last hook left, whether or not the check runs",
		async () => {
			const killedThenLater = async (env: Record<string, string>) => {
				using tmp = TempDir.createSync("@omp-temp-guard-");
				const { system } = directories(tmp.path());
				const guardDir = guardDirIn(system);
				writeFiles(tmp.path(), {
					"killed.test.ts": `test("is killed", () => {
	fs.writeFileSync(path.join(os.tmpdir(), "sentinel"), "x");
	process.kill(process.pid, "SIGKILL");
});
`,
					"later.test.ts": `test("runs after it", () => {});\n`,
				});
				await runBunTest(tmp.path(), ["--isolate", "./killed.test.ts"], env);
				const left = ownDirectoriesIn(guardDir);
				const sentinel = left.map(dir => fs.readFileSync(path.join(guardDir, dir, "sentinel"), "utf8"));
				const later = await runBunTest(tmp.path(), ["--isolate", "./later.test.ts"], env);
				return { sentinel, exitCode: later.exitCode, left: ownDirectoriesIn(guardDir) };
			};
			const swept = { sentinel: ["x"], exitCode: 0, left: [] };
			expect({
				checked: await killedThenLater({ OMP_TEST_TEMP_GUARD: "1" }),
				agent: await killedThenLater({ OMP_TEST_TEMP_GUARD: "", GITHUB_ACTIONS: "", CI: "true", AGENT: "1" }),
				developer: await killedThenLater({ OMP_TEST_TEMP_GUARD: "", GITHUB_ACTIONS: "", CI: "", AGENT: "" }),
			}).toEqual({ checked: swept, agent: swept, developer: swept });
		},
		60_000,
	);

	// The two ends of a file's life, where a kill can leave a directory the sweep never reaches: the moment its
	// own directory exists, and the moment its window's record says it finished. Each case kills the file at one
	// of them, through a spy on the call the guard makes there, and the file after it must leave nothing.
	it.skipIf(process.platform === "win32")(
		"removes the directory of its own of a file killed the moment it was made, and one killed as its record was written",
		async () => {
			// A kill at the first call that makes the file's own directory: mkdir with a mode of its own, and
			// mkdtemp, which an earlier guard used. The directory is there and no record of this file is.
			const atFirstDirectory = `import { vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
const made = path.join(process.env.OMP_TEST_GUARD_RENDEZVOUS, "made");
const mkdir = fs.mkdirSync;
const mkdtemp = fs.mkdtempSync;
const die = dir => {
	fs.writeFileSync(made, String(dir));
	process.kill(process.pid, "SIGKILL");
};
vi.spyOn(fs, "mkdirSync").mockImplementation((where, options) => {
	const out = mkdir(where, options);
	if (!options?.recursive) die(where);
	return out;
});
vi.spyOn(fs, "mkdtempSync").mockImplementation((prefix, options) => {
	const dir = mkdtemp(prefix, options);
	die(dir);
	return dir;
});
`;
			// A kill at the removal of the file's own directory in its last hook, where the guard writes the
			// record that ends its window too.
			const atClose = `import { vi } from "bun:test";
const rm = fs.rmSync;
vi.spyOn(fs, "rmSync").mockImplementation((file, options) => {
	if (file === os.tmpdir()) {
		fs.writeFileSync(path.join(rendezvous, "made"), String(file));
		process.kill(process.pid, "SIGKILL");
	}
	return rm(file, options);
});
`;
			const killedThenLater = async (killer: { preload?: string; body: string }) => {
				using tmp = TempDir.createSync("@omp-temp-guard-");
				const { system, rendezvous } = directories(tmp.path());
				const guardDir = guardDirIn(system);
				const files = {
					"killed.test.ts": `${killer.body}test("is killed", () => {
	fs.writeFileSync(path.join(os.tmpdir(), "sentinel"), "x");
});
`,
					"later.test.ts": `test("runs after it", () => {});\n`,
				};
				if (killer.preload === undefined) writeFiles(tmp.path(), files);
				else {
					const own = path.join(tmp.path(), "files", "killer-preload.ts");
					writeFiles(tmp.path(), files, own);
					fs.writeFileSync(
						own,
						`${killer.preload}import { startTempGuard } from ${JSON.stringify(guardSource)};\nstartTempGuard(() => {});\n`,
					);
				}
				await runBunTest(tmp.path(), ["--isolate", "./killed.test.ts"]);
				const dir = fs.readFileSync(path.join(rendezvous, "made"), "utf8");
				const left = {
					made: fs.existsSync(dir),
					own: ownDirectoriesIn(guardDir).length,
					sentinel: fs.existsSync(path.join(dir, "sentinel")),
				};
				// The later file runs with the repository's own preload, whatever killed the one before it.
				writeFiles(tmp.path(), files);
				const later = await runBunTest(tmp.path(), ["--isolate", "./later.test.ts"]);
				return { left, later: later.exitCode, swept: !fs.existsSync(dir) };
			};
			expect({
				start: await killedThenLater({ preload: atFirstDirectory, body: "" }),
				close: await killedThenLater({ body: atClose }),
			}).toEqual({
				// Killed as the directory was made: the file's body never ran, so it left no sentinel.
				start: { left: { made: true, own: 1, sentinel: false }, later: 0, swept: true },
				// Killed in the last hook, at the removal: the body had run and its sentinel is in there.
				close: { left: { made: true, own: 1, sentinel: true }, later: 0, swept: true },
			});
		},
		120_000,
	);

	// A test cannot change its effective user, so these files read a guard whose geteuid answers another id,
	// with the real getuid left as it is. The entries they make are still this process's user's.
	it.skipIf(process.geteuid === undefined)(
		"judges the entries of the user its own belong to, the effective one, not the real one",
		async () => {
			const outcome = async (euid: number) => {
				using tmp = TempDir.createSync("@omp-temp-guard-");
				const { system } = directories(tmp.path());
				const own = path.join(tmp.path(), "files", "euid-preload.ts");
				const ids = path.join(tmp.path(), "files", "euid.ts");
				writeFiles(
					tmp.path(),
					{
						"leaves.test.ts": `test("leaves a file", () => fs.writeFileSync(path.join(system, "left.txt"), "x"));\n`,
					},
					own,
				);
				// The id is in place before the guard loads: it names its own directory as it loads.
				fs.writeFileSync(ids, `process.geteuid = () => ${euid};\n`);
				fs.writeFileSync(
					own,
					`import "./euid.ts";\nimport { startTempGuard } from ${JSON.stringify(guardSource)};\nstartTempGuard(() => {});\n`,
				);
				const run = await runBunTest(tmp.path(), ["--isolate", "./leaves.test.ts"]);
				return {
					exitCode: run.exitCode,
					changes: changesIn(run).map(change => change.replace(system, "<system>")),
				};
			};
			const mine = OWN_USER ?? 0;
			expect({
				another: await outcome(mine + 1),
				own: await outcome(mine),
			}).toEqual({
				another: { exitCode: 0, changes: [] },
				own: { exitCode: 1, changes: [`made <system>${path.sep}left.txt (file, 1 bytes)`] },
			});
		},
		60_000,
	);

	it("lists a directory once when two real paths name it, by device and inode", () => {
		using tmp = TempDir.createSync("@omp-temp-guard-");
		const [a, b, c] = ["a", "b", "c"].map(name => {
			fs.mkdirSync(path.join(tmp.path(), name));
			return fs.realpathSync(path.join(tmp.path(), name));
		});
		// A bind mount gives one directory two real paths, as /tmp and the pod's TMPDIR are on some machines; a
		// test cannot make one, so an identity gives `a` and `b` the same device and inode.
		const identity = (dir: string) => ({ dev: 7n, ino: dir === c ? 2n : 1n });
		expect(distinctDirectories([a!, b!, c!], identity)).toEqual([a, c]);
		// Control: by their own device and inode they are three directories, and a missing one is left out.
		expect(distinctDirectories([a!, b!, c!, path.join(tmp.path(), "missing")])).toEqual([a, b, c]);
	});
});
