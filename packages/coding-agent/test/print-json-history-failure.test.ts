/**
 * Contract: print mode's JSON output marks a history-guard failure an error notice carries reported only once stdout
 * wrote the notice's line. A failed write, whether stdout calls back with an error or throws at once, leaves the
 * failure to the session's ledger, which sends it to the sink, and leaves no unhandled rejection that would end the
 * process before the ledger's flush: the write chain settles that line and every later one false.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runPrintMode, SerialStdout } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	deliverHistoryFailureAsync,
	isHistoryFailureReported,
} from "@oh-my-pi/pi-coding-agent/session/session-history-error";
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
				// Taken at once, so a chain that rejects is handled here and the answers below are what fail.
				const drained = stdout.drained();
				const delivered = deliverHistoryFailureAsync(failure, () => line);
				const pending = new Promise<"pending">(resolve => setTimeout(() => resolve("pending"), 50));
				expect(await Promise.race([delivered, pending])).toBe(false);
				expect(await Promise.race([later, pending])).toBe(false);
				await expect(drained).rejects.toThrow("EBADF: stdout is closed");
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
