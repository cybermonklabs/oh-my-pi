/**
 * The death report, where the active log pathname holds something that is not a regular file.
 *
 * This module's whole subject is a pathname being re-pointed under it, so a same-user sibling is
 * its threat model, and nothing stops that sibling putting a FIFO under the name: any local
 * process with write or search permission on the log directory can, with no operator
 * configuration anywhere. Two opens on this path then never return — the read in
 * {@link SubagentRunDeathWatch.named}, which blocks until something writes the FIFO, and the
 * sink's append reopen that the fallback line goes through, which blocks until something reads
 * it. The second is why the fallback has a row of its own: it is reached with no read of `named`
 * at all, so one row could not stand for both.
 *
 * A FIFO under the name reads as `named: false`, the answer an unreadable tail already gives.
 * It is not a fifth outcome: `named` asks one question about one launch — is this launch's line
 * in the file a reader opens, now — and for a name that is not a regular file the honest answer
 * is no.
 *
 * EVERY ROW RUNS IN A CHILD PROCESS. A blocking open is synchronous, so a case that hit one in
 * this process would hang the file rather than fail it: `bun test --timeout` cannot interrupt a
 * syscall. `runProbe` bounds the child from outside and reports a kill as what it is.
 */
import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const PROBE = path.join(import.meta.dir, "..", "fixtures", "run-death-fifo-probe.ts");
/** Each scenario is a handful of syscalls; this bound separates a block from a slow machine. */
const PROBE_TIMEOUT_MS = 20_000;
/** A FIFO needs `mkfifo` and POSIX open semantics. */
const POSIX = process.platform !== "win32";

interface ProbeRun {
	/** The child was killed at {@link PROBE_TIMEOUT_MS}: a scenario that blocked. */
	readonly blocked: boolean;
	readonly result: Record<string, unknown>;
}

function runProbe(scenario: string): ProbeRun {
	const work = fs.mkdtempSync(path.join(os.tmpdir(), `probe-death-fifo-${scenario}-`));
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
		if (proc.exitCode === null) return { blocked: true, result: {} };
		if (proc.exitCode !== 0) throw new Error(`probe ${scenario} exited ${proc.exitCode}: ${stderr}`);
		return { blocked: false, result: JSON.parse(stdout.trim()) as Record<string, unknown> };
	} finally {
		fs.rmSync(work, { recursive: true, force: true });
	}
}

test.skipIf(!POSIX)("CONTROL: the probe harness reads the log both ways", () => {
	// The instrument, shown answering `true` and `false` on regular files, inside the bound. A row
	// below that reads `blocked` is therefore an open that did not return, and a row that reads
	// `named: false` is a read that happened — not a probe whose transport chose no name, which
	// would answer `false` for a reason that has nothing to do with what is under it.
	const run = runProbe("control");
	expect(run.blocked).toBe(false);
	expect(run.result).toEqual({ before: true, after: false });
});

test.skipIf(!POSIX)("the read does not block on a name holding a FIFO, and reads it as unnamed", () => {
	const run = runProbe("named");
	expect(run.blocked).toBe(false);
	expect(run.result.before).toBe(true);
	// The line is whole in the moved file, where no reader of the log will find it, so the launch
	// is still owed one on disk.
	expect(run.result.after).toBe(false);
});

test.skipIf(!POSIX)("the fallback line's own write does not block on a name holding a FIFO", () => {
	// No read of `named` here: the sink's reopen is the only open on this path, and it was the
	// one that blocked before the read was made unconditional.
	const run = runProbe("fallback");
	expect(run.blocked).toBe(false);
	expect(run.result).toEqual({ returned: true });
});

test.skipIf(!POSIX)("a loss with no record on disk comes back from both opens", () => {
	const run = runProbe("loss");
	expect(run.blocked).toBe(false);
	expect(run.result).toEqual({ named: false });
});
