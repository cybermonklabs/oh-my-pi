/**
 * The directories the test preload makes in the temp dir (`omp-test-root-*`, `omp-test-bin-*`,
 * `omp-test-home-*`) do not outlive the run that made them. Each case starts `bun test` on a small
 * project whose bunfig.toml preloads `scripts/test-preload.ts`, in a temporary directory of the
 * case's own (`TMPDIR`), ends it one way or another, and lists what the run left there. Whatever
 * a case ends in, a failed check included, it ends every process it started before it removes its
 * directory ({@link endCase}).
 *
 * A process that ends normally, stops on SIGTERM or calls `process.exit` removes its directories
 * as it ends; a signal another listener handles is left to that listener, and one the process
 * started ignoring leaves it running, as it would without the preload. A process killed with
 * SIGKILL cannot, and the workers of a `--parallel` runner stopped with SIGTERM may not, since the
 * runner ends them right after it forwards the signal; the next run removes those as it starts:
 * only directories named for this kernel (its boot id) and pid namespace whose owning process is
 * gone, never a live run's, an older run's, another kernel's, or anything else in the temp dir.
 */
import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Subprocess } from "bun";
import { ownedTempDirPrefix } from "./test-env";

const preload = path.join(import.meta.dir, "test-preload.ts");

/**
 * A test file that records its process and the directories the preload made for it (its config
 * root, and the first PATH entry when that is the preload's own), then ends as `PROBE_MODE` says:
 * normally, by `process.exit`, or never.
 */
const PROBE_TEST = `import { it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

it("runs", async () => {
	const first = (process.env.PATH ?? "").split(path.delimiter)[0] ?? "";
	const made = [process.env.OMP_CONFIG_ROOT, path.basename(first).startsWith("omp-test-bin-") ? first : undefined];
	const record = path.join(process.env.PROBE_PIDS!, \`\${process.pid}-\${path.basename(import.meta.path)}\`);
	// Written whole, then renamed, so a reader never finds half a record.
	fs.writeFileSync(\`\${record}.part\`, JSON.stringify(made.filter(Boolean)));
	fs.renameSync(\`\${record}.part\`, record);
	if (process.env.PROBE_MODE === "exit") process.exit(0);
	if (process.env.PROBE_MODE === "hang") await new Promise(() => {});
}, 600_000);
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

/** A process a case started: its stdout piped, nothing else. */
type CaseProcess = Subprocess<"ignore", "pipe", "ignore">;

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
	const child = Bun.spawn(argv, { cwd: dirs.project, env, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
	dirs.started.push(child);
	return child;
}

/** Starts `bun test` in the case's project, its probes ending as `mode` says. */
function startRun(dirs: RunDirs, mode: string, args: string[] = []): CaseProcess {
	return startProcess(dirs, [process.execPath, "--no-env-file", "test", ...args], {
		PROBE_PIDS: dirs.pids,
		PROBE_MODE: mode,
	});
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

/** The directories the preload made for process `pid`'s probes, as they recorded them. */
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
async function runAgain(dirs: RunDirs): Promise<void> {
	await startRun(dirs, "", ["probe1.test.ts"]).exited;
}

/** Waits until `count` probes have recorded themselves. */
async function waitForProbes(dirs: RunDirs, count: number): Promise<void> {
	await waitFor(() => probeRecords(dirs).length >= count, `${count} probes`);
}

async function waitForProbeProcessesToEnd(dirs: RunDirs): Promise<void> {
	await waitFor(() => probePids(dirs).every(pid => !isAlive(pid)), "the probe processes to end");
}

const CASE_TIMEOUT_MS = 180_000;

/** Whether a process can handle SIGTERM: on Windows, Bun's `kill` ends it at once. */
const HANDLES_SIGTERM = process.platform !== "win32";

/** Whether a run sweeps a dead owner's directories: on Linux, where a directory's name holds its owner's kernel and pid namespace. */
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

	it.skipIf(!HANDLES_SIGTERM)(
		"are gone when the runner stops on SIGTERM",
		async () => {
			const dirs = makeRunDirs(8);
			try {
				const run = startRun(dirs, "hang");
				await waitForProbes(dirs, 1);
				run.kill("SIGTERM");
				await run.exited;
				await waitForProbeProcessesToEnd(dirs);
				expect(preloadDirs(dirs.tmp)).toEqual([]);
			} finally {
				await endCase(dirs);
			}
		},
		CASE_TIMEOUT_MS,
	);

	it.skipIf(!HANDLES_SIGTERM)(
		"of a --parallel worker are gone when that worker gets SIGTERM",
		async () => {
			const dirs = makeRunDirs(8);
			try {
				startRun(dirs, "hang", ["--parallel=4"]);
				await waitForProbes(dirs, 4);
				const [worker] = probePids(dirs);
				const made = probeDirsOf(dirs, worker!);
				const existing = () => made.filter(dir => fs.existsSync(dir)).length;
				const before = existing();
				process.kill(worker!, "SIGTERM");
				await waitFor(() => !isAlive(worker!), "the worker to end");
				expect({ before, after: existing() }).toEqual({ before: made.length, after: 0 });
				expect(made.length).toBeGreaterThan(0);
			} finally {
				await endCase(dirs);
			}
		},
		CASE_TIMEOUT_MS,
	);

	it.skipIf(!SWEEPS).each([
		["the runner is killed with SIGKILL, alone", [], 1, "SIGKILL", true],
		["the runner is killed with SIGKILL, in a --parallel run", ["--parallel=4"], 4, "SIGKILL", true],
		// The runner forwards SIGTERM to its workers and ends them right after: whether a worker's own
		// handler finishes first is a race, so some or none of their directories are left.
		["a --parallel runner stops on SIGTERM", ["--parallel=4"], 4, "SIGTERM", false],
	] as const)(
		"are gone once the next run starts after %s",
		async (_label, args, running, signal, alwaysLeft) => {
			const dirs = makeRunDirs(8);
			try {
				const run = startRun(dirs, "hang", [...args]);
				await waitForProbes(dirs, running);
				run.kill(signal);
				await run.exited;
				await waitForProbeProcessesToEnd(dirs);
				// Left for the next run: no process that made them had the chance to remove them.
				if (alwaysLeft) expect(preloadDirs(dirs.tmp).length).toBeGreaterThan(0);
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

	it.skipIf(!SWEEPS)(
		"are swept only when ours, named for this kernel and pid namespace, with a provably dead owner",
		async () => {
			const dirs = makeRunDirs(1);
			try {
				// A process that has ended: its pid names no process now.
				const ended = Bun.spawn([process.execPath, "-e", ""], {
					stdin: "ignore",
					stdout: "ignore",
					stderr: "ignore",
				});
				await ended.exited;
				const deadRoot = ownedTempDirPrefix("omp-test-root-", ended.pid);
				const deadBin = ownedTempDirPrefix("omp-test-bin-", ended.pid);
				// `<prefix><pid>-<pid namespace>-<kernel>-`: the same owner in another namespace or kernel.
				const [namespace, kernel = ""] = deadRoot.slice(`omp-test-root-${ended.pid}-`.length).split("-");
				const otherKernel = `${kernel[0] === "0" ? "1" : "0"}${kernel.slice(1)}`;
				// What a host whose name has the same CRC32 as this one's would have named its directory.
				const sameHostCrc = Bun.hash.crc32(os.hostname()).toString(16).padStart(8, "0");
				const removed = [`${deadRoot}dead01`, `${deadBin}dead02`];
				const seeded: Record<string, "dir" | "file" | "link"> = {
					[removed[0]!]: "dir",
					[removed[1]!]: "dir",
					[`omp-test-root-${ended.pid}-${namespace}-${otherKernel}-boot01`]: "dir",
					[`omp-test-root-${ended.pid}-${namespace}-${sameHostCrc}-coll01`]: "dir",
					[`omp-test-root-${ended.pid}-1-${kernel}-other2`]: "dir",
					[`omp-test-root-${ended.pid}-u-unkn01`]: "dir",
					[`${ownedTempDirPrefix("omp-test-root-", process.pid)}alive1`]: "dir",
					"omp-test-root-old123": "dir",
					[`other-${deadRoot}dead03`]: "dir",
					[`${deadRoot}link01`]: "link",
					[`${deadRoot}file01`]: "file",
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
				await runAgain(dirs);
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

/**
 * Run outside the test runner. It arms the cleanup (`createProductionChildEnv` makes a home and a
 * PATH directory of its own) and sends itself `PROBE_SIGNAL`, as `PROBE_CASE` (a key of
 * {@link SIGNAL_CASES}) says. Its listener, where it has one, handles the signal and exits with 23
 * once the emission is over.
 */
const SIGNAL_PROBE = `import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createProductionChildEnv } from ${JSON.stringify(path.join(import.meta.dir, "test-env.ts"))};

const signal = process.env.PROBE_SIGNAL;
const probeCase = process.env.PROBE_CASE;
const handle = () => {
	console.log("HANDLED");
	setImmediate(() => process.exit(23));
};
if (probeCase === "once-before") process.once(signal, handle);
const { HOME: home } = createProductionChildEnv();
if (probeCase === "prepend-after") process.prependOnceListener(signal, handle);
if (probeCase === "removed-all") {
	process.removeAllListeners(signal);
	createProductionChildEnv();
}
if (probeCase === "unremovable") {
	const locked = path.join(home, "unremovable");
	fs.mkdirSync(locked);
	fs.writeFileSync(path.join(locked, "file"), "");
	fs.chmodSync(locked, 0o500);
}
if (probeCase === "prepend-emit") {
	process.prependOnceListener(signal, handle);
	process.emit(signal, signal);
} else {
	process.kill(process.pid, signal);
}
if (probeCase === "ignored") {
	// The kernel discards a signal sent while the process ignores it. Still ignored now, so no
	// listener took that over: the signal is gone and the process goes on.
	const ignored = BigInt(\`0x\${/^SigIgn:\\s*([0-9a-f]+)$/m.exec(fs.readFileSync("/proc/self/status", "utf8"))[1]}\`);
	if (((ignored >> BigInt(os.constants.signals[signal] - 1)) & 1n) === 1n) {
		console.log("SURVIVED");
		process.exit(0);
	}
}
await new Promise(() => {});
`;

/**
 * The ways {@link SIGNAL_PROBE} meets its signal, and how each ends: handled by its own listener
 * (exit 23), ended by the signal, or going on (exit 0); and which of the preload's directories,
 * by kind, it leaves.
 */
const SIGNAL_CASES = {
	none: { label: "no listener of its own", end: "signal", left: [] },
	"once-before": { label: "a once listener added before the cleanup", end: "handled", left: [] },
	"prepend-after": { label: "a once listener prepended after the cleanup", end: "handled", left: [] },
	"prepend-emit": {
		label: "a once listener prepended, then the signal emitted before a microtask runs",
		end: "handled",
		left: [],
	},
	"removed-all": { label: "all its listeners removed, then the cleanup armed again", end: "signal", left: [] },
	unremovable: { label: "a directory in its home it may not write", end: "signal", left: ["home"] },
	ignored: { label: "the signal ignored since it started", end: "survived", left: [] },
} as const;

describe.skipIf(process.platform === "win32")("the cleanup's signal handling", () => {
	it.each(
		(["SIGTERM", "SIGINT", "SIGHUP"] as const).flatMap(signal =>
			(Object.keys(SIGNAL_CASES) as (keyof typeof SIGNAL_CASES)[]).map(
				probeCase => [signal, SIGNAL_CASES[probeCase].label, probeCase] as const,
			),
		),
	)(
		"on %s, with %s",
		async (signal, _label, probeCase) => {
			const dirs = makeRunDirs(0);
			try {
				fs.writeFileSync(path.join(dirs.project, "signal-probe.ts"), SIGNAL_PROBE);
				const probe = [process.execPath, "--no-env-file", "signal-probe.ts"];
				// The shell's `trap ''` ignores the signal, and the probe inherits that through `exec`.
				const argv =
					probeCase === "ignored"
						? ["/bin/sh", "-c", `trap '' ${signal.slice("SIG".length)}; exec "$@"`, "sh", ...probe]
						: probe;
				const child = startProcess(dirs, argv, { PROBE_SIGNAL: signal, PROBE_CASE: probeCase });
				const [stdout] = await Promise.all([new Response(child.stdout).text(), child.exited]);
				const { end, left } = SIGNAL_CASES[probeCase];
				// Handled: the listener decides, and its exit removes the directories. Not handled: the
				// cleanup removes what it can and the signal ends the process as it would have. Ignored:
				// the process goes on, and its exit removes them.
				expect({
					printed: stdout.trim(),
					exitCode: child.exitCode,
					signalCode: child.signalCode,
					// Each by its kind, `omp-test-<kind>-…`: `root`, `bin` or `home`.
					left: preloadDirs(dirs.tmp).map(name => name.split("-")[2]),
				}).toEqual({
					printed: { handled: "HANDLED", signal: "", survived: "SURVIVED" }[end],
					exitCode: { handled: 23, signal: null, survived: 0 }[end],
					signalCode: end === "signal" ? signal : null,
					left: [...left],
				});
			} finally {
				// The directory the probe made unremovable, made removable again for the case's own cleanup.
				for (const name of preloadDirs(dirs.tmp)) {
					const locked = path.join(dirs.tmp, name, "unremovable");
					if (fs.existsSync(locked)) fs.chmodSync(locked, 0o700);
				}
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
