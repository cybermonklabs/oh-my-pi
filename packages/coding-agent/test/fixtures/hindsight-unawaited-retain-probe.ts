/**
 * Runs the held retain timer's retain of a session whose count of the turns fails, in a process of its own: Bun's test
 * runner fails a test on any unhandled rejection, so a rejection the timer dropped would hide whether its catch ran.
 * The failure is argv's: "guard", a read through an ended guard of the session, which its ledger records as the read
 * throws, or "ordinary", a plain Error. Prints as JSON how many counts failed, the auto-retain failures logged at warn,
 * how often the session's flush reported the failure, and the unhandled rejections' messages.
 */
import { spyOn } from "bun:test";
import { memoryTranscriptReducer } from "@oh-my-pi/pi-coding-agent/hindsight/memory-transcript";
import type { HistoryGuard } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { logger } from "@oh-my-pi/pi-utils";
import { captureHistoryFailureSink, macrotask } from "../helpers/history-failure";
import { appendConfig, arrival, FakeBank, newSession, Process, tempDir } from "../hindsight-retain-harness";

const kind = process.argv[2];
const unhandled: string[] = [];
process.on("unhandledRejection", reason => {
	unhandled.push(reason instanceof Error ? reason.message : String(reason));
});
const warned: string[] = [];
spyOn(logger, "warn").mockImplementation((message, context) => {
	if (message === "Hindsight: auto-retain failed") warned.push(String(context?.error));
});
const sink = captureHistoryFailureSink();
const dir = tempDir();
const bank = new FakeBank();
const omp = new Process(newSession(dir), bank, appendConfig());
try {
	omp.userTurn("question one");
	await omp.endTurn();
	const pending = bank.next("pending-retry");
	omp.userTurn("question two");
	await omp.endTurn();
	await arrival(pending, "the pending-retry append of question two");
	let kept: HistoryGuard | undefined;
	await omp.sessionManager.withHistory(guard => {
		kept = guard;
	});
	// The retain of question three waits behind the open append: the timer tries it again after 2 seconds.
	omp.userTurn("question three");
	await omp.endTurn();
	const thrown: Error[] = [];
	const read = omp.sessionManager.readReducer.bind(omp.sessionManager);
	spyOn(omp.sessionManager, "readReducer").mockImplementation(((reducer: unknown, ...rest: unknown[]) => {
		if (reducer === memoryTranscriptReducer) {
			let error: Error = new Error("the turn count failed");
			if (kind === "guard") {
				try {
					kept!.assertOpen("count the turns for a retain");
				} catch (guardError) {
					error = guardError as Error;
				}
			}
			thrown.push(error);
			throw error;
		}
		return (read as (...args: unknown[]) => unknown)(reducer, ...rest);
	}) as typeof read);
	await Bun.sleep(2_500);
	await macrotask();
	await macrotask();
	omp.sessionManager.flushHistoryFailures();
	console.log(
		JSON.stringify({
			thrown: thrown.length,
			warned,
			reported: sink.reports.filter(report => report.error === thrown[0]).length,
			unhandled,
		}),
	);
} finally {
	sink.restore();
	await omp.stop();
	dir.removeSync();
}
