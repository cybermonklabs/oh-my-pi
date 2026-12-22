/**
 * Contract: print mode's JSON output marks a history-guard failure an error notice carries reported only once stdout
 * wrote the notice's line. A failed write leaves the failure to the session's ledger, which sends it to the sink, and
 * leaves no unhandled rejection that would end the process before the ledger's flush.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { isHistoryFailureReported } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	captureHistoryFailureSink,
	HISTORY_FAILURE_KINDS,
	macrotask,
	meetHistoryFailure,
	openFromCut,
	writeSessionReadFromItsCut,
} from "./helpers/history-failure";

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

/** A print-mode session whose prompt waits for `release`; `emit` reaches print mode's subscriber. */
function printSession() {
	const started = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	let subscriber: ((event: AgentSessionEvent) => void) | undefined;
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
	return {
		session,
		started: started.promise,
		release: () => released.resolve(),
		emit: (event: AgentSessionEvent) => subscriber?.(event),
	};
}

describe("print mode's JSON output of an error notice", () => {
	// If this regresses, a notice line stdout failed to write counts as delivered, and its guard failure reaches nobody.
	it.each(HISTORY_FAILURE_KINDS)("leaves a %s whose line failed to write to the sink", async kind => {
		vi.spyOn(process.stdout, "write").mockImplementation((...args: unknown[]) => {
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
		const opened = await openFromCut(file, dir.path());
		const sink = captureHistoryFailureSink();
		const harness = printSession();
		const run = runPrintMode(harness.session, { mode: "json", initialMessage: "hello" });
		try {
			await harness.started;
			const failure = meetHistoryFailure(kind, opened);
			harness.emit({ type: "notice", level: "error", message: failure.message, source: "session", cause: failure });
			await macrotask();
			expect(isHistoryFailureReported(failure)).toBe(false);
			opened.manager.flushHistoryFailures();
			expect(sink.reports).toEqual([{ work: expect.any(String), error: failure }]);
		} finally {
			harness.release();
			await run.catch(() => {});
			sink.restore();
			await opened.manager.close();
		}
	});
});
