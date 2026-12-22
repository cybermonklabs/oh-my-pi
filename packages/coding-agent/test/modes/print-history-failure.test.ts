/**
 * Contract: print mode's text output writes a session's `error` notice to stderr (stdout carries only the answer) only
 * when the notice carries a history-guard failure, which then counts as delivered, so the process sink does not report
 * it again. An error notice with another cause or none stays unwritten, as text mode shows no other notice.
 */
import { afterEach, beforeAll, describe, expect, it, spyOn } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { TempDir } from "@oh-my-pi/pi-utils";
import { Settings } from "../../src/config/settings";
import { runPrintMode } from "../../src/modes/print-mode";
import type { AgentSession, AgentSessionEvent } from "../../src/session/agent-session";
import {
	captureHistoryFailureSink,
	HISTORY_FAILURE_KINDS,
	meetHistoryFailure,
	type OpenedFromCut,
	openFromCut,
	writeSessionReadFromItsCut,
} from "../helpers/history-failure";

let fixtureDir: TempDir;
let fixtureFile: string;
let opened: OpenedFromCut | undefined;

beforeAll(async () => {
	fixtureDir = TempDir.createSync("@omp-print-history-failure-");
	fixtureFile = await writeSessionReadFromItsCut(fixtureDir.path());
	return () => fixtureDir.remove();
});

afterEach(async () => {
	await opened?.manager.close();
	opened = undefined;
});

function answer(): AssistantMessage {
	return { role: "assistant", content: [], stopReason: "stop", timestamp: 1 } as unknown as AssistantMessage;
}

/** A notice as `AgentSession.emitNotice` builds it: an error it carries rides along unenumerated. */
function errorNotice(message: string, cause?: unknown): AgentSessionEvent {
	const event: Extract<AgentSessionEvent, { type: "notice" }> = {
		type: "notice",
		level: "error",
		message,
		source: "session",
	};
	if (cause !== undefined) Object.defineProperty(event, "cause", { value: cause });
	return event;
}

describe("print mode's text output and a history-guard failure's notice", () => {
	// If this regresses, text mode shows no guard failure's notice, so it reaches no one until the session closes, or it
	// writes error notices text mode never showed, such as a setting that failed to apply.
	it.each(HISTORY_FAILURE_KINDS)("writes only a %s's error notice to stderr and counts it delivered", async kind => {
		opened = await openFromCut(fixtureFile, fixtureDir.path());
		const failing = opened;
		const listeners: Array<(event: AgentSessionEvent) => void> = [];
		const error = meetHistoryFailure(kind, failing);
		const message = `Work after the turn failed: ${error.message}`;
		const ordinary = "Refreshing the model list failed: the network is down";
		const causeless = "Failed to apply external thinking: Error: no think tool";
		const session = {
			extensionRunner: undefined,
			subscribe: (listener: (event: AgentSessionEvent) => void) => {
				listeners.push(listener);
				return () => {};
			},
			settings: Settings.isolated(),
			sessionManager: failing.manager,
			getLastAssistantMessage: () => answer(),
			disableStopTimeTodoReminders: () => {},
			prepareForHeadlessAdvisorDrain: () => {},
			waitForIdle: async () => {},
			setTextOutputCommitted: () => {},
			waitForAdvisorCatchup: async () => true,
			prompt: async () => {
				for (const listener of listeners) {
					listener(errorNotice(ordinary, new Error("the network is down")));
					listener(errorNotice(causeless));
					listener(errorNotice(message, error));
				}
			},
			dispose: async () => {},
		} as unknown as AgentSession;
		const chunks: string[] = [];
		const stderr = spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
			chunks.push(String(chunk));
			return true;
		}) as never);
		const sink = captureHistoryFailureSink();
		try {
			await runPrintMode(session, { mode: "text", initialMessage: "hello" });
			failing.manager.flushHistoryFailures();
		} finally {
			sink.restore();
			stderr.mockRestore();
		}

		const written = chunks.filter(chunk => [ordinary, causeless, message].some(text => chunk.includes(text)));
		expect(written).toEqual([`Error: ${message}\n`]);
		expect(sink.reports).toEqual([]);
	});
});
