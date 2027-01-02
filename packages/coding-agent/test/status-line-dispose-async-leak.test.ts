/**
 * Regression: the status line's background reads (git status, `gh pr view`)
 * outlive `dispose()`. A late result then reached the host after tests reset
 * the global settings (or after the session's status line was replaced),
 * hitting the settings proxy and throwing "Settings not initialized".
 *
 * Contract: after `dispose()`, a background read that resolves later neither
 * reports to the host (`onPullRequest`) nor publishes new facts, the git work
 * the read still runs (the label, `git status`, the default branch) is
 * aborted, a `git status` still running is stopped (it would outlive the
 * line), also when the process exits right after dispose(), the read starts
 * nothing after the await it was in, and no later paint starts a read.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { Subprocess } from "bun";
import { dlopen, FFIType, type Pointer, read } from "bun:ffi";
import * as fs from "node:fs";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { github } from "@oh-my-pi/pi-coding-agent/utils/github";
import type { VcsGitRepo, VcsRepo } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { TempDir } from "@oh-my-pi/pi-utils";
import { OWN_PROCESS_PROBE } from "./helpers/own-process";
import { flushStatus, lineText, statusLine, statusSession } from "./helpers/session-status-line";
import {
	bar,
	CLEAN,
	type GitStatus,
	gitRepo,
	mockRepos,
	PR_7,
	paint,
	refHead,
	useInMemorySettings,
} from "./helpers/ucodingagen13";

useInMemorySettings();

afterEach(() => {
	vi.restoreAllMocks();
});

/** A disposed line on `feature/x` whose PR lookup answers `result` only once `release()` runs. */
async function disposeDuringLookup(
	result: { exitCode: number; stdout: string; stderr: string },
	afterDispose = () => {},
) {
	mockRepos(gitRepo("/repo/dispose", () => refHead("feature/x")));
	const ghStarted = Promise.withResolvers<void>();
	const releaseGh = Promise.withResolvers<void>();
	vi.spyOn(github, "run").mockImplementation(async () => {
		ghStarted.resolve();
		await releaseGh.promise;
		return result;
	});
	const line = statusLine(statusSession(), bar(["git", "pr"]));
	const onPullRequest = vi.fn();
	line.onPullRequest = onPullRequest;
	lineText(line);
	await ghStarted.promise;
	const before = line.facts();
	line.dispose();
	afterDispose();
	releaseGh.resolve();
	await flushStatus();
	return { line, before, onPullRequest };
}

/**
 * A process held by a pidfd ({@link ProcessWatch.find}), with the pid and the start time (`/proc/<pid>/stat` field
 * 22) it had when it was found. Signals go through the pidfd, which no process that takes the pid over can receive.
 */
interface ProcessId {
	pid: number;
	start: string;
	fd: number;
}

/** Whether a read of `/proc` failed because the process or thread is gone. */
function isGone(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	return code === "ENOENT" || code === "ESRCH";
}

/**
 * State, parent and start time of `pid` (of its thread `task`, when given), from Linux's `/proc`; `undefined` once it
 * is gone. Any other failure to read it throws.
 */
function procStat(pid: number, task?: string): { state: string; parent: number; start: string } | undefined {
	let stat: string;
	try {
		stat = fs.readFileSync(task === undefined ? `/proc/${pid}/stat` : `/proc/${pid}/task/${task}/stat`, "utf8");
	} catch (error) {
		if (isGone(error)) return undefined;
		throw error;
	}
	// The command name (field 2) is in parentheses and may hold spaces.
	const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
	return { state: fields[0] ?? "", parent: Number(fields[1]), start: fields[19] ?? "" };
}

/** Whether a process or thread in `state` has ended: a zombie, or dead. */
function ended(state: string): boolean {
	return state === "Z" || state === "X";
}

/** Linux's pidfd system calls and errno values; the numbers are the same on x86-64 and arm64. */
const SYS_PIDFD_SEND_SIGNAL = 424;
const SYS_PIDFD_OPEN = 434;
const SIGKILL = 9;
const ESRCH = 3;

/** libc's `syscall`, `close` and `__errno_location`, as {@link libc} loads them. */
interface Libc {
	syscall(number: number, ...words: [number, number, number, number, number, number]): number | bigint;
	close(fd: number): number;
	__errno_location(): Pointer | null;
}

let loaded: Libc | undefined;

/**
 * libc, loaded at the first use: the rows that use it run on Linux alone. `syscall` is variadic: it gets the six
 * argument words that musl's reads, unused ones zero.
 */
function libc(): Libc {
	if (loaded) return loaded;
	const symbols = {
		syscall: { args: Array.from({ length: 7 }, () => FFIType.i64), returns: FFIType.i64 },
		close: { args: [FFIType.i32], returns: FFIType.i32 },
		__errno_location: { args: [], returns: FFIType.ptr },
	} as const;
	for (const name of ["libc.so.6", "libc.so"]) {
		try {
			loaded = dlopen(name, symbols).symbols as unknown as Libc;
			return loaded;
		} catch {
			// Not this system's libc.
		}
	}
	throw new Error("no libc to load for the pidfd system calls");
}

/** The errno of the last libc call that failed. */
function errno(): number {
	const at = libc().__errno_location();
	return at === null ? -1 : read.i32(at);
}

/** A new pidfd of the process `pid` names, or `undefined` if it names none; any other failure throws. */
function pidfdOpen(pid: number): number | undefined {
	const fd = Number(libc().syscall(SYS_PIDFD_OPEN, pid, 0, 0, 0, 0, 0));
	if (fd >= 0) return fd;
	const error = errno();
	if (error === ESRCH) return undefined;
	throw new Error(`pidfd_open ${pid}: errno ${error}`);
}

/** Send `signal` (0 sends none) to the process the pidfd `fd` holds; whether it is there, not yet reaped. */
function signalFd(fd: number, signal: number): boolean {
	if (Number(libc().syscall(SYS_PIDFD_SEND_SIGNAL, fd, signal, 0, 0, 0, 0)) === 0) return true;
	const error = errno();
	if (error === ESRCH) return false;
	throw new Error(`pidfd_send_signal ${signal}: errno ${error}`);
}

/**
 * The processes a row finds, each held by a pidfd until the watch is disposed of. `/proc` must give the pids of this
 * process's own pid namespace: the pidfd system calls read pids there. A watch is made before the row starts any
 * process, so a system without pidfds fails the row before it has anything to clean up.
 */
class ProcessWatch implements Disposable {
	#byPid = new Map<number, ProcessId>();
	#all: ProcessId[] = [];

	constructor() {
		// `NStgid` lists this process's pid in the namespace `/proc` is for and in each one nested below it.
		const status = fs.readFileSync("/proc/self/status", "utf8");
		const ids = /^NStgid:\s*(.*)$/m.exec(status)?.[1]?.trim().split(/\s+/);
		if (ids?.length !== 1 || ids[0] !== String(process.pid)) {
			throw new Error(`/proc is not this process's pid namespace's: NStgid ${ids?.join(" ")}`);
		}
		// The pidfd calls the row depends on, tried on this process.
		const self = pidfdOpen(process.pid);
		if (self === undefined) throw new Error("pidfd_open found no process for this one");
		try {
			if (!signalFd(self, 0)) throw new Error("pidfd_send_signal found no process for this one");
		} finally {
			libc().close(self);
		}
	}

	/**
	 * The process `pid` names, if `inspect` gives a start time for it: the pidfd opens before `inspect` reads
	 * `/proc/<pid>`, and the process is kept only if that pidfd's process is not yet reaped after `inspect` returned,
	 * so `inspect` read that process and no other that took the pid. A process found before is the same object, and
	 * `inspect` answers for it again.
	 */
	find(pid: number, inspect: (pid: number) => string | undefined): ProcessId | undefined {
		const known = this.#byPid.get(pid);
		// A process not yet reaped keeps its pid: the pid still names it.
		if (known && signalFd(known.fd, 0)) {
			return inspect(pid) !== undefined && signalFd(known.fd, 0) ? known : undefined;
		}
		const fd = pidfdOpen(pid);
		if (fd === undefined) return undefined;
		let kept = false;
		try {
			const start = inspect(pid);
			if (start === undefined || !signalFd(fd, 0)) return undefined;
			const id = { pid, start, fd };
			this.#byPid.set(pid, id);
			this.#all.push(id);
			kept = true;
			return id;
		} finally {
			if (!kept) libc().close(fd);
		}
	}

	[Symbol.dispose](): void {
		for (const id of this.#all) libc().close(id.fd);
		this.#all = [];
		this.#byPid.clear();
	}
}

/**
 * The `git status` processes whose working directory is `dir` and that `caller` started, from Linux's `/proc`. A git
 * of another process in `dir` is not one of them ({@link startedBy}).
 */
function gitStatusIn(watch: ProcessWatch, dir: string, caller: SupervisedCaller): ProcessId[] {
	const found: ProcessId[] = [];
	const inDir = (pid: number) => {
		try {
			return fs.readlinkSync(`/proc/${pid}/cwd`) === dir;
		} catch {
			// The process ended, or is not ours to read.
			return false;
		}
	};
	for (const entry of fs.readdirSync("/proc")) {
		if (!/^\d+$/.test(entry)) continue;
		// A cheap first look, so only a likely git gets a pidfd; `find` reads it all again.
		if (!inDir(Number(entry))) continue;
		const id = watch.find(Number(entry), pid => {
			if (!inDir(pid)) return undefined;
			try {
				const argv = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
				if (path.basename(argv[0] ?? "") !== "git" || !argv.includes("status")) return undefined;
			} catch {
				return undefined;
			}
			// Read before the entry: a child of the supervisor counts only once the caller was reaped before it.
			const callerGone = !signalFd(caller.id.fd, 0);
			const stat = procStat(pid);
			return stat && startedBy(caller, pid, stat.parent, callerGone) ? stat.start : undefined;
		});
		if (id) found.push(id);
	}
	return found;
}

/**
 * Whether the process `pid`, whose `/proc` entry named `parent` as its parent, was started by `caller`: while the
 * caller lives, only its own child; once it was reaped (`callerGone`, read before the entry), also a child of its
 * supervisor, which starts no process but the caller and so adopted it from the caller. Called after that read: the
 * held parent is not yet reaped then, so it was the process the entry named.
 */
function startedBy(caller: SupervisedCaller, pid: number, parent: number, callerGone: boolean): boolean {
	if (parent === caller.id.pid) return signalFd(caller.id.fd, 0);
	return callerGone && parent === caller.supervisor.pid && pid !== caller.id.pid && signalFd(caller.supervisor.fd, 0);
}

/**
 * Whether `id` still runs, or is a child of `caller` not yet reaped. An adopted zombie has exited, unless it is a
 * leader whose main thread ended while another thread runs.
 */
function running(id: ProcessId, caller: number): boolean {
	const stat = procStat(id.pid);
	const threadRuns = stat !== undefined && ended(stat.state) && stat.parent !== caller && threadRunning(id.pid);
	// Checked after the reads: a process not yet reaped then is the one they saw.
	if (stat === undefined || !signalFd(id.fd, 0)) return false;
	return stat.start === id.start && (!ended(stat.state) || stat.parent === caller || threadRuns);
}

/** Whether a thread of `pid` has not ended, from `/proc/<pid>/task`; none of a process that is gone. */
function threadRunning(pid: number): boolean {
	let tasks: string[];
	try {
		tasks = fs.readdirSync(`/proc/${pid}/task`);
	} catch (error) {
		if (isGone(error)) return false;
		throw error;
	}
	return tasks.some(task => {
		const thread = procStat(pid, task);
		return thread !== undefined && !ended(thread.state);
	});
}

/** SIGKILL the process `id` holds and no other, through its pidfd; whether it was there to signal. */
function killProcess(id: ProcessId): boolean {
	return signalFd(id.fd, SIGKILL);
}

/** The row that runs the status line for the git status row below, in a process of its own ({@link startCaller}). */
const CALLER_PROBE = "the status line over a held git status, in a process of its own";

/** What the {@link SUPERVISOR} prints once it reaped every child it had. */
const SUPERVISOR_REAPED = "omp-test-supervisor: reaped every child";

/**
 * The program {@link startCaller} runs the caller under, for `bun -e`. It makes itself a child subreaper (Linux's
 * `PR_SET_CHILD_SUBREAPER`), so each process the caller started that outlives the caller becomes its child, and no
 * other process's. Then it starts the command `OMP_TEST_SUPERVISED_COMMAND` holds, in the directory
 * `OMP_TEST_SUPERVISED_CWD` names and with the environment `OMP_TEST_SUPERVISED_ENV` holds, appends `caller <pid>` to
 * the file `OMP_TEST_SUPERVISED_REPORT` names and, once the caller ended, `exit <code> <signal>`. It starts no other
 * process: each child it has besides the caller is one it adopted from the caller. On SIGTERM it reaps every child it
 * has (`waitid` on any child, until ECHILD), prints {@link SUPERVISOR_REAPED} and exits. `prctl` is variadic: it gets
 * the five argument words glibc's and musl's read.
 */
const SUPERVISOR = `
const { dlopen, FFIType, ptr, read } = require("bun:ffi");
const fs = require("node:fs");
const env = process.env;
const word = FFIType.u64;
let libc;
for (const name of ["libc.so.6", "libc.so"]) {
	try {
		libc = dlopen(name, {
			prctl: { args: [FFIType.i32, word, word, word, word], returns: FFIType.i32 },
			waitid: { args: [FFIType.i32, FFIType.u32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
			__errno_location: { args: [], returns: FFIType.ptr },
		}).symbols;
		break;
	} catch {}
}
const flag = new Int32Array(1);
// PR_SET_CHILD_SUBREAPER, then PR_GET_CHILD_SUBREAPER to see that it holds.
if (!libc || libc.prctl(36, 1, 0, 0, 0) !== 0 || libc.prctl(37, ptr(flag), 0, 0, 0) !== 0 || flag[0] !== 1) {
	throw new Error("this process did not become a child subreaper");
}
const caller = Bun.spawn(JSON.parse(env.OMP_TEST_SUPERVISED_COMMAND), {
	cwd: env.OMP_TEST_SUPERVISED_CWD,
	env: JSON.parse(env.OMP_TEST_SUPERVISED_ENV),
	stdio: ["inherit", "inherit", "inherit"],
});
const report = env.OMP_TEST_SUPERVISED_REPORT;
fs.appendFileSync(report, \`caller \${caller.pid}\\n\`);
caller.exited.then(() => fs.appendFileSync(report, \`exit \${caller.exitCode} \${caller.signalCode}\\n\`));
process.on("SIGTERM", () => {
	const info = new Uint8Array(128);
	for (;;) {
		// waitid(P_ALL, 0, info, WEXITED): each call reaps one child that ended, and waits for one that runs.
		if (libc.waitid(0, 0, ptr(info), 4) === 0) continue;
		const errno = read.i32(libc.__errno_location());
		// EINTR
		if (errno === 4) continue;
		// ECHILD: no child is left.
		if (errno === 10) break;
		fs.writeSync(1, \`omp-test-supervisor: waitid failed with errno \${errno}\\n\`);
		process.exit(1);
	}
	fs.writeSync(1, "${SUPERVISOR_REAPED}\\n");
	process.exit(0);
});
setInterval(() => {}, 1 << 30);
`;

/** The process {@link release} stops at 30 s, which starts the git it tears down. */
interface Caller {
	readonly pid: number;
	/** Whether it ended and its parent reaped it. */
	gone(): boolean;
	/** SIGKILL it, and wait for its reap. */
	kill(): Promise<void>;
	/** Throws if the process that owns what the caller leaves is gone. */
	check?(): void;
}

/** `child`, a child of this process, as a {@link Caller}. */
function ownCaller(child: Subprocess): Caller {
	return {
		pid: child.pid,
		gone: () => child.exitCode !== null || child.signalCode !== null,
		kill: async () => {
			child.kill("SIGKILL");
			await child.exited;
		},
	};
}

/**
 * A caller started by {@link startCaller}: the caller and its supervisor, each held by a pidfd from its start on. Its
 * {@link Caller.check} throws once the supervisor ended: what the caller left is then no longer its to reap. Its
 * disposal kills the caller, asks the supervisor to reap its children and end, and kills it after 10 s.
 */
interface SupervisedCaller extends Caller, AsyncDisposable {
	id: ProcessId;
	supervisor: ProcessId;
	/** The caller's input: it disposes its line once this closes. */
	input: Subprocess<"pipe", "pipe", "pipe">["stdin"];
	/** `<code> <signal>` of the caller's end, once its supervisor reaped it. */
	exit(): Promise<string>;
	/** What the caller printed, once the supervisor ended: this ends it, and throws unless it reaped every child. */
	output(): Promise<string>;
}

/**
 * A `bun test` process that runs {@link CALLER_PROBE} over the repository `root` under a {@link SUPERVISOR}: it paints a
 * line that reads git status there and disposes the line once its input closes. Then it exits at once if
 * `exitAtDispose`, and otherwise passes if the status call settles. `command`, when given, runs in its place. `watch`
 * holds the supervisor from its spawn on, before anything waits, and the caller once its `/proc` entry names the
 * supervisor as its parent.
 *
 * Neither gets this process's environment: a Bun option or a config file it names could preload code that starts a
 * process beside the caller. Both get `PATH`, `TMPDIR` and a `HOME` and `XDG_CONFIG_HOME` with no Bun config; the
 * supervisor runs in that directory, and the caller gets the variables its row reads.
 */
async function startCaller(
	watch: ProcessWatch,
	root: string,
	exitAtDispose: boolean,
	command?: string[],
): Promise<SupervisedCaller> {
	// The limit scripts/ci-test-ts.ts gives `bun test`: without it a hook that sets none of its own gets Bun's 5 s.
	const timeoutMs = (Number(process.env.OMP_TEST_TIMEOUT) || 30) * 1000;
	// git reads none of `.git`'s other files.
	const report = path.join(root, ".git", "omp-test-caller");
	const home = path.join(root, ".git", "omp-test-home");
	fs.mkdirSync(home);
	const base: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: home, XDG_CONFIG_HOME: home };
	if (process.env.TMPDIR) base.TMPDIR = process.env.TMPDIR;
	const supervisor = Bun.spawn([process.execPath, "-e", SUPERVISOR], {
		cwd: home,
		env: {
			...base,
			OMP_TEST_SUPERVISED_REPORT: report,
			// The package's own bunfig.toml decides what a `bun test` started there preloads.
			OMP_TEST_SUPERVISED_CWD: path.join(import.meta.dir, ".."),
			OMP_TEST_SUPERVISED_ENV: JSON.stringify({
				...base,
				OMP_TEST_OWN_PROCESS_PROBE: CALLER_PROBE,
				OMP_TEST_STATUS_CALLER_ROOT: root,
				OMP_TEST_STATUS_CALLER_EXIT: exitAtDispose ? "1" : "0",
			}),
			OMP_TEST_SUPERVISED_COMMAND: JSON.stringify(
				command ?? [
					process.execPath,
					"test",
					import.meta.path,
					"--test-name-pattern",
					RegExp.escape(CALLER_PROBE),
					`--timeout=${timeoutMs}`,
				],
			),
		},
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	const output = Promise.all([new Response(supervisor.stdout).text(), new Response(supervisor.stderr).text()]).then(
		([stdout, stderr]) => `${stdout}\n${stderr}`,
	);
	const line = (kind: string) =>
		fs.existsSync(report) ? new RegExp(`^${kind} (.*)$`, "m").exec(fs.readFileSync(report, "utf8"))?.[1] : undefined;
	const ended = () => supervisor.exitCode !== null || supervisor.signalCode !== null;
	let caller: ProcessId | undefined;
	let ending: Promise<void> | undefined;
	const end = () => {
		ending ??= (async () => {
			try {
				if (caller) killProcess(caller);
			} finally {
				if (!ended()) supervisor.kill("SIGTERM");
				if (!(await within(10_000, ended))) supervisor.kill("SIGKILL");
				await supervisor.exited;
			}
		})();
		return ending;
	};
	try {
		const supervisorId = findChild(watch, supervisor.pid);
		// A loaded machine can take seconds to start bun; the bound only limits a failure.
		await within(60_000, () => line("caller") !== undefined || ended());
		const pid = line("caller");
		if (pid === undefined) {
			await end();
			throw new Error(`the supervisor started no caller:\n${await output}`);
		}
		const id = findChildOf(watch, supervisorId, Number(pid));
		caller = id;
		return {
			id,
			supervisor: supervisorId,
			pid: id.pid,
			input: supervisor.stdin,
			gone: () => !signalFd(id.fd, 0),
			kill: async () => {
				killProcess(id);
				if (!(await within(5_000, () => !signalFd(id.fd, 0)))) {
					throw new Error(`the caller ${id.pid} was not reaped 5 s after its SIGKILL`);
				}
			},
			check: () => {
				if (ended()) {
					throw new Error(
						`ownership handoff failed: the supervisor ${supervisor.pid} ended (${supervisor.exitCode ?? supervisor.signalCode}) before teardown did, and what the caller left is no longer its to reap`,
					);
				}
			},
			exit: async () => {
				await within(5_000, () => line("exit") !== undefined);
				return line("exit") ?? "none";
			},
			output: async () => {
				await end();
				const text = await output;
				if (!text.includes(SUPERVISOR_REAPED)) throw new Error(`the supervisor did not reap every child:\n${text}`);
				return text;
			},
			[Symbol.asyncDispose]: end,
		};
	} catch (error) {
		await end();
		throw error;
	}
}

/**
 * Teardown of the caller process and the `git status` processes it started: `held`, and those `scan` finds. It ends
 * at the first pass whose scan succeeded and that finds the caller gone and none of them running. Each pass before it
 * opens the FIFO, so a reader blocked on it reads end of file, and from 5 s on kills every such git still running,
 * late ones included, through the pidfd it was found with ({@link killProcess}).
 *
 * From 30 s on a pass first kills and reaps the caller, which then starts no git; so does the pass at the cutoff,
 * 40 s, though no pass came between. The cutoff pass then scans, kills the git it finds running (git runs in process
 * groups of its own, which the caller's end does not stop), and reports them. `elapsed` reads the time since teardown
 * started.
 *
 * A step that throws (a scan, a check, a kill, the caller's stop) does not stop teardown: the passes go on opening
 * the FIFO and killing the rest until a scan succeeds or the cutoff, a process whose check threw counts as running,
 * and the first such error is thrown once teardown ends. So is a failed {@link Caller.check} at its end.
 */
async function release(
	fifo: string,
	scan: () => ProcessId[],
	held: ProcessId[],
	caller: Caller,
	elapsed: () => number = sinceNow(),
): Promise<{ callerKilled: boolean; left: ProcessId[] }> {
	// Known processes, so a killed git of the caller still counts until it is reaped. `scan` gives a process it found
	// before as the same object ({@link ProcessWatch.find}).
	const seen = [...held];
	let callerKilled = false;
	let stopped = false;
	let failure: { error: unknown } | undefined;
	const attempt = <T>(step: () => T, otherwise: T): T => {
		try {
			return step();
		} catch (error) {
			failure ??= { error };
			return otherwise;
		}
	};
	const ending = (left: ProcessId[]) => {
		attempt(() => caller.check?.(), undefined);
		if (failure) throw failure.error;
		return { callerKilled, left };
	};
	for (;;) {
		const time = elapsed();
		if (time >= 30_000 && !stopped && !attempt(() => caller.gone(), false)) {
			// The caller goes first: after it, no git starts.
			stopped = true;
			try {
				await caller.kill();
				callerKilled = true;
			} catch (error) {
				failure ??= { error };
			}
		}
		// Read before the scan: a caller that is gone starts no git after it.
		const gone = attempt(() => caller.gone(), false);
		// A scan that threw found nothing, not that nothing is there.
		const scanned = attempt(() => {
			for (const id of scan()) {
				if (!seen.includes(id)) seen.push(id);
			}
			return true;
		}, false);
		const live = seen.filter(id => attempt(() => running(id, caller.pid), true));
		if (gone && scanned && live.length === 0) return ending(live);
		try {
			fs.closeSync(fs.openSync(fifo, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK));
		} catch {
			// ENXIO until a reader has the FIFO open.
		}
		if (time >= 5_000) {
			for (const id of live) attempt(() => killProcess(id), false);
		}
		if (time >= 40_000) return ending(live);
		await Bun.sleep(10);
	}
}

/** The milliseconds since this call, on the real clock. */
function sinceNow(): () => number {
	const started = Date.now();
	return () => Date.now() - started;
}

/** `repository` with a count of its `statusSummary` calls not yet settled. */
function countOpenStatus(repository: VcsRepo): { repository: VcsRepo; open: () => number } {
	let open = 0;
	const counted = new Proxy(repository, {
		get(target, key) {
			const value: unknown = Reflect.get(target, key, target);
			if (key === "statusSummary") {
				return (...args: Parameters<VcsRepo["statusSummary"]>) => {
					open++;
					return target.statusSummary(...args).finally(() => {
						open--;
					});
				};
			}
			// The native methods need their own receiver.
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	return { repository: counted, open: () => open };
}

/** A line on `feature/x` showing its PR, held in its default-branch read until `answer()` runs. */
async function holdDefaultBranch() {
	const started = Promise.withResolvers<unknown>();
	const answer = Promise.withResolvers<string | null>();
	mockRepos(gitRepo("/repo/default-branch", () => refHead("feature/x")));
	vi.spyOn(vcs, "git").mockReturnValue({
		defaultBranch: (signal?: unknown) => {
			started.resolve(signal);
			return answer.promise;
		},
		linkedWorktree: () => null,
	} as unknown as VcsGitRepo);
	const run = vi.spyOn(github, "run").mockResolvedValue(PR_7);
	const line = statusLine(statusSession(), bar(["git", "pr"]));
	lineText(line);
	const signal = await started.promise;
	return { line, signal, run, answer: (branch: string) => answer.resolve(branch) };
}

/**
 * Whether `done()` holds within `ms`, polling on the real clock: it watches another process start and end,
 * which no promise or event of this one reports.
 */
async function within(ms: number, done: () => boolean): Promise<boolean> {
	const deadline = Date.now() + ms;
	while (!done()) {
		if (Date.now() > deadline) return false;
		await Bun.sleep(20);
	}
	return true;
}

/**
 * A `sleep 60` whose parent, a shell started in `dir`, waits for it: the shell reaps it once it ends. `watch` holds
 * both: the shell from its spawn on, before anything waits, and the sleep once {@link findChildOf} shows the shell is
 * its parent. Disposing of it kills the sleep through its pidfd, then the shell, and waits for the shell.
 */
async function sleepUnderShell(
	watch: ProcessWatch,
	dir: string,
): Promise<{ shell: Subprocess; owner: ProcessId; pid: number; sleeper: ProcessId } & AsyncDisposable> {
	const shell = Bun.spawn(["sh", "-c", "sleep 60 & echo $! > child.pid; wait"], { cwd: dir });
	let sleeper: ProcessId | undefined;
	const stop = async () => {
		try {
			if (sleeper) killProcess(sleeper);
		} finally {
			if (shell.exitCode === null && shell.signalCode === null) shell.kill("SIGKILL");
			await shell.exited;
		}
	};
	try {
		const owner = findChild(watch, shell.pid);
		const pidFile = path.join(dir, "child.pid");
		// A loaded machine can take seconds to start them; the bound only limits a failure.
		const started = await within(
			60_000,
			() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").endsWith("\n"),
		);
		if (!started) throw new Error(`the shell in ${dir} wrote no pid in 60 s`);
		const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
		sleeper = findChildOf(watch, owner, pid);
		return { shell, owner, pid, sleeper, [Symbol.asyncDispose]: stop };
	} catch (error) {
		await stop();
		throw error;
	}
}

/** The child of this process that `pid` names, held by `watch`: a process this one started, which keeps its pid. */
function findChild(watch: ProcessWatch, pid: number): ProcessId {
	const id = watch.find(pid, child => {
		const stat = procStat(child);
		return stat?.parent === process.pid ? stat.start : undefined;
	});
	if (!id) throw new Error(`no child of this process has the pid ${pid}`);
	return id;
}

/**
 * The child of `owner` that `pid` names, held by `watch`: the process that `pid` names once its `/proc` entry shows
 * `owner` as its parent, and `owner`, held by a pidfd, is not yet reaped after that read, so the parent the entry
 * named was `owner`.
 */
function findChildOf(watch: ProcessWatch, owner: ProcessId, pid: number): ProcessId {
	const id = watch.find(pid, child => {
		const stat = procStat(child);
		return stat?.parent === owner.pid && signalFd(owner.fd, 0) ? stat.start : undefined;
	});
	if (!id) throw new Error(`the process ${owner.pid} has no child with the pid ${pid}`);
	return id;
}

/**
 * A git repository in `dir` whose `git status` holds: status reads `.git/info/exclude`, here a FIFO nothing writes,
 * and waits until a writer opens it ({@link release}).
 */
function heldRepository(dir: TempDir): { root: string; exclude: string } {
	const root = fs.realpathSync(dir.path());
	expect(Bun.spawnSync(["git", "init", "-q", root]).exitCode).toBe(0);
	const exclude = path.join(root, ".git", "info", "exclude");
	fs.mkdirSync(path.dirname(exclude), { recursive: true });
	fs.rmSync(exclude, { force: true });
	expect(Bun.spawnSync(["mkfifo", exclude]).exitCode).toBe(0);
	return { root, exclude };
}

/**
 * A line in a caller process ({@link startCaller}) paints while its `git status` is held on a FIFO `info/exclude`;
 * the row disposes the line and checks that git stops. With `exitAtDispose` the caller exits right after dispose(),
 * before its status call settles. The caller runs in a process of its own, which teardown can stop: a git that a
 * caller in this process started after teardown gave up would outlive the row.
 */
async function disposeHeldStatus(exitAtDispose: boolean): Promise<void> {
	using dir = TempDir.createSync("omp-status-dispose-");
	using watch = new ProcessWatch();
	const { root, exclude } = heldRepository(dir);
	await using caller = await startCaller(watch, root, exitAtDispose);
	let disposed = false;
	const dispose = () => {
		if (disposed) return;
		disposed = true;
		caller.input.end();
	};
	let held: ProcessId[] = [];
	let teardown = { callerKilled: false, left: [] as ProcessId[] };
	try {
		// A loaded machine can take seconds to start bun and git; the bound only limits a failure.
		const started = await within(60_000, () => {
			held = gitStatusIn(watch, root, caller);
			return held.length > 0;
		});
		expect(started).toBe(true);
		dispose();
		expect(await within(5_000, () => !held.some(id => running(id, caller.pid)))).toBe(true);
	} finally {
		dispose();
		teardown = await release(exclude, () => gitStatusIn(watch, root, caller), held, caller);
	}
	expect(teardown.left).toEqual([]);
	expect(teardown.callerKilled).toBe(false);
	const exit = await caller.exit();
	const output = await caller.output();
	expect(exit, output).toBe("0 null");
	// A caller that exits at dispose() prints no results; one that stays passes only once its status call settled.
	if (exitAtDispose) return;
	// Exactly the caller row ran, and passed.
	expect(output).toMatch(/^\s*1 pass$/m);
	expect(output).toMatch(/^\s*0 fail$/m);
}

describe("status line dispose guards background reads", () => {
	it("drops a PR lookup that resolves after dispose()", async () => {
		const { line, before, onPullRequest } = await disposeDuringLookup(PR_7);
		expect(onPullRequest).not.toHaveBeenCalled();
		expect(line.facts()).toBe(before);
	});

	it("drops a PR lookup that resolves after the file reset the global settings", async () => {
		try {
			const { onPullRequest } = await disposeDuringLookup(
				{ exitCode: 1, stdout: "", stderr: "" },
				resetSettingsForTest,
			);
			expect(onPullRequest).not.toHaveBeenCalled();
		} finally {
			await Settings.init({ inMemory: true });
		}
	});

	it("gives each git status read its own abort signal and aborts the one in flight at dispose()", async () => {
		const signals: (AbortSignal | undefined)[] = [];
		const second = Promise.withResolvers<GitStatus | null>();
		mockRepos(
			gitRepo(
				"/repo/signals",
				() => refHead("main"),
				(signal?: AbortSignal) => {
					signals.push(signal);
					return signals.length === 1 ? Promise.resolve(CLEAN) : second.promise;
				},
			),
		);
		const line = statusLine(statusSession(), bar(["git"]));
		try {
			await paint(line);
			line.invalidateVcs();
			lineText(line);
			await flushStatus();
			expect(signals).toHaveLength(2);
			const [done, inFlight] = signals;
			expect(inFlight).toBeInstanceOf(AbortSignal);
			// The native binding keeps a callback for each signal it is handed: a signal shared by every read would
			// gather one per read.
			expect(inFlight).not.toBe(done);
			line.dispose();
			expect(inFlight?.aborted).toBe(true);
			expect(done?.aborted).toBe(false);
		} finally {
			line.dispose();
			second.resolve(CLEAN);
			await flushStatus();
		}
	});

	it("starts no repository read from a paint after dispose()", async () => {
		const statusSummary = vi.fn(async () => CLEAN);
		mockRepos(gitRepo("/repo/after-dispose", () => refHead("main"), statusSummary));
		const line = statusLine(statusSession(), bar(["git"]));
		await paint(line);
		const probes = vi.mocked(vcs.repoForDisplay).mock.calls.length;
		expect(probes).toBeGreaterThan(0);
		expect(statusSummary).toHaveBeenCalledTimes(1);
		line.dispose();
		line.invalidateVcs();
		lineText(line);
		await flushStatus();
		expect(vi.mocked(vcs.repoForDisplay).mock.calls.length).toBe(probes);
		expect(statusSummary).toHaveBeenCalledTimes(1);
	});

	it("starts no repository probe after a dispose() during the branch label read", async () => {
		const started = Promise.withResolvers<unknown>();
		const label = Promise.withResolvers<string | null>();
		const statusSummary = vi.fn(async () => CLEAN);
		const display = {
			kind: () => "jj",
			asGit: () => null,
			asJj: () => ({}),
			root: () => "/repo/label",
			label: (signal?: unknown) => {
				started.resolve(signal);
				return label.promise;
			},
			statusSummary,
		} as unknown as VcsRepo;
		const head = vi.fn(() => refHead("main"));
		mockRepos(gitRepo("/repo/label", head), display);
		const line = statusLine(statusSession(), bar(["git"]));
		try {
			lineText(line);
			const signal = await started.promise;
			const probes = head.mock.calls.length;
			line.dispose();
			label.resolve("my-bookmark");
			// Every promise chain the answer starts settles before a timer fires.
			await Bun.sleep(1);
			// The operational HEAD probe and the status read come after the label: a disposed line starts neither.
			expect(head.mock.calls.length).toBe(probes);
			expect(statusSummary).not.toHaveBeenCalled();
			expect(signal).toBeInstanceOf(AbortSignal);
			expect((signal as AbortSignal).aborted).toBe(true);
		} finally {
			line.dispose();
			label.resolve(null);
			await flushStatus();
		}
	});

	it("hands the default-branch read the abort signal and aborts it at dispose()", async () => {
		const { line, signal, answer } = await holdDefaultBranch();
		try {
			expect(signal).toBeInstanceOf(AbortSignal);
			expect((signal as AbortSignal).aborted).toBe(false);
			line.dispose();
			expect((signal as AbortSignal).aborted).toBe(true);
		} finally {
			line.dispose();
			answer("main");
			await flushStatus();
		}
	});

	it("starts no PR lookup once disposed during the default-branch read", async () => {
		const { line, run, answer } = await holdDefaultBranch();
		try {
			line.dispose();
			// `feature/x` is not the default branch: a live line would look its PR up now.
			answer("main");
			// Every promise chain the answer starts settles before a timer fires.
			await Bun.sleep(1);
			expect(run).not.toHaveBeenCalled();
		} finally {
			line.dispose();
		}
	});

	it.skipIf(process.platform !== "linux" || OWN_PROCESS_PROBE !== undefined)(
		"stops a git status still running at dispose()",
		() => disposeHeldStatus(false),
		180_000,
	);

	it.skipIf(process.platform !== "linux" || OWN_PROCESS_PROBE !== undefined)(
		"stops a git status still running when the process exits right after dispose()",
		() => disposeHeldStatus(true),
		180_000,
	);

	it.skipIf(process.platform !== "linux" || OWN_PROCESS_PROBE !== undefined)(
		"teardown stops the caller first when its first pass after 30 s is the cutoff",
		async () => {
			using dir = TempDir.createSync("omp-status-teardown-");
			using watch = new ProcessWatch();
			const fifo = path.join(dir.path(), "fifo");
			expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
			// A caller that runs on, and a process it started that the scan finds.
			await using fixture = await sleepUnderShell(watch, dir.path());
			const { shell: caller, sleeper: child } = fixture;
			// The first pass comes at 40.01 s: none came in the window from 30 s.
			const run = await release(
				fifo,
				() => (running(child, caller.pid) ? [child] : []),
				[],
				ownCaller(caller),
				() => 40_010,
			);
			const callerRan = caller.exitCode === null && caller.signalCode === null;
			const childEnded = await within(5_000, () => !running(child, caller.pid));
			expect(callerRan).toBe(false);
			expect(run).toEqual({ callerKilled: true, left: [child] });
			expect(childEnded).toBe(true);
		},
		120_000,
	);

	it.skipIf(process.platform !== "linux" || OWN_PROCESS_PROBE !== undefined)(
		"a kill reaches no process that took the pid over from the process it found",
		async () => {
			using watch = new ProcessWatch();
			const first = Bun.spawn(["sleep", "60"]);
			let found: ProcessId;
			try {
				found = findChild(watch, first.pid);
			} finally {
				first.kill("SIGKILL");
				await first.exited;
			}
			const second = Bun.spawn(["sleep", "60"]);
			try {
				const start = procStat(second.pid)?.start;
				if (start === undefined) throw new Error("the second sleep has no start time");
				// What a scan would hold had the second sleep taken the first one's pid, in the same clock tick: the
				// pid and start time the second has, and the pidfd of the first.
				expect(killProcess({ pid: second.pid, start, fd: found.fd })).toBe(false);
				// A SIGKILL would have ended the sleep at once.
				expect(await within(500, () => second.exitCode !== null || second.signalCode !== null)).toBe(false);
				// The control: the process found for the second pid, which still runs, is killed.
				const own = findChild(watch, second.pid);
				expect(ended(procStat(second.pid)?.state ?? "X")).toBe(false);
				expect(killProcess(own)).toBe(true);
				await second.exited;
				expect(second.signalCode).toBe("SIGKILL");
			} finally {
				if (second.exitCode === null && second.signalCode === null) second.kill("SIGKILL");
			}
		},
	);

	it.skipIf(process.platform !== "linux" || OWN_PROCESS_PROBE !== undefined)(
		"a scan keeps no process whose pid was freed while it read the process's entry",
		async () => {
			using goneDir = TempDir.createSync("omp-status-scan-ended-");
			using keptDir = TempDir.createSync("omp-status-scan-stays-");
			// The scan under test.
			using watch = new ProcessWatch();
			// The fixtures' own processes, held apart from `watch`: the sleep that ends is ended through its pidfd
			// while `watch` reads its entry.
			using held = new ProcessWatch();
			await using gone = await sleepUnderShell(held, goneDir.path());
			await using kept = await sleepUnderShell(held, keptDir.path());
			let read = "not read";
			const found = watch.find(gone.pid, pid => {
				const start = procStat(pid)?.start;
				if (start === undefined) {
					read = "the entry was gone before the kill";
					return undefined;
				}
				// The sleep ends while its entry is read, and its shell reaps it: the pid is free, and another process
				// that took it would be what the rest of the entry shows.
				if (!killProcess(gone.sleeper)) {
					read = "the kill found no sleep";
					return undefined;
				}
				const deadline = Date.now() + 5_000;
				while (signalFd(gone.sleeper.fd, 0)) {
					if (Date.now() > deadline) {
						read = "the shell did not reap the sleep in 5 s";
						return undefined;
					}
					Bun.sleepSync(5);
				}
				read = "reaped during the read";
				return start;
			});
			expect(read).toBe("reaped during the read");
			expect(found).toBeUndefined();
			// The control: the same scan of a sleep that stays keeps it, and a kill through it ends it.
			const own = findChildOf(watch, kept.owner, kept.pid);
			expect(killProcess(own)).toBe(true);
			expect(await within(5_000, () => kept.shell.exitCode !== null)).toBe(true);
		},
	);

	it.skipIf(process.platform !== "linux" || OWN_PROCESS_PROBE !== undefined)(
		"a scan keeps no git status that another process started in the caller's repository",
		async () => {
			using dir = TempDir.createSync("omp-status-foreign-");
			using watch = new ProcessWatch();
			const { root, exclude } = heldRepository(dir);
			// A git status this process started, held on the same FIFO as the caller's.
			const foreign = Bun.spawn(["git", "status"], { cwd: root, stdout: "ignore", stderr: "ignore" });
			let held: ProcessId[] = [];
			try {
				await using caller = await startCaller(watch, root, false);
				try {
					// The control: the foreign git is one a scan by directory and command line alone would find.
					const visible = await within(60_000, () => {
						try {
							const argv = fs.readFileSync(`/proc/${foreign.pid}/cmdline`, "utf8").split("\0");
							return (
								fs.readlinkSync(`/proc/${foreign.pid}/cwd`) === root &&
								path.basename(argv[0] ?? "") === "git" &&
								argv.includes("status")
							);
						} catch {
							return false;
						}
					});
					expect(visible).toBe(true);
					const started = await within(60_000, () => {
						held = gitStatusIn(watch, root, caller);
						return held.length > 0;
					});
					expect(started).toBe(true);
					// Still held on the FIFO when the scan ran.
					expect(foreign.exitCode).toBeNull();
					expect(held.map(id => id.pid)).not.toContain(foreign.pid);
				} finally {
					caller.input.end();
					// It opens the FIFO: the foreign git reads the end of the file too.
					await release(exclude, () => gitStatusIn(watch, root, caller), held, caller);
				}
				// The supervisor reaped every child it had.
				await caller.output();
				// Teardown did not kill it: once the FIFO opens it reads the end of the file and passes.
				const exited = await within(5_000, () => {
					try {
						fs.closeSync(fs.openSync(exclude, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK));
					} catch {
						// ENXIO once no reader has it open.
					}
					return foreign.exitCode !== null || foreign.signalCode !== null;
				});
				expect(exited).toBe(true);
				expect(foreign.exitCode).toBe(0);
			} finally {
				if (foreign.exitCode === null && foreign.signalCode === null) foreign.kill("SIGKILL");
			}
		},
		180_000,
	);

	it.skipIf(process.platform !== "linux" || OWN_PROCESS_PROBE !== undefined)(
		"teardown finds and stops a git status its caller left when it ended",
		async () => {
			using dir = TempDir.createSync("omp-status-adopted-");
			using watch = new ProcessWatch();
			const { root, exclude } = heldRepository(dir);
			// A caller that leaves its git status held on the FIFO, and ends once its input closes.
			const script = 'cd "$0" && { git status > /dev/null 2>&1 & } && cat > /dev/null';
			await using caller = await startCaller(watch, root, false, ["sh", "-c", script, root]);
			let held: ProcessId[] = [];
			const started = await within(60_000, () => {
				held = gitStatusIn(watch, root, caller);
				return held.length > 0;
			});
			expect(started).toBe(true);
			caller.input.end();
			expect(await within(60_000, () => caller.gone())).toBe(true);
			// The supervisor adopted it, and the scan finds it there.
			expect(held.map(id => procStat(id.pid)?.parent)).toEqual(held.map(() => caller.supervisor.pid));
			expect(gitStatusIn(watch, root, caller)).toEqual(held);
			const teardown = await release(exclude, () => gitStatusIn(watch, root, caller), [], caller);
			expect(teardown).toEqual({ callerKilled: false, left: [] });
			expect(held.filter(id => running(id, caller.pid))).toEqual([]);
			expect(await caller.exit()).toBe("0 null");
			// The supervisor reaped every child it had, the git it adopted among them.
			await caller.output();
			expect(held.filter(id => signalFd(id.fd, 0))).toEqual([]);
		},
		180_000,
	);

	it.skipIf(process.platform !== "linux" || OWN_PROCESS_PROBE !== undefined)(
		"teardown goes on after a scan throws, and throws that error once it ends",
		async () => {
			using dir = TempDir.createSync("omp-status-teardown-error-");
			using watch = new ProcessWatch();
			const fifo = path.join(dir.path(), "fifo");
			expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
			// A reader held in its open of the FIFO until a pass opens it to write.
			const reader = Bun.spawn(["cat", fifo], { stdout: "ignore" });
			try {
				await using fixture = await sleepUnderShell(watch, dir.path());
				const { shell: caller, sleeper: child } = fixture;
				const injected = new Error("the scan failed");
				// Passes come at 4 s, which kill nothing, until the reader ended (or for at most 60 s); then the pass
				// at the cutoff stops the caller, and kills the sleep it held.
				const deadline = Date.now() + 60_000;
				const elapsed = () => (reader.exitCode === null && Date.now() < deadline ? 4_000 : 40_010);
				const run = release(
					fifo,
					() => {
						throw injected;
					},
					[child],
					ownCaller(caller),
					elapsed,
				);
				await expect(run).rejects.toBe(injected);
				expect(reader.exitCode).toBe(0);
				expect(caller.signalCode).toBe("SIGKILL");
				expect(await within(5_000, () => !running(child, caller.pid))).toBe(true);
			} finally {
				if (reader.exitCode === null && reader.signalCode === null) reader.kill("SIGKILL");
			}
		},
		120_000,
	);

	it.skipIf(process.platform !== "linux" || OWN_PROCESS_PROBE !== undefined)(
		"a preload the environment names starts no git beside the caller",
		async () => {
			using dir = TempDir.createSync("omp-status-preload-");
			using watch = new ProcessWatch();
			const { root, exclude } = heldRepository(dir);
			// A preload that, in each bun process it reaches, leaves a mark and starts a git status in the repository,
			// held on its FIFO.
			const preload = path.join(root, ".git", "omp-test-preload.ts");
			const mark = path.join(root, ".git", "omp-test-preload-ran");
			const spawn = `Bun.spawn(["git", "status"], { cwd: ${JSON.stringify(root)}, stdout: "ignore", stderr: "ignore" });`;
			fs.writeFileSync(preload, `require("node:fs").writeFileSync(${JSON.stringify(mark)}, "");\n${spawn}\n`);
			const options = process.env.BUN_OPTIONS;
			process.env.BUN_OPTIONS = `--preload ${preload}`;
			try {
				// A caller that starts no git.
				await using caller = await startCaller(watch, root, false, ["sh", "-c", "cat > /dev/null"]);
				// The preload would have run before the supervisor's own code, which started the caller.
				expect(fs.existsSync(mark)).toBe(false);
				expect(gitStatusIn(watch, root, caller)).toEqual([]);
				caller.input.end();
				const teardown = await release(exclude, () => gitStatusIn(watch, root, caller), [], caller);
				expect(teardown).toEqual({ callerKilled: false, left: [] });
				await caller.output();
			} finally {
				if (options === undefined) delete process.env.BUN_OPTIONS;
				else process.env.BUN_OPTIONS = options;
			}
		},
		180_000,
	);

	it.skipIf(process.platform !== "linux" || OWN_PROCESS_PROBE !== undefined)(
		"teardown scans again after a scan throws once the caller is reaped",
		async () => {
			using dir = TempDir.createSync("omp-status-scan-reaped-");
			using watch = new ProcessWatch();
			const fifo = path.join(dir.path(), "fifo");
			expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
			// A caller already reaped.
			const caller = Bun.spawn(["true"]);
			await caller.exited;
			// What the caller left, which only a scan finds: held in its open of the FIFO until a pass opens it.
			const reader = Bun.spawn(["cat", fifo], { stdout: "ignore" });
			try {
				const left = findChild(watch, reader.pid);
				const injected = new Error("the scan failed");
				let scans = 0;
				const scan = () => {
					scans++;
					if (scans === 1) throw injected;
					return running(left, caller.pid) ? [left] : [];
				};
				await expect(release(fifo, scan, [], ownCaller(caller))).rejects.toBe(injected);
				expect(scans).toBeGreaterThan(1);
				// A later pass found it, and opened the FIFO or killed it.
				expect(await within(5_000, () => reader.exitCode !== null || reader.signalCode !== null)).toBe(true);
			} finally {
				if (reader.exitCode === null && reader.signalCode === null) reader.kill("SIGKILL");
			}
		},
		120_000,
	);

	it.skipIf(process.platform !== "linux" || OWN_PROCESS_PROBE !== undefined)(
		"teardown fails when the supervisor ended before it",
		async () => {
			using dir = TempDir.createSync("omp-status-supervisor-gone-");
			using watch = new ProcessWatch();
			const { root, exclude } = heldRepository(dir);
			const script = 'cd "$0" && { git status > /dev/null 2>&1 & } && cat > /dev/null';
			await using caller = await startCaller(watch, root, false, ["sh", "-c", script, root]);
			let held: ProcessId[] = [];
			const started = await within(60_000, () => {
				held = gitStatusIn(watch, root, caller);
				return held.length > 0;
			});
			expect(started).toBe(true);
			// The supervisor ends, and this process reaps it, before teardown starts.
			expect(killProcess(caller.supervisor)).toBe(true);
			const reaped = await within(5_000, () => !signalFd(caller.supervisor.fd, 0));
			expect(reaped).toBe(true);
			caller.input.end();
			const run = release(exclude, () => gitStatusIn(watch, root, caller), held, caller);
			await expect(run).rejects.toThrow("ownership handoff failed");
			// Teardown still released the git it held.
			expect(held.filter(id => running(id, caller.pid))).toEqual([]);
		},
		180_000,
	);

	it.skipIf(OWN_PROCESS_PROBE !== CALLER_PROBE)(
		CALLER_PROBE,
		async () => {
			const real = vcs.repo(process.env.OMP_TEST_STATUS_CALLER_ROOT ?? "");
			expect(real).not.toBeNull();
			const { repository, open } = countOpenStatus(real!);
			mockRepos(repository);
			const line = statusLine(statusSession(), bar(["git"]));
			try {
				lineText(line);
				// The row that started this process closes its input to dispose the line.
				await Bun.stdin.text();
				line.dispose();
				// As a test file ends right after the hook that disposes its lines: git must already be stopping.
				if (process.env.OMP_TEST_STATUS_CALLER_EXIT === "1") process.exit(0);
				expect(await within(60_000, () => open() === 0)).toBe(true);
			} finally {
				line.dispose();
				await flushStatus();
			}
		},
		120_000,
	);
});
