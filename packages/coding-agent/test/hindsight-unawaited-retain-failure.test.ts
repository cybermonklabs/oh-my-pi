/**
 * Contract: a retain nothing awaits (the held retain's timer, an `agent_end` listener's) ends in its own catch. A
 * history-guard failure stays in the session's ledger, which recorded it as the read threw and reports it at its
 * flush, and is not logged; an ordinary error is logged at warn. Neither leaves an unhandled rejection.
 */
import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import { memoryTranscriptReducer } from "@oh-my-pi/pi-coding-agent/hindsight/memory-transcript";
import type { HistoryGuard } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { logger } from "@oh-my-pi/pi-utils";
import { captureHistoryFailureSink, macrotask } from "./helpers/history-failure";
import { PROBE_TEST_TIMEOUT_MS, runProbe } from "./helpers/probe";
import { FakeBank, newSession, Process, tempDir } from "./hindsight-retain-harness";

afterEach(() => {
	vi.restoreAllMocks();
});

/** A read through an ended guard of `omp`'s session, which throws, the manager recording the failure as it does. */
async function endedGuardRead(omp: Process): Promise<() => Error> {
	let kept: HistoryGuard | undefined;
	await omp.sessionManager.withHistory(guard => {
		kept = guard;
	});
	return () => {
		try {
			kept!.assertOpen("count the turns for a retain");
		} catch (error) {
			return error as Error;
		}
		throw new Error("expected the ended guard to throw");
	};
}

/** From now on, a retain's count of the session's turns throws what `failure` answers. Answers the errors thrown. */
function failTurnCount(omp: Process, failure: () => Error): Error[] {
	const thrown: Error[] = [];
	const read = omp.sessionManager.readReducer.bind(omp.sessionManager);
	spyOn(omp.sessionManager, "readReducer").mockImplementation(((reducer: unknown, ...rest: unknown[]) => {
		if (reducer === memoryTranscriptReducer) {
			const error = failure();
			thrown.push(error);
			throw error;
		}
		return (read as (...args: unknown[]) => unknown)(reducer, ...rest);
	}) as typeof read);
	return thrown;
}

/** The auto-retain failures logged at warn from now on. */
function watchWarnings(): unknown[] {
	const warned: unknown[] = [];
	spyOn(logger, "warn").mockImplementation((message, context) => {
		if (message === "Hindsight: auto-retain failed") warned.push(context?.error);
	});
	return warned;
}

describe("a retain nothing awaits that fails", () => {
	// If this regresses, the held retain's timer leaves the rejection of a retain that fails unhandled, which ends the
	// process; or a history-guard failure it meets is logged as a retain error instead of staying in the ledger. The
	// timer's retain runs in a probe process: Bun's test runner fails a test on any unhandled rejection at once.
	it.each([
		["a history-guard failure", "guard", { thrown: 1, warned: [], reported: 1, unhandled: [] }],
		[
			"an ordinary error",
			"ordinary",
			{ thrown: 1, warned: ["Error: the turn count failed"], reported: 0, unhandled: [] },
		],
	] as const)(
		"ends the held retain timer's retain that meets %s in its catch",
		async (_failure, kind, expected) => {
			expect(await runProbe("hindsight-unawaited-retain-probe.ts", kind)).toEqual(expected);
		},
		PROBE_TEST_TIMEOUT_MS,
	);

	// If this regresses, the retain a turn's end starts logs a history-guard failure it meets as a retain error, though
	// the session's ledger recorded the failure and reports it.
	it("keeps a history-guard failure an agent_end retain meets in the session's ledger, unlogged", async () => {
		const sink = captureHistoryFailureSink();
		const warned = watchWarnings();
		const omp = new Process(newSession(tempDir()), new FakeBank());
		try {
			omp.userTurn("question one");
			const thrown = failTurnCount(omp, await endedGuardRead(omp));
			// The turn's end starts the retain through the state's agent_end listener, which nothing awaits.
			omp.emitEnd();
			await macrotask();
			await macrotask();
			omp.sessionManager.flushHistoryFailures();
			expect({ thrown: thrown.length, warned, reported: sink.reports.map(report => report.error) }).toEqual({
				thrown: 1,
				warned: [],
				reported: [thrown[0]],
			});
		} finally {
			sink.restore();
			await omp.stop();
		}
	});
});
