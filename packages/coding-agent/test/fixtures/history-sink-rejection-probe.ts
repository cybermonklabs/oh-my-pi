/**
 * Installs an orphaned-failure sink whose promise rejects over a recording one, flushes a guard failure of the kind
 * argv names through it, and prints as JSON whether the recording sink took that failure and which rejections the
 * process saw unhandled. It runs in a process of its own: Bun's test runner fails a test on any unhandled rejection,
 * so in a test a rejection the installer drops would hide whether the failure was lost.
 */
import { setOrphanedHistoryFailureSink } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	captureHistoryFailureSink,
	HISTORY_FAILURE_KINDS,
	type HistoryFailureKind,
	meetHistoryFailure,
	openFromCut,
	writeSessionReadFromItsCut,
} from "../helpers/history-failure";

const kind = process.argv[2] as HistoryFailureKind;
if (!HISTORY_FAILURE_KINDS.includes(kind)) throw new Error("usage: history-sink-rejection-probe <fence|revoked>");

const unhandled: string[] = [];
process.on("unhandledRejection", reason => {
	unhandled.push(reason instanceof Error ? reason.message : String(reason));
});

const dir = TempDir.createSync("@omp-history-sink-rejection-");
const opened = await openFromCut(await writeSessionReadFromItsCut(dir.path()), dir.path());
const earlier = captureHistoryFailureSink();
const restore = setOrphanedHistoryFailureSink(() => Promise.reject(new Error("the sink's host went away")));
try {
	const failure = meetHistoryFailure(kind, opened);
	opened.manager.flushHistoryFailures();
	// One macrotask: the rejected answer settles, and a rejection left unhandled is reported.
	await Bun.sleep(10);
	console.log(
		JSON.stringify({
			earlierSinkTook: earlier.reports.map(report => report.error === failure),
			unhandled,
		}),
	);
} finally {
	restore();
	earlier.restore();
	await opened.manager.close();
	dir.remove();
}
