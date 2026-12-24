/** The run status `EventController` publishes (title separator + OSC 7501): what a settled turn leaves behind. */
import { beforeEach, describe, expect, it, vi } from "bun:test";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import * as runStatus from "@oh-my-pi/pi-coding-agent/utils/run-status";
import * as terminalSession from "@oh-my-pi/pi-tui/driver/session";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { AGENT_START, agentEnd, assistantMessage, useControllerEnv } from "../../helpers/ucodingagen14";

useControllerEnv();
beforeEach(() => {
	vi.spyOn(terminalSession, "notifyTerminal").mockImplementation(() => {});
});

const assistant = (stopReason: "stop" | "error" | "aborted", errorMessage?: string) =>
	assistantMessage(undefined, { stopReason, errorMessage });

describe("EventController run status at turn end", () => {
	it.each([
		["a finished turn leaves its result as done", [assistant("stop")], { state: "done" }],
		[
			"a failed turn reports error",
			[assistant("error", "429 overloaded")],
			{ state: "error", msg: "429 overloaded" },
		],
		["an interrupted turn goes back to idle", [assistant("aborted", "Interrupted by user")], { state: "idle" }],
		["a turn without a reply goes back to idle", [], { state: "idle" }],
	])("%s", async (_name, messages, expected) => {
		const report = vi.spyOn(runStatus, "setRunStatus").mockImplementation(() => {});
		const controller = new EventController(createInteractiveModeContext());
		await controller.handleEvent(AGENT_START);
		await controller.handleEvent(agentEnd(messages));
		expect(report).toHaveBeenLastCalledWith(expected);
	});

	it("reports idle, not error, for a failure an auto-retry is about to start over", async () => {
		const report = vi.spyOn(runStatus, "setRunStatus").mockImplementation(() => {});
		const controller = new EventController(createInteractiveModeContext());
		await controller.handleEvent({
			type: "auto_retry_start",
			attempt: 1,
			maxAttempts: 3,
			delayMs: 100,
			errorMessage: "overloaded",
		});
		await controller.handleEvent(agentEnd([assistant("error", "overloaded")]));
		expect(report).toHaveBeenLastCalledWith({ state: "idle" });
	});

	// Failure mode: a newer retry starts before an older retry's end arrives (a failure that settled while the older
	// end was still recorded). The older end closes the retry window, so a run end handled before the newer retry ends
	// reports the run as finished or failed, and a finished one requests a composer prediction, while that retry is
	// still outstanding.
	it.each([
		["a reply that finished", assistant("stop")],
		["a failure", assistant("error", "overloaded")],
	])("reports idle for %s while a newer retry is outstanding after an older retry's end", async (_name, reply) => {
		const report = vi.spyOn(runStatus, "setRunStatus").mockImplementation(() => {});
		const controller = new EventController(createInteractiveModeContext());
		const prediction = vi.spyOn(controller.composerPrediction, "request").mockImplementation(() => {});
		await controller.handleEvent({
			type: "auto_retry_start",
			saga: 1,
			attempt: 1,
			maxAttempts: 3,
			delayMs: 100,
			errorMessage: "overloaded",
		});
		await controller.handleEvent({
			type: "auto_retry_start",
			saga: 2,
			attempt: 1,
			maxAttempts: 3,
			delayMs: 100,
			errorMessage: "overloaded",
		});
		await controller.handleEvent({ type: "auto_retry_end", saga: 1, success: true, attempt: 1 });
		await controller.handleEvent(agentEnd([reply]));
		expect({ status: report.mock.lastCall?.[0], predictions: prediction.mock.calls.length }).toEqual({
			status: { state: "idle" },
			predictions: 0,
		});
	});

	// Failure mode: an empty-stop cap that capped no retry saga ends while another run's retry is outstanding. Its end,
	// whose number no start named, closes the retry window, so a run end handled before that retry ends reports the run
	// as finished or failed, and a finished one requests a composer prediction.
	it.each([
		["a reply that finished", assistant("stop")],
		["a failure", assistant("error", "overloaded")],
	])("reports idle for %s while a retry is outstanding after an empty-stop cap's end", async (_name, reply) => {
		const report = vi.spyOn(runStatus, "setRunStatus").mockImplementation(() => {});
		const controller = new EventController(createInteractiveModeContext());
		const prediction = vi.spyOn(controller.composerPrediction, "request").mockImplementation(() => {});
		await controller.handleEvent({
			type: "auto_retry_start",
			saga: 1,
			attempt: 1,
			maxAttempts: 3,
			delayMs: 100,
			errorMessage: "overloaded",
		});
		await controller.handleEvent({
			type: "auto_retry_end",
			saga: 2,
			success: false,
			attempt: 3,
			finalError: "empty stop after retry cap",
		});
		await controller.handleEvent(agentEnd([reply]));
		expect({ status: report.mock.lastCall?.[0], predictions: prediction.mock.calls.length }).toEqual({
			status: { state: "idle" },
			predictions: 0,
		});
	});
});

describe("EventController settle with a queued compaction", () => {
	it.each([
		["runs it when the run yields", assistant("stop"), true],
		["hands it back when the user stopped the run", assistant("aborted", USER_INTERRUPT_LABEL), false],
	])("%s", async (_name, last, runs) => {
		const ctx = createInteractiveModeContext();
		const runYieldCompaction = vi.fn();
		const restoreCompactionQueueToEditor = vi.fn();
		Object.assign(ctx, {
			yieldCompaction: { text: "/compact", sessionId: "session", leafId: null },
			runYieldCompaction,
			restoreCompactionQueueToEditor,
		});
		const controller = new EventController(ctx);
		await controller.handleEvent(AGENT_START);
		await controller.handleEvent(agentEnd([last]));
		expect(runYieldCompaction).toHaveBeenCalledTimes(runs ? 1 : 0);
		expect(restoreCompactionQueueToEditor).toHaveBeenCalledTimes(runs ? 0 : 1);
	});
});
