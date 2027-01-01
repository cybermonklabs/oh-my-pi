/**
 * A name-agnostic liveness scan for the processes of a bounded run (`runBounded`, `@oh-my-pi/pi-utils`): a test puts
 * `OMP_RUN_TEST_MARK=<uuid>` in the environment its runs inherit, and the scan reads the environment of every process
 * for it, whatever its name, parent, group or session: on Linux `/proc/<pid>/environ` (and a thread's, where the main
 * thread exited), on macOS the kernel's copy of the process's arguments and environment (sysctl `KERN_PROCARGS2`).
 *
 * The fixtures are real processes on the OS clock, so fake timers cannot drive them: each wait polls for its
 * condition and only bounds how long it waits.
 */
import { dlopen, FFIType, ptr, read as readPointer } from "bun:ffi";
import * as fs from "node:fs";

export const MARK_ENV = "OMP_RUN_TEST_MARK";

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
export interface EnvironFs {
	openSync(file: string, flags: "r"): number;
	readSync(fd: number, buffer: Buffer, offset: number, length: number, position: number): number;
	closeSync(fd: number): void;
}

/**
 * Environment file `file` in a single read, `""` for an empty one, or null where it cannot be read. The kernel serves
 * one read from the memory the file was opened on, and a process that runs exec between two reads drops that memory,
 * so the later read ends the file early: an environment read in parts can lack its later entries.
 */
export function readEnvironFile(file: string, io: EnvironFs = fs): string | null {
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
export function environOf(pid: string): string {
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

/** Whether an environment holds `OMP_RUN_TEST_MARK=<mark>`, or carries it for a bounded run's command (its supervisor). */
export function holdsMark(environ: string, mark: string): boolean {
	const own = `${MARK_ENV}=${mark}`;
	return environ
		.split("\0")
		.some(entry => entry === own || (entry.startsWith("OMP_BOUNDED_RUN_ENV_") && entry.endsWith(`=${own}`)));
}

/**
 * Every process other than this one whose environment holds `OMP_RUN_TEST_MARK=<mark>`, and the supervisor of every
 * bounded run started with it (Linux: it reads `/proc`; macOS: it reads the kernel's process table).
 */
export function markedPids(mark: string): number[] {
	if (process.platform === "darwin") {
		return darwinProcesses()
			.filter(
				({ pid, zombie }) => pid > 0 && pid !== process.pid && !zombie && holdsMark(darwinEnvironOf(pid), mark),
			)
			.map(({ pid }) => pid);
	}
	return fs
		.readdirSync("/proc")
		.filter(name => /^[0-9]+$/.test(name) && Number(name) !== process.pid && holdsMark(environOf(name), mark))
		.map(Number);
}

const CTL_KERN = 1;
const KERN_ARGMAX = 8;
const KERN_PROC = 14;
const KERN_PROC_ALL = 0;
const KERN_PROC_PID = 1;
const KERN_PROCARGS2 = 49;
/**
 * `struct kinfo_proc` (arm64 and x86_64): its size, and where it keeps `p_starttime`, `p_flag`, `p_stat`, `p_pid` and
 * `p_comm` (in `kp_proc`), and the real, saved and effective user ids (in `kp_eproc`).
 */
const KINFO_PROC_SIZE = 648;
const P_STARTTIME_OFFSET = 0;
const P_FLAG_OFFSET = 32;
const P_STAT_OFFSET = 36;
const P_PID_OFFSET = 40;
const P_COMM_OFFSET = 243;
const P_COMM_SIZE = 17;
const E_RUID_OFFSET = 392;
const E_SVUID_OFFSET = 396;
const E_EUID_OFFSET = 420;
/** `p_stat` of a process that exited and waits for its parent to reap it. */
const SZOMB = 5;

/** libSystem's `sysctl` and `__error`, opened at the first macOS scan. */
function openLibSystem() {
	return dlopen("/usr/lib/libSystem.B.dylib", {
		sysctl: {
			args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64],
			returns: FFIType.i32,
		},
		__error: { args: [], returns: FFIType.ptr },
	}).symbols;
}

let libSystem: ReturnType<typeof openLibSystem> | undefined;
/** The `errno` read after the last `sysctl` that failed. */
let sysctlErrno = 0;

/** `sysctl(name)` into `out`: the bytes it wrote, or null where it failed. */
function sysctlInto(name: Int32Array, out: Uint8Array): number | null {
	const lib = (libSystem ??= openLibSystem());
	const size = new BigUint64Array([BigInt(out.byteLength)]);
	if (lib.sysctl(ptr(name), name.length, ptr(out), ptr(size), null, 0) === 0) return Number(size[0]);
	const errnoAt = lib.__error();
	sysctlErrno = errnoAt === null ? -1 : readPointer.i32(errnoAt, 0);
	return null;
}

interface DarwinProcess {
	pid: number;
	zombie: boolean;
	/** The start time, in microseconds. */
	started: bigint;
	/** The effective user id, whose processes alone the kernel gives the arguments of to a process that is not root's. */
	euid: number;
	/** The command's name, the real and saved user ids and `p_flag`, for the error of a read that failed. */
	detail: string;
}

/** One `kinfo_proc` of `table` at byte `at`. */
function kinfoAt(table: Uint8Array, at: number): DarwinProcess {
	const view = new DataView(table.buffer, table.byteOffset + at, KINFO_PROC_SIZE);
	const comm = Buffer.from(table.buffer, table.byteOffset + at + P_COMM_OFFSET, P_COMM_SIZE);
	const name = comm.toString("latin1", 0, comm.indexOf(0) < 0 ? P_COMM_SIZE : comm.indexOf(0));
	const euid = view.getUint32(E_EUID_OFFSET, true);
	return {
		pid: view.getInt32(P_PID_OFFSET, true),
		zombie: view.getInt8(P_STAT_OFFSET) === SZOMB,
		started:
			view.getBigInt64(P_STARTTIME_OFFSET, true) * 1_000_000n + BigInt(view.getInt32(P_STARTTIME_OFFSET + 8, true)),
		euid,
		detail: `${name}: ruid ${view.getUint32(E_RUID_OFFSET, true)}, euid ${euid}, svuid ${view.getUint32(E_SVUID_OFFSET, true)}, p_flag 0x${view.getInt32(P_FLAG_OFFSET, true).toString(16)}`,
	};
}

/** Every process of the host (macOS: `kern.proc.all`). Throws where the table cannot be read: that is no listing. */
function darwinProcesses(): DarwinProcess[] {
	for (let capacity = 2048; capacity <= 65_536; capacity *= 2) {
		const table = new Uint8Array(KINFO_PROC_SIZE * capacity);
		const length = sysctlInto(new Int32Array([CTL_KERN, KERN_PROC, KERN_PROC_ALL]), table);
		if (length === null) continue;
		const found: DarwinProcess[] = [];
		for (let at = 0; at + KINFO_PROC_SIZE <= length; at += KINFO_PROC_SIZE) found.push(kinfoAt(table, at));
		if (found.length === 0) break;
		return found;
	}
	throw new Error("the marker scan cannot read the host's process table");
}

/** Process `pid` as the kernel's table holds it now, or null where no such process runs. */
function darwinProcess(pid: number): DarwinProcess | null {
	const out = new Uint8Array(KINFO_PROC_SIZE);
	const length = sysctlInto(new Int32Array([CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]), out);
	return length === KINFO_PROC_SIZE ? kinfoAt(out, 0) : null;
}

/** Holds one `KERN_PROCARGS2` answer: `KERN_ARGMAX` bytes, read at the first scan. */
let procArgsBuffer: Uint8Array | undefined;

/**
 * The environment of process `pid` from one `KERN_PROCARGS2` answer, NUL-joined as `/proc/<pid>/environ` is, `""` for
 * none, or null where it cannot be read. The answer holds an int argc, the executable's path and its NUL padding, argc
 * NUL-terminated arguments, then the environment's entries up to an empty one or the end.
 */
function darwinProcArgsEnviron(pid: number): string | null {
	if (procArgsBuffer === undefined) {
		const argmax = new Uint8Array(4);
		if (sysctlInto(new Int32Array([CTL_KERN, KERN_ARGMAX]), argmax) === null) return null;
		procArgsBuffer = new Uint8Array(new DataView(argmax.buffer).getInt32(0, true));
	}
	const length = sysctlInto(new Int32Array([CTL_KERN, KERN_PROCARGS2, pid]), procArgsBuffer);
	if (length === null || length < 4) return null;
	const bytes = Buffer.from(procArgsBuffer.buffer, procArgsBuffer.byteOffset, length);
	const argc = bytes.readInt32LE(0);
	let at = bytes.indexOf(0, 4);
	if (argc < 0 || at < 0) return null;
	while (at < bytes.length && bytes[at] === 0) at++;
	const entries: string[] = [];
	for (let word = 0; at < bytes.length; word++) {
		const end = bytes.indexOf(0, at);
		if (end < 0) return null;
		const text = bytes.toString("latin1", at, end);
		at = end + 1;
		if (word < argc) continue;
		if (text === "") break;
		entries.push(text);
	}
	return entries.join("\0");
}

/**
 * The environment of process `pid` on macOS, as {@link environOf} reads it on Linux. `""` for a process that is gone,
 * a zombie, or runs with another effective user id than this process's (the kernel gives its arguments to root
 * alone, as Linux gives another user's `/proc/<pid>/environ`). A read that fails for another live process is made
 * again, while the pid names the same process (its start time) and for at most 1 s by the wall clock, and still failing
 * it throws, as a blind spot of the scan.
 */
function darwinEnvironOf(pid: number): string {
	const first = darwinProcess(pid);
	if (first === null) return "";
	const euid = process.geteuid?.();
	if (euid !== 0 && first.euid !== euid) return "";
	const deadline = performance.now() + 1_000;
	for (;;) {
		const environ = darwinProcArgsEnviron(pid);
		if (environ !== null) return environ;
		const now = darwinProcess(pid);
		if (now === null || now.zombie || now.started !== first.started) return "";
		if (performance.now() >= deadline) {
			throw new Error(
				`the marker scan cannot read the environment of live process ${pid} (${now.detail}; errno ${sysctlErrno})`,
			);
		}
		Bun.sleepSync(5);
	}
}

/**
 * The marked processes still running `ms` after this call, or none once three scans in a row, 50 ms apart, found none
 * (a process that forks and exits can fall between one scan's directory read and its environment reads).
 */
export async function survivorsAfter(mark: string, ms: number): Promise<number[]> {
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

/** A mark that this process's bounded runs inherit, from {@link markRuns}. */
export interface RunMarks {
	mark: string;
	/** Remove the mark from `Bun.env` and (Linux, macOS) SIGKILL every process that still carries it. */
	release(): void;
}

/**
 * Put a fresh mark in this process's `Bun.env`, which bounded runs inherit by default (the scan does not see this
 * process: the kernel holds the environment it started with).
 */
export function markRuns(): RunMarks {
	const mark = crypto.randomUUID();
	Bun.env[MARK_ENV] = mark;
	return {
		mark,
		release() {
			delete Bun.env[MARK_ENV];
			if (process.platform !== "linux" && process.platform !== "darwin") return;
			for (const pid of markedPids(mark)) {
				try {
					process.kill(pid, "SIGKILL");
				} catch {}
			}
		},
	};
}
