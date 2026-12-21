/**
 * The writes a turn's recovery makes after it may have read a session's older entries: a durable drop moves the leaf,
 * writes its marker and restores the rows kept after the turn in one synchronous step, and the Gemini planning guard
 * writes and continues only while its prompt is still current after the drop's await.
 */
import { describe, expect, it } from "bun:test";
import type { Agent, AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, AssistantMessageEvent } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { GEMINI_HEADER_RUNAWAY_THRESHOLD } from "@oh-my-pi/pi-ai/utils/thinking-loop";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { activeBranch } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import {
	HistoryGuardRevokedError,
	SessionHistoryNotLoadedError,
} from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { LoopGuards, type StreamGuardsHost } from "@oh-my-pi/pi-coding-agent/session/stream-guards";
import { TurnRecovery, type TurnRecoveryHost } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { assistant, user } from "./resume-tail-fixture";

describe("a durable turn drop", () => {
	// If this regresses, an entry appended in the microtask after the drop moves the leaf (a background note) hangs off
	// the turn's parent, and the marker written after it leaves it off the branch a reload reads.
	it("keeps an entry appended right after the leaf moves on the stored branch", async () => {
		const manager = SessionManager.inMemory("/tmp");
		manager.appendMessage(user("the failing request"));
		const turn: AssistantMessage = { ...assistant("a partial answer", "anthropic"), stopReason: "error" };
		manager.appendMessage(turn);
		const messages: AgentMessage[] = [turn];
		const host = {
			agent: {
				state: { messages },
				replaceMessages: (next: AgentMessage[]) => messages.splice(0, messages.length, ...next),
			},
			sessionManager: manager,
			waitForSessionMessagePersistence: () => Promise.resolve(),
			persistedAssistantEntryId: () => undefined,
			withBashBranchTransition: (operation: () => void) => {
				operation();
				queueMicrotask(() => manager.appendCustomEntry("test.late-note", { note: "written meanwhile" }));
			},
		} as unknown as TurnRecoveryHost;
		await new TurnRecovery(host, { deferFallbackChainValidation: true }).dropPersistedAssistantTurnDurably(turn);
		const stored = activeBranch(manager.getEntries()).map(entry =>
			entry.type === "custom" ? entry.customType : entry.type,
		);
		expect(stored).toEqual(["message", "branch_summary", "test.late-note"]);
	});
});

describe("the Gemini planning-runaway guard", () => {
	const model = createMockModel({ provider: "openrouter", id: "google/gemini-3.5-flash" }).model;

	/**
	 * Streams a planning runaway into the guards of a host whose drop of the interrupted turn and continuation are
	 * `members`; gives the recovery task the guard schedules and what the host's agent and session were written.
	 */
	function runaway(members: Pick<StreamGuardsHost, "continueAgent" | "discardAssistantTurn" | "promptGeneration">) {
		const tasks: Array<(signal: AbortSignal) => Promise<void>> = [];
		const written: unknown[] = [];
		const target: AssistantMessage = {
			...assistant("", model.provider, model.id),
			content: [{ type: "thinking", thinking: "" }],
			stopReason: "aborted",
		};
		const host = {
			agent: {
				state: { messages: [target] },
				abort: () => {},
				waitForIdle: () => Promise.resolve(),
				appendMessage: (message: unknown) => written.push(message),
			} as unknown as Agent,
			settings: Settings.isolated({ "model.loopGuard.enabled": true, "model.loopGuard.toolCallReminder": true }),
			sessionManager: {
				appendCustomMessage: (message: unknown) => written.push(message),
			} as unknown as SessionManager,
			model: () => model,
			isDisposed: () => false,
			promptSequence: () => 0,
			emitNotice: () => {},
			schedulePostPromptTask: task => tasks.push(task),
			...members,
		} satisfies StreamGuardsHost;
		const guards = new LoopGuards(host);
		guards.onAssistantEvent(target, {
			type: "thinking_start",
			contentIndex: 0,
			partial: target,
		} as AssistantMessageEvent);
		for (let n = 0; n < GEMINI_HEADER_RUNAWAY_THRESHOLD + 2 && tasks.length === 0; n++) {
			const delta = `**Refining Stage ${n}**\n\nReworking module_${n} so handler_${n} routes Stage${n}Result through render_${n}.\n\n`;
			guards.onAssistantEvent(target, { type: "thinking_delta", contentIndex: 0, delta, partial: target });
		}
		expect(tasks).toHaveLength(1);
		return { task: tasks[0]!, written };
	}

	// If this regresses, a prompt that moves on while the guard's drop awaits still gets the guard's reminder written
	// to the session and a continuation of the run it no longer belongs to.
	it("writes no reminder and continues nothing once its prompt moved on during the drop", async () => {
		let generation = 0;
		let continued = 0;
		const { task, written } = runaway({
			promptGeneration: () => generation,
			continueAgent: async () => {
				continued++;
			},
			discardAssistantTurn: async () => {
				// A new prompt starts while the drop reads the session's older entries.
				generation++;
				return true;
			},
		});
		await task(new AbortController().signal);
		expect(written).toEqual([]);
		expect(continued).toBe(0);
	});

	// If this regresses, a reminder whose continuation met the history fence outside its counted guard, or was handed an
	// ended guard, logs a warning and the failure reaches nobody.
	it.each([
		["a fence met outside its counted guard", () => new SessionHistoryNotLoadedError("serve the requested model")],
		["an ended history guard", () => new HistoryGuardRevokedError("serve the requested model")],
	] as const)("passes %s from its continuation on to the post-prompt boundary", async (_name, failure) => {
		const error = failure();
		const { task } = runaway({
			promptGeneration: () => 0,
			continueAgent: async () => {
				throw error;
			},
			discardAssistantTurn: async () => true,
		});
		await expect(task(new AbortController().signal)).rejects.toBe(error);
	});
});
