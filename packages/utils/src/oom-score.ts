/**
 * The OOM adjustment and the nice value of tool processes on Linux.
 *
 * A tool process (a shell process, a kernel, a probe, a shell that reads
 * the user's rc files) runs with `oom_score_adj` 1000, the kernel's
 * maximum, and what it starts inherits the value: when the kernel picks one
 * process to kill for lack of memory, it kills a tool process before Oh My
 * Pi. A cgroup killed as a whole (`memory.oom.group=1`) takes Oh My Pi too.
 * It runs at nice {@link TOOL_NICE}, which what it starts inherits too: where
 * a tool's threads and Oh My Pi's want the same CPU, Oh My Pi's get about nine
 * times as much of it; the tool still gets every CPU Oh My Pi leaves. A process
 * that has a higher value keeps it. Oh My Pi's own threads keep their value, and
 * so does the shell that reads the user's rc files for a snapshot: Oh My Pi
 * waits for that one under a deadline.
 *
 * The tool process sets its own values in the first code it runs, which Oh
 * My Pi supplies (an entry of this build, a shell's `-c` string), so Oh My
 * Pi spawns the program itself: the spawn reports the program's own exec
 * error, and Oh My Pi's values do not change. A program whose first code
 * is not Oh My Pi's, or that runs code of its own before it (Python's
 * `sitecustomize`), starts through the launcher of `ptree.ts`
 * (`spawnToolProcess`, `exec`'s `toolOomScore`), which sets the values
 * before the program's exec. A shell's `-c` string sets the OOM adjustment
 * alone ({@link toolShellScript}); the shell of a PTY gets its nice value
 * from its spawn (`PtySession.startArgv`'s `toolNice`).
 */
import * as fs from "node:fs";
import * as os from "node:os";

/**
 * The nice value of tool processes on Linux. Like the OOM adjustment, a
 * constant. Two others have the same value, as neither can read this one:
 * `TOOL_NICE` of `crates/builtins/src/host.rs`, for what the native library
 * starts, and `_TOOL_NICE` of `runner.py`. The tests of what they start compare
 * it with this one.
 */
export const TOOL_NICE = 10;

/** The most threads of one process that {@link setToolNice} sets. */
const THREADS_MAX = 500;

/**
 * Give this process the OOM adjustment of tool processes (Linux), best
 * effort: where the write is refused, the value stays. Only for the first
 * code of a tool process: Oh My Pi itself keeps its value. `score` is the
 * file to write, the process's own adjustment.
 */
export function setToolOomScore(score = "/proc/self/oom_score_adj"): void {
	if (process.platform !== "linux") return;
	try {
		fs.writeFileSync(score, "1000");
	} catch {
		// No writable /proc, or a refused value: the process keeps its own.
	}
}

/**
 * Give every thread of process `pid`, this one by default, the nice value of
 * tool processes, {@link TOOL_NICE} (Linux), best effort: where a call is
 * refused, that thread keeps its value. Linux sets a nice value per thread,
 * and a thread starts with its creator's, so each thread listed in
 * `/proc/<pid>/task` is set, and the list is read a second time, for a
 * thread that one not yet set started meanwhile. No further, and at most
 * {@link THREADS_MAX}: the caller waits, and a program may start threads all
 * the time. For this process, only in the first code of a tool process: Oh
 * My Pi itself keeps its value. For a tool process spawned without a way to
 * set the value before its exec, right after the spawn: what it starts
 * before the call keeps Oh My Pi's value. Never throws.
 */
export function setToolNice(pid: number | "self" = "self"): void {
	if (process.platform !== "linux") return;
	const set = new Set<string>();
	for (let pass = 0; pass < 2; pass++) {
		let tasks: string[];
		try {
			tasks = fs.readdirSync(`/proc/${pid}/task`);
		} catch {
			// No /proc, or the process ended: the threads keep their values.
			return;
		}
		for (const task of tasks) {
			if (set.size === THREADS_MAX) return;
			if (set.has(task)) continue;
			set.add(task);
			try {
				if (os.getPriority(Number(task)) < TOOL_NICE) os.setPriority(Number(task), TOOL_NICE);
			} catch {
				// The thread ended, or the call was refused: it keeps its value.
			}
		}
	}
}

/**
 * `script`, a shell's `-c` string, run as a tool process: on Linux it first
 * sets the shell's own OOM adjustment, which what the script starts
 * inherits. `posix` is sh, bash and zsh syntax: `>|` writes past
 * `noclobber`, and a refused write says nothing. Off Linux `script` is
 * returned as it is.
 *
 * Not the shell's nice value: a shell has no builtin that sets it, a
 * `renice` command is not on every machine, and an interactive shell runs
 * the user's rc files before its `-c` string, so what they start would keep
 * Oh My Pi's value. The PTY spawn sets it right after the shell's exec
 * (`PtySession.startArgv`'s `toolNice`).
 */
export function toolShellScript(script: string, syntax: "posix" | "fish" = "posix"): string {
	if (process.platform !== "linux") return script;
	const score =
		syntax === "fish"
			? "test -w /proc/self/oom_score_adj; and printf 1000 > /proc/self/oom_score_adj"
			: "{ printf 1000 >| /proc/self/oom_score_adj; } 2>/dev/null || :";
	// One line: the script's own line numbers stay the ones its errors name.
	return `${score}; ${script}`;
}
