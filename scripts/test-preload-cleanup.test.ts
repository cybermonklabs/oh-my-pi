/**
 * The directories the test preload makes in the temp dir (`omp-test-root-*`, `omp-test-bin-*`,
 * `omp-test-home-*`) do not outlive their use, and none goes while a process uses it. Each case
 * starts `bun test` on a small project whose bunfig.toml preloads `scripts/test-preload.ts`, in a
 * temporary directory of the case's own (`TMPDIR`), ends it one way or another, and lists what the
 * run left there. Whatever a case ends in, a failed check included, it ends every process it started
 * before it removes its directory ({@link endCase}).
 *
 * A process that ends normally or calls `process.exit` removes its directories as it ends. One that
 * a signal ends cannot, so the next run removes them as it starts (on Linux): only directories
 * whose owner, a process of this kernel and pid namespace, is gone and that no live process uses,
 * never a live run's, an older run's, another kernel's, or anything else in the temp dir.
 */
import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Subprocess } from "bun";

const preload = path.join(import.meta.dir, "test-preload.ts");
const testEnvModule = path.join(import.meta.dir, "test-env.ts");

/**
 * A test file that records its process and the directories the preload gave it (its config root, and
 * the first PATH entry when that is a preload's), then does what `PROBE_DO` names: `lock` leaves a
 * directory in the config root that cannot be removed, `fill` many files; then `exit` calls
 * `process.exit`, `spin` never yields, `hang` never ends, and `fail` fails.
 */
const PROBE_TEST = `import { it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

it("runs", async () => {
	const does = (process.env.PROBE_DO ?? "").split(" ");
	const root = process.env.OMP_CONFIG_ROOT!;
	if (does.includes("lock")) {
		fs.mkdirSync(path.join(root, "locked"));
		fs.writeFileSync(path.join(root, "locked", "file"), "");
		fs.chmodSync(path.join(root, "locked"), 0o500);
	}
	if (does.includes("fill")) for (let i = 0; i < 3000; i++) fs.writeFileSync(path.join(root, \`file\${i}\`), "");
	const first = (process.env.PATH ?? "").split(path.delimiter)[0] ?? "";
	const given = [root, path.basename(first).startsWith("omp-test-bin-") ? first : undefined];
	const record = path.join(process.env.PROBE_PIDS!, \`\${process.pid}-\${path.basename(import.meta.path)}\`);
	// Written whole, then renamed, so a reader never finds half a record.
	fs.writeFileSync(\`\${record}.part\`, JSON.stringify(given.filter(Boolean)));
	fs.renameSync(\`\${record}.part\`, record);
	if (does.includes("exit")) process.exit(0);
	while (does.includes("spin")) {}
	if (does.includes("hang")) await new Promise(() => {});
	if (does.includes("fail")) throw new Error("the test's own failure");
}, 600_000);
`;

/**
 * Starts its arguments with the environment `scripts/ci-test-ts.ts` gives the `bun test` processes it
 * starts, whose first PATH entry is then a directory of this process, not of theirs. Writes that
 * entry to the file `given`.
 */
const RUNNER = `import { createTestChildEnv } from ${JSON.stringify(testEnvModule)};

const env = createTestChildEnv(process.env);
await Bun.write("given", env.PATH.split(":")[0]);
await Bun.spawn(process.argv.slice(2), { env, stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exited;
`;

/** A case's own directories (the project, the temp dir its runs use, a home, the probes' pid records, and a `bun` wrapper) and the processes it started. */
interface RunDirs {
	dir: string;
	project: string;
	tmp: string;
	home: string;
	pids: string;
	shims: string;
	started: CaseProcess[];
}

function makeRunDirs(files: number): RunDirs {
	// Its real path, as a process's working directory reads (`/proc/<pid>/cwd`), so the case finds
	// its processes there also when the temp dir is reached through a link.
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-test-cleanup-")));
	const dirs = {
		dir,
		project: path.join(dir, "project"),
		tmp: path.join(dir, "tmp"),
		home: path.join(dir, "home"),
		pids: path.join(dir, "pids"),
		shims: path.join(dir, "shims"),
		started: [],
	};
	for (const sub of [dirs.project, dirs.tmp, dirs.home, dirs.pids, dirs.shims]) fs.mkdirSync(sub);
	fs.writeFileSync(path.join(dirs.project, "bunfig.toml"), `[test]\npreload = [${JSON.stringify(preload)}]\n`);
	for (let i = 1; i <= files; i++) fs.writeFileSync(path.join(dirs.project, `probe${i}.test.ts`), PROBE_TEST);
	// The first `bun` on PATH is a wrapper, as a version manager's shim is, so each test process
	// also makes an `omp-test-bin-*` directory with this Bun in it (`createTestPath`).
	if (process.platform !== "win32") {
		const wrapper = path.join(dirs.shims, "bun");
		fs.writeFileSync(wrapper, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$@"\n`);
		fs.chmodSync(wrapper, 0o755);
	}
	return dirs;
}

/** The names a run takes from this process: how it finds programs and runs on this OS. */
const INHERITED_ENV = ["PATH", "Path", "LANG", "LC_ALL", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT"];

/** A process a case started: its stderr, where `bun test` writes its report, piped, nothing else. */
type CaseProcess = Subprocess<"ignore", "ignore", "pipe">;

/** Starts `argv` in the case's project, with the case's temp dir and home, `extra`, and nothing else of this environment. */
function startProcess(dirs: RunDirs, argv: string[], extra: Record<string, string>): CaseProcess {
	const env: Record<string, string> = {};
	for (const name of INHERITED_ENV) {
		const value = process.env[name];
		if (value !== undefined) env[name] = value;
	}
	Object.assign(env, {
		...(process.platform === "win32" ? {} : { PATH: [dirs.shims, env.PATH ?? ""].join(path.delimiter) }),
		HOME: dirs.home,
		USERPROFILE: dirs.home,
		TMPDIR: dirs.tmp,
		TEMP: dirs.tmp,
		TMP: dirs.tmp,
		...extra,
	});
	const child = Bun.spawn(argv, { cwd: dirs.project, env, stdin: "ignore", stdout: "ignore", stderr: "pipe" });
	dirs.started.push(child);
	return child;
}

/** The names that tell the case's probes where to record themselves and what to do. */
function probeEnv(dirs: RunDirs, does: string): Record<string, string> {
	return { PROBE_PIDS: dirs.pids, PROBE_DO: does };
}

/** Starts `bun test` in the case's project, its probes doing what `does` names. */
function startRun(dirs: RunDirs, does: string, args: string[] = []): CaseProcess {
	return startProcess(dirs, [process.execPath, "--no-env-file", "test", ...args], probeEnv(dirs, does));
}

/** Whether `file` is `dir` or lies under it, by path components: `<dir>-other` is not inside `<dir>`. */
function isInside(dir: string, file: string): boolean {
	const rel = path.relative(dir, file);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** Whether process `pid` runs in the case's directory: a recorded probe, not a process that took its pid since. */
function runsInCase(dirs: RunDirs, pid: number): boolean {
	try {
		return isInside(dirs.dir, fs.readlinkSync(`/proc/${pid}/cwd`));
	} catch {
		return false;
	}
}

/**
 * Ends every process the case started that is still running, and every recorded probe process
 * still running in the case's directory, waits for them, then removes the case's directory. Runs
 * in each case's `finally`, so a failed check or a wait that timed out leaves nothing running.
 */
async function endCase(dirs: RunDirs): Promise<void> {
	try {
		for (const child of dirs.started) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		await Promise.all(dirs.started.map(child => child.exited));
		const probes = probePids(dirs).filter(pid => isAlive(pid) && runsInCase(dirs, pid));
		for (const pid of probes) {
			try {
				process.kill(pid, "SIGKILL");
			} catch (error) {
				// It ended since it was found running, as a runner's workers end with the runner.
				if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
			}
		}
		await waitFor(() => probes.every(pid => !isAlive(pid)), "the case's probe processes to end");
	} finally {
		// What a probe locked, made removable again.
		for (const name of preloadDirs(dirs.tmp)) {
			const locked = path.join(dirs.tmp, name, "locked");
			if (fs.existsSync(locked)) fs.chmodSync(locked, 0o700);
		}
		fs.rmSync(dirs.dir, { recursive: true, force: true });
	}
}

/** The preload's directories in `tmp`. */
function preloadDirs(tmp: string): string[] {
	return fs
		.readdirSync(tmp)
		.filter(name => /^omp-test-(?:root|bin|home)-/.test(name))
		.sort();
}

/** The probes' finished records, `<pid>-<test file>`. */
function probeRecords(dirs: RunDirs): string[] {
	return fs.readdirSync(dirs.pids).filter(name => !name.endsWith(".part"));
}

/** The processes whose probe has run, by pid. */
function probePids(dirs: RunDirs): number[] {
	return [...new Set(probeRecords(dirs).map(name => Number(name.split("-")[0])))];
}

/** The directories the preload gave process `pid`'s probes, as they recorded them. */
function probeDirsOf(dirs: RunDirs, pid: number): string[] {
	return probeRecords(dirs)
		.filter(name => name.startsWith(`${pid}-`))
		.flatMap(name => JSON.parse(fs.readFileSync(path.join(dirs.pids, name), "utf8")) as string[]);
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

/**
 * Waits until `condition` holds. A run's processes start and end on their own schedule, which a
 * fixed delay can only guess at; this polls the condition itself.
 */
async function waitFor(condition: () => boolean, what: string): Promise<void> {
	for (let attempt = 0; attempt < 2400; attempt++) {
		if (condition()) return;
		await Bun.sleep(50);
	}
	throw new Error(`timed out waiting for ${what}`);
}

/** Runs the case's project once more, every probe ending normally: the run that sweeps a killed one's leftovers. */
async function runAgain(dirs: RunDirs): Promise<number> {
	return startRun(dirs, "", ["probe1.test.ts"]).exited;
}

/** Waits until `count` probes have recorded themselves. */
async function waitForProbes(dirs: RunDirs, count: number): Promise<void> {
	await waitFor(() => probeRecords(dirs).length >= count, `${count} probes`);
}

async function waitForProbeProcessesToEnd(dirs: RunDirs): Promise<void> {
	await waitFor(() => probePids(dirs).every(pid => !isAlive(pid)), "the probe processes to end");
}

const CASE_TIMEOUT_MS = 180_000;

/** Whether a run sweeps a dead owner's directories: on Linux, where a directory's name holds its owner. */
const SWEEPS = process.platform === "linux";

describe("the test preload's temporary directories", () => {
	it(
		"are gone when a --parallel run's workers exit normally",
		async () => {
			const dirs = makeRunDirs(8);
			try {
				const exitCode = await startRun(dirs, "", ["--parallel=4"]).exited;
				expect({ exitCode, probes: probeRecords(dirs).length, left: preloadDirs(dirs.tmp) }).toEqual({
					exitCode: 0,
					probes: 8,
					left: [],
				});
			} finally {
				await endCase(dirs);
			}
		},
		CASE_TIMEOUT_MS,
	);

	it.each([
		["alone", []],
		["in a --parallel run", ["--parallel=4"]],
	])(
		"are gone when a test calls process.exit, %s",
		async (_label, args) => {
			const dirs = makeRunDirs(4);
			try {
				await startRun(dirs, "exit", args).exited;
				expect({ probed: probeRecords(dirs).length > 0, left: preloadDirs(dirs.tmp) }).toEqual({
					probed: true,
					left: [],
				});
			} finally {
				await endCase(dirs);
			}
		},
		CASE_TIMEOUT_MS,
	);

	it.skipIf(!SWEEPS).each([
		["the runner is killed with SIGKILL, alone", [], 1, "SIGKILL"],
		["the runner is killed with SIGKILL, in a --parallel run", ["--parallel=4"], 4, "SIGKILL"],
		["the runner stops on SIGTERM, alone", [], 1, "SIGTERM"],
		["the runner stops on SIGTERM, in a --parallel run", ["--parallel=4"], 4, "SIGTERM"],
		["the runner stops on Ctrl-C", [], 1, "SIGINT"],
	] as const)(
		"are gone once the next run starts after %s",
		async (_label, args, running, signal) => {
			const dirs = makeRunDirs(8);
			try {
				const run = startRun(dirs, "hang", [...args]);
				await waitForProbes(dirs, running);
				run.kill(signal);
				await run.exited;
				await waitForProbeProcessesToEnd(dirs);
				await runAgain(dirs);
				expect(preloadDirs(dirs.tmp)).toEqual([]);
			} finally {
				await endCase(dirs);
			}
		},
		CASE_TIMEOUT_MS,
	);

	it.skipIf(!SWEEPS)(
		"are gone once the next run starts after a worker is killed mid-run",
		async () => {
			const dirs = makeRunDirs(8);
			try {
				const run = startRun(dirs, "hang", ["--parallel=4"]);
				await waitForProbes(dirs, 4);
				const [worker] = probePids(dirs);
				process.kill(worker!, "SIGKILL");
				await waitFor(() => !isAlive(worker!), "the killed worker to end");
				run.kill("SIGTERM");
				await run.exited;
				await waitForProbeProcessesToEnd(dirs);
				await runAgain(dirs);
				expect(preloadDirs(dirs.tmp)).toEqual([]);
			} finally {
				await endCase(dirs);
			}
		},
		CASE_TIMEOUT_MS,
	);

	it(
		"of a live run are left alone by another run's sweep",
		async () => {
			const dirs = makeRunDirs(1);
			try {
				// A run that stays up: endCase ends it.
				startRun(dirs, "hang");
				await waitForProbes(dirs, 1);
				const liveDirs = preloadDirs(dirs.tmp);
				await runAgain(dirs);
				expect({ liveDirs: liveDirs.length > 0, after: preloadDirs(dirs.tmp) }).toEqual({
					liveDirs: true,
					after: liveDirs,
				});
			} finally {
				await endCase(dirs);
			}
		},
		CASE_TIMEOUT_MS,
	);

	it.skipIf(!SWEEPS).each(["SIGTERM", "SIGKILL"] as const)(
		"given to a test run stay while it runs on after its runner ended on %s, and go once it has ended",
		async signal => {
			const dirs = makeRunDirs(2);
			try {
				fs.writeFileSync(path.join(dirs.project, "runner.ts"), RUNNER);
				const testRun = [process.execPath, "--no-env-file", "test", "probe2.test.ts"];
				const argv = [process.execPath, "--no-env-file", "runner.ts", ...testRun];
				const runner = startProcess(dirs, argv, probeEnv(dirs, "hang"));
				await waitForProbes(dirs, 1);
				const [running] = probePids(dirs);
				const used = probeDirsOf(dirs, running!);
				// One of them is the runner's.
				expect(used).toContain(fs.readFileSync(path.join(dirs.project, "given"), "utf8"));
				runner.kill(signal);
				await runner.exited;
				await runAgain(dirs);
				expect({ runs: isAlive(running!), left: used.filter(dir => fs.existsSync(dir)) }).toEqual({
					runs: true,
					left: used,
				});
				process.kill(running!, "SIGKILL");
				await waitForProbeProcessesToEnd(dirs);
				await runAgain(dirs);
				expect(preloadDirs(dirs.tmp)).toEqual([]);
			} finally {
				await endCase(dirs);
			}
		},
		CASE_TIMEOUT_MS,
	);

	// Root may inspect every process.
	it.skipIf(!SWEEPS || process.getuid?.() === 0)(
		"stay while a process that forbids inspection has them in its arguments, which stops no other's removal",
		async () => {
			const dirs = makeRunDirs(1);
			try {
				const run = startRun(dirs, "hang");
				await waitForProbes(dirs, 1);
				const [root, bin] = probeDirsOf(dirs, run.pid);
				run.kill("SIGKILL");
				await run.exited;
				// Linux lets no process of this account inspect one whose program the account may not read.
				const program = path.join(dirs.dir, "sh");
				fs.copyFileSync("/bin/sh", program);
				fs.chmodSync(program, 0o111);
				const closed = Bun.spawn([program, "-c", "read line", "sh", path.join(root!, "socket")], {
					cwd: dirs.dir,
					env: {},
					stdin: "pipe",
					stdout: "ignore",
					stderr: "ignore",
				});
				try {
					expect(() => fs.readlinkSync(`/proc/${closed.pid}/cwd`)).toThrow("EACCES");
					expect(() => fs.readFileSync(`/proc/${closed.pid}/environ`)).toThrow("EACCES");
					await runAgain(dirs);
					expect({ root: fs.existsSync(root!), bin: fs.existsSync(bin!) }).toEqual({ root: true, bin: false });
				} finally {
					closed.kill("SIGKILL");
					await closed.exited;
				}
				await runAgain(dirs);
				expect(preloadDirs(dirs.tmp)).toEqual([]);
			} finally {
				await endCase(dirs);
			}
		},
		CASE_TIMEOUT_MS,
	);

	it.skipIf(!SWEEPS)(
		"are swept only when ours, with an owner of this kernel and pid namespace that is gone, and in no one's use",
		async () => {
			const dirs = makeRunDirs(1);
			try {
				await runAgain(dirs);
				// The probe's process has ended. Its directory was `omp-test-root-<pid>-<kernel>-XXXXXX`.
				const [ended] = probePids(dirs);
				const [root] = probeDirsOf(dirs, ended!);
				const [, kernel = ""] = /^omp-test-root-\d+-(.+)-[^-]{6}$/.exec(path.basename(root!)) ?? [];
				expect(kernel).not.toBe("");
				const otherKernel = `${kernel[0] === "0" ? "1" : "0"}${kernel.slice(1)}`;
				const removed = [`omp-test-root-${ended}-${kernel}-dead01`, `omp-test-bin-${ended}-${kernel}-dead02`];
				const visited = `omp-test-home-${ended}-${kernel}-shell1`;
				const opened = `omp-test-root-${ended}-${kernel}-pager1`;
				const seeded: Record<string, "dir" | "file" | "link"> = {
					[removed[0]!]: "dir",
					[removed[1]!]: "dir",
					[visited]: "dir",
					[opened]: "dir",
					[`omp-test-root-${ended}-${otherKernel}-other1`]: "dir",
					[`omp-test-root-${process.pid}-${kernel}-alive1`]: "dir",
					"omp-test-root-old123": "dir",
					[`omp-test-notes-${ended}-${kernel}-mine01`]: "dir",
					[`omp-test-root-${ended}-${kernel}-copy01-kept`]: "dir",
					[`other-omp-test-root-${ended}-${kernel}-dead03`]: "dir",
					[`omp-test-root-${ended}-${kernel}-link01`]: "link",
					[`omp-test-root-${ended}-${kernel}-file01`]: "file",
				};
				const target = path.join(dirs.dir, "link-target");
				fs.mkdirSync(target);
				fs.writeFileSync(path.join(target, "kept"), "kept\n");
				for (const [name, kind] of Object.entries(seeded)) {
					const entry = path.join(dirs.tmp, name);
					if (kind === "dir") fs.mkdirSync(entry);
					else if (kind === "file") fs.writeFileSync(entry, "");
					else fs.symlinkSync(target, entry);
				}
				// Someone looks at what a dead run left: a shell opened in one directory, and a program
				// that got a file of another as its argument.
				const wait = ["/bin/sh", "-c", "read line", "sh"];
				const stdio = { env: {}, stdin: "pipe", stdout: "ignore", stderr: "ignore" } as const;
				const people = [
					Bun.spawn(wait, { ...stdio, cwd: path.join(dirs.tmp, visited) }),
					Bun.spawn([...wait, path.join(dirs.tmp, opened, "log")], { ...stdio, cwd: dirs.dir }),
				];
				try {
					await runAgain(dirs);
				} finally {
					for (const person of people) person.kill("SIGKILL");
					await Promise.all(people.map(person => person.exited));
				}
				expect({
					left: Object.keys(seeded)
						.filter(name => exists(path.join(dirs.tmp, name)))
						.sort(),
					targetKept: fs.existsSync(path.join(target, "kept")),
				}).toEqual({
					left: Object.keys(seeded)
						.filter(name => !removed.includes(name))
						.sort(),
					targetKept: true,
				});
			} finally {
				await endCase(dirs);
			}
		},
		CASE_TIMEOUT_MS,
	);
});

describe("a test run's result", () => {
	// Root removes what no one may write, and Windows has no such mode.
	it.skipIf(process.platform === "win32" || process.getuid?.() === 0).each([
		["passes", "lock", 0, []],
		["fails", "lock fail", 1, ["(fail) runs"]],
	] as const)(
		"is its tests' own when a directory cannot be removed and its test %s",
		async (_label, does, exitCode, failures) => {
			const dirs = makeRunDirs(1);
			try {
				const run = startRun(dirs, does);
				const [report] = await Promise.all([new Response(run.stderr).text(), run.exited]);
				const left = preloadDirs(dirs.tmp);
				expect({
					exitCode: run.exitCode,
					failures: report.split("\n").flatMap(line => /^\(fail\) \S+/.exec(line) ?? []),
					left: left.length,
				}).toEqual({ exitCode, failures: [...failures], left: 1 });
				// The run says what it left.
				expect(report).toContain(path.join(dirs.tmp, left[0]!));
				// The next run tries again, cannot either, and still reports its own result.
				expect({ next: await runAgain(dirs), left: preloadDirs(dirs.tmp) }).toEqual({ next: 0, left });
			} finally {
				await endCase(dirs);
			}
		},
		CASE_TIMEOUT_MS,
	);

	it(
		"does not depend on how long the removal takes",
		async () => {
			const dirs = makeRunDirs(1);
			try {
				// `--timeout` bounds each hook too. The probe has a bound of its own; its 3,000 files take
				// longer than 1 ms to remove.
				expect({
					exitCode: await startRun(dirs, "fill", ["--timeout=1"]).exited,
					left: preloadDirs(dirs.tmp),
				}).toEqual({ exitCode: 0, left: [] });
			} finally {
				await endCase(dirs);
			}
		},
		CASE_TIMEOUT_MS,
	);

	it.skipIf(process.platform === "win32").each(["SIGTERM", "SIGINT"] as const)(
		"does not keep a test that never yields from ending on %s",
		async signal => {
			const dirs = makeRunDirs(1);
			try {
				const run = startRun(dirs, "spin");
				await waitForProbes(dirs, 1);
				run.kill(signal);
				const ended = await Promise.race([run.exited.then(() => true), Bun.sleep(20_000).then(() => false)]);
				expect({ ended, signalCode: run.signalCode }).toEqual({ ended: true, signalCode: signal });
			} finally {
				await endCase(dirs);
			}
		},
		CASE_TIMEOUT_MS,
	);
});

describe.skipIf(process.platform !== "linux")("a case's cleanup", () => {
	/** A process that waits 120 s in `cwd`, as a probe a case recorded does. */
	const startSleeper = (cwd: string) =>
		Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 120_000)"], {
			cwd,
			stdin: "ignore",
			stdout: "ignore",
			stderr: "ignore",
		});

	it(
		"kills a recorded process only when it runs inside the case's directory, not in a sibling that shares its prefix",
		async () => {
			const dirs = makeRunDirs(0);
			const sibling = `${dirs.dir}-unrelated`;
			fs.mkdirSync(sibling);
			const inside = path.join(dirs.dir, "child");
			fs.mkdirSync(inside);
			const outsider = startSleeper(sibling);
			const insider = startSleeper(inside);
			try {
				// The case recorded both pids, as a stale record would name a process that took the pid since.
				for (const child of [outsider, insider])
					fs.writeFileSync(path.join(dirs.pids, `${child.pid}-probe.test.ts`), "[]");
				await endCase(dirs);
				await insider.exited;
				expect({ outsiderAlive: isAlive(outsider.pid), insiderSignal: insider.signalCode }).toEqual({
					outsiderAlive: true,
					insiderSignal: "SIGKILL",
				});
			} finally {
				outsider.kill("SIGKILL");
				insider.kill("SIGKILL");
				await Promise.all([outsider.exited, insider.exited]);
				fs.rmSync(sibling, { recursive: true, force: true });
				fs.rmSync(dirs.dir, { recursive: true, force: true });
			}
		},
		CASE_TIMEOUT_MS,
	);

	it(
		"kills every other recorded process when one ends between its check and its kill",
		async () => {
			const dirs = makeRunDirs(0);
			const inside = path.join(dirs.dir, "child");
			fs.mkdirSync(inside);
			const sleepers = [startSleeper(inside), startSleeper(inside)];
			const endsFirst = sleepers[0]!.pid;
			const kill = process.kill.bind(process);
			// That one ends just before its kill, which then finds no such process.
			const killSpy = spyOn(process, "kill").mockImplementation((pid, signal) => {
				if (pid !== endsFirst || signal !== "SIGKILL") return kill(pid, signal);
				kill(pid, signal);
				throw Object.assign(new Error(`kill ${pid}: no such process`), { code: "ESRCH" });
			});
			try {
				for (const child of sleepers) fs.writeFileSync(path.join(dirs.pids, `${child.pid}-probe.test.ts`), "[]");
				await endCase(dirs);
				await Promise.all(sleepers.map(child => child.exited));
				expect(sleepers.map(child => child.signalCode)).toEqual(["SIGKILL", "SIGKILL"]);
			} finally {
				killSpy.mockRestore();
				for (const child of sleepers) child.kill("SIGKILL");
				await Promise.all(sleepers.map(child => child.exited));
				fs.rmSync(dirs.dir, { recursive: true, force: true });
			}
		},
		CASE_TIMEOUT_MS,
	);
});

/** Whether `file` exists as an entry of any kind, a dangling link included. */
function exists(file: string): boolean {
	try {
		fs.lstatSync(file);
		return true;
	} catch {
		return false;
	}
}
