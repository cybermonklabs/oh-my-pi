/**
 * A name-agnostic liveness scan for the processes of a bounded run (`runBounded`, `@oh-my-pi/pi-utils`): a test puts
 * `OMP_RUN_TEST_MARK=<uuid>` in the environment its runs inherit, and the scan reads `/proc/<pid>/environ` (and a
 * thread's, where the main thread exited) of every process for it, whatever its name, parent, group or session.
 *
 * The fixtures are real processes on the OS clock, so fake timers cannot drive them: each wait polls for its
 * condition and only bounds how long it waits.
 */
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
 * bounded run started with it (Linux: it reads `/proc`).
 */
export function markedPids(mark: string): number[] {
	return fs
		.readdirSync("/proc")
		.filter(name => /^[0-9]+$/.test(name) && Number(name) !== process.pid && holdsMark(environOf(name), mark))
		.map(Number);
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
	/** Remove the mark from `Bun.env` and (Linux) SIGKILL every process that still carries it. */
	release(): void;
}

/**
 * Put a fresh mark in this process's `Bun.env`, which bounded runs inherit by default (the scan does not see this
 * process: `/proc/<pid>/environ` holds the environment it started with).
 */
export function markRuns(): RunMarks {
	const mark = crypto.randomUUID();
	Bun.env[MARK_ENV] = mark;
	return {
		mark,
		release() {
			delete Bun.env[MARK_ENV];
			if (process.platform !== "linux") return;
			for (const pid of markedPids(mark)) {
				try {
					process.kill(pid, "SIGKILL");
				} catch {}
			}
		},
	};
}
