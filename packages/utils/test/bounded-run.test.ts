/**
 * Tests of bounded runs (`runBounded`) and their supervisor.
 *
 * Rules every test here follows:
 * - Liveness is read with a name-agnostic scan: every process of a fixture carries `OMP_RUN_TEST_MARK=<uuid>` in its
 *   environment, and {@link markedPids} reads `/proc/<pid>/environ` (and a thread's, where the main thread exited) of
 *   every process for it. The controls at the top show the scan finds a marked process in another session that was
 *   reparented to init, and one whose main thread exited.
 * - A fixture's run deadline is 600 s unless the test is about the deadline, and no grace or timeout in the run can
 *   end a fixture inside an assertion window except the mechanism under test. Each window is at most 15 s, measured
 *   from the triggering event, and a result still pending at its end fails the test by name.
 * - Host-death fixtures never let the command exit, except the stage that is about the leftover grace, whose grace is
 *   made 10 s long.
 * - Every leftover is killed in `finally` through the marker scan.
 * - Each test names the planted fault that must make it fail.
 * - The fixtures are real processes on the OS clock, so fake timers cannot drive them: each wait polls for its
 *   condition and only bounds how long it waits.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Process } from "@oh-my-pi/pi-natives";
import {
	type BoundedRunOptions,
	type BoundedRunResult,
	type BoundedRunStop,
	createSupervisorScript,
	runBounded,
	runWithoutSupervisor,
	type SupervisorTestHooks,
	type TreeHandle,
} from "../src/bounded-run";
import { TempDir } from "../src/temp";
import { PIDFD_FILTER, probePidfdFilter } from "./helpers/pidfd-filter";

const linux = process.platform === "linux";
const MiB = 1024 * 1024;
const MARK_ENV = "OMP_RUN_TEST_MARK";
const SOURCE = path.resolve(import.meta.dir, "../src/bounded-run.ts");
const POSTMORTEM = path.resolve(import.meta.dir, "../src/postmortem.ts");
const NATIVES = Bun.resolveSync("@oh-my-pi/pi-natives", import.meta.dir);
/** The system C compiler, which builds the zombie-leader program; null where there is none. */
const cc = linux ? Bun.which("cc") : null;
const ccSkip = cc ? "" : " (skipped: no C compiler)";
/** strace, where it can trace a child here; the independent syscall trace of A17 needs it. */
const strace = linux ? Bun.which("strace") : null;
const straceOk =
	strace !== null &&
	Bun.spawnSync([strace, "-f", "-qq", "-e", "trace=kill", "-o", "/dev/null", "true"]).exitCode === 0;
/** Whether this user can make a user and PID namespace (A20). */
const userns = linux && Bun.which("unshare") !== null && Bun.spawnSync(["unshare", "-Urpf", "true"]).exitCode === 0;

let tmp: TempDir;
let dir: string;
/** Marks of the fixtures started so far; every process still carrying one is killed after each test. */
const marks: string[] = [];

beforeAll(() => {
	tmp = TempDir.createSync("omp-bounded-run-");
	dir = fs.realpathSync(tmp.path());
	writeFixtures();
});
afterEach(() => {
	for (const mark of marks.splice(0)) killMarked(mark);
});
afterAll(() => {
	tmp.removeSync();
});

// ── The marker scan ─────────────────────────────────────────────────────────────────────────────────────────────

/** The contents of `file`, `""` for an empty file, or null where it cannot be read. */
function readOrNull(file: string): string | null {
	try {
		return fs.readFileSync(file, "latin1");
	} catch {
		return null;
	}
}

/** Holds one read of an environment file; doubled whenever a read fills it, so it fits the largest read so far. */
let environBuffer = Buffer.allocUnsafe(64 * 1024);

/** The file calls of {@link readEnvironFile}; a test replaces them to serve an exec between two reads. */
interface EnvironFs {
	openSync(file: string, flags: "r"): number;
	readSync(fd: number, buffer: Buffer, offset: number, length: number, position: number): number;
	closeSync(fd: number): void;
}

/**
 * Environment file `file` in a single read, `""` for an empty one, or null where it cannot be read. The kernel serves
 * one read from the memory the file was opened on, and a process that runs exec between two reads drops that memory,
 * so the later read ends the file early: an environment read in parts can lack its later entries.
 */
function readEnvironFile(file: string, io: EnvironFs = fs): string | null {
	try {
		for (;;) {
			const fd = io.openSync(file, "r");
			let length: number;
			try {
				length = io.readSync(fd, environBuffer, 0, environBuffer.length, 0);
			} finally {
				io.closeSync(fd);
			}
			if (length < environBuffer.length) return environBuffer.toString("latin1", 0, length);
			environBuffer = Buffer.allocUnsafe(environBuffer.length * 2);
		}
	} catch {
		return null;
	}
}

/** The fields of the stat of process `pid` after its name, from its state on, or null where it cannot be read. */
function statFields(pid: string): string[] | null {
	const stat = readOrNull(`/proc/${pid}/stat`);
	return stat === null ? null : stat.slice(stat.lastIndexOf(")") + 2).split(" ");
}

/**
 * What one read of a process's environment found: the environment (`""` where there is none to read), or a read that
 * is inconclusive: the environment of a live process of this user could not be read, or read empty for a live process
 * with memory, which may be mid-exec.
 */
type EnvironRead = string | { again: "unreadable" | "empty" };

/**
 * One read of the environment of process `pid`, each file whole ({@link readEnvironFile}): its own, else that of its
 * first thread that has one (the process's own file is unreadable once its main thread exited). `""` for a process
 * that is gone, dead, another user's, or has no memory (a kernel thread, or a process that is exiting). An empty read
 * of a live process with memory is inconclusive: from an exec's switch to the new memory until the exec sets up the
 * new stack, the kernel reads the environment empty, and the new command line can show before the environment does.
 */
function readEnviron(pid: string): EnvironRead {
	const own = readEnvironFile(`/proc/${pid}/environ`);
	if (own) return own;
	let tids: string[];
	try {
		tids = fs.readdirSync(`/proc/${pid}/task`);
	} catch {
		return "";
	}
	let unreadable = own === null;
	for (const tid of tids) {
		const shared = readEnvironFile(`/proc/${pid}/task/${tid}/environ`);
		if (shared) return shared;
		unreadable ||= shared === null;
	}
	if (!unreadable) {
		const fields = statFields(pid);
		const liveWithMemory = fields !== null && !/^[ZX]/.test(fields[0] ?? "Z") && Number(fields[20]) > 0;
		return liveWithMemory ? { again: "empty" } : "";
	}
	const live = tids.some(tid => {
		const stat = readOrNull(`/proc/${pid}/task/${tid}/stat`);
		return stat !== null && !/^[ZX]/.test(stat.slice(stat.lastIndexOf(")") + 2));
	});
	let ours = false;
	try {
		ours = fs.statSync(`/proc/${pid}`).uid === process.getuid?.();
	} catch {}
	return live && ours ? { again: "unreadable" } : "";
}

/**
 * The environment of process `pid`, as {@link readEnviron} reads it. An inconclusive read is made again, while the pid
 * names the same process (the start time in its stat) and for at most 1 s by the wall clock: until the read finds an
 * environment, or the process exits or another takes its pid, which reads as unmarked. An environment still empty at
 * the deadline is an empty environment; one still unreadable is a blind spot of the scan, so this throws instead of
 * reading it as unmarked.
 */
function environOf(pid: string): string {
	const started = statFields(pid)?.[19];
	const deadline = performance.now() + 1_000;
	for (;;) {
		const read = readEnviron(pid);
		if (typeof read === "string") return read;
		if (statFields(pid)?.[19] !== started) return "";
		if (performance.now() >= deadline) {
			if (read.again === "empty") return "";
			throw new Error(`the marker scan cannot read the environment of live process ${pid}`);
		}
		Bun.sleepSync(5);
	}
}

/** Whether an environment holds `OMP_RUN_TEST_MARK=<mark>`, or carries it for a run's command (its supervisor). */
function holdsMark(environ: string, mark: string): boolean {
	const own = `${MARK_ENV}=${mark}`;
	return environ
		.split("\0")
		.some(entry => entry === own || (entry.startsWith("OMP_BOUNDED_RUN_ENV_") && entry.endsWith(`=${own}`)));
}

/**
 * Every process whose environment holds `OMP_RUN_TEST_MARK=<mark>`, whatever its name, parent, group or session, and
 * the supervisor of every run whose command carries it.
 */
function markedPids(mark: string): number[] {
	return fs
		.readdirSync("/proc")
		.filter(name => /^[0-9]+$/.test(name) && holdsMark(environOf(name), mark))
		.map(Number);
}

/**
 * The marked processes still running `ms` after this call, or none once three scans in a row, 50 ms apart, found none
 * (a process that forks and exits can fall between one scan's directory read and its environment reads).
 */
async function survivorsAfter(mark: string, ms: number): Promise<number[]> {
	const deadline = Date.now() + ms;
	let clean = 0;
	for (;;) {
		const found = markedPids(mark);
		if (found.length > 0) {
			clean = 0;
			if (Date.now() >= deadline) return found;
		} else if (++clean >= 3) {
			return found;
		}
		await Bun.sleep(50);
	}
}

function killMarked(mark: string): void {
	for (const pid of markedPids(mark)) {
		try {
			process.kill(pid, "SIGKILL");
		} catch {}
	}
}

// ── Helpers ─────────────────────────────────────────────────────────────────────────────────────────────────────

type Outcome<T> = { status: "fulfilled"; value: T } | { status: "rejected"; reason: unknown } | { status: "pending" };

/** How `promise` stands `ms` after this call: settled, or still pending. */
function settleWithin<T>(promise: Promise<T>, ms: number): Promise<Outcome<T>> {
	return Promise.race([
		promise.then(
			(value): Outcome<T> => ({ status: "fulfilled", value }),
			(reason): Outcome<T> => ({ status: "rejected", reason }),
		),
		Bun.sleep(ms).then((): Outcome<T> => ({ status: "pending" })),
	]);
}

async function waitForFile(file: string, ms = 15_000): Promise<void> {
	const deadline = Date.now() + ms;
	while (!fs.existsSync(file)) {
		if (Date.now() >= deadline) throw new Error(`${file} did not appear within ${ms} ms`);
		await Bun.sleep(5);
	}
}

/** A fresh fixture: its mark, the environment that carries it, and files named for it. */
function fixture(name: string) {
	const mark = crypto.randomUUID();
	marks.push(mark);
	const file = (suffix: string) => path.join(dir, `${name}.${mark}.${suffix}`);
	return { mark, env: { ...Bun.env, [MARK_ENV]: mark }, file, log: file("signals") };
}

/** Options of a fixture's run: deadline 600 s, cap 1 GiB, 1 MiB of each stream, the supervisor with `hooks`. */
function options(
	env: Record<string, string | undefined>,
	hooks: SupervisorTestHooks,
	extra: Partial<BoundedRunOptions> = {},
): BoundedRunOptions {
	return {
		cwd: dir,
		env,
		timeoutMs: 600_000,
		maxTreeRssBytes: 1024 * MiB,
		maxStdoutBytes: MiB,
		maxStderrBytes: MiB,
		...extra,
		testHooks: { supervisorScript: createSupervisorScript({ testHooks: hooks }), ...extra.testHooks },
	};
}

type LogEntry = { target: number; signal: string; check: "I1" | "I3"; ok: boolean } | { reaped: number };

function readLog(file: string): LogEntry[] {
	if (!fs.existsSync(file)) return [];
	return fs
		.readFileSync(file, "utf8")
		.split("\n")
		.filter(line => line !== "")
		.map(line => JSON.parse(line) as LogEntry);
}

/**
 * A7: every signal the supervisor sent passed its check (I1: a group signal while the command is unreaped; I3: a pid
 * signal to its own child), and no group signal came after the command's reap (I2). Returns the entries.
 */
function expectAudited(file: string): LogEntry[] {
	const entries = readLog(file);
	expect(entries.filter(entry => "ok" in entry && !entry.ok)).toEqual([]);
	const reap = entries.findIndex(entry => "reaped" in entry);
	if (reap >= 0) expect(entries.slice(reap).filter(entry => "target" in entry && entry.target < 0)).toEqual([]);
	return entries;
}

const SubprocessPrototype = Object.getPrototypeOf(Bun.spawn(["true"], { stdout: "ignore", stderr: "ignore" }));

/** A7, host side: spies on every way this process could signal a run's processes. */
function spyHostSignals() {
	const spies = [spyOn(process, "kill"), spyOn(SubprocessPrototype, "kill"), spyOn(Process, "fromPid")] as const;
	return {
		/** Assert no spy was called, and restore them all. */
		expectNone() {
			const calls = spies.map(spy => spy.mock.calls.length);
			for (const spy of spies) spy.mockRestore();
			expect(calls).toEqual([0, 0, 0]);
		},
	};
}

// ── Fixture programs ────────────────────────────────────────────────────────────────────────────────────────────

const script = (name: string) => path.join(dir, name);

function writeFixture(name: string, body: string, mode = 0o755): void {
	fs.writeFileSync(script(name), body);
	fs.chmodSync(script(name), mode);
}

function writeFixtures(): void {
	// A1: exits 0 after starting a SIGTERM-ignoring worker in its group, a SIGTERM-ignoring sleep in a session of its
	// own, and a double-forked daemon (orphaned at once, then in a session of its own). Each makes "$1.<name>" once it
	// left the group and ignores SIGTERM, and the command exits only then, so the completion stop meets all three.
	// $1: a file made just before the exit.
	writeFixture(
		"leftovers.sh",
		`#!/bin/sh
(trap '' TERM; : > "$1.worker"; exec sleep 600) &
setsid sh -c 'trap "" TERM; : > "$0.setsid"; exec sleep 600' "$1" &
sh -c 'setsid sh "$0" "$1" "$2" & exit 0' "${script("daemon.sh")}" "$1.daemon" "$PPID" &
while [ ! -e "$1.worker" ] || [ ! -e "$1.setsid" ] || [ ! -e "$1.daemon" ]; do sleep 0.01; done
echo out
: > "$1"
exit 0
`,
	);
	// A1: the daemon of leftovers.sh. It makes $1 only once its parent is $2, the supervisor: once it was adopted.
	writeFixture(
		"daemon.sh",
		`#!/bin/sh
trap '' TERM
while [ "$(cut -d' ' -f4 /proc/$$/stat)" != "$2" ]; do sleep 0.01; done
: > "$1"
exec sleep 600
`,
	);
	// A6 s4: on SIGTERM, starts a SIGTERM-ignoring worker in a session of its own, which starts a child of its own and
	// then makes "$1.forked"; a single pass of the sweep cannot reach both. $1: ready.
	writeFixture("forked-worker.sh", `#!/bin/sh\ntrap '' TERM\nsleep 600 &\n: > "$1"\nwait\nexec sleep 600\n`);
	writeFixture(
		"late-fork.sh",
		`#!/bin/sh\ntrap 'setsid sh "${script("forked-worker.sh")}" "$1.forked" &' TERM\n: > "$1"\nwhile :; do sleep 0.05; done\n`,
	);
	// A16: as leftovers.sh, but the process that leaves the group carries the mark with "-left" appended, and the
	// command exits only once that process has left (it makes "$1.left" after its setsid).
	writeFixture(
		"leftovers-group.sh",
		`#!/bin/sh
(trap '' TERM; exec sleep 600) &
setsid env ${MARK_ENV}="$${MARK_ENV}-left" sh -c 'trap "" TERM; : > "$0"; exec sleep 600' "$1.left" &
while [ ! -e "$1.left" ]; do sleep 0.01; done
: > "$1"
exit 0
`,
	);
	// A2, A16: a worker whose first SIGTERM starts a 400 ms cleanup ("cleanup"), or that logs and ignores SIGTERM
	// ("stay"). argv: log, ready file, mode.
	writeFixture(
		"worker.js",
		`const fs = require("node:fs");
const [log, ready, mode] = process.argv.slice(2);
let terms = 0;
process.on("SIGTERM", () => {
	terms++;
	fs.appendFileSync(log, "term\\n");
	if (mode === "stay") return;
	if (terms > 1) {
		fs.appendFileSync(log, "cut\\n");
		process.exit(1);
	}
	setTimeout(() => {
		fs.appendFileSync(log, "finished\\n");
		process.exit(0);
	}, 400);
});
fs.writeFileSync(ready, "");
setInterval(() => {}, 60_000);
`,
		0o644,
	);
	// A2: the command runs the worker in its group and waits; a SIGTERM ends the command. argv: log, ready, mode.
	writeFixture(
		"waits-for-worker.sh",
		`#!/bin/sh\n"${process.execPath}" "${script("worker.js")}" "$1" "$2" "$3" &\nwait\n`,
	);
	// A16: as waits-for-worker.sh, but the command ignores SIGTERM.
	writeFixture(
		"ignores-term-with-worker.sh",
		`#!/bin/sh\ntrap '' TERM\n"${process.execPath}" "${script("worker.js")}" "$1" "$2" "$3" &\nwait\nexec sleep 600\n`,
	);
	// A3, A6 s4: ignores SIGTERM and has a SIGTERM-ignoring child in a session of its own. $1: a ready file.
	writeFixture("ignores-term.sh", `#!/bin/sh\ntrap '' TERM\nsetsid sleep 600 &\n: > "$1"\nexec sleep 600\n`);
	// A6 s2, A9: a SIGTERM-ignoring worker in a session of its own; the command runs on. $1: a ready file. $2: where
	// the command writes its parent's pid (the supervisor's).
	writeFixture(
		"setsid-worker.sh",
		`#!/bin/sh
[ -n "$2" ] && echo $PPID > "$2"
setsid sh -c 'trap "" TERM; : > "$0"; exec sleep 600' "$1" &
exec sleep 600
`,
	);
	// A6 s3: a worker that forks a child in a new session and exits, every 5 ms. $1: a ready file.
	writeFixture("hopper.sh", `#!/bin/sh\ntrap '' TERM\nsleep 0.005\nsetsid sh "$0" &\nexit 0\n`);
	writeFixture("hopping.sh", `#!/bin/sh\nsh "${script("hopper.sh")}" &\n: > "$1"\nexec sleep 600\n`);
	// A6 s5: exits at once, leaving a SIGTERM-ignoring worker in its group. $1: a file made just before the exit.
	writeFixture("exits-leaving-worker.sh", `#!/bin/sh\n(trap '' TERM; exec sleep 600) &\n: > "$1"\nexit 0\n`);
	// A6 s6: a chain of SIGTERM-ignoring sleeps, each in a session of its own under the one before. $1: depth.
	writeFixture(
		"chain.sh",
		`#!/bin/sh\ntrap '' TERM\nif [ "$1" -gt 0 ]; then setsid sh "$0" $(($1 - 1)) "$2" & else : > "$2"; fi\nexec sleep 600\n`,
	);
	// A6 s1: makes a file as its first act.
	writeFixture("marks-start.sh", `#!/bin/sh\n: > "$1"\nexec sleep 600\n`);
	// A16 host death: a SIGTERM-ignoring worker in the group. $1: a ready file.
	writeFixture("group-worker.sh", `#!/bin/sh\n(trap '' TERM; exec sleep 600) &\n: > "$1"\nexec sleep 600\n`);
	// A4: a helper orphans a child into a session of its own; that child starts the allocator as its own child, so the
	// allocator is neither in the run's group nor the supervisor's child. argv: MiB.
	writeFixture("orphan-alloc.sh", `#!/bin/sh\nsh "${script("orphaner.sh")}" $PPID "$1"\nexec sleep 600\n`);
	writeFixture("orphaner.sh", `#!/bin/sh\nsetsid sh "${script("alloc-parent.sh")}" "$1" "$2" &\nexit 0\n`);
	writeFixture("alloc-parent.sh", `#!/bin/sh\n"${process.execPath}" "${script("alloc.js")}" "$1" "$2" &\nwait\n`);
	// The allocator takes 64 MiB at once, before its parent was orphaned into the supervisor, then 8 MiB every 20 ms
	// up to argv[3] MiB, only once its parent's parent is the supervisor (argv[2]).
	writeFixture(
		"alloc.js",
		`const fs = require("node:fs");
const [supervisor, mib] = process.argv.slice(2).map(Number);
const parentOf = pid => {
	try {
		const stat = fs.readFileSync("/proc/" + pid + "/stat", "utf8");
		return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
	} catch {
		return -1;
	}
};
const held = [Buffer.alloc(64 * 1024 * 1024, 1)];
let taken = 64;
setInterval(() => {
	if (parentOf(parentOf(process.pid)) !== supervisor) return;
	if (taken < mib) {
		held.push(Buffer.alloc(8 * 1024 * 1024, 1));
		taken += 8;
	}
}, 20);
`,
		0o644,
	);
	// A8b: joins the supervisor's process group (setpgid(0, getsid(0))), ignores SIGTERM and hangs. argv: ready file.
	writeFixture(
		"leaves-group.js",
		`import { dlopen, FFIType } from "bun:ffi";
import * as fs from "node:fs";
const libc = dlopen("libc.so.6", {
	setpgid: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
	getsid: { args: [FFIType.i32], returns: FFIType.i32 },
}).symbols;
if (libc.setpgid(0, libc.getsid(0)) !== 0) process.exit(9);
process.on("SIGTERM", () => {});
fs.writeFileSync(process.argv[2], "");
setInterval(() => {}, 60_000);
`,
		0o644,
	);
	// A10: writes its parent's pid (the supervisor's) and holds the output pipes. $1: pid file.
	writeFixture("holds-output.sh", `#!/bin/sh\necho $PPID > "$1"\nexec sleep 600\n`);
	// S5: runs itself again and again.
	writeFixture("exec-self.sh", `#!/bin/sh\nexec "$0" "$@"\n`);
}

/**
 * A program whose main thread exits at once while its other thread, once the process's own stat reads as a zombie,
 * takes `mib` MiB and holds it: the process's own status then has no VmRSS line. Built with {@link cc}.
 */
function buildZombieLeader(): string {
	const source = script("zombie-leader.c");
	const binary = script("zombie-leader");
	if (fs.existsSync(binary)) return binary;
	fs.writeFileSync(
		source,
		`#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static size_t bytes;
static volatile char *held;

static int leader_exited(void) {
	char stat[512];
	FILE *file = fopen("/proc/self/stat", "r");
	if (!file) return 0;
	size_t length = fread(stat, 1, sizeof stat - 1, file);
	fclose(file);
	stat[length] = 0;
	char *end = strrchr(stat, ')');
	return end && end[1] == ' ' && end[2] == 'Z';
}

static void *hold(void *unused) {
	(void)unused;
	while (!leader_exited()) usleep(10000);
	held = malloc(bytes);
	if (!held) return NULL;
	for (size_t offset = 0; offset < bytes; offset += 4096) held[offset] = 1;
	for (;;) pause();
	return NULL;
}

int main(int argc, char **argv) {
	if (argc < 2) return 2;
	bytes = strtoull(argv[1], NULL, 10) << 20;
	pthread_t thread;
	if (pthread_create(&thread, NULL, hold, NULL) != 0) return 2;
	pthread_exit(NULL);
}
`,
	);
	const build = Bun.spawnSync([cc ?? "cc", "-O1", "-pthread", "-o", binary, source], { stderr: "pipe" });
	if (build.exitCode !== 0) throw new Error(`cc failed: ${build.stderr.toString()}`);
	return binary;
}

// ── Host processes ──────────────────────────────────────────────────────────────────────────────────────────────

type DeathMode = "process.exit" | "SIGKILL" | "uncaught throw" | "Ctrl-C during shutdown";
const DEATH_MODES: DeathMode[] = ["process.exit", "SIGKILL", "uncaught throw", "Ctrl-C during shutdown"];

interface HostConfig {
	mark: string;
	argv: string[];
	hooks: SupervisorTestHooks;
	graceMs?: number;
	/** Wait for this file before cancelling or dying. */
	readyFile?: string;
	/** Abort the run's signal once ready. */
	cancel?: boolean;
	/** After the cancel, wait for this file before dying. */
	gateFile?: string;
	/** Once ready, block the host's thread this long (`Bun.sleepSync`). */
	blockMs?: number;
	/** The run's deadline; default 600 s. */
	timeoutMs?: number;
	/** Die in this mode: at once after `runBounded` returns ("s1"), or `afterMs` after ready. */
	die?: { mode: DeathMode; at: "start" | "ready"; afterMs?: number };
	/** The run's directory; default the test directory, which is also the host's. */
	cwd?: string;
	/** The run's stdin bytes. */
	stdin?: string;
	/** The run's memory cap; default 1 GiB. */
	maxTreeRssBytes?: number;
}

/**
 * Source of a host process: it runs one bounded run as configured in argv[2] and reports the result on stdout, or
 * dies as configured. Every `process.kill` and `Subprocess.prototype.kill` it makes is appended to argv[3] (A7).
 * With `filtered`, it first loads {@link PIDFD_FILTER}, so `pidfd_open` fails with ENOSYS, and reports whether it
 * could still open a native process handle.
 */
function hostSource(filtered: boolean): string {
	return `import * as fs from "node:fs";
import { createSupervisorScript, runBounded } from ${JSON.stringify(SOURCE)};
import { exitProcess } from ${JSON.stringify(POSTMORTEM)};
import { Process } from ${JSON.stringify(NATIVES)};
${filtered ? PIDFD_FILTER : ""}
const config = JSON.parse(process.argv[2]);
const auditFile = process.argv[3];
const audit = entry => fs.appendFileSync(auditFile, JSON.stringify(entry) + "\\n");
const realKill = process.kill.bind(process);
process.kill = (pid, signal) => {
	audit({ processKill: pid, signal });
	return realKill(pid, signal);
};
const probe = Bun.spawn(["true"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
const prototype = Object.getPrototypeOf(probe);
const subprocessKill = prototype.kill;
prototype.kill = function (...args) {
	audit({ subprocessKill: this.pid });
	return subprocessKill.apply(this, args);
};
await probe.exited;
const hasNativeHandle = Process.fromPid(process.pid) !== null;
const supervisorScript = createSupervisorScript({ testHooks: config.hooks });
const controller = new AbortController();
function die() {
	switch (config.die.mode) {
		case "process.exit":
			process.exit(0);
		case "SIGKILL":
			realKill(process.pid, "SIGKILL");
			break;
		case "uncaught throw":
			throw new Error("the host failed");
		case "Ctrl-C during shutdown":
			exitProcess(130);
	}
}
const run = runBounded(config.argv, {
	cwd: config.cwd ?? ${JSON.stringify(dir)},
	stdin: config.stdin,
	env: { ...Bun.env, ${MARK_ENV}: config.mark },
	signal: controller.signal,
	timeoutMs: config.timeoutMs ?? 600_000,
	maxTreeRssBytes: config.maxTreeRssBytes ?? 1024 ** 3,
	maxStdoutBytes: 1 << 20,
	maxStderrBytes: 1 << 20,
	graceMs: config.graceMs,
	testHooks: { supervisorScript },
});
if (config.die?.at === "start") die();
if (config.readyFile) while (!fs.existsSync(config.readyFile)) await Bun.sleep(5);
if (config.cancel) controller.abort(new Error("the caller ended"));
if (config.gateFile) while (!fs.existsSync(config.gateFile)) await Bun.sleep(5);
if (config.blockMs) Bun.sleepSync(config.blockMs);
if (config.die) {
	await Bun.sleep(config.die.afterMs ?? 0);
	die();
}
const pids = { pid: process.pid, procSelf: Number(fs.readlinkSync("/proc/self")) };
fs.writeSync(1, JSON.stringify({ hasNativeHandle, pids, result: await run }));
`;
}

interface HostRun {
	exit: { code: number | null; signal: string | null };
	/** When the host process was reported as exited. */
	exitedAt: number;
	report?: { hasNativeHandle: boolean; pids: { pid: number; procSelf: number }; result: BoundedRunResult };
	stderr: string;
	/** The host's own signal calls (A7). */
	audit: string[];
}

interface HostExtra {
	/** A command the host runs under, such as strace or unshare. */
	wrap?: string[];
	/** Runs while the host runs; awaited once it exited. */
	observe?: (proc: Bun.Subprocess) => Promise<void>;
}

async function runHost(config: HostConfig, filtered = false, extra: HostExtra = {}): Promise<HostRun> {
	const host = script(filtered ? "host-filtered.ts" : "host.ts");
	if (!fs.existsSync(host)) fs.writeFileSync(host, hostSource(filtered));
	const auditFile = path.join(dir, `${config.mark}.audit`);
	const proc = Bun.spawn([...(extra.wrap ?? []), process.execPath, host, JSON.stringify(config), auditFile], {
		cwd: dir,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const stdout = new Response(proc.stdout).text();
	const stderr = new Response(proc.stderr).text();
	const observed = extra.observe?.(proc);
	// A failed observation is thrown below, once the host has exited, so that a failing test does not leave it running.
	observed?.catch(() => {});
	const exited = await settleWithin(proc.exited, 60_000);
	if (exited.status === "pending") proc.kill("SIGKILL");
	const exitedAt = Date.now();
	await observed;
	const text = await stdout;
	return {
		exit: { code: proc.exitCode, signal: proc.signalCode === null ? null : String(proc.signalCode) },
		exitedAt,
		report: text ? JSON.parse(text) : undefined,
		stderr: await stderr,
		audit: fs.existsSync(auditFile) ? fs.readFileSync(auditFile, "utf8").split("\n").filter(Boolean) : [],
	};
}

const EXPECTED_HOST_EXIT: Record<DeathMode, { code: number | null; signal: string | null }> = {
	"process.exit": { code: 0, signal: null },
	SIGKILL: { code: null, signal: "SIGKILL" },
	"uncaught throw": { code: 1, signal: null },
	"Ctrl-C during shutdown": { code: 130, signal: null },
};

// ── Tests ───────────────────────────────────────────────────────────────────────────────────────────────────────

describe.skipIf(!linux)("the marker scan", () => {
	test("finds a marked process in a session of its own that was reparented to init", async () => {
		const { mark, env } = fixture("control");
		const launcher = Bun.spawn(["sh", "-c", "setsid sleep 600 & exit 0"], { env, stdout: "ignore" });
		await launcher.exited;
		const found = await survivorsAfter(mark, 2_000);
		expect(found.length).toBe(1);
		const stat = fs.readFileSync(`/proc/${found[0]}/stat`, "utf8");
		const [ppid, , sid] = stat
			.slice(stat.lastIndexOf(")") + 2)
			.split(" ")
			.slice(1, 4)
			.map(Number);
		expect(ppid).not.toBe(process.pid);
		expect(sid).toBe(found[0]);
		killMarked(mark);
		expect(await survivorsAfter(mark, 2_000)).toEqual([]);
	});

	test("finds the supervisor of a run whose command carries the mark", async () => {
		const { env, file, mark } = fixture("control-supervisor");
		const supervisorPid = file("supervisor");
		const controller = new AbortController();
		const run = runBounded(
			[script("holds-output.sh"), supervisorPid],
			options(env, {}, { signal: controller.signal }),
		);
		await waitForFile(supervisorPid);
		while (!readOrNull(supervisorPid)?.trim()) await Bun.sleep(5);
		expect(markedPids(mark)).toContain(Number(readOrNull(supervisorPid)));
		controller.abort(new Error("the control ended"));
		await settleWithin(run, 3_000);
		expect(markedPids(mark)).toEqual([]);
	});

	test.skipIf(!cc)(`finds a marked process whose main thread exited${ccSkip}`, async () => {
		const { mark, env } = fixture("control-zombie-leader");
		const proc = Bun.spawn([buildZombieLeader(), "8"], { env, stdout: "ignore" });
		try {
			// The leader exits on the OS clock: poll its state, bounded by the test's window.
			const state = () => {
				const stat = fs.readFileSync(`/proc/${proc.pid}/stat`, "utf8");
				return stat[stat.lastIndexOf(")") + 2];
			};
			while (state() !== "Z") await Bun.sleep(10);
			expect(markedPids(mark)).toEqual([proc.pid]);
		} finally {
			proc.kill("SIGKILL");
			await proc.exited;
		}
	});

	// S5. The process runs its own script again and again (`exec "$0"`) with an environment of about 1 MB that ends
	// with the mark, so many reads find it mid-exec: from the exec's switch to the new memory until the exec sets up
	// the new stack, its environment reads empty, and its new command line can show first; and a read in parts that the
	// exec ends early lacks the mark. The reads run for 2 s of real time.
	// Planted fault: an empty read of a process whose command line is set is final (S5), so a read misses the mark. S9
	// serves the read in parts that an exec ends early with fake file calls, so its faults fail on every run.
	test("S5: reads the mark of a process that runs itself again and again, at every read", async () => {
		const { env, mark } = fixture("s5");
		const fill = Object.fromEntries(
			Array.from({ length: 23_000 }, (_, i) => [`FILL_${i}`, "0123456789abcdef".repeat(2)]),
		);
		const proc = Bun.spawn([script("exec-self.sh")], {
			env: { ...fill, ...env },
			stdin: "ignore",
			stdout: "ignore",
			stderr: "ignore",
		});
		try {
			// The reads start once the process runs the script: Bun.spawn returns when the child releases the memory it
			// shares with this process, before its exec switches to memory of its own, and until then the child reads
			// with this process's environment (seen here: a child still in that state for all of the 2 s).
			while (!readOrNull(`/proc/${proc.pid}/cmdline`)?.includes(script("exec-self.sh"))) await Bun.sleep(5);
			const missed: number[] = [];
			let reads = 0;
			for (const end = performance.now() + 2_000; performance.now() < end; reads++) {
				if (!holdsMark(environOf(String(proc.pid)), mark)) missed.push(reads);
			}
			expect({ missed, exited: hasExited(proc.pid) }).toEqual({ missed: [], exited: false });
			expect(reads).toBeGreaterThan(10);
		} finally {
			proc.kill("SIGKILL");
			await proc.exited;
		}
	}, 15_000);

	// S6. The process has an empty environment, so every read of it is empty: the scan reads it again until its
	// deadline, 1 s of real time, and then reads it as unmarked.
	// Planted fault: an environment still empty at the deadline makes the scan throw.
	test("S6: a live process with an empty environment reads as unmarked once the scan's deadline passed", async () => {
		const { mark } = fixture("s6");
		const sleep = Bun.which("sleep") ?? "/bin/sleep";
		const proc = Bun.spawn([sleep, "30"], { env: {}, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
		try {
			// Control: the process runs sleep (until its exec switches memory, a spawned child reads with the
			// environment of this process, as in S5), and its environment reads empty.
			while (readOrNull(`/proc/${proc.pid}/cmdline`)?.split("\0")[0] !== sleep) await Bun.sleep(5);
			expect(readOrNull(`/proc/${proc.pid}/environ`)).toBe("");
			const started = performance.now();
			expect(markedPids(mark)).toEqual([]);
			expect(performance.now() - started).toBeGreaterThanOrEqual(1_000);
		} finally {
			proc.kill("SIGKILL");
			await proc.exited;
		}
	}, 15_000);

	// S9. Fake file calls serve an exec that the process runs right after the scan opened its environment file: the
	// first read of that descriptor gets what the buffer holds of the environment before the exec, and every later read
	// of it gets nothing (the kernel reads the dropped memory as the end of the file), while a descriptor opened after
	// the exec reads the whole environment. The environment is longer than the first read, and its mark comes last.
	// Planted faults: the environment read in parts from one descriptor (S7), or a read that fills the buffer taken as
	// the whole environment (S8), so the read lacks the mark.
	test("S9: reads a whole environment when an exec ends the reads of the descriptor opened first", () => {
		const mark = crypto.randomUUID();
		let environ = "";
		let opened = 0;
		const ended = new Set<number>();
		const io: EnvironFs = {
			openSync: () => ++opened,
			readSync(fd, buffer, offset, length, position) {
				environ ||= `FILL=${"0".repeat(length)}\0${MARK_ENV}=${mark}\0`;
				if (ended.has(fd)) return 0;
				if (fd === 1) ended.add(fd);
				return buffer.write(environ.slice(position, position + length), offset, "latin1");
			},
			closeSync() {},
		};

		const read = readEnvironFile("environ", io) ?? "";
		expect(holdsMark(read, mark)).toBe(true);
		expect(read.length).toBe(environ.length);
	});
});

describe.skipIf(!linux)("bounded runs on Linux", () => {
	// Planted faults: (a) no completion stop, so the supervisor exits after the command; (b) see the next test.
	test("A1: completion ends every process the command left, and keeps its output and exit code", async () => {
		const { env, log, file, mark } = fixture("a1");
		const exited = file("exited");
		const spies = spyHostSignals();
		const run = runBounded([script("leftovers.sh"), exited], options(env, { signalLog: log }));
		await waitForFile(exited);
		const outcome = await settleWithin(run, 3_000);
		spies.expectNone();
		expect(outcome).toMatchObject({
			status: "fulfilled",
			value: { stdout: "out\n", exit: { code: 0 }, supervisor: "ok", mode: "subreaper" },
		});
		expect(outcome.status === "fulfilled" && outcome.value.stopped).toBeUndefined();
		expect(markedPids(mark)).toEqual([]);
		expectAudited(log);
	}, 30_000);

	// Planted fault (b): H2 dropped, so the supervisor exits when its listing is empty instead of at ECHILD. With the
	// children files read as empty (a listing that misses children), only waitpid and the /proc scan find them.
	test("A1b: completion ends what the command left when the children listing misses them", async () => {
		const { env, log, file, mark } = fixture("a1b");
		const exited = file("exited");
		const run = runBounded([script("leftovers.sh"), exited], options(env, { signalLog: log, hideChildren: true }));
		await waitForFile(exited);
		const outcome = await settleWithin(run, 3_000);
		expect(outcome).toMatchObject({ status: "fulfilled", value: { stdout: "out\n", exit: { code: 0 } } });
		expect(markedPids(mark)).toEqual([]);
		expectAudited(log);
	}, 30_000);

	// Planted faults: (a) the supervisor sends kill(-G, SIGTERM) again at the hard stop; (b) it signals the command
	// by pid only, so the worker gets no SIGTERM.
	test("A2: a cancel sends one SIGTERM, lets its cleanup finish, and settles once all are gone", async () => {
		const { env, log, file, mark } = fixture("a2");
		const workerLog = file("worker");
		const ready = file("ready");
		const controller = new AbortController();
		const spies = spyHostSignals();
		const run = runBounded(
			[script("waits-for-worker.sh"), workerLog, ready, "cleanup"],
			options(env, { signalLog: log }, { signal: controller.signal }),
		);
		await waitForFile(ready);
		controller.abort(new Error("the caller ended"));
		const outcome = await settleWithin(run, 3_000);
		spies.expectNone();
		expect(fs.readFileSync(workerLog, "utf8")).toBe("term\nfinished\n");
		expect(outcome).toMatchObject({ status: "fulfilled", value: { stopped: "cancel", supervisor: "ok" } });
		expect(markedPids(mark)).toEqual([]);
		const terms = expectAudited(log).filter(entry => "signal" in entry && entry.signal === "SIGTERM");
		expect(terms.length).toBe(1);
	}, 30_000);

	// Planted fault: the supervisor's deadline timer removed.
	test("A3: the deadline ends a run whose caller never cancels, whose command ignores SIGTERM", async () => {
		const { env, log, file, mark } = fixture("a3");
		const ready = file("ready");
		const started = Date.now();
		const run = runBounded([script("ignores-term.sh"), ready], options(env, { signalLog: log }, { timeoutMs: 500 }));
		const outcome = await settleWithin(run, 5_000);
		expect(outcome).toMatchObject({ status: "fulfilled", value: { stopped: "deadline", supervisor: "ok" } });
		expect(Date.now() - started).toBeGreaterThanOrEqual(500);
		expect(markedPids(mark)).toEqual([]);
		expectAudited(log);
	}, 30_000);

	// Planted fault (a): the sampler counts only the run's group, or only the supervisor's direct children.
	test("A4: the memory cap counts a process orphaned into a session of its own and its child", async () => {
		const { env, log, mark } = fixture("a4");
		const run = runBounded(
			[script("orphan-alloc.sh"), "512"],
			options(env, { signalLog: log }, { maxTreeRssBytes: 128 * MiB }),
		);
		const outcome = await settleWithin(run, 10_000);
		expect(outcome).toMatchObject({
			status: "fulfilled",
			value: { stopped: "memory", supervisor: "ok", memorySampled: true },
		});
		expect(outcome.status === "fulfilled" && (outcome.value.peakTreeRssBytes ?? 0)).toBeGreaterThan(128 * MiB);
		expect(markedPids(mark)).toEqual([]);
		expectAudited(log);
	}, 30_000);

	// Planted fault (b): the read from a live thread removed, so a process whose main thread exited counts 0 bytes.
	test.skipIf(!cc)(
		`A4: the memory cap counts a process whose main thread exited${ccSkip}`,
		async () => {
			const { env, log, mark } = fixture("a4-zombie-leader");
			const run = runBounded(
				[buildZombieLeader(), "320"],
				options(env, { signalLog: log }, { maxTreeRssBytes: 256 * MiB }),
			);
			const outcome = await settleWithin(run, 10_000);
			expect(outcome).toMatchObject({ status: "fulfilled", value: { stopped: "memory" } });
			expect(markedPids(mark)).toEqual([]);
			expectAudited(log);
		},
		30_000,
	);

	// Planted faults, each alone: (a) the cap check removed from the collector; (b) the host's stop request dropped;
	// (c) the supervisor holds 200 MiB; (d) the host holds 64 MiB; (e) the collector never calls onHeldBytes. The writer
	// cannot exit on its own, so only the stop ends it. The memory is read at each kept chunk as well as every 10 ms: a
	// chunk is kept before the host sends the stop, so the supervisor is alive at that read however short the run, and
	// cat's bytes come only after sh wrote the pid file.
	test.each(["stdout", "stderr"] as const)(
		"A5: the output cap keeps at most 1 MiB of %s and stops a writer that never exits on its own",
		async stream => {
			const { env, log, file, mark } = fixture(`a5-${stream}`);
			const supervisorPidFile = file("supervisor");
			const held = { stdout: 0, stderr: 0 };
			const rssBefore = process.memoryUsage().rss;
			let rssPeak = rssBefore;
			let supervisorRssPeak = 0;
			const sample = () => {
				rssPeak = Math.max(rssPeak, process.memoryUsage().rss);
				const pid = readOrNull(supervisorPidFile)?.trim();
				const status = pid ? readOrNull(`/proc/${pid}/status`) : null;
				const kib = status ? /^VmRSS:\s+(\d+) kB$/m.exec(status)?.[1] : undefined;
				if (kib) supervisorRssPeak = Math.max(supervisorRssPeak, Number(kib) * 1024);
			};
			const sampler = setInterval(sample, 10);
			const command = `echo $PPID > "${supervisorPidFile}"; exec cat /dev/zero${stream === "stderr" ? " >&2" : ""}`;
			try {
				const run = runBounded(
					["sh", "-c", command],
					options(
						env,
						{ signalLog: log },
						{
							testHooks: {
								onHeldBytes: (name, bytes) => {
									held[name] = Math.max(held[name], bytes);
									sample();
								},
							},
						},
					),
				);
				const outcome = await settleWithin(run, 5_000);
				expect(outcome).toMatchObject({
					status: "fulfilled",
					value: { stopped: "output", [`${stream}Truncated`]: true },
				});
				expect(held[stream]).toBe(MiB);
				expect(outcome.status === "fulfilled" && outcome.value[stream].length).toBe(MiB);
				expect(markedPids(mark)).toEqual([]);
				expectAudited(log);
			} finally {
				clearInterval(sampler);
			}
			expect(rssPeak - rssBefore).toBeLessThan(32 * MiB);
			// The supervisor's own memory, read from outside it; a reading of 0 means the observer saw nothing.
			expect(supervisorRssPeak).toBeGreaterThan(0);
			expect(supervisorRssPeak).toBeLessThan(160 * MiB);
		},
		30_000,
	);

	// Planted faults: (a) a stream that fills its cap exactly counts as truncated; (b) the host reports the stop only
	// from the supervisor's report.
	test("A5b: exactly the cap is kept whole; one byte more is truncated and reported as an output stop", async () => {
		const { env } = fixture("a5b");
		const exact = await settleWithin(runBounded(["sh", "-c", `head -c ${MiB} /dev/zero`], options(env, {})), 3_000);
		expect(exact).toMatchObject({
			status: "fulfilled",
			value: { stdoutTruncated: false, exit: { code: 0 }, supervisor: "ok" },
		});
		expect(exact.status === "fulfilled" && [exact.value.stdout.length, exact.value.stopped]).toEqual([
			MiB,
			undefined,
		]);
		// The supervisor ignores the host's stop, as one that reported the command's exit before the stop came would.
		const over = await settleWithin(
			runBounded(["sh", "-c", `head -c ${MiB + 1} /dev/zero`], options(env, { ignoreHostStop: true })),
			3_000,
		);
		expect(over).toMatchObject({
			status: "fulfilled",
			value: { stdoutTruncated: true, stopped: "output", exit: { code: 0 } },
		});
		expect(over.status === "fulfilled" && over.value.stdout.length).toBe(MiB);
	}, 30_000);

	// Planted faults: (a) S sends kill(-G, SIGTERM) again at the hard stop (A2); (b) S reaps the command before its
	// group SIGKILL; (c) S signals pids from a /proc scan of G's members instead of its own children. A7 runs in every
	// test of this file through expectAudited and spyHostSignals, and in the host processes through their audit.
	test("A8: the group SIGKILL comes before the command's reap, and no group signal after it", async () => {
		const { env, log, mark } = fixture("a8");
		const run = runBounded(["sh", "-c", "(trap '' TERM; exec sleep 600) & exit 0"], options(env, { signalLog: log }));
		const outcome = await settleWithin(run, 3_000);
		expect(outcome).toMatchObject({ status: "fulfilled", value: { exit: { code: 0 } } });
		expect(markedPids(mark)).toEqual([]);
		const entries = expectAudited(log);
		const reap = entries.findIndex(entry => "reaped" in entry);
		const groupKill = entries.findIndex(entry => "target" in entry && entry.target < 0 && entry.signal === "SIGKILL");
		expect(groupKill).toBeGreaterThanOrEqual(0);
		expect(reap).toBeGreaterThan(groupKill);
	}, 30_000);

	// Planted fault: kill(G, SIGKILL) dropped from the hard stop, so the supervisor waits for the command forever and
	// the host settles only at its backstop (611 s).
	test("A8b: a cancel ends a command that left its process group for the supervisor's", async () => {
		const { env, log, file, mark } = fixture("a8b");
		const ready = file("ready");
		const controller = new AbortController();
		const run = runBounded(
			[process.execPath, script("leaves-group.js"), ready],
			options(env, { signalLog: log }, { signal: controller.signal }),
		);
		await waitForFile(ready);
		controller.abort(new Error("the caller ended"));
		const outcome = await settleWithin(run, 3_000);
		expect(outcome).toMatchObject({ status: "fulfilled", value: { stopped: "cancel" } });
		expect(markedPids(mark)).toEqual([]);
		expectAudited(log);
	}, 30_000);

	// Planted fault: the supervisor's signal handlers removed, so it dies of the signal and the tree survives.
	test.each(["SIGTERM", "SIGHUP", "SIGINT", "SIGQUIT"] as const)(
		"A9: %s sent to the supervisor ends the whole tree",
		async signal => {
			const { env, log, file, mark } = fixture(`a9-${signal}`);
			const ready = file("ready");
			const supervisorPid = file("supervisor");
			const run = runBounded([script("setsid-worker.sh"), ready, supervisorPid], options(env, { signalLog: log }));
			await waitForFile(ready);
			await waitForFile(supervisorPid);
			process.kill(Number(fs.readFileSync(supervisorPid, "utf8")), signal);
			const outcome = await settleWithin(run, 3_000);
			expect(outcome).toMatchObject({ status: "fulfilled", value: { stopped: "signalled", supervisor: "ok" } });
			expect(markedPids(mark)).toEqual([]);
			expectAudited(log);
		},
		30_000,
	);

	// Stated limit L1. Planted fault: the 200 ms read after the supervisor's exit removed, so the host waits for the
	// end of its output, which the orphaned command holds, forever.
	test("A10: a SIGKILL of the supervisor settles the run, naming SIGKILL, though an orphan holds the output", async () => {
		const { env, file, mark } = fixture("a10");
		const supervisorPid = file("supervisor");
		const run = runBounded([script("holds-output.sh"), supervisorPid], options(env, {}));
		await waitForFile(supervisorPid);
		process.kill(Number(fs.readFileSync(supervisorPid, "utf8")), "SIGKILL");
		const outcome = await settleWithin(run, 1_000);
		expect(outcome).toMatchObject({
			status: "fulfilled",
			value: { exit: null, supervisor: { failed: expect.stringContaining("SIGKILL") } },
		});
		// L1: the orphan runs on; afterEach kills it.
		expect(markedPids(mark).length).toBeGreaterThan(0);
	}, 30_000);

	// Planted fault: the supervisor exits on the spawn error without sending its report.
	test("A12: a missing command reports ENOENT", async () => {
		const { env } = fixture("a12");
		const outcome = await settleWithin(
			runBounded([`no-such-command-${crypto.randomUUID()}`], options(env, {})),
			2_000,
		);
		expect(outcome).toMatchObject({
			status: "fulfilled",
			value: { exit: null, spawnError: "ENOENT", supervisor: "ok" },
		});
	}, 30_000);

	// Planted fault: the supervisor reports 128 + the signal's number as an exit code.
	test.each([
		["kill -9 $$", { signal: "SIGKILL" }],
		["exit 143", { code: 143 }],
	] as const)(
		"A13: `%s` reports the exact exit status",
		async (command, exit) => {
			const { env } = fixture("a13");
			const outcome = await settleWithin(runBounded(["sh", "-c", command], options(env, {})), 3_000);
			expect(outcome).toMatchObject({ status: "fulfilled", value: { exit, supervisor: "ok" } });
		},
		30_000,
	);

	// Planted faults: (a) POSIX_SPAWN_SETSIGDEF dropped (SigIgn then shows SIGPIPE and SIGXFSZ); (b) O_CLOEXEC
	// cleared on the supervisor's IPC descriptor.
	test("A14: the command gets only stdio descriptors and default signal dispositions", async () => {
		const { env } = fixture("a14");
		const outcome = await settleWithin(
			runBounded(
				["sh", "-c", "ls /proc/$$/fd | tr '\\n' ' '; echo; exec grep SigIgn /proc/self/status"],
				options(env, {}),
			),
			3_000,
		);
		expect(outcome.status).toBe("fulfilled");
		const [fds, sigIgn] = outcome.status === "fulfilled" ? outcome.value.stdout.split("\n") : [];
		expect(fds?.trim()).toBe("0 1 2");
		const ignored = BigInt(`0x${sigIgn?.split(/\s+/)[1] ?? "0"}`);
		expect(ignored & (1n << 12n)).toBe(0n); // SIGPIPE
		expect(ignored & (1n << 24n)).toBe(0n); // SIGXFSZ
	}, 30_000);

	// Planted fault (in the fixture): a timer that calls waitpid(-1, WNOHANG), as a runtime that reaped foreign
	// children would.
	test("A15: Bun does not reap a child it did not start, also while it runs Bun.spawn", async () => {
		const probe = script("a15.ts");
		fs.writeFileSync(
			probe,
			`import { dlopen, FFIType, ptr } from "bun:ffi";
import * as fs from "node:fs";
const libc = dlopen("libc.so.6", {
	posix_spawnp: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
	waitpid: { args: [FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
}).symbols;
const cstr = text => Buffer.from(text + "\\0");
const argv = [cstr("true")];
const pointers = new BigUint64Array([BigInt(ptr(argv[0])), 0n]);
const env = new BigUint64Array([0n]);
const pid = new Int32Array(1);
if (libc.posix_spawnp(pid, argv[0], null, null, pointers, env) !== 0) process.exit(3);
for (let i = 0; i < 3; i++) await Bun.spawn(["true"]).exited;
await Bun.sleep(500);
const stat = fs.readFileSync("/proc/" + pid[0] + "/stat", "utf8");
const status = new Int32Array(1);
console.log(JSON.stringify({ state: stat[stat.lastIndexOf(")") + 2], reaped: libc.waitpid(pid[0], status, 0) === pid[0] }));
`,
		);
		const result = Bun.spawnSync([process.execPath, probe], { stdout: "pipe", stderr: "pipe" });
		expect(JSON.parse(result.stdout.toString() || "{}"), result.stderr.toString()).toEqual({
			state: "Z",
			reaped: true,
		});
	}, 30_000);
});

describe.skipIf(!linux)("host death", () => {
	type Stage = "s1" | "s2" | "s3" | "s4" | "s5" | "s6";
	const STAGES: Record<Stage, string> = {
		s1: "right after runBounded returns, before the supervisor runs its script",
		s2: "while the command runs with a SIGTERM-ignoring worker in a session of its own",
		s3: "while a worker forks into a new session every 5 ms",
		s4: "inside the polite grace, after the cancel's SIGTERM made a worker in a session of its own",
		s5: "inside the leftover grace after the command exited",
		s6: "inside the hard stop's sweep",
	};

	function stageConfig(stage: Stage, mode: DeathMode, file: (suffix: string) => string, mark: string): HostConfig {
		const ready = file("ready");
		const die = { mode, at: "ready" as const };
		switch (stage) {
			case "s1":
				return {
					mark,
					argv: [script("marks-start.sh"), file("started")],
					hooks: { signalLog: file("signals") },
					die: { mode, at: "start" },
				};
			case "s2":
				return { mark, argv: [script("setsid-worker.sh"), ready], hooks: {}, readyFile: ready, die };
			case "s3":
				return {
					mark,
					argv: [script("hopping.sh"), ready],
					hooks: {},
					readyFile: ready,
					die: { ...die, afterMs: 300 },
				};
			case "s4":
				// The grace is 10 s, so only the host's death can end the run inside the window. The host dies only once
				// the worker the SIGTERM started exists (the gate), so the fork is known to have happened.
				return {
					mark,
					argv: [script("late-fork.sh"), ready],
					hooks: {},
					graceMs: 10_000,
					readyFile: ready,
					cancel: true,
					gateFile: `${ready}.forked`,
					die: { ...die, afterMs: 200 },
				};
			case "s5":
				// The leftover grace is 10 s, so only the host's death can end the worker inside the window.
				return {
					mark,
					argv: [script("exits-leaving-worker.sh"), ready],
					hooks: { leftoverGraceMs: 10_000 },
					readyFile: ready,
					die: { ...die, afterMs: 200 },
				};
			case "s6":
				// A chain of four sleeps, each in a session of its own: the sweep reaches one per pass, 500 ms apart.
				return {
					mark,
					argv: [script("chain.sh"), "4", ready],
					hooks: { sweepPauseMs: 500 },
					graceMs: 100,
					readyFile: ready,
					cancel: true,
					die: { ...die, afterMs: 300 },
				};
		}
	}

	const cases = (Object.keys(STAGES) as Stage[]).flatMap(stage => DEATH_MODES.map(mode => [stage, mode] as const));

	// Planted faults: (a) all three host-death inputs removed: fails at s1 to s5 (s6 is inside a hard stop already
	// running, whose fault is: the disconnect handler exits the supervisor at once); (b) at s1 only: the start-up
	// getppid and stop check removed, so the command starts.
	test.each(cases)(
		"A6 %s: the host's death by %s ends every process of the run",
		async (stage, mode) => {
			const { mark, file } = fixture(`a6-${stage}`);
			const host = await runHost(stageConfig(stage, mode, file, mark));
			expect(host.exit, host.stderr).toEqual(EXPECTED_HOST_EXIT[mode]);
			expect(await survivorsAfter(mark, 3_000)).toEqual([]);
			if (stage === "s1") {
				// "None after 2 s" is a span of real time: the command, had it started, writes its file on the OS clock.
				await Bun.sleep(Math.max(0, host.exitedAt + 2_000 - Date.now()));
				expect(fs.existsSync(file("started"))).toBe(false);
				// A command that started is signalled and reaped, however soon it is stopped: before it could write its
				// file, too. An empty log means none was started.
				expect(readLog(file("signals"))).toEqual([]);
			}
			expect(host.audit).toEqual([]);
		},
		30_000,
	);

	// Planted fault: the check after the spawn removed, so only the getppid poll ends the command, 250 ms later.
	test("A6 s1b: a host death between the supervisor's last check and the spawn ends the command at once", async () => {
		const { mark, file } = fixture("a6-s1b");
		const checked = file("checked");
		const started = file("started");
		const host = await runHost({
			mark,
			argv: ["sh", "-c", `sleep 0.1; : > "${started}"; exec sleep 600`],
			hooks: { signalLog: file("signals"), hostDeathInputs: ["ppid"], pauseBeforeSpawn: { ms: 500, file: checked } },
			readyFile: checked,
			die: { mode: "SIGKILL", at: "ready" },
		});
		expect(host.exit, host.stderr).toEqual(EXPECTED_HOST_EXIT.SIGKILL);
		// Real time: the supervisor spawns 500 ms after the host's death, and the command would make its file 100 ms
		// after that.
		await Bun.sleep(Math.max(0, host.exitedAt + 1_500 - Date.now()));
		expect(readLog(file("signals")).some(entry => "reaped" in entry)).toBe(true);
		expect(fs.existsSync(started)).toBe(false);
		expect(await survivorsAfter(mark, 3_000)).toEqual([]);
	}, 30_000);

	// Planted fault: the supervisor's deadline timer removed (A3).
	test("A3b: the deadline ends the run while the host's thread is blocked, as seen from outside the host", async () => {
		const { mark, file } = fixture("a3b");
		const ready = file("ready");
		const host = await runHost(
			{
				mark,
				argv: [script("ignores-term.sh"), ready],
				hooks: {},
				timeoutMs: 1_000,
				graceMs: 200,
				readyFile: ready,
				blockMs: 8_000,
			},
			false,
			{
				async observe(proc) {
					await waitForFile(ready);
					// The host blocks for 8 s from here; the deadline (1 s from launch) and grace end the run inside it.
					// The supervisor itself waits up to 2 s for the blocked host's acknowledgement before it exits.
					expect(await survivorsAfter(mark, 6_000)).toEqual([]);
					expect(proc.exitCode).toBeNull();
				},
			},
		);
		expect(host.exit, host.stderr).toEqual({ code: 0, signal: null });
		expect(host.report?.result).toMatchObject({ stopped: "deadline", supervisor: "ok" });
	}, 30_000);

	// Controls: each host-death input alone ends the run.
	test.each((["ipc", "pdeathsig", "ppid"] as const).flatMap(input => DEATH_MODES.map(mode => [input, mode] as const)))(
		"A6 control: with only the %s input, the host's death by %s ends the run",
		async (input, mode) => {
			const { mark, file } = fixture(`a6-control-${input}`);
			const config = stageConfig("s2", mode, file, mark);
			const host = await runHost({ ...config, hooks: { hostDeathInputs: [input] } });
			expect(host.exit, host.stderr).toEqual(EXPECTED_HOST_EXIT[mode]);
			expect(await survivorsAfter(mark, 3_000)).toEqual([]);
		},
		30_000,
	);
});

describe.skipIf(!linux)("supervisor ownership and error paths", () => {
	// A preload that reaps every exited child, as `waitpid(-1, WNOHANG)` does, and marks that it ran.
	function writePreload(name: string, ran: string): string {
		const file = path.join(dir, name);
		fs.writeFileSync(
			file,
			`import { dlopen, FFIType } from "bun:ffi";
import * as fs from "node:fs";
fs.writeFileSync(${JSON.stringify(ran)}, "");
const libc = dlopen("libc.so.6", { waitpid: { args: [FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 } }).symbols;
setInterval(() => libc.waitpid(-1, null, 1), 1);
`,
		);
		return file;
	}

	// Planted faults: (a) the supervisor starts in the workspace without the fixed config; (b) the supervisor's own
	// environment is the caller's.
	test.each(["the workspace bunfig.toml", "BUN_OPTIONS"] as const)(
		"A18: the supervisor runs no preload from %s, and the command still gets its environment",
		async source => {
			const { env, mark } = fixture("a18");
			const ran = path.join(dir, `preload-ran.${mark}`);
			const preload = writePreload(`preload.${mark}.ts`, ran);
			const workspace = path.join(dir, `workspace.${mark}`);
			fs.mkdirSync(workspace);
			fs.writeFileSync(path.join(workspace, "bunfig.toml"), `preload = [${JSON.stringify(preload)}]\n`);
			const runEnv: Record<string, string | undefined> =
				source === "BUN_OPTIONS" ? { ...env, BUN_OPTIONS: `--preload ${preload}` } : env;
			const cwd = source === "BUN_OPTIONS" ? dir : workspace;
			// Control: a plain Bun started there with that environment runs the preload.
			Bun.spawnSync([process.execPath, "-e", "process.exit(0)"], { cwd, env: { ...runEnv, BUN_BE_BUN: "1" } });
			expect(fs.existsSync(ran)).toBe(true);
			fs.rmSync(ran);
			const outcome = await settleWithin(
				runBounded(["sh", "-c", 'printf %s "$BUN_OPTIONS"; exit 3'], { ...options(runEnv, {}), cwd }),
				3_000,
			);
			expect(outcome).toMatchObject({
				status: "fulfilled",
				value: { exit: { code: 3 }, supervisor: "ok", stdout: runEnv.BUN_OPTIONS ?? "" },
			});
			expect(fs.existsSync(ran)).toBe(false);
		},
		30_000,
	);

	// Planted fault: an ECHILD from the command's non-reaping wait ignored, so the run never ends.
	test("A19: a command reaped by something else fails the run, with no group signal sent after it", async () => {
		const { env, log, mark } = fixture("a19");
		const run = runBounded(
			["sh", "-c", "(trap '' TERM; exec sleep 600) & exit 0"],
			options(env, { signalLog: log, stealAnchor: true }),
		);
		const outcome = await settleWithin(run, 3_000);
		expect(outcome).toMatchObject({
			status: "fulfilled",
			value: {
				exit: null,
				stopped: "supervisor-error",
				supervisor: { failed: expect.stringContaining("reaped by something else") },
			},
		});
		expect(markedPids(mark)).toEqual([]);
		const entries = readLog(log);
		const sentToGroup = entries.filter(entry => "ok" in entry && entry.ok && entry.target < 0);
		expect(sentToGroup).toEqual([]);
		expect(entries.some(entry => "ok" in entry && entry.ok && entry.target > 0)).toBe(true);
	}, 30_000);

	// Planted fault: the child check before a pid signal removed.
	test("A17: a pid the sweep's listing names that is not the supervisor's child gets no signal", async () => {
		const { env, log, file, mark } = fixture("a17");
		const foreign = Bun.spawn(["sleep", "600"], { detached: true, stdout: "ignore", stderr: "ignore" });
		try {
			const exited = file("exited");
			const run = runBounded(
				[script("leftovers.sh"), exited],
				options(env, { signalLog: log, foreignPids: [foreign.pid] }),
			);
			await waitForFile(exited);
			const outcome = await settleWithin(run, 3_000);
			expect(outcome).toMatchObject({ status: "fulfilled", value: { exit: { code: 0 }, supervisor: "ok" } });
			expect(markedPids(mark)).toEqual([]);
			const refused = readLog(log).flatMap(entry => ("ok" in entry && !entry.ok ? [entry.target] : []));
			expect(refused).toEqual([foreign.pid]);
			expect((await settleWithin(foreign.exited, 200)).status).toBe("pending");
		} finally {
			foreign.kill("SIGKILL");
			await foreign.exited;
		}
	}, 30_000);

	// Planted faults: (a) the child check removed (as A17); (b) a kill(-G) after the reap that bypasses the logging
	// helper, which A8's signal log cannot see.
	test.skipIf(!straceOk)(
		"A17 trace: an independent syscall trace shows no kill to an unrelated process, and none to G after its reap",
		async () => {
			const { mark, file } = fixture("a17-trace");
			const foreign = Bun.spawn(["sleep", "600"], { detached: true, stdout: "ignore", stderr: "ignore" });
			const trace = file("trace");
			try {
				const host = await runHost(
					{ mark, argv: [script("leftovers.sh"), file("exited")], hooks: { foreignPids: [foreign.pid] } },
					false,
					{ wrap: [strace ?? "strace", "-f", "-qq", "-e", "trace=kill,wait4", "-o", trace] },
				);
				expect(host.exit, host.stderr).toEqual({ code: 0, signal: null });
				expect(host.report?.result).toMatchObject({ exit: { code: 0 }, supervisor: "ok", mode: "subreaper" });
				const lines = fs.readFileSync(trace, "utf8").split("\n");
				const kills = lines.flatMap((line, index) => {
					const match = /\bkill\((-?\d+), (SIG\w+)/.exec(line);
					return match ? [{ index, target: Number(match[1]), signal: match[2] }] : [];
				});
				// Control: the trace sees the supervisor's group SIGKILL.
				const groupKill = kills.find(call => call.target < 0 && call.signal === "SIGKILL");
				expect(groupKill).toBeDefined();
				const G = -(groupKill?.target ?? 0);
				const reap = lines.findIndex(line => new RegExp(`\\bwait4\\(${G},.*\\) = ${G}$`).test(line));
				expect(reap).toBeGreaterThan(-1);
				expect(kills.filter(call => call.index > reap && Math.abs(call.target) === G)).toEqual([]);
				expect(kills.filter(call => Math.abs(call.target) === foreign.pid)).toEqual([]);
				expect((await settleWithin(foreign.exited, 200)).status).toBe("pending");
				expect(markedPids(mark)).toEqual([]);
			} finally {
				foreign.kill("SIGKILL");
				await foreign.exited;
			}
		},
		60_000,
	);

	// Planted faults: (a) the PID-namespace check removed; (b) memory reported as sampled without a source.
	test.skipIf(!userns)(
		"A20: in a PID namespace whose /proc is the parent's, the supervisor runs in group mode and samples no memory",
		async () => {
			const { mark } = fixture("a20");
			const config: HostConfig = { mark, argv: ["sh", "-c", "exit 0"], hooks: {} };
			const control = await runHost(config);
			expect(control.report).toMatchObject({
				result: { exit: { code: 0 }, mode: "subreaper", memorySampled: true },
			});
			expect(control.report?.pids.procSelf).toBe(control.report?.pids.pid);
			const host = await runHost(config, false, { wrap: ["unshare", "-Urpf"] });
			expect(host.exit, host.stderr).toEqual({ code: 0, signal: null });
			// The precondition: /proc numbers this host differently from its own pid.
			expect(host.report?.pids.procSelf).not.toBe(host.report?.pids.pid);
			expect(host.report?.result).toMatchObject({
				exit: { code: 0 },
				mode: "group",
				memorySampled: false,
				supervisor: "ok",
			});
		},
		30_000,
	);

	// Planted fault: an error in a pass of the sweep ends the hard stop.
	test("A21: an error in a pass of the hard stop's sweep is retried, and every process still ends", async () => {
		const { env, log, file, mark } = fixture("a21-once");
		const exited = file("exited");
		const run = runBounded([script("leftovers.sh"), exited], options(env, { signalLog: log, sweepThrow: "once" }));
		await waitForFile(exited);
		const outcome = await settleWithin(run, 3_000);
		expect(outcome).toMatchObject({ status: "fulfilled", value: { exit: { code: 0 }, supervisor: "ok" } });
		expect(markedPids(mark)).toEqual([]);
		expectAudited(log);
	}, 30_000);

	// Planted fault: no limit on failed passes, so the supervisor never reports.
	test("A21: a sweep whose every pass fails is reported as a failed supervisor", async () => {
		const { env, file } = fixture("a21-always");
		const exited = file("exited");
		const run = runBounded([script("leftovers.sh"), exited], options(env, { sweepThrow: "always" }));
		await waitForFile(exited);
		const outcome = await settleWithin(run, 5_000);
		expect(outcome).toMatchObject({
			status: "fulfilled",
			value: { supervisor: { failed: expect.stringContaining("could not finish") } },
		});
	}, 30_000);

	// Planted fault: the supervisor's error handler does not start the hard stop.
	test("A22: an error in the supervisor's tick ends every process and reports the supervisor as failed", async () => {
		const { env, log, file, mark } = fixture("a22");
		const run = runBounded(
			[script("setsid-worker.sh"), file("ready")],
			options(env, { signalLog: log, tickThrow: true }),
		);
		const outcome = await settleWithin(run, 3_000);
		expect(outcome).toMatchObject({
			status: "fulfilled",
			value: {
				stopped: "supervisor-error",
				supervisor: { failed: expect.stringContaining("planted error in the supervisor's tick") },
			},
		});
		expect(markedPids(mark)).toEqual([]);
		expectAudited(log);
	}, 30_000);

	// The hook reaps the command right after its exit was seen, before the leftover grace's SIGTERM to the group.
	// Planted fault: the signal check reads only the cached reap flag, so the group gets SIGTERM and SIGKILL after the
	// reap.
	test("A23: a command reaped by something else after its exit was seen gets no group signal", async () => {
		const { env, log, mark } = fixture("a23");
		const run = runBounded(
			["sh", "-c", "(trap '' TERM; exec sleep 600) & exit 0"],
			options(env, { signalLog: log, stealAnchorAfterExit: true, leftoverGraceMs: 100 }),
		);
		const outcome = await settleWithin(run, 3_000);
		expect(outcome).toMatchObject({
			status: "fulfilled",
			value: {
				exit: null,
				stopped: "supervisor-error",
				supervisor: { failed: expect.stringContaining("reaped by something else") },
			},
		});
		expect(markedPids(mark)).toEqual([]);
		const entries = readLog(log);
		expect(entries.filter(entry => "ok" in entry && entry.ok && entry.target < 0)).toEqual([]);
		// Controls: the group SIGTERM was asked for and refused, and the leftover sleep got its SIGKILL by pid.
		expect(entries.some(entry => "ok" in entry && !entry.ok && entry.target < 0 && entry.signal === "SIGTERM")).toBe(
			true,
		);
		expect(entries.some(entry => "ok" in entry && entry.ok && entry.target > 0)).toBe(true);
	}, 30_000);

	// The hook makes /proc unlistable from the hard stop on; the worker in a session of its own is then out of reach.
	// Planted fault: a /proc that cannot be listed read as an empty listing, so the sweep waits forever for the worker.
	test("A24: a hard stop that cannot list /proc is reported as a failed supervisor", async () => {
		const { env, file } = fixture("a24");
		const ready = file("ready");
		const controller = new AbortController();
		const run = runBounded(
			[script("setsid-worker.sh"), ready],
			options(env, { procUnreadable: true }, { signal: controller.signal, graceMs: 100 }),
		);
		await waitForFile(ready);
		controller.abort();
		const outcome = await settleWithin(run, 5_000);
		expect(outcome).toMatchObject({
			status: "fulfilled",
			value: { stopped: "cancel", supervisor: { failed: expect.stringContaining("could not finish") } },
		});
	}, 30_000);

	// The children listing reads as empty, so only the sweep's scans of /proc find the processes left in sessions of
	// their own, and each scan reads at most 4 processes.
	// Planted fault: each scan starts again from the first entry of /proc, so it never reaches them.
	test("A25: scans of /proc that stop at their limit resume, so the sweep reaches every child", async () => {
		const { env, log, file, mark } = fixture("a25");
		const exited = file("exited");
		const run = runBounded(
			[script("leftovers.sh"), exited],
			options(env, { signalLog: log, hideChildren: true, maxScanEntries: 4, sweepPauseMs: 1 }),
		);
		await waitForFile(exited);
		const outcome = await settleWithin(run, 5_000);
		expect(outcome).toMatchObject({ status: "fulfilled", value: { exit: { code: 0 }, supervisor: "ok" } });
		expect(markedPids(mark)).toEqual([]);
		expectAudited(log);
	}, 30_000);

	// The hook steps the wall clock back one hour once the polite stop started.
	// Planted fault: the grace measured with Date.now, so the step back holds off the hard stop until the backstop.
	test("A26: a step back of the wall clock does not hold off the hard stop", async () => {
		const { env, file, mark } = fixture("a26");
		const run = runBounded(
			[script("ignores-term.sh"), file("ready")],
			options(env, { clockJumpBack: true }, { timeoutMs: 300, graceMs: 100 }),
		);
		const outcome = await settleWithin(run, 3_000);
		expect(outcome).toMatchObject({
			status: "fulfilled",
			value: { exit: { signal: "SIGKILL" }, stopped: "deadline", supervisor: "ok" },
		});
		expect(markedPids(mark)).toEqual([]);
	}, 30_000);
});

// The path of systems without a supervisor (Windows), run on Linux.
describe.skipIf(!linux)("A27: runs without a supervisor", () => {
	// Planted fault: the run waits for ptree's exit, which also waits for the end of stderr that the left sleep holds,
	// so the deadline stops a run whose command exited with code 2.
	test("the command's own exit ends the run, though a process it left holds stderr", async () => {
		const { env, mark } = fixture("a27");
		const outcome = await settleWithin(
			runWithoutSupervisor(["sh", "-c", "sleep 30 & sleep 0.08; exit 2"], options(env, {}, { timeoutMs: 1_000 })),
			5_000,
		);
		expect(outcome).toMatchObject({ status: "fulfilled", value: { exit: { code: 2 }, stopped: undefined } });
		// Control: the left sleep still runs, so it held stderr through the run.
		expect(markedPids(mark).length).toBe(1);
	}, 30_000);

	// The host is a separate Bun process, so its exit shows that nothing the run started still holds its event loop.
	// Planted fault: stderr read through ptree's tee, whose other branch reads on after the drain while the left sleep
	// holds the pipe, so the host runs on.
	test("the process that ran it can exit once it returns, though a process the command left holds stderr", async () => {
		const { env, file, mark } = fixture("a28");
		const host = file("host.ts");
		const runOptions = {
			cwd: dir,
			timeoutMs: 600_000,
			maxTreeRssBytes: 1024 * MiB,
			maxStdoutBytes: MiB,
			maxStderrBytes: MiB,
		};
		fs.writeFileSync(
			host,
			`import { runWithoutSupervisor } from ${JSON.stringify(SOURCE)};
const result = await runWithoutSupervisor(["sh", "-c", "sleep 30 & sleep 0.08; exit 2"], ${JSON.stringify(runOptions)});
process.stdout.write(JSON.stringify(result));
`,
		);
		const run = Bun.spawn([process.execPath, host], { env, stdout: "pipe", stderr: "pipe" });
		const output = new Response(run.stdout).text();
		const exited = await Promise.race([run.exited, Bun.sleep(3_000).then(() => "running" as const)]);
		// Control: the left sleep (marked, as the host's environment is) still runs when the host has exited.
		const left = markedPids(mark).filter(pid => pid !== run.pid);
		if (exited === "running") run.kill("SIGKILL");

		expect(exited, await new Response(run.stderr).text()).toBe(0);
		expect(JSON.parse(await output)).toMatchObject({ exit: { code: 2 } });
		expect(left.length).toBe(1);
	}, 30_000);

	// A29. Planted fault: the spawn error is thrown, so the run rejects as a supervisor that could not start would.
	test.each([
		["a path that does not exist", () => path.join(dir, "no-such-command")],
		["a name not on PATH", () => "no-such-command-on-path"],
	])("a command that cannot start (%s) is reported through spawnError", async (_name, command) => {
		const { env } = fixture("a29");
		const outcome = await settleWithin(runWithoutSupervisor([command()], options(env, {})), 5_000);

		expect(outcome).toEqual({
			status: "fulfilled",
			value: {
				stdout: "",
				stderr: "",
				stdoutTruncated: false,
				stderrTruncated: false,
				exit: null,
				spawnError: "ENOENT",
				supervisor: "ok",
			},
		});
	});

	// A30. The command exits with code 2; the process it left waits for that, then writes 4 KiB (the cap is 2 KiB), so
	// the output stop comes in the drain after the exit. The writer is one process from its start to the end (printf is
	// the shell's own), and its pid is in a file. The stand-in handle has the native handle's Windows behaviour.
	// Planted fault: the output stop calls terminate(), which returns at once for an exited root, so the writer stays.
	test("an output stop in the drain after the command exited ends what the command left", async () => {
		const { env, file, mark } = fixture("a30");
		const pidFile = file("pid");
		const calls: StandInCall[] = [];
		const outcome = await settleWithin(
			runWithoutSupervisor(
				[
					"sh",
					"-c",
					'root=$$; (while kill -0 "$root" 2>/dev/null; do sleep 0.01; done; printf "%4096s" ""; exec sleep 30) & printf "%s" "$!" > "$1"; exit 2',
					"a30",
					pidFile,
				],
				options(env, {}, { maxStdoutBytes: 2048 }),
				pid => windowsLikeHandle(pid, mark, calls),
			),
			5_000,
		);
		const writer = Number(fs.readFileSync(pidFile, "utf8"));

		expect(outcome).toMatchObject({
			status: "fulfilled",
			value: { exit: { code: 2 }, stopped: "output", stdoutTruncated: true },
		});
		expect(outcome.status === "fulfilled" ? outcome.value.stdout.length : -1).toBe(2048);
		expect(await survivorsAfter(mark, 2_000)).toEqual([]);
		// Control: the one walk came after the exit, and it ended the writer.
		expect(calls).toEqual([{ method: "killTree", rootExited: true, killed: expect.arrayContaining([writer]) }]);
	}, 30_000);

	// A31, A32. The command exits with code 2 and leaves a sleep that holds its pipes. The spy holds the run's sight of
	// the exit, so the stop comes after the exit and before the run saw it, when the native terminate() returns at
	// once: a cancel at the exit, or the deadline (1 s, a real timer: the command exits well before it), with the exit
	// held until the stop, for at most 5 s (a real timer).
	// Planted faults: a cancel (A31) or the deadline (A32) calls terminate(), so the sleep the command left stays.
	test.each([
		["a cancel at the command's exit", "cancel"],
		["the deadline after the command's exit", "deadline"],
	] as const)(
		"%s ends what the command left",
		async (_name, cause) => {
			const { env, file, mark } = fixture("a31");
			const pidFile = file("pid");
			const calls: StandInCall[] = [];
			const stopCame = Promise.withResolvers<void>();
			const aborter = new AbortController();
			const outcome = await withExitHeld(
				() => (cause === "cancel" ? aborter.abort() : Promise.race([stopCame.promise, Bun.sleep(5_000)])),
				() =>
					settleWithin(
						runWithoutSupervisor(
							["sh", "-c", 'sleep 30 & printf "%s" "$!" > "$1"; exit 2', "a31", pidFile],
							options(env, {}, { signal: aborter.signal, timeoutMs: cause === "deadline" ? 1_000 : 600_000 }),
							pid => windowsLikeHandle(pid, mark, calls, () => stopCame.resolve()),
						),
						10_000,
					),
			);
			const left = Number(fs.readFileSync(pidFile, "utf8"));

			expect(outcome).toMatchObject({ status: "fulfilled", value: { exit: { code: 2 }, stopped: cause } });
			expect(await survivorsAfter(mark, 2_000)).toEqual([]);
			// Control: the one walk came after the exit, and it ended the sleep.
			expect(calls).toEqual([{ method: "killTree", rootExited: true, killed: expect.arrayContaining([left]) }]);
		},
		30_000,
	);

	// A33. A cancel comes at the command's exit, as in A31, and its walk fails (the stand-in throws, as a native walk
	// can); the process the command left, which waits for that walk, then writes 4 KiB (the cap is 2 KiB). The spy
	// holds the run's sight of the exit until a second walk, for at most 5 s (a real timer).
	// Planted fault: a stop after the first returns at once, so the output stop does not walk and the writer stays.
	test("an output stop after an earlier stop walks the tree again", async () => {
		const { env, file, mark } = fixture("a33");
		const pidFile = file("pid");
		const walked = file("walked");
		const calls: StandInCall[] = [];
		const secondWalk = Promise.withResolvers<void>();
		const aborter = new AbortController();
		const outcome = await withExitHeld(
			() => {
				aborter.abort();
				return Promise.race([secondWalk.promise, Bun.sleep(5_000)]);
			},
			() =>
				settleWithin(
					runWithoutSupervisor(
						[
							"sh",
							"-c",
							'(while [ ! -e "$2" ]; do sleep 0.01; done; printf "%4096s" ""; exec sleep 30) & printf "%s" "$!" > "$1"; exit 2',
							"a33",
							pidFile,
							walked,
						],
						options(env, {}, { signal: aborter.signal, maxStdoutBytes: 2048 }),
						pid =>
							windowsLikeHandle(pid, mark, calls, () => {
								if (calls.length === 1) {
									fs.writeFileSync(walked, "");
									throw new Error("the walk failed");
								}
								secondWalk.resolve();
							}),
					),
					10_000,
				),
		);
		const writer = Number(fs.readFileSync(pidFile, "utf8"));

		expect(outcome).toMatchObject({
			status: "fulfilled",
			value: { exit: { code: 2 }, stopped: "cancel", stdoutTruncated: true },
		});
		expect(outcome.status === "fulfilled" ? outcome.value.stdout.length : -1).toBe(2048);
		expect(await survivorsAfter(mark, 2_000)).toEqual([]);
		// Control: the cancel's walk failed after the exit, and the output stop's walk ended the writer.
		expect(calls).toEqual([
			{ method: "killTree", rootExited: true, killed: [] },
			{ method: "killTree", rootExited: true, killed: expect.arrayContaining([writer]) },
		]);
	}, 30_000);
});

// A34. A caller bounds its own wait from a stop's start: the host hears of the stop as it begins, before the run ends.
describe.skipIf(!linux)("A34: the host hears of a stop as it begins", () => {
	/** An `onStop` that records each cause; `heard` settles at the first. */
	function heardStops() {
		const causes: BoundedRunStop[] = [];
		const heard = Promise.withResolvers<void>();
		const onStop = (cause: BoundedRunStop) => {
			causes.push(cause);
			heard.resolve();
		};
		return { causes, heard: heard.promise, onStop };
	}

	// The supervisor holds its report until the test makes a file, as one that is late to finish its stop would.
	// Planted fault: the supervisor's notice of its stop removed, so the host hears of the memory stop only from the
	// report.
	test("a memory stop is heard of while the supervisor's report is held", async () => {
		const { env, file, mark } = fixture("a34-memory");
		const gate = file("report");
		const stops = heardStops();
		const run = runBounded(
			[script("orphan-alloc.sh"), "512"],
			options(env, { holdReport: gate }, { maxTreeRssBytes: 128 * MiB, onStop: stops.onStop }),
		);
		try {
			expect((await settleWithin(stops.heard, 10_000)).status).toBe("fulfilled");
			expect(stops.causes).toEqual(["memory"]);
			expect((await settleWithin(run, 300)).status).toBe("pending");
		} finally {
			fs.writeFileSync(gate, "");
		}
		const outcome = await settleWithin(run, 3_000);
		expect(outcome).toMatchObject({ status: "fulfilled", value: { stopped: "memory", supervisor: "ok" } });
		expect(stops.causes).toEqual(["memory"]);
		expect(markedPids(mark)).toEqual([]);
	}, 30_000);

	// The supervisor ignores the host's stop requests, so it neither acts on nor answers the host's output stop; its
	// 3 s deadline ends the run.
	// Planted fault: the host does not report the output stop its own collector makes, so it hears of a stop only at
	// the deadline.
	test("an output stop is heard of from the host's own collector, before the supervisor acts on it", async () => {
		const { env, mark } = fixture("a34-output");
		const stops = heardStops();
		const run = runBounded(
			["sh", "-c", "exec cat /dev/zero"],
			options(env, { ignoreHostStop: true }, { timeoutMs: 3_000, graceMs: 100, onStop: stops.onStop }),
		);
		expect((await settleWithin(stops.heard, 2_000)).status).toBe("fulfilled");
		expect(stops.causes).toEqual(["output"]);
		const outcome = await settleWithin(run, 5_000);
		expect(outcome).toMatchObject({ status: "fulfilled", value: { stopped: "deadline", stdoutTruncated: true } });
		expect(stops.causes).toEqual(["output"]);
		expect(markedPids(mark)).toEqual([]);
	}, 30_000);

	// The command ignores SIGTERM, so the run lasts through the 5 s grace after its 500 ms deadline.
	// Planted fault: the supervisor sends its notice only for a hard stop, so the host hears of the deadline only when
	// the grace ends.
	test("a deadline stop is heard of as its grace begins", async () => {
		const { env, file, mark } = fixture("a34-deadline");
		const stops = heardStops();
		const run = runBounded(
			[script("ignores-term.sh"), file("ready")],
			options(env, {}, { timeoutMs: 500, graceMs: 5_000, onStop: stops.onStop }),
		);
		expect((await settleWithin(stops.heard, 3_000)).status).toBe("fulfilled");
		expect(stops.causes).toEqual(["deadline"]);
		expect((await settleWithin(run, 100)).status).toBe("pending");
		const outcome = await settleWithin(run, 8_000);
		expect(outcome).toMatchObject({ status: "fulfilled", value: { stopped: "deadline", supervisor: "ok" } });
		expect(stops.causes).toEqual(["deadline"]);
		expect(markedPids(mark)).toEqual([]);
	}, 30_000);

	// The path of systems without a supervisor (Windows), run on Linux: the host makes every stop itself.
	// Planted fault: its stop does not report the cause.
	test("a run without a supervisor reports its first stop once", async () => {
		const { env, mark } = fixture("a34-unsupervised");
		const stops = heardStops();
		const controller = new AbortController();
		const running = runWithoutSupervisor(
			["sh", "-c", "exec cat /dev/zero"],
			options(env, {}, { signal: controller.signal, onStop: stops.onStop }),
		);
		expect((await settleWithin(stops.heard, 2_000)).status).toBe("fulfilled");
		controller.abort(new Error("a later stop"));
		const outcome = await settleWithin(running, 5_000);
		expect(outcome).toMatchObject({ status: "fulfilled", value: { stopped: "output", stdoutTruncated: true } });
		expect(stops.causes).toEqual(["output"]);
		expect(await survivorsAfter(mark, 2_000)).toEqual([]);
	}, 30_000);
});

// A35. The test stops the supervisor with SIGSTOP once its command runs, so the host's backstop (the 1 s deadline, the
// 100 ms grace and 10 s) passes; the supervisor then runs again, or does not. Real timers: the backstop and the
// supervisor are on the OS clock.
describe.skipIf(!linux)("A35: a supervisor that the host stopped waiting for", () => {
	const runOptions = { timeoutMs: 1_000, graceMs: 100 } as const;

	/**
	 * Stop the supervisor whose pid holds-output.sh wrote to `pidFile`, a child of `parent`; `resume` continues it while
	 * the pid still names that process.
	 */
	async function stopSupervisor(pidFile: string, parent: number) {
		await waitForFile(pidFile);
		const deadline = Date.now() + 5_000;
		while (!readOrNull(pidFile)?.trim() && Date.now() < deadline) await Bun.sleep(5);
		const pid = Number(readOrNull(pidFile));
		const start = statFields(String(pid))?.[19];
		// Control: the pid names the supervisor that `parent` started.
		expect(statFields(String(pid))?.[1]).toBe(String(parent));
		process.kill(pid, "SIGSTOP");
		while (statFields(String(pid))?.[0] !== "T" && Date.now() < deadline) await Bun.sleep(5);
		expect(statFields(String(pid))?.[0]).toBe("T");
		return {
			pid,
			resume() {
				if (start !== undefined && statFields(String(pid))?.[19] === start) process.kill(pid, "SIGCONT");
			},
		};
	}

	// Planted fault: the host disconnects at its backstop, so the supervisor that runs again ends the run without
	// reporting it.
	test("confirms the run's end when it runs again after the backstop", async () => {
		const { env, file, mark } = fixture("a35-late");
		const pidFile = file("supervisor");
		const run = runBounded([script("holds-output.sh"), pidFile], options(env, {}, runOptions));
		const supervisor = await stopSupervisor(pidFile, process.pid);
		try {
			const outcome = await settleWithin(run, 13_000);
			expect(outcome).toMatchObject({
				status: "fulfilled",
				value: { supervisor: { failed: "the supervisor did not finish its stop" } },
			});
			const late = outcome.status === "fulfilled" ? outcome.value.lateSupervisor : undefined;
			expect(late).toBeInstanceOf(Promise);
			expect((await settleWithin(late!, 200)).status).toBe("pending");
			supervisor.resume();
			expect(await settleWithin(late!, 5_000)).toEqual({ status: "fulfilled", value: "ok" });
			expect(markedPids(mark)).toEqual([]);
		} finally {
			supervisor.resume();
		}
	}, 30_000);

	// No confirmation comes while the supervisor stays stopped: the host still returns at its backstop and then exits
	// on its own, though its channel to the supervisor stays open. Resumed after that, the supervisor finds its host
	// gone and ends the run.
	// Planted fault: the host keeps its handle on the supervisor referenced at the backstop, so it cannot exit.
	test("lets its host exit while it stays stopped, and ends the run once it runs again", async () => {
		const { env, file, mark } = fixture("a35-never");
		const pidFile = file("supervisor");
		const host = file("host.ts");
		const hostOptions = {
			...runOptions,
			cwd: dir,
			maxTreeRssBytes: 1024 * MiB,
			maxStdoutBytes: MiB,
			maxStderrBytes: MiB,
		};
		fs.writeFileSync(
			host,
			`import { runBounded } from ${JSON.stringify(SOURCE)};
const result = await runBounded(${JSON.stringify([script("holds-output.sh"), pidFile])}, ${JSON.stringify(hostOptions)});
process.stdout.write(JSON.stringify({ supervisor: result.supervisor, late: result.lateSupervisor instanceof Promise }));
`,
		);
		const proc = Bun.spawn([process.execPath, host], { env, stdout: "pipe", stderr: "pipe" });
		const output = new Response(proc.stdout).text();
		const stderr = new Response(proc.stderr).text();
		const supervisor = await stopSupervisor(pidFile, proc.pid);
		try {
			const exited = await settleWithin(proc.exited, 13_000);
			if (exited.status === "pending") proc.kill("SIGKILL");
			expect(exited, await stderr).toEqual({ status: "fulfilled", value: 0 });
			expect(JSON.parse(await output)).toEqual({
				supervisor: { failed: "the supervisor did not finish its stop" },
				late: true,
			});
			// Control: the supervisor is still there, stopped.
			expect(statFields(String(supervisor.pid))?.[0]).toBe("T");
		} finally {
			supervisor.resume();
		}
		expect(await survivorsAfter(mark, 3_000)).toEqual([]);
	}, 30_000);
});

/** One call of the stand-in handle: its method, whether the root had exited then, and the pids its walk killed. */
interface StandInCall {
	method: "terminate" | "killTree";
	rootExited: boolean;
	killed: number[];
}

/** The stand-in handle: `killTree()`, which the run uses, and `terminate()`, for planted faults that call it. */
type StandInHandle = TreeHandle & Pick<Process, "terminate">;

/** Whether process `pid` has exited: it is gone, or a zombie (which the native handle reads as exited). */
function hasExited(pid: number): boolean {
	const stat = readOrNull(`/proc/${pid}/stat`);
	return stat === null || /^[ZX]/.test(stat.slice(stat.lastIndexOf(")") + 2));
}

/**
 * A stand-in for the native handle of the command `rootPid` with the Windows behaviour of
 * `crates/shell/src/proctree.rs`: `terminate()` returns true at once once the root has exited, before it walks the
 * tree, while `killTree()` walks it also then, as Windows keeps each process's parent id after its parent exits. The
 * walk here is the mark scan. Each call is added to `calls`, and `beforeWalk` runs before its walk; a throw there is a
 * walk that fails.
 */
function windowsLikeHandle(
	rootPid: number,
	mark: string,
	calls: StandInCall[],
	beforeWalk?: (call: StandInCall) => void,
): StandInHandle {
	const walk = (method: StandInCall["method"]): StandInCall => {
		const call: StandInCall = { method, rootExited: hasExited(rootPid), killed: [] };
		calls.push(call);
		beforeWalk?.(call);
		if (method === "terminate" && call.rootExited) return call;
		for (const pid of markedPids(mark)) {
			process.kill(pid, "SIGKILL");
			call.killed.push(pid);
		}
		return call;
	};
	return {
		async terminate() {
			walk("terminate");
			return true;
		},
		killTree() {
			return walk("killTree").killed.length;
		},
	};
}

type BunSpawnOptions = Bun.SpawnOptions.SpawnOptions<
	Bun.SpawnOptions.Writable,
	Bun.SpawnOptions.Readable,
	Bun.SpawnOptions.Readable
>;

/**
 * `run`, with the exit of each command Bun.spawn starts seen by its caller only once `held` (which gets the exit code)
 * settles: the command has exited and Bun has reaped it, so a native handle reads it as exited, while the run that
 * awaits the exit has not seen it, and its deadline and cancel still stand.
 */
async function withExitHeld<T>(held: (code: number) => unknown, run: () => Promise<T>): Promise<T> {
	const realSpawn = Bun.spawn;
	const spawn = spyOn(Bun, "spawn").mockImplementation(((cmd: string[], spawnOptions?: BunSpawnOptions) => {
		const proc = realSpawn(cmd, spawnOptions);
		const exited = proc.exited.then(async code => {
			await held(code);
			return code;
		});
		// An own property in front of the prototype's getter.
		Object.defineProperty(proc, "exited", { value: exited });
		return proc;
	}) as typeof Bun.spawn);
	try {
		return await run();
	} finally {
		spawn.mockRestore();
	}
}

type ScriptFunction = (...args: unknown[]) => unknown;

/** The source of the function `name` of the supervisor script for `platform`. */
function scriptSource(platform: NodeJS.Platform, name: string): string {
	const match = new RegExp(`^function ${name}\\([^)]*\\) \\{[\\s\\S]*?^\\}`, "m").exec(
		createSupervisorScript({ platform }),
	);
	if (!match) throw new Error(`no function ${name} in the supervisor script`);
	return match[0];
}

/**
 * The function `name` of the supervisor script for `platform`, taking the script's names it reads as `params`, with
 * the script's functions `helpers` that it calls.
 */
function scriptFunction(
	platform: NodeJS.Platform,
	name: string,
	params: string[],
	helpers: string[] = [],
): ScriptFunction {
	const sources = [...helpers, name].map(fn => scriptSource(platform, fn)).join("\n");
	return new Function(...params, `${sources}\nreturn ${name}();`) as ScriptFunction;
}

describe("the supervisor's polite stop", () => {
	const command = 100;
	const member = 101;

	/**
	 * What one tick of the supervisor's polite stop does, before the grace ends (`now` 10 of 1000) unless `now` says
	 * otherwise, once the command has exited and is not reaped: "hard stop" or "wait". The command's group lists
	 * `listed`, whose task information reads for `readable` alone; a listing that fails returns 0, as Apple's libproc
	 * does on macOS 15 (it also sets errno, which the supervisor does not read).
	 */
	function politeTick({
		platform = "darwin",
		mode = "group",
		listed = [] as number[],
		readable = [] as number[],
		listingFails = false,
		now = 10,
	}: {
		platform?: NodeJS.Platform;
		mode?: "group" | "subreaper";
		listed?: number[];
		readable?: number[];
		listingFails?: boolean;
		now?: number;
	}): string {
		const tick = scriptFunction(
			platform,
			"tick",
			[
				"libc",
				"G",
				"mode",
				"darwin",
				"otherChildren",
				"performance",
				"startHard",
				"commandHasExited",
				"state",
				"ticks",
				"graceUntil",
				"hooks",
			],
			["darwinGroupMembers", "othersLeft"],
		);
		let action = "wait";
		tick(
			{
				proc_listpgrppids(group: number, buffer: Int32Array): number {
					if (group !== command || listingFails) return 0;
					buffer.set(listed);
					return listed.length;
				},
				proc_pidinfo(pid: number, _flavor: number, _arg: number, _info: BigUint64Array, size: number): number {
					return readable.includes(pid) ? size : 0;
				},
			},
			command,
			mode,
			platform === "darwin",
			() => listed.filter(pid => pid !== command),
			{ now: () => now },
			() => {
				action = "hard stop";
			},
			() => true,
			"polite",
			0,
			1000,
			{},
		);
		return action;
	}

	// In group mode on macOS the polite stop lists the command's group for what else still runs there, so a member
	// that ignores SIGTERM gets the grace after the command has exited. Membership decides, not whether a member's
	// task information reads: the kernel can refuse that by effective user id to a process that may still signal the
	// member. Planted faults: (a) the grace ends once the command exited, whatever else of its group runs; (b) a member
	// counts only where its task information reads; (c) a listing that returns 0 reads as an empty group; (d) the
	// command's own pid counts as another member.
	test("waits while the command's group has another member or cannot be listed, on macOS, and as before on Linux", () => {
		expect({
			readableMember: politeTick({ listed: [command, member], readable: [member] }),
			readableMemberAtGraceEnd: politeTick({ listed: [command, member], readable: [member], now: 1000 }),
			unreadableMember: politeTick({ listed: [command, member] }),
			commandOnly: politeTick({ listed: [command] }),
			commandOnlyReadable: politeTick({ listed: [command], readable: [command] }),
			listingFails: politeTick({ listingFails: true }),
			linuxGroup: politeTick({ platform: "linux", listed: [command, member], readable: [member] }),
			linuxSubreaper: politeTick({ platform: "linux", mode: "subreaper", listed: [command, member] }),
			linuxSubreaperAlone: politeTick({ platform: "linux", mode: "subreaper", listed: [command] }),
		}).toEqual({
			readableMember: "wait",
			readableMemberAtGraceEnd: "hard stop",
			unreadableMember: "wait",
			commandOnly: "hard stop",
			commandOnlyReadable: "hard stop",
			listingFails: "wait",
			linuxGroup: "hard stop",
			linuxSubreaper: "wait",
			linuxSubreaperAlone: "hard stop",
		});
	});
});

describe("the supervisor's memory samplers", () => {
	// Planted fault: proc_listpgrppids' result read as a byte count (count / 4), so 2 of 5 members are counted.
	test("macOS: every member of the group that proc_listpgrppids counts is sampled", () => {
		const darwinTreeRss = scriptFunction("darwin", "darwinTreeRss", ["libc", "G"], ["darwinGroupMembers"]);
		const members = [101, 102, 103, 104, 105];
		const libc = {
			// Apple's libproc: the number of pids written, at most what the buffer holds.
			proc_listpgrppids(group: number, buffer: Int32Array, bytes: number): number {
				if (group !== 100) return 0;
				const count = Math.min(members.length, Math.floor(bytes / 4));
				buffer.set(members.slice(0, count));
				return count;
			},
			proc_pidinfo(pid: number, _flavor: number, _arg: number, info: BigUint64Array, size: number): number {
				info[1] = BigInt(pid * MiB); // pti_resident_size
				return size;
			},
		};
		expect(darwinTreeRss(libc, 100)).toBe((101 + 102 + 103 + 104 + 105) * MiB);
	});

	// Planted fault: the limit checked only between parents, so all 5 children of one parent are sampled.
	test("Linux: the walk samples at most its limit of processes, also among one parent's children", () => {
		const linuxTreeRss = scriptFunction("linux", "linuxTreeRss", [
			"listedChildren",
			"statFields",
			"scanParents",
			"residentBytes",
			"MAX_SCAN_ENTRIES",
			"process",
		]);
		const sampled: number[] = [];
		const total = linuxTreeRss(
			(pid: number) => (pid === 1000 ? [1, 2, 3, 4, 5] : []),
			() => Array<string>(20).fill("0"),
			() => new Map(),
			(pid: number) => {
				sampled.push(pid);
				return MiB;
			},
			3,
			{ pid: 1000 },
		);
		expect(sampled).toEqual([1, 2, 3]);
		expect(total).toBe(3 * MiB);
	});

	// Planted fault: each pass opens a fresh listing, so it reads again the entries an earlier pass read.
	test("Linux: a sweep scan stopped at its limit reads on from the same listing, at most the limit per pass", () => {
		const names = ["self", ...Array.from({ length: 11 }, (_, i) => String(100 + i))];
		let opened = 0;
		let closed = 0;
		let read = 0;
		let failNextRead = false;
		const fakeFs = {
			opendirSync() {
				opened++;
				let index = 0;
				return {
					readSync() {
						read++;
						if (failNextRead) {
							failNextRead = false;
							throw Object.assign(new Error("EIO: i/o error, readdir"), { code: "EIO" });
						}
						return index < names.length ? { name: names[index++] } : null;
					},
					closeSync() {
						closed++;
					},
				};
			},
		};
		const body = ["openProc", "readProc", "closeScan", "scanForParent"].map(name => scriptSource("linux", name));
		const scan = new Function(
			"fs",
			"hooks",
			"state",
			"statFields",
			"MAX_SCAN_ENTRIES",
			`let scanDir;\nlet listingPartial = false;\n${body.join("\n")}\nreturn parent => [scanForParent(parent), listingPartial];`,
		)(fakeFs, {}, "hard", () => ["S", "7"], 3) as (parent: number) => [number[], boolean];
		const pass = () => {
			read = 0;
			const [found, partial] = scan(7);
			return { found, partial, read };
		};

		expect([pass(), pass(), pass(), pass(), pass()]).toEqual([
			{ found: [100, 101], partial: true, read: 3 },
			{ found: [102, 103, 104], partial: true, read: 3 },
			{ found: [105, 106, 107], partial: true, read: 3 },
			{ found: [108, 109, 110], partial: true, read: 3 },
			{ found: [], partial: false, read: 1 },
		]);
		expect({ opened, closed }).toEqual({ opened: 1, closed: 1 });
		// The next pass opens a fresh listing; a read that fails closes it, and the pass after that opens another.
		expect(pass()).toEqual({ found: [100, 101], partial: true, read: 3 });
		failNextRead = true;
		expect(() => scan(7)).toThrow("EIO");
		expect(pass()).toEqual({ found: [100, 101], partial: true, read: 3 });
		expect({ opened, closed }).toEqual({ opened: 3, closed: 2 });
	});

	// S4. Every end of the supervisor comes through report(), with or without the host's channel.
	// Planted fault: report() leaves the listing open, so a run that ends while a sweep's scan stopped at its limit
	// exits holding it.
	test.each([
		["no channel", false],
		["the channel", true],
	])("Linux: the report closes a listing of /proc a scan left open, before it exits (%s)", (_name, connected) => {
		let closed = 0;
		const sentWhenClosed: number[] = [];
		const exits: number[] = [];
		const fakeProcess = {
			send() {
				sentWhenClosed.push(closed);
			},
			exit(code: number) {
				exits.push(code);
			},
		};
		const listing = {
			closeSync() {
				closed++;
			},
		};
		const body = ["closeScan", "report", "finish"].map(name => scriptSource("linux", name));
		const left = new Function(
			"process",
			"setTimeout",
			"listing",
			"connected",
			`let scanDir = listing, state = "hard", finishing = false, scriptError, hooks = {};
let deadlineTimer, ticker, exitStatus = null, stopCause = "cancel", spawnError, peak = 0, memorySampled = true;
let mode = "subreaper", swept = 1;
${body.join("\n")}
report();
return scanDir;`,
		)(fakeProcess, (run: () => void) => run(), listing, connected);

		expect({ left, closed, exits }).toEqual({ left: undefined, closed: 1, exits: [0] });
		expect(sentWhenClosed).toEqual(connected ? [1] : []);
	});
});

const pidfdFilter = linux ? probePidfdFilter() : ({ ok: false, reason: "seccomp is Linux-only" } as const);

// What the bound guarantees where `pidfd_open` fails: the run's results, the end of its whole process tree and its
// memory cap. A run on Linux calls no native code. The native layer can still give a process handle under the filter
// (`Process.fromPid` pins a process by its start time where `pidfd_open` fails), so each host reads what it gave and
// reports it, and no assertion here depends on that answer.
describe.skipIf(!pidfdFilter.ok)(
	`A11: without pidfd${pidfdFilter.ok ? "" : ` (skipped: ${pidfdFilter.reason})`}`,
	() => {
		// Planted fault: the supervisor's signals made to need pidfd_open (each signal skipped when it fails).
		test("A1 under a seccomp filter that fails pidfd_open", async () => {
			const { mark, file } = fixture("a11-a1");
			const exited = file("exited");
			const host = await runHost({ mark, argv: [script("leftovers.sh"), exited], hooks: {} }, true);
			expect(host.exit, host.stderr).toEqual({ code: 0, signal: null });
			expect(typeof host.report?.hasNativeHandle).toBe("boolean");
			expect(host.report?.result).toMatchObject({ stdout: "out\n", exit: { code: 0 }, supervisor: "ok" });
			expect(markedPids(mark)).toEqual([]);
		}, 30_000);

		test("A2 under a seccomp filter that fails pidfd_open", async () => {
			const { mark, file } = fixture("a11-a2");
			const workerLog = file("worker");
			const ready = file("ready");
			const host = await runHost(
				{
					mark,
					argv: [script("waits-for-worker.sh"), workerLog, ready, "cleanup"],
					hooks: {},
					readyFile: ready,
					cancel: true,
				},
				true,
			);
			expect(host.exit, host.stderr).toEqual({ code: 0, signal: null });
			expect(typeof host.report?.hasNativeHandle).toBe("boolean");
			expect(host.report?.result).toMatchObject({ stopped: "cancel", supervisor: "ok" });
			expect(fs.readFileSync(workerLog, "utf8")).toBe("term\nfinished\n");
			expect(markedPids(mark)).toEqual([]);
		}, 30_000);

		test("A4 under a seccomp filter that fails pidfd_open", async () => {
			const { mark } = fixture("a11-a4");
			const host = await runHost(
				{ mark, argv: [script("orphan-alloc.sh"), "512"], hooks: {}, maxTreeRssBytes: 128 * MiB },
				true,
			);
			expect(host.exit, host.stderr).toEqual({ code: 0, signal: null });
			expect(typeof host.report?.hasNativeHandle).toBe("boolean");
			expect(host.report?.result).toMatchObject({ stopped: "memory", supervisor: "ok", memorySampled: true });
			expect(host.report?.result.peakTreeRssBytes ?? 0).toBeGreaterThan(128 * MiB);
			expect(markedPids(mark)).toEqual([]);
		}, 30_000);

		test("A6 s2 under a seccomp filter that fails pidfd_open", async () => {
			const { mark, file } = fixture("a11-a6");
			const ready = file("ready");
			const host = await runHost(
				{
					mark,
					argv: [script("setsid-worker.sh"), ready],
					hooks: {},
					readyFile: ready,
					die: { mode: "SIGKILL", at: "ready" },
				},
				true,
			);
			expect(host.exit, host.stderr).toEqual(EXPECTED_HOST_EXIT.SIGKILL);
			expect(await survivorsAfter(mark, 3_000)).toEqual([]);
		}, 30_000);
	},
);

// The sequence of systems without a child subreaper (macOS), run on Linux.
describe.skipIf(!linux)("A16: group mode", () => {
	const group: SupervisorTestHooks = { forceMode: "group" };

	// Planted fault (a): the group SIGKILL moved after the reap (expectAudited fails).
	test("completion kills the group's members at once; a process that left the group survives (L2)", async () => {
		const { env, log, file, mark } = fixture("a16-completion");
		marks.push(`${mark}-left`);
		const exited = file("exited");
		const run = runBounded([script("leftovers-group.sh"), exited], options(env, { ...group, signalLog: log }));
		await waitForFile(exited);
		const outcome = await settleWithin(run, 1_000);
		expect(outcome).toMatchObject({ status: "fulfilled", value: { exit: { code: 0 }, mode: "group" } });
		expect(await survivorsAfter(mark, 1_000)).toEqual([]);
		// L2: the process that left the group runs on; it is killed here.
		const left = markedPids(`${mark}-left`);
		expect(left.length).toBe(1);
		killMarked(`${mark}-left`);
		const entries = expectAudited(log);
		expect(entries.some(entry => "signal" in entry && entry.signal === "SIGTERM")).toBe(false);
	}, 30_000);

	test("a cancel sends SIGTERM to the group, waits the grace, then SIGKILLs it", async () => {
		const { env, log, file, mark } = fixture("a16-cancel");
		const workerLog = file("worker");
		const ready = file("ready");
		const controller = new AbortController();
		const run = runBounded(
			[script("ignores-term-with-worker.sh"), workerLog, ready, "stay"],
			options(env, { ...group, signalLog: log }, { signal: controller.signal, graceMs: 500 }),
		);
		await waitForFile(ready);
		const cancelled = Date.now();
		controller.abort(new Error("the caller ended"));
		const outcome = await settleWithin(run, 3_000);
		expect(outcome).toMatchObject({ status: "fulfilled", value: { stopped: "cancel", mode: "group" } });
		expect(Date.now() - cancelled).toBeGreaterThanOrEqual(500);
		expect(fs.readFileSync(workerLog, "utf8")).toBe("term\n");
		expect(markedPids(mark)).toEqual([]);
		const signals = expectAudited(log).flatMap(entry =>
			"signal" in entry ? [`${entry.target < 0 ? "group" : "pid"} ${entry.signal}`] : [],
		);
		expect(signals).toEqual(["group SIGTERM", "group SIGKILL", "pid SIGKILL"]);
	}, 30_000);

	// Planted fault (b): the IPC and getppid inputs removed.
	test.each(["ipc", "ppid"] as const)(
		"the host's death ends the group through the %s input alone",
		async input => {
			const { mark, file } = fixture(`a16-host-${input}`);
			const ready = file("ready");
			const host = await runHost({
				mark,
				argv: [script("group-worker.sh"), ready],
				hooks: { ...group, hostDeathInputs: [input] },
				readyFile: ready,
				die: { mode: "SIGKILL", at: "ready" },
			});
			expect(host.exit, host.stderr).toEqual(EXPECTED_HOST_EXIT.SIGKILL);
			expect(await survivorsAfter(mark, 3_000)).toEqual([]);
		},
		30_000,
	);
});

// The bytes a run gives its command on stdin (`stdin`).
describe.skipIf(!linux)("A30: a run's stdin bytes", () => {
	/** More than a pipe's buffer holds, with characters of every UTF-8 length. */
	const INPUT = "a ß € 😀\n".repeat(16 * 1024);
	/** Prints the link of its stdin and the mode of the file behind it to stderr, then copies stdin to stdout. */
	const COPY_STDIN = `readlink /proc/$$/fd/0 >&2; stat -L -c %a /proc/$$/fd/0 >&2; exec cat`;
	/** The path a `readlink` of a descriptor names, without the mark of an unlinked file. */
	const linkedPath = (link: string) => link.trim().replace(/ \(deleted\)$/, "");
	/** Small enough for a host's argv, which carries the host's whole config. */
	const HOST_INPUT = "a ß € 😀\n".repeat(1024);
	/** Remove the directory of a run's stdin file, which a planted fault leaves behind. */
	const removeStdinDir = (stdinFile: string) => {
		if (path.basename(path.dirname(stdinFile)).startsWith("omp-run-stdin-")) {
			fs.rmSync(path.dirname(stdinFile), { recursive: true, force: true });
		}
	};

	// Planted faults: (a) the supervisor opens /dev/null in place of the stdin file; (b) the supervisor does not unlink
	// the stdin file and its directory before it starts the command.
	test("reach the command whole through a file that is unlinked, with its directory, before the command starts", async () => {
		const { env } = fixture("a30");
		const outcome = await settleWithin(
			runBounded(["sh", "-c", COPY_STDIN], options(env, {}, { stdin: INPUT })),
			5_000,
		);
		expect(outcome.status).toBe("fulfilled");
		const result = outcome.status === "fulfilled" ? outcome.value : undefined;
		const [link = "", mode] = result?.stderr.trim().split("\n") ?? [];
		expect({
			exit: result?.exit,
			length: result?.stdout.length,
			same: result?.stdout === INPUT,
			unlinked: link.endsWith(" (deleted)"),
			mode,
		}).toEqual({ exit: { code: 0 }, length: INPUT.length, same: true, unlinked: true, mode: "600" });
		expect(path.basename(linkedPath(link))).toBe("stdin");
		expect(fs.existsSync(path.dirname(linkedPath(link)))).toBe(false);
	}, 30_000);

	// TMPDIR can be relative to the host's directory, while the supervisor starts in a directory of its own and the run
	// in another one. Planted fault: the stdin file's path is passed as the host names it, relative to its directory.
	test("reach the command whole from a relative TMPDIR, in a run directory that is not the host's", async () => {
		const { mark } = fixture("a30-relative-tmpdir");
		const relative = `a30-tmp-${mark}`;
		fs.mkdirSync(path.join(dir, relative));
		const project = path.join(dir, `a30-project-${mark}`);
		fs.mkdirSync(project);
		const host = await runHost({ mark, argv: ["cat"], hooks: {}, cwd: project, stdin: HOST_INPUT }, false, {
			wrap: ["env", `TMPDIR=${relative}`],
		});
		expect(host.exit, host.stderr).toEqual(EXPECTED_HOST_EXIT["process.exit"]);
		const result = host.report?.result;
		expect({
			spawnError: result?.spawnError,
			exit: result?.exit,
			same: result?.stdout === HOST_INPUT,
			left: fs.readdirSync(path.join(dir, relative)),
		}).toEqual({ spawnError: undefined, exit: { code: 0 }, same: true, left: [] });
	}, 30_000);

	// A host killed with SIGKILL runs none of its own cleanup. Planted fault: the supervisor does not unlink the stdin
	// file and its directory before it starts the command, so both stay once the host is gone.
	test("leave no file or directory behind when the host is killed while the command runs", async () => {
		const { mark, file } = fixture("a30-host-killed");
		const ready = file("ready");
		const host = await runHost({
			mark,
			argv: ["sh", "-c", `readlink /proc/$$/fd/0 > "$1.tmp" && mv "$1.tmp" "$1"; exec sleep 600`, "sh", ready],
			hooks: {},
			stdin: HOST_INPUT,
			readyFile: ready,
			die: { mode: "SIGKILL", at: "ready" },
		});
		const stdinFile = linkedPath(fs.readFileSync(ready, "utf8"));
		try {
			expect(host.exit, host.stderr).toEqual(EXPECTED_HOST_EXIT.SIGKILL);
			expect(await survivorsAfter(mark, 3_000)).toEqual([]);
			expect(path.basename(stdinFile)).toBe("stdin");
			expect({ file: fs.existsSync(stdinFile), directory: fs.existsSync(path.dirname(stdinFile)) }).toEqual({
				file: false,
				directory: false,
			});
		} finally {
			removeStdinDir(stdinFile);
		}
	}, 30_000);

	// Planted fault: the host does not remove the stdin file when the run settles, so a supervisor that exits before
	// it opens the file leaves it behind.
	test("are removed with their file when the supervisor exits before it opens them", async () => {
		const { env, file } = fixture("a30-supervisor-exits");
		const seen = file("seen");
		const supervisorScript = `import * as fs from "node:fs";
const { stdinPath } = JSON.parse(process.env.OMP_BOUNDED_RUN_SPEC);
fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ stdinPath, existed: fs.existsSync(stdinPath) }));
process.exit(3);
`;
		const outcome = await settleWithin(
			runBounded(["cat"], options(env, {}, { stdin: INPUT, testHooks: { supervisorScript } })),
			5_000,
		);
		expect(outcome).toMatchObject({
			status: "fulfilled",
			value: { exit: null, supervisor: { failed: expect.any(String) } },
		});
		const { stdinPath, existed } = JSON.parse(fs.readFileSync(seen, "utf8")) as {
			stdinPath: string;
			existed: boolean;
		};
		try {
			expect({ existed, left: fs.existsSync(path.dirname(stdinPath)) }).toEqual({ existed: true, left: false });
		} finally {
			removeStdinDir(stdinPath);
		}
	}, 30_000);

	// Control for the tests above: a run given no stdin bytes gives its command /dev/null.
	test("give way to /dev/null when the run is given none", async () => {
		const { env } = fixture("a30-none");
		const outcome = await settleWithin(runBounded(["sh", "-c", "readlink /proc/$$/fd/0"], options(env, {})), 5_000);
		expect(outcome).toMatchObject({ status: "fulfilled", value: { stdout: "/dev/null\n", exit: { code: 0 } } });
	}, 30_000);

	// Planted fault: a supervisor that cannot start leaves the stdin file behind.
	test("are removed with their file when the supervisor cannot start", () => {
		const { env } = fixture("a30-no-supervisor");
		let stdinFile = "";
		let modes: string[] = [];
		const spawn = spyOn(Bun, "spawn").mockImplementation(((_cmd: string[], spawnOptions?: BunSpawnOptions) => {
			stdinFile = JSON.parse(spawnOptions?.env?.OMP_BOUNDED_RUN_SPEC ?? "{}").stdinPath ?? "";
			modes = [path.dirname(stdinFile), stdinFile].map(name => (fs.statSync(name).mode & 0o777).toString(8));
			throw new Error("the supervisor's exec failed");
		}) as unknown as typeof Bun.spawn);
		try {
			expect(() => runBounded(["cat"], options(env, {}, { stdin: INPUT }))).toThrow("the supervisor's exec failed");
		} finally {
			spawn.mockRestore();
		}
		try {
			// Only this user can enter the directory and read the file, both named by an absolute path.
			expect({ absolute: path.isAbsolute(stdinFile), modes, left: fs.existsSync(path.dirname(stdinFile)) }).toEqual({
				absolute: true,
				modes: ["700", "600"],
				left: false,
			});
		} finally {
			removeStdinDir(stdinFile);
		}
	});

	// Planted fault: the run without a supervisor (Windows) gives its command no stdin.
	test("reach the command whole on the path without a supervisor", async () => {
		const { env } = fixture("a30-without-supervisor");
		const outcome = await settleWithin(runWithoutSupervisor(["cat"], options(env, {}, { stdin: INPUT })), 5_000);
		expect(outcome.status).toBe("fulfilled");
		const result = outcome.status === "fulfilled" ? outcome.value : undefined;
		expect({ exit: result?.exit, length: result?.stdout.length, same: result?.stdout === INPUT }).toEqual({
			exit: { code: 0 },
			length: INPUT.length,
			same: true,
		});
	}, 30_000);
});

describe("runBounded before it starts", () => {
	test("a signal already aborted starts nothing", async () => {
		const { env, file } = fixture("pre-aborted");
		const started = file("started");
		const result = await runBounded([script("marks-start.sh"), started], {
			...options(env, {}),
			signal: AbortSignal.abort(),
		});
		expect(result).toMatchObject({ exit: null, stopped: "cancel" });
		await Bun.sleep(300);
		expect(fs.existsSync(started)).toBe(false);
	});
});
