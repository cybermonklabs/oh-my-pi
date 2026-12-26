/**
 * The sink's opens of a log pathname, where it holds something that is not a regular file.
 *
 * This sink's whole subject is a pathname being re-pointed under it, so a same-user sibling is
 * its threat model, and a sibling can put a FIFO under the name as easily as another file. Two
 * things then go wrong, and only one of them is a hang:
 *
 * - With nothing reading the FIFO, the append open (`#openFd`) BLOCKS. Nothing returns, no timer
 *   fires, and the process that was writing a log line stops there.
 * - With something reading it, that open SUCCEEDS. Every record of this process goes into the
 *   pipe, no file holds any of it, and `flush` answers `"written"` — because the name and the
 *   descriptor are then the same FIFO inode, which is all `#holdsPath` compares. That is the
 *   silent loss {@link LogFileWrite}'s own doc exists to warn about, through a door it does not
 *   name, and a nonblocking open alone does not close it.
 *
 * The mark's reader open (`#markFromFileEnd`) blocks in the window that function's own doc names:
 * the name can be re-pointed between the append open and it.
 *
 * `appendLogRecord` opens a part the sink has finished with, by name, to write the record that
 * closes it (and the retention notes, the sink's and the logger's sweep's). Its open meets the
 * same two failures as the append open: it blocks on a FIFO nothing reads, and with a reader it
 * puts the record into the pipe.
 *
 * EVERY ROW RUNS IN A CHILD PROCESS. A blocking open is synchronous, so a case that hit one in
 * this process would hang the file rather than fail it: `bun test --timeout` cannot interrupt a
 * syscall. `runProbe` bounds the child from outside and reports a kill as what it is.
 */
import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runNested } from "./helpers/fifo-nested";

const PROBE = path.join(import.meta.dir, "fixtures", "rotating-file-fifo-probe.ts");
/** Each scenario is a handful of syscalls; this bound separates a block from a slow machine. */
const PROBE_TIMEOUT_MS = 20_000;
/** A FIFO needs `mkfifo` and POSIX open semantics. */
const POSIX = process.platform !== "win32";

interface ProbeRun {
	/** The child was killed at {@link PROBE_TIMEOUT_MS}: a scenario that blocked. */
	readonly blocked: boolean;
	readonly stderr: string;
	readonly result: Record<string, unknown>;
}

function runProbe(scenario: string): ProbeRun {
	const work = fs.mkdtempSync(path.join(os.tmpdir(), `probe-fifo-${scenario}-`));
	try {
		const proc = Bun.spawnSync([process.execPath, PROBE, scenario, work], {
			timeout: PROBE_TIMEOUT_MS,
			stdout: "pipe",
			stderr: "pipe",
		});
		const stdout = proc.stdout.toString();
		const stderr = proc.stderr.toString();
		// A child the bound killed has no exit code of its own. Bun leaves `signalCode` UNSET on a
		// normal exit rather than null, so the exit code is the field that tells the two apart.
		if (proc.exitCode === null) return { blocked: true, stderr, result: {} };
		if (proc.exitCode !== 0) throw new Error(`probe ${scenario} exited ${proc.exitCode}: ${stderr}`);
		return { blocked: false, stderr, result: JSON.parse(stdout.trim()) as Record<string, unknown> };
	} finally {
		fs.rmSync(work, { recursive: true, force: true });
	}
}

test.skipIf(!POSIX)("CONTROL: the probe harness comes back when the sink does not block", () => {
	// The instrument, shown answering. A regular replacement is reopened and written, and the
	// child returns well inside the bound. A row below that reads `blocked` is therefore the
	// sink stopping, and not a harness that cannot finish any scenario.
	const run = runProbe("control");
	expect(run.blocked).toBe(false);
	expect(run.result.first).toBe("written");
	expect(run.result.second).toEqual({ wrote: "written" });
	expect(run.result.text).toBe(`another-writers-whole-line${os.EOL}second${os.EOL}`);
});

test.skipIf(!POSIX)("the append reopen does not block on a FIFO nothing reads", () => {
	const run = runProbe("no-reader");
	expect(run.blocked).toBe(false);
	expect(run.result.first).toBe("written");
	// The name holds no file this sink may write, so the record is not in one: the open fails and
	// the throw reaches the caller, which is what an unwritable active pathname has always done.
	expect(run.result.second).toHaveProperty("threw");
});

test.skipIf(!POSIX)("the append reopen refuses a FIFO something reads, and reports no write", () => {
	const run = runProbe("with-reader");
	expect(run.blocked).toBe(false);
	expect(run.result.first).toBe("written");
	// Nothing of this process may reach the pipe, and no answer may call it written.
	expect(run.result.piped).toBe("");
	expect(run.result.second).not.toEqual({ wrote: "written" });
	expect(run.result.third).not.toEqual({ wrote: "written" });
	// NOTHING IS WRITTEN TO STDERR ABOUT IT. A notice there would be a diagnostic side effect
	// inside a log call, and fd 2 can block: a stderr pipe filled to its capacity with nobody
	// draining it turns the refusal into a hang of its own, which is the shape this file is
	// about. `named: false` already carries the one answer a caller acts on.
	expect(run.stderr).toBe("");
});

test.skipIf(!POSIX)("an append descriptor whose type cannot be read is refused, not used", () => {
	// The ERROR PATH of the check, which is where a guard like this fails open. It needs a
	// RUNNER as well as a process of its own — `spyOn` is the runner's, and a module namespace
	// binding cannot be replaced without it — so it runs in the nested runner beside this file.
	// The pattern names THIS site: it must not also select the guard's row, or a failure there
	// would redden this one and the diagonal would stop separating the two.
	expect(runNested("an append descriptor whose type cannot be read")).toBe(true);
});

test.skipIf(!POSIX)("the mark's reader does not block on a name re-pointed after the append open", () => {
	const run = runProbe("mark-swap");
	expect(run.blocked).toBe(false);
	expect(run.result.first).toBe("written");
	expect(run.result.opens).toBe(2);
	// Every uncertainty is the mark, and a name that is not a regular file is one: the record
	// starts a line of its own rather than being glued to the line the replacement ended with.
	expect(run.result.swappedText).toBe(`another-writers-whole-line\n${os.EOL}second${os.EOL}`);
});

/** The two parts of a `closing-*` rotation, as the probe's sink names them. */
const FINISHED_PART = "omp.2000-01-01.1.log";
const NEXT_PART = "omp.2000-01-01.1.log.1";
/** The record the next part begins with: the rotation's own write, which does not involve the finished part. */
const NEXT_TEXT = `opening ${FINISHED_PART} ${NEXT_PART}${os.EOL}second${os.EOL}`;

test.skipIf(!POSIX)("CONTROL: a rotation's closing record reaches the file put under the finished part", () => {
	// The instrument, shown reaching `appendLogRecord`: a REGULAR replacement put under the
	// finished part's name at the new part's open takes the closing record. So the two rows below
	// re-point the name before the closing record's open, and one that reads `blocked` is that
	// open stopping, not a harness that cannot finish a rotation.
	const run = runProbe("closing-control");
	expect(run.blocked).toBe(false);
	expect(run.result.first).toBe("written");
	expect(run.result.second).toEqual({ wrote: "written" });
	expect(run.result.opens).toBe(2);
	expect(run.result.rotated).toBe(true);
	expect(run.result.replacementText).toBe(
		`another-writers-whole-line${os.EOL}closing ${FINISHED_PART} ${NEXT_PART}${os.EOL}`,
	);
	expect(run.result.nextText).toBe(NEXT_TEXT);
});

test.skipIf(!POSIX)("a rotation's closing record does not block on a FIFO nothing reads", () => {
	const run = runProbe("closing-no-reader");
	expect(run.blocked).toBe(false);
	expect(run.result.first).toBe("written");
	// The closing record annotates a part the sink has finished with: refusing it costs that one
	// line, and the write that rotated still lands whole in the new part.
	expect(run.result.second).toEqual({ wrote: "written" });
	expect(run.result.opens).toBe(2);
	expect(run.result.rotated).toBe(true);
	// No `O_CREAT`: the name still holds the sibling's FIFO, not a file this open made.
	expect(run.result.finishedIsFifo).toBe(true);
	expect(run.result.nextText).toBe(NEXT_TEXT);
	expect(run.stderr).toBe("");
});

test.skipIf(!POSIX)("a rotation's closing record refuses a FIFO something reads", () => {
	const run = runProbe("closing-with-reader");
	expect(run.blocked).toBe(false);
	expect(run.result.first).toBe("written");
	expect(run.result.second).toEqual({ wrote: "written" });
	expect(run.result.opens).toBe(2);
	expect(run.result.rotated).toBe(true);
	expect(run.result.readerOpened).toBe(true);
	// Nothing of this process may reach the pipe, and nothing is said about it on stderr, for
	// the reason the append reopen's row gives.
	expect(run.result.piped).toBe("");
	expect(run.result.nextText).toBe(NEXT_TEXT);
	expect(run.stderr).toBe("");
});
