/**
 * Child-process probe for the death report, run where the active log pathname holds a FIFO.
 *
 * IT MUST BE A CHILD. The opens it exercises are synchronous, so one that blocks stops the whole
 * process and a test runner's per-case timeout never gets to run. The caller
 * (`test/task/subagent-death-fifo.test.ts`) bounds this process from outside, and a scenario
 * that blocks comes back killed instead of hanging the file.
 *
 * Each scenario prints one JSON line on stdout and exits 0. The re-pointing is done by a separate
 * `sh` — a same-user sibling, which is this member's own threat model — with no change to the
 * logger's configuration.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	logSubagentRunDeath,
	type SubagentRunDeath,
	watchSubagentRunDeath,
} from "@oh-my-pi/pi-coding-agent/task/run-death";
import { logger } from "@oh-my-pi/pi-utils";

const [scenario = "", workdir = ""] = process.argv.slice(2);
const logs = path.join(workdir, "logs");
const away = path.join(workdir, "away");
fs.mkdirSync(away, { recursive: true });
logger.setTransports({ console: false, file: logs });

/** A sibling process moves the name's file aside and puts a FIFO nobody writes under the name. */
function repointToFifo(name: string): void {
	execFileSync("/bin/sh", ["-c", 'mv -- "$1" "$2" && mkfifo -- "$1"', "sh", name, path.join(away, "moved.log")]);
}

/** A sibling process moves the name's file aside and puts an empty regular file under the name. */
function repointToEmptyFile(name: string): void {
	execFileSync("/bin/sh", ["-c", 'mv -- "$1" "$2" && : > "$1"', "sh", name, path.join(away, "moved.log")]);
}

function deathOf(subagent: string, launch: string): SubagentRunDeath {
	return {
		id: subagent,
		agent: "probe",
		stage: "worker-lost",
		launch,
		transcript: "unknown",
		error: "the worker went away",
		durationMs: 1,
	};
}

function report(result: Record<string, unknown>): void {
	process.stdout.write(`${JSON.stringify(result)}\n`);
}

/** Put a record in the log so the transport chooses its name, and return that name. */
function activeAfterOneRecord(): string {
	logger.error("a record that is not a death line");
	logger.flush();
	const active = logger.activeLogPath();
	if (active === undefined) throw new Error("the file transport chose no name");
	return active;
}

if (scenario === "control") {
	// The instrument, shown answering both ways. `named` reads `true` while the regular file holds
	// the line, then `false` once a sibling swaps in a regular file without it — and the process
	// comes back inside the caller's bound. A scenario below that comes back killed is therefore
	// the death report blocking, not a harness that cannot finish.
	const watch = watchSubagentRunDeath("FifoControl");
	activeAfterOneRecord();
	logSubagentRunDeath(deathOf("FifoControl", watch.token));
	logger.flush();
	const before = watch.named;
	repointToEmptyFile(logger.activeLogPath() ?? "");
	const after = watch.named;
	report({ before, after });
} else if (scenario === "named") {
	// The read in `named`, alone. The death line landed; a sibling then puts a FIFO under the
	// name. Nothing is written after the swap, so the sink's opens are not on this path.
	const watch = watchSubagentRunDeath("FifoNamed");
	activeAfterOneRecord();
	logSubagentRunDeath(deathOf("FifoNamed", watch.token));
	logger.flush();
	const before = watch.named;
	repointToFifo(logger.activeLogPath() ?? "");
	const after = watch.named;
	report({ before, after });
} else if (scenario === "fallback") {
	// The worker-loss fallback's own write, alone: no read of `named`, so only the sink's opens
	// are on this path. Its append descriptor holds the moved file, so the write lands there, finds
	// the name holds another file, and reopens on the name — the FIFO.
	const watch = watchSubagentRunDeath("FifoFallback");
	repointToFifo(activeAfterOneRecord());
	logSubagentRunDeath(deathOf("FifoFallback", watch.token));
	report({ returned: true });
} else if (scenario === "loss") {
	// The whole no-record loss, as the worker-loss path runs it: read `named`, and when it is
	// `false`, write the line. Both the read and the sink's reopen are on this path.
	const watch = watchSubagentRunDeath("FifoLoss");
	repointToFifo(activeAfterOneRecord());
	const named = watch.named;
	if (!named) logSubagentRunDeath(deathOf("FifoLoss", watch.token));
	report({ named });
} else {
	process.stderr.write(`unknown scenario: ${scenario}\n`);
	process.exit(2);
}
