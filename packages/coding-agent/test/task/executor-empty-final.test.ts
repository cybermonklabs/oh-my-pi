/**
 * INFRA-9191: an unstructured subagent run that goes idle with no final
 * message (the end state a rate-limited turn leaves once the session's retry removed it) is asked
 * for the message it owes, up to two times, and returns the answer it then gives instead of
 * "Subagent ended without a final message". A run that answered, failed, was stopped or is still
 * open is not asked, and a budget stop that lands during a reminder still gets its wrap-up.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { LoadExtensionsResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { CreateAgentSessionResult } from "@oh-my-pi/pi-coding-agent/sdk";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession, AgentSessionEvent, PromptOptions } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { runSubprocess, SUBAGENT_WARNING_EMPTY_MESSAGE } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { createSessionDefaults } from "../helpers/session-defaults";

function assistantStop(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: text ? [{ type: "text", text }] : [],
		api: "openai-responses",
		provider: "openai",
		model: "mock",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function workingTurn(): AssistantMessage {
	return {
		...assistantStop(""),
		content: [
			{ type: "text", text: "Reading the sessions directory." },
			{ type: "toolCall", id: `tool-${Math.random().toString(36).slice(2)}`, name: "read", arguments: {} },
		],
		stopReason: "toolUse",
	};
}

/** A prompt the run received, with its options and whether it was sent as the forced final turn. */
interface SentPrompt {
	text: string;
	options?: PromptOptions;
	forcedFinalYield: boolean;
}

function createMockSession(
	onPrompt: (params: {
		promptIndex: number;
		emit: (event: AgentSessionEvent) => void;
		state: { messages: AssistantMessage[] };
	}) => void,
): {
	session: AgentSession;
	prompts: SentPrompt[];
	emit: (event: AgentSessionEvent) => void;
	state: { messages: AssistantMessage[] };
} {
	const listeners: Array<(event: AgentSessionEvent) => void> = [];
	const state = { messages: [] as AssistantMessage[] };
	const prompts: SentPrompt[] = [];
	const emit = (event: AgentSessionEvent) => {
		for (const listener of listeners) listener(event);
	};
	const session = {
		...createSessionDefaults(),
		state,
		getAgentId: () => undefined,
		agent: { state: { systemPrompt: ["test"] } },
		model: undefined,
		extensionRunner: undefined,
		forcedFinalYield: false,
		discoverStartupSkillPaths: async () => {},
		sessionManager: { appendSessionInit: () => {} },
		getActiveToolNames: () => ["read"],
		getEnabledToolNames: () => ["read"],
		subscribe: (listener: (event: AgentSessionEvent) => void) => {
			listeners.push(listener);
			return () => {
				const index = listeners.indexOf(listener);
				if (index >= 0) listeners.splice(index, 1);
			};
		},
		prompt: async (text: string, options?: PromptOptions): Promise<boolean> => {
			prompts.push({ text, options, forcedFinalYield: session.forcedFinalYield });
			onPrompt({ promptIndex: prompts.length, emit, state });
			return true;
		},
		sendUserMessage: async () => {},
		getLastAssistantMessage: () => state.messages[state.messages.length - 1],
		hasPendingAsyncWork: () => false,
	};
	return { session: session as unknown as AgentSession, prompts, emit, state };
}

/** Push and announce `turns` as one loop of the run. */
function endLoop(
	emit: (event: AgentSessionEvent) => void,
	state: { messages: AssistantMessage[] },
	turns: AssistantMessage[],
): void {
	for (const turn of turns) {
		state.messages.push(turn);
		emit({ type: "message_end", message: turn });
	}
	emit({ type: "agent_end", messages: turns });
}

function mockCreateAgentSession(session: AgentSession) {
	return vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue({
		session,
		extensionsResult: {} as unknown as LoadExtensionsResult,
		setToolUIContext: () => {},
		eventBus: new EventBus(),
	} as CreateAgentSessionResult);
}

const baseAgent: AgentDefinition = { name: "task", description: "test", systemPrompt: "test", source: "bundled" };
const baseOptions = {
	cwd: "/tmp",
	agent: baseAgent,
	task: "do work",
	index: 0,
	settings: Settings.isolated(),
	modelRegistry: { refresh: async () => {} } as unknown as ModelRegistry,
	enableLsp: false,
	structured: false as const,
};

const report = "## Result\nThe scanner reads the roster from the ConfigMaps.";

describe("a subagent run without a yield tool that ends with no final message", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it.each([false, true])(
		"returns the answer a run gives once reminded after going idle on a tool call (idle first: %s)",
		async idleFirst => {
			const { session, prompts } = createMockSession(({ promptIndex, emit, state }) => {
				endLoop(emit, state, [idleFirst && promptIndex === 1 ? workingTurn() : assistantStop(report)]);
			});
			mockCreateAgentSession(session);

			const result = await runSubprocess({
				...baseOptions,
				id: idleFirst ? "empty-final-idle" : "empty-final-control",
			});

			expect({ prompts: prompts.length, exitCode: result.exitCode, output: result.output }).toEqual({
				prompts: idleFirst ? 2 : 1,
				exitCode: 0,
				output: report,
			});
		},
	);

	it("asks a run that stays silent twice, then reports the empty end", async () => {
		const { session, prompts } = createMockSession(({ emit, state }) => {
			endLoop(emit, state, [workingTurn()]);
		});
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "empty-final-silent" });

		expect({ prompts: prompts.length, exitCode: result.exitCode, stderr: result.stderr }).toEqual({
			prompts: 3,
			exitCode: 1,
			stderr: SUBAGENT_WARNING_EMPTY_MESSAGE,
		});
		// Each reminder keeps the run's tools: it pins no tool choice and is not the forced final turn.
		expect(
			prompts.slice(1).map(({ text, options, forcedFinalYield }) => ({
				reminder: /Reminder (\d) of 2\./.exec(text)?.[1],
				toolChoice: options?.toolChoice,
				forcedFinalYield,
			})),
		).toEqual([
			{ reminder: "1", toolChoice: undefined, forcedFinalYield: false },
			{ reminder: "2", toolChoice: undefined, forcedFinalYield: false },
		]);
	});

	it("waits for a run that is still open instead of asking it, and returns the answer it then gives", async () => {
		let runActive = true;
		const mock = createMockSession(({ emit, state }) => {
			endLoop(emit, state, [workingTurn()]);
		});
		// A background job holds the run open; its result wakes a loop that answers.
		Object.defineProperties(mock.session, {
			isRunActive: { get: () => runActive },
			waitForRunEnd: {
				value: async () => {
					if (!runActive) return;
					endLoop(mock.emit, mock.state, [assistantStop(report)]);
					runActive = false;
				},
			},
		});
		const { session, prompts } = mock;
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "empty-final-open-run" });

		expect({ prompts: prompts.length, exitCode: result.exitCode, output: result.output }).toEqual({
			prompts: 1,
			exitCode: 0,
			output: report,
		});
	});

	it("gives a run whose reminder crosses the request budget the forced wrap-up, not another reminder", async () => {
		const { session, prompts } = createMockSession(({ promptIndex, emit, state }) => {
			// Budget 2 stops the run at its third request, which the reminder's loop makes.
			if (promptIndex === 1) endLoop(emit, state, [workingTurn()]);
			else if (promptIndex === 2) endLoop(emit, state, [workingTurn(), workingTurn()]);
			else endLoop(emit, state, [assistantStop(report)]);
		});
		mockCreateAgentSession(session);

		const result = await runSubprocess({
			...baseOptions,
			id: "empty-final-budget",
			settings: Settings.isolated({ "task.softRequestBudget": 2 }),
		});

		// The task, one reminder with the run's tools, then the tool-less wrap-up.
		expect({
			toolChoices: prompts.map(({ options }) => options?.toolChoice ?? "tools"),
			reminder: /Reminder 1 of 2\./.test(prompts[1]?.text ?? ""),
			exitCode: result.exitCode,
			output: result.output,
		}).toEqual({ toolChoices: ["tools", "tools", "none"], reminder: true, exitCode: 0, output: report });
	});

	it.each([
		["a provider error", "error"],
		["a stop", "aborted"],
	] as const)("does not ask a run whose last turn ended in %s", async (_name, stopReason) => {
		const { session, prompts } = createMockSession(({ emit, state }) => {
			const ended: AssistantMessage = {
				...assistantStop(""),
				stopReason,
				errorMessage: stopReason === "error" ? "429 Too Many Requests: rate limit reached" : "Request was aborted",
			};
			endLoop(emit, state, [workingTurn(), ended]);
		});
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: `empty-final-${stopReason}` });

		expect({ prompts: prompts.length, exitCode: result.exitCode }).toEqual({ prompts: 1, exitCode: 1 });
		expect(result.stderr).not.toBe(SUBAGENT_WARNING_EMPTY_MESSAGE);
	});
});
