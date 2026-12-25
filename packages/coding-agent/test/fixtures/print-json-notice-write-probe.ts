/**
 * Runs print mode's JSON output while a session's error notice carries a guard failure of the kind argv names, and
 * stdout calls back the notice line's write with an error, as it does once the reader closed the pipe. Prints as JSON
 * whether the failure counted as reported before the ledger's flush, whether the sink took it at that flush, and which
 * rejections the process saw unhandled. It runs in a process of its own: Bun's test runner fails a test on any
 * unhandled rejection, so in a test a rejection the write chain left would end the case before the case could check it.
 */
import { spyOn } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { isHistoryFailureReported } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	captureHistoryFailureSink,
	HISTORY_FAILURE_KINDS,
	type HistoryFailureKind,
	macrotask,
	meetHistoryFailure,
	openFromCut,
	writeSessionReadFromItsCut,
} from "../helpers/history-failure";

const kind = process.argv[2] as HistoryFailureKind;
if (!HISTORY_FAILURE_KINDS.includes(kind)) throw new Error("usage: print-json-notice-write-probe <fence|revoked>");

const unhandled: string[] = [];
process.on("unhandledRejection", reason => {
	unhandled.push(reason instanceof Error ? reason.message : String(reason));
});

const started = Promise.withResolvers<void>();
const released = Promise.withResolvers<void>();
let subscriber: ((event: AgentSessionEvent) => void) | undefined;
// A print-mode session whose prompt waits for `released`.
const session = {
	sessionManager: {
		getHeader: () => undefined,
		buildSessionContext: () => ({ messages: [] }),
		getEntries: () => [],
		onPersistenceError: () => () => {},
		onPersistenceNotice: () => () => {},
	},
	settings: Settings.isolated(),
	getLastAssistantMessage: () => undefined,
	extensionRunner: undefined,
	subscribe: (listener: (event: AgentSessionEvent) => void) => {
		subscriber = listener;
		return () => {};
	},
	prompt: async () => {
		started.resolve();
		await released.promise;
		return true;
	},
	disableStopTimeTodoReminders: () => {},
	prepareForHeadlessAdvisorDrain: () => {},
	waitForIdle: async () => {},
	waitForAdvisorCatchup: async () => {},
	dispose: async () => {},
} as unknown as AgentSession;

const dir = TempDir.createSync("@omp-print-json-notice-write-");
const opened = await openFromCut(await writeSessionReadFromItsCut(dir.path()), dir.path());
const sink = captureHistoryFailureSink();
const write = spyOn(process.stdout, "write").mockImplementation((...args: unknown[]) => {
	const chunk = args[0];
	const text = typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString();
	const callback = args.at(-1);
	if (typeof callback === "function") {
		(callback as (error?: Error | null) => void)(
			text.includes('"type":"notice"') ? new Error("EPIPE: the reader closed stdout") : null,
		);
	}
	return true;
});
const run = runPrintMode(session, { mode: "json", initialMessage: "hello" });
let answer: { reportedBeforeFlush: boolean; sunk: boolean[] };
try {
	await started.promise;
	const failure = meetHistoryFailure(kind, opened);
	subscriber?.({ type: "notice", level: "error", message: failure.message, source: "session", cause: failure });
	await macrotask();
	const reportedBeforeFlush = isHistoryFailureReported(failure);
	opened.manager.flushHistoryFailures();
	answer = { reportedBeforeFlush, sunk: sink.reports.map(report => report.error === failure) };
} finally {
	released.resolve();
	await run.catch(() => {});
	write.mockRestore();
	sink.restore();
	await opened.manager.close();
	dir.remove();
}
console.log(JSON.stringify({ ...answer, unhandled }));
