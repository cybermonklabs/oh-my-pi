/**
 * Run by test-preload.test.ts on Linux, around each case's run of its fixture:
 * `bun --no-env-file test-preload.reaper.ts REPORT -- COMMAND...`.
 *
 * It becomes a child subreaper and runs COMMAND, so every process the run starts stays below it until it
 * ends: one that starts a session of its own (the native shell's and terminal's children do), one whose
 * parent exited, one that replaced its environment or cannot be read. When COMMAND ends, or this process
 * gets SIGTERM or SIGINT, it ends every process below it, children first, through
 * `@oh-my-pi/pi-natives`' `Process`, which on Linux signals through a pidfd where it holds one (a reused pid
 * is then never reached; without one it checks the process's start first, and a process group it signals
 * by number), SIGKILL 2 s after SIGTERM. Its looks at its children only find whom to signal: they can miss
 * a child while others exit. Once COMMAND has exited, it reaps each child that ends and reports the run's
 * processes gone only when the kernel says it has no child left (`waitpid` fails: ECHILD). It then writes
 * REPORT, `{ "ended": [...], "complete": true }` with each process it had to end, and exits as COMMAND did.
 * `complete: false` names the processes still left after its last kill. A reaper killed before it writes
 * REPORT leaves the processes below it to its own parent's subreaper (ts.sh's `sc.py reap` in CI) or to
 * init (a local run), which do not end them at once.
 *
 * TEST_PRELOAD_REAPER_BLIND_LOOKS (a number, or `all`): that many of its looks see no child, for
 * test-preload.test.ts's test that a look's miss never makes the report complete.
 */
import { dlopen, FFIType } from "bun:ffi";
import * as fs from "node:fs";
import * as os from "node:os";
import { Process, ProcessStatus } from "@oh-my-pi/pi-natives";

/** How long the processes below this one have after SIGTERM before SIGKILL. */
const GRACE_MS = 2_000;
const PR_SET_CHILD_SUBREAPER = 36;
const WNOHANG = 1;

const [report, separator, ...command] = process.argv.slice(2);
if (!report || separator !== "--" || command.length === 0) {
	throw new Error("usage: test-preload.reaper.ts REPORT -- COMMAND...");
}
const libc = dlopen("libc.so.6", {
	prctl: { args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64], returns: FFIType.i32 },
	waitpid: { args: [FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
});
if (libc.symbols.prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) !== 0) {
	throw new Error("test-preload reaper: prctl(PR_SET_CHILD_SUBREAPER) failed");
}
const self = Process.fromPid(process.pid);
if (!self) throw new Error("test-preload reaper: no process reference of its own");
const blindLooks =
	process.env.TEST_PRELOAD_REAPER_BLIND_LOOKS === "all"
		? Infinity
		: Number(process.env.TEST_PRELOAD_REAPER_BLIND_LOOKS ?? 0);
let looks = 0;
/** The children of this process that still run, as one look sees them. */
const liveChildren = () =>
	++looks <= blindLooks ? [] : self!.children().filter(p => p.status() === ProcessStatus.Running);

let exited = false;
let stopping: Promise<{ ended: string[]; complete: boolean }> | undefined;
// Installed before COMMAND starts: a signal that arrives once it runs is handled, never the default exit.
for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => (stopping ??= endBelow()));
const child = Bun.spawn(command, { stdin: "ignore", stdout: "inherit", stderr: "inherit", env: process.env });

/**
 * Ends every process below this one, children first: SIGTERM, then SIGKILL after {@link GRACE_MS}. After
 * COMMAND's exit it reaps each child that ends, as init would, and is done when the kernel says no child is
 * left; before it (a signal while COMMAND runs), Bun must reap COMMAND, so it waits for nothing and is done
 * when two looks in a row, 100 ms apart, find none, and the run's end decides (the call after COMMAND's
 * exit). Each process it found, as `<pid> <program>`; whether the kernel said none is left; and, when the
 * kernel still names a child that no look found, a note that says so (`unseen`), which names no process.
 */
async function endBelow(): Promise<{ ended: string[]; complete: boolean; unseen?: string }> {
	const ended = new Map<string, string>();
	/** Reaps each child that ended; whether the kernel says none is left (-1: ECHILD, the only error possible
	 * with WNOHANG and a null status). Only after COMMAND's exit, when Bun waits for no child of its own. */
	const noneLeft = () => {
		let reaped: number;
		do reaped = libc.symbols.waitpid(-1, null, WNOHANG);
		while (reaped > 0);
		return reaped === -1;
	};
	let graceful = true;
	let empty = 0;
	for (let round = 0; round < 60; round++) {
		if (exited && noneLeft()) return { ended: [...ended.values()], complete: true };
		const live = liveChildren();
		if (live.length === 0) {
			if (!exited && ++empty === 2) return { ended: [...ended.values()], complete: false };
			await Bun.sleep(100);
			continue;
		}
		empty = 0;
		for (const p of live) ended.set(`${p.pid} ${p.startMark}`, `${p.pid} ${p.args()[0] ?? "?"}`);
		await Promise.all(live.map(p => p.terminate({ gracefulMs: graceful ? GRACE_MS : -1 })));
		graceful = false;
	}
	// The last kill may have ended the last child after the last round's wait.
	if (exited && noneLeft()) return { ended: [...ended.values()], complete: true };
	const left = liveChildren();
	return {
		ended: [...ended.values(), ...left.map(p => `${p.pid} ${p.args()[0] ?? "?"} (still running)`)],
		complete: false,
		...(exited && left.length === 0 ? { unseen: "a child the kernel still names, which no look found" } : {}),
	};
}

await child.exited;
exited = true;
const stopped = await stopping;
// The call after COMMAND's exit decides: only it has the kernel's word that no child is left.
const after = await endBelow();
fs.writeFileSync(
	report,
	JSON.stringify({
		ended: [...(stopped?.ended ?? []), ...after.ended],
		complete: after.complete,
		...(after.unseen ? { unseen: after.unseen } : {}),
	}),
);
const signalCode = child.signalCode ? os.constants.signals[child.signalCode] : undefined;
process.exit(child.exitCode ?? (signalCode === undefined ? 1 : 128 + signalCode));
