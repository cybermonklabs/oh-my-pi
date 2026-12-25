/**
 * Contract: print mode's JSON output marks a history-guard failure an error notice carries reported only once stdout
 * wrote the notice's line. A failed write, whether stdout calls back with an error or throws at once, leaves the
 * failure to the session's ledger, which sends it to the sink, and leaves no unhandled rejection that would end the
 * process before the ledger's flush: the write chain settles that line and every later one false.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { SerialStdout } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import {
	deliverHistoryFailureAsync,
	isHistoryFailureReported,
} from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	captureHistoryFailureSink,
	HISTORY_FAILURE_KINDS,
	meetHistoryFailure,
	openFromCut,
	writeSessionReadFromItsCut,
} from "./helpers/history-failure";
import { PROBE_TEST_TIMEOUT_MS, runProbe } from "./helpers/probe";

let dir: TempDir;
let file: string;

beforeAll(async () => {
	dir = TempDir.createSync("@omp-print-json-history-failure-");
	file = await writeSessionReadFromItsCut(dir.path());
	return () => dir.remove();
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("print mode's JSON output of an error notice", () => {
	// If this regresses, a notice line stdout failed to write counts as delivered, and its guard failure reaches nobody;
	// or the write chain rejects with nothing to handle it, which ends the process before the ledger's flush. The run
	// is a probe process's: the runner would fail on that rejection first.
	it.each(HISTORY_FAILURE_KINDS)(
		"leaves a %s whose line failed to write to the sink",
		async kind => {
			expect(await runProbe("print-json-notice-write-probe.ts", kind)).toEqual({
				reportedBeforeFlush: false,
				sunk: [true],
				unhandled: [],
			});
		},
		PROBE_TEST_TIMEOUT_MS,
	);

	// If this regresses, a stdout write that throws at once rejects the write chain: the line's answer never settles,
	// every later line waits forever, and the rejection is unhandled until the final drain.
	it.each(HISTORY_FAILURE_KINDS)(
		"leaves a %s whose line's write threw to the sink, and the chain goes on",
		async kind => {
			vi.spyOn(process.stdout, "write").mockImplementation(() => {
				throw new Error("EBADF: stdout is closed");
			});
			const opened = await openFromCut(file, dir.path());
			const sink = captureHistoryFailureSink();
			const stdout = new SerialStdout();
			try {
				const failure = meetHistoryFailure(kind, opened);
				const line = stdout.writeLine(`${failure.message}\n`);
				const later = stdout.writeLine("later\n");
				// Handled at once, so a chain that rejects leaves the answers below to fail, not an unhandled drain.
				const drained = stdout.drained().then(
					() => undefined,
					(error: unknown) => error,
				);
				const delivered = deliverHistoryFailureAsync(failure, () => line);
				const pending = new Promise<"pending">(resolve => setTimeout(() => resolve("pending"), 50));
				expect(await Promise.race([delivered, pending])).toBe(false);
				expect(await Promise.race([later, pending])).toBe(false);
				expect(await drained).toEqual(new Error("EBADF: stdout is closed"));
				expect(isHistoryFailureReported(failure)).toBe(false);
				opened.manager.flushHistoryFailures();
				expect(sink.reports).toEqual([{ work: expect.any(String), error: failure }]);
			} finally {
				sink.restore();
				await opened.manager.close();
			}
		},
	);
});
