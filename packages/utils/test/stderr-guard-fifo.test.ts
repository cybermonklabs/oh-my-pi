/**
 * The stderr guard's two opens of the log pathname, where that pathname holds a FIFO.
 *
 * Both open the log BY NAME, and any local process with write or search permission on the log
 * directory can put a FIFO under that name. With nothing reading it the blocking open never
 * returns; with something reading it the open succeeds and `dup2` points fd 2 — this process's
 * raw diagnostics and those of every child that inherits it — into a sibling's pipe. So the
 * nonblocking flag is not the guard: the guard is `fstat().isFile()` on the descriptor opened.
 *
 * WHY THIS FILE EXISTS BESIDE THE SINK'S. `RotatingFileSink.#openFd` validates the descriptor IT
 * opened and then hands the PATHNAME to `onRotate`, which `logger.ts` wires to
 * {@link setStderrRedirectTarget}. That callback opens the name a SECOND time, so the sink's
 * check cannot cover it by construction. The other entry point,
 * {@link suppressTerminalStderr}, is reached from TUI start with no sink involved at all.
 *
 * EVERY ROW RUNS IN A CHILD PROCESS: the opens are synchronous, and the guard moves fd 2, which
 * in this process would be the test runner's own stderr.
 */
import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runNested } from "./helpers/fifo-nested";

const PROBE = path.join(import.meta.dir, "fixtures", "stderr-guard-fifo-probe.ts");
/** Each scenario is a handful of syscalls; this bound separates a block from a slow machine. */
const PROBE_TIMEOUT_MS = 20_000;
/** A FIFO needs `mkfifo` and POSIX open semantics; the guard needs libc `dup2`. */
const POSIX = process.platform !== "win32";

interface ProbeRun {
	/** The child was killed at {@link PROBE_TIMEOUT_MS}: a scenario that blocked. */
	readonly blocked: boolean;
	readonly result: Record<string, unknown>;
}

function runProbe(scenario: string): ProbeRun {
	const work = fs.mkdtempSync(path.join(os.tmpdir(), `probe-guard-fifo-${scenario}-`));
	// FD 2 MUST BE A FILE THE GUARD CAN REOPEN. `suppressTerminalStderr` saves the current fd 2
	// by opening `/dev/fd/2`, which Linux refuses for a socket — and a piped child stderr is one
	// here, so a piped probe would report the guard inert for a reason that has nothing to do
	// with what is under the log name. The CONTROL row is what catches that: it reads
	// `suppressed: false` when this is wrong.
	const errPath = path.join(work, "stderr.log");
	const errFd = fs.openSync(errPath, "a");
	try {
		const proc = Bun.spawnSync([process.execPath, PROBE, scenario, work], {
			timeout: PROBE_TIMEOUT_MS,
			stdout: "pipe",
			stderr: errFd,
		});
		const stdout = proc.stdout.toString();
		// A child the bound killed has no exit code of its own. Bun leaves `signalCode` UNSET on a
		// normal exit rather than null, so the exit code is the field that tells the two apart.
		if (proc.exitCode === null) return { blocked: true, result: {} };
		if (proc.exitCode !== 0)
			throw new Error(`probe ${scenario} exited ${proc.exitCode}: ${fs.readFileSync(errPath, "utf8")}`);
		return { blocked: false, result: JSON.parse(stdout.trim()) as Record<string, unknown> };
	} finally {
		fs.closeSync(errFd);
		fs.rmSync(work, { recursive: true, force: true });
	}
}

test.skipIf(!POSIX)("CONTROL: the probe harness moves fd 2 to each regular file it is given", () => {
	// The instrument, shown answering. Both entry points take a regular file and fd 2 follows
	// each. A row below that reads `blocked` is an open that did not return, and one that reads
	// `onFifo: false` is a refusal — not a guard that was inert for some unrelated reason.
	const run = runProbe("control");
	expect(run.blocked).toBe(false);
	expect(run.result).toEqual({ suppressed: true, onFirst: true, onSecond: true });
});

test.skipIf(!POSIX)("suppression does not block on a FIFO, and does not point fd 2 at it", () => {
	const run = runProbe("suppress-fifo");
	expect(run.blocked).toBe(false);
	// The guard stays installed; the refusal takes the /dev/null fallback this function already
	// has, which is why the fallback must not be held to being a regular file.
	expect(run.result).toEqual({ suppressed: true, onFifo: false });
});

test.skipIf(!POSIX)("a rotation to a FIFO does not block, and leaves fd 2 where it was", () => {
	const run = runProbe("retarget-fifo");
	expect(run.blocked).toBe(false);
	expect(run.result).toEqual({ suppressed: true, onFirst: true, onFifo: false });
});

test.skipIf(!POSIX)("suppression refuses a FIFO something reads, where the open succeeds", () => {
	// Nonblocking is not the guard here either: with a reader attached the append open returns a
	// descriptor, and `dup2` would point fd 2 — and every child that inherits it — into the pipe.
	const run = runProbe("suppress-fifo-reader");
	expect(run.blocked).toBe(false);
	expect(run.result).toEqual({ suppressed: true, onFifo: false });
});

test.skipIf(!POSIX)("a rotation refuses a FIFO something reads, where the open succeeds", () => {
	const run = runProbe("retarget-fifo-reader");
	expect(run.blocked).toBe(false);
	expect(run.result).toEqual({ suppressed: true, onFifo: false });
});

test.skipIf(!POSIX)("a redirect descriptor whose type cannot be read is refused, not used", () => {
	// The ERROR PATH of the check, where a guard like this fails open: a descriptor kept because
	// its type could not be read points fd 2 at a thing nothing checked.
	expect(runNested("redirect descriptor whose type cannot be read")).toBe(true);
});

test.skipIf(!POSIX)("the rotation callback's open is guarded where the sink's check cannot reach", () => {
	// THE SECOND WINDOW, through the live rotation callback: the name re-pointed AFTER
	// `RotatingFileSink.#openFd` validated its own descriptor and BEFORE the callback opens the
	// name. No check inside the sink can cover it, which is why the guard's own is not
	// duplication. `onRotate` is a plain option on the sink, so the row needs no spy and no
	// replaced module binding — the real guard function, the real pathname, the real moment.
	const run = runProbe("rotate-window");
	expect(run.blocked).toBe(false);
	expect(run.result.rotations).toBe(1);
	// The sink refuses the FIFO it was handed; fd 2 stays on the file it was already on.
	expect(run.result.threw).toMatch(/ENXIO|not a regular file/);
	expect(run.result.onFifo).toBe(false);
	expect(run.result.onFirstAfter).toBe(true);
});

test.skipIf(!POSIX)("the rotation callback refuses a FIFO something reads, where its open succeeds", () => {
	// The arm that shows the composition rather than a block: with a reader attached the
	// callback's own open SUCCEEDS, so before the fix fd 2 moved into the pipe THROUGH the live
	// callback, after `#openFd` had already validated its own descriptor. A row that called the
	// guard directly could not show that.
	const run = runProbe("rotate-window-reader");
	expect(run.blocked).toBe(false);
	expect(run.result.rotations).toBe(1);
	expect(run.result.onFifo).toBe(false);
	expect(run.result.onFirstAfter).toBe(true);
	expect(run.result.piped).toBe("");
});

test.skipIf(!POSIX)("the logger's own rotation wiring reaches the guarded open", () => {
	// WHAT THE TWO ROWS ABOVE DO NOT COVER. They supply `onRotate` themselves, so they prove the
	// race between the sink's check and the callback's open — but they would stay green if
	// `logger.ts:499` stopped wiring `setStderrRedirectTarget` in at all. This row goes through
	// `logger.setTransports`, which needs a spy on the sink's own append open to place the swap,
	// so it runs in the nested runner beside this file.
	expect(runNested("rotation wiring reaches the guarded open")).toBe(true);
});
