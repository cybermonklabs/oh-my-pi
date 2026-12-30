/**
 * An unstructured subagent run that goes idle with no final message (the end state a
 * rate-limited turn leaves once the session's retry removed it, with the tool result in the
 * session) is asked for the message it owes, up to two times per prompt, and returns the answer it
 * then gives instead of "Subagent ended after a tool result without answering or yielding" or
 * "Subagent ended without a final message". A run that answered, failed, was stopped, is still open
 * or that the cost cap refused is not asked, and a budget stop that lands during a reminder, or
 * drops it before dispatch, gets its wrap-up at once. Each step of a stepped run owes its own final
 * message and has its own two reminders, and a reminder an explicit stop dropped before dispatch is
 * not sent again.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { LoadExtensionsResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { CreateAgentSessionResult } from "@oh-my-pi/pi-coding-agent/sdk";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import {
	type AgentSession,
	type AgentSessionEvent,
	PromptDroppedError,
	type PromptOptions,
} from "@oh-my-pi/pi-coding-agent/session/agent-session";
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
				asksForFinalMessage: text.includes("Your final message is your result"),
				toolChoice: options?.toolChoice,
				forcedFinalYield,
			})),
		).toEqual([
			{ reminder: "1", asksForFinalMessage: true, toolChoice: undefined, forcedFinalYield: false },
			{ reminder: "2", asksForFinalMessage: true, toolChoice: undefined, forcedFinalYield: false },
		]);
	});

	it("asks two times over the whole run when each reminder starts a background job that wakes it", async () => {
		let runActive = false;
		const mock = createMockSession(({ promptIndex, emit, state }) => {
			endLoop(emit, state, [workingTurn()]);
			// Each reminder's turn starts a job; its result wakes another silent loop, and the
			// executor enters the reminder ladder again once the run ends. Capped so a ladder
			// that restarts its count ends too.
			if (promptIndex > 1 && promptIndex < 8) runActive = true;
		});
		Object.defineProperties(mock.session, {
			isRunActive: { get: () => runActive },
			waitForRunEnd: {
				value: async () => {
					if (!runActive) return;
					endLoop(mock.emit, mock.state, [workingTurn()]);
					runActive = false;
				},
			},
		});
		const { session, prompts } = mock;
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "empty-final-woken" });

		expect({
			reminders: prompts.slice(1).map(({ text }) => /Reminder (\d) of 2\./.exec(text)?.[1]),
			exitCode: result.exitCode,
			stderr: result.stderr,
		}).toEqual({ reminders: ["1", "2"], exitCode: 1, stderr: SUBAGENT_WARNING_EMPTY_MESSAGE });
	});

	it("stops asking once the caller stops the run during a reminder", async () => {
		const controller = new AbortController();
		const { session, prompts } = createMockSession(({ promptIndex, emit, state }) => {
			endLoop(emit, state, [workingTurn()]);
			// The caller stops the run while the first reminder's turn is open; that turn
			// still ended on a tool call, so only the stop says not to ask again.
			if (promptIndex === 2) controller.abort();
		});
		mockCreateAgentSession(session);

		await runSubprocess({ ...baseOptions, id: "empty-final-caller-stop", signal: controller.signal });

		expect(prompts.length).toBe(2);
	});

	it("sends the tool-less wrap-up at once when a budget stop drops a reminder before dispatch", async () => {
		const { session, prompts } = createMockSession(({ promptIndex, emit, state }) => {
			if (promptIndex === 1) endLoop(emit, state, [workingTurn()]);
			else if (promptIndex === 2) {
				// A wake wins during the reminder's preflight, runs two requests and trips the budget;
				// the budget stop's abort makes the session drop the reminder.
				endLoop(emit, state, [workingTurn(), workingTurn()]);
				throw new PromptDroppedError();
			} else endLoop(emit, state, [assistantStop(report)]);
		});
		mockCreateAgentSession(session);

		const result = await runSubprocess({
			...baseOptions,
			id: "empty-final-budget-drop",
			settings: Settings.isolated({ "task.softRequestBudget": 2 }),
		});

		expect({
			choices: prompts.map(({ options }) => options?.toolChoice ?? "tools"),
			forced: prompts.map(({ forcedFinalYield }) => forcedFinalYield),
			exitCode: result.exitCode,
			output: result.output,
		}).toEqual({ choices: ["tools", "tools", "none"], forced: [false, false, true], exitCode: 0, output: report });
	});

	it("sends no reminder after the shared cost cap refused the next request", async () => {
		const refusal = { spent: 1, cap: 1, message: "Cost cap reached" };
		let refused = false;
		const { session, prompts } = createMockSession(({ promptIndex, emit, state }) => {
			if (promptIndex > 1) throw new PromptDroppedError(refusal);
			endLoop(emit, state, [workingTurn()]);
			refused = true;
		});
		Object.defineProperty(session, "costCapRefusal", { get: () => (refused ? refusal : undefined) });
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "empty-final-cost-cap" });

		expect({ prompts: prompts.length, exitCode: result.exitCode, stderr: result.stderr }).toEqual({
			prompts: 1,
			exitCode: 1,
			stderr: refusal.message,
		});
	});

	it("does not call a reminder the session drops on every attempt a yield reminder", async () => {
		const { session, prompts } = createMockSession(({ promptIndex, emit, state }) => {
			if (promptIndex > 1) throw new PromptDroppedError();
			endLoop(emit, state, [workingTurn()]);
		});
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "empty-final-dropped-label" });

		// The first line names the prompt; the stack trace below it names yield-driver.ts either way.
		expect({
			prompts: prompts.length,
			exitCode: result.exitCode,
			error: result.stderr.split("\n")[0],
		}).toEqual({
			prompts: 5,
			exitCode: 1,
			error: "Error: reminder dropped before provider dispatch after 4 attempts",
		});
	});

	it("asks a run whose session holds the tool result, and reports the unanswered result if it stays silent", async () => {
		const work = workingTurn();
		const call = work.content[1] as { id: string; name: string };
		const { session, prompts } = createMockSession(({ promptIndex, emit, state }) => {
			if (promptIndex > 1) return;
			// The 429 shape: the tool ran and its result is in the session; the turn after it was removed.
			state.messages.push(work);
			emit({ type: "message_end", message: work });
			const toolResult = {
				role: "toolResult" as const,
				toolCallId: call.id,
				toolName: call.name,
				content: [{ type: "text" as const, text: "file contents" }],
				isError: false,
				timestamp: Date.now(),
			};
			emit({ type: "message_end", message: toolResult });
			emit({ type: "agent_end", messages: [work, toolResult] });
		});
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "empty-final-tool-result" });

		expect({ prompts: prompts.length, exitCode: result.exitCode, stderr: result.stderr }).toEqual({
			prompts: 3,
			exitCode: 1,
			stderr: "Subagent ended after a tool result without answering or yielding",
		});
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

describe("a stepped run without a yield tool whose last step ends with no final message", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	const earlier = "Step one is done. None of step two is.";
	const last = "Step two is done.";

	/**
	 * Runs steps `one` and `two`; `replies[i]` is the text of the (i + 1)th prompt's turn, "" for none.
	 * With `todoClosing`, a todo reminder follows the first turn and is answered with that prose.
	 */
	async function runSteps(id: string, replies: string[], todoClosing?: string) {
		const { session, prompts } = createMockSession(({ promptIndex, emit, state }) => {
			// A real session announces each prompt before its turn; that ends a todo reminder's reply.
			emit({
				type: "message_end",
				message: { role: "user", content: [{ type: "text", text: "prompt" }], timestamp: Date.now() },
			} as AgentSessionEvent);
			endLoop(emit, state, [assistantStop(replies[promptIndex - 1] ?? "")]);
			if (promptIndex === 1 && todoClosing !== undefined) {
				emit({ type: "todo_reminder" } as AgentSessionEvent);
				endLoop(emit, state, [assistantStop(todoClosing)]);
			}
		});
		Object.assign(session.sessionManager, { appendCustomEntry: () => {} });
		mockCreateAgentSession(session);
		const result = await runSubprocess({ ...baseOptions, id, steps: ["one", "two"] });
		return {
			prompts: prompts.map(({ text }) => /Reminder (\d) of 2\./.exec(text)?.[0] ?? text),
			exitCode: result.exitCode,
			output: result.output,
			stderr: result.stderr,
		};
	}

	it("returns the last step's answer when it gives one", async () => {
		expect(await runSteps("empty-final-steps-control", [earlier, last])).toEqual({
			prompts: ["do work", "two"],
			exitCode: 0,
			output: last,
			stderr: "",
		});
	});

	it("asks a silent last step for its own final message instead of returning the earlier step's", async () => {
		expect(await runSteps("empty-final-steps-reminded", [earlier, "", last])).toEqual({
			prompts: ["do work", "two", "Reminder 1 of 2."],
			exitCode: 0,
			output: last,
			stderr: "",
		});
	});

	it("asks a last step that stays silent twice, then reports the empty end, not the earlier step's report", async () => {
		expect(await runSteps("empty-final-steps-silent", [earlier, "", "", ""])).toEqual({
			prompts: ["do work", "two", "Reminder 1 of 2.", "Reminder 2 of 2."],
			exitCode: 1,
			output: SUBAGENT_WARNING_EMPTY_MESSAGE,
			stderr: SUBAGENT_WARNING_EMPTY_MESSAGE,
		});
	});

	it("gives each step its own two reminders", async () => {
		expect(await runSteps("empty-final-steps-own-count", ["", earlier, "", "", ""])).toEqual({
			prompts: ["do work", "Reminder 1 of 2.", "two", "Reminder 1 of 2.", "Reminder 2 of 2."],
			exitCode: 1,
			output: SUBAGENT_WARNING_EMPTY_MESSAGE,
			stderr: SUBAGENT_WARNING_EMPTY_MESSAGE,
		});
	});

	it("asks a silent last step again after an earlier step used both reminders", async () => {
		expect(await runSteps("empty-final-steps-after-both", ["", "", earlier, "", last])).toEqual({
			prompts: ["do work", "Reminder 1 of 2.", "Reminder 2 of 2.", "two", "Reminder 1 of 2."],
			exitCode: 0,
			output: last,
			stderr: "",
		});
	});

	it("does not carry the earlier step's todo-reminder closing into a silent last step", async () => {
		expect(await runSteps("empty-final-steps-todo-closing", [earlier, "", last], "The list matches it.")).toEqual({
			prompts: ["do work", "two", "Reminder 1 of 2."],
			exitCode: 0,
			output: last,
			stderr: "",
		});
	});
});

describe("a final-message reminder that an explicit stop dropped before dispatch", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("is not sent again", async () => {
		let stopped = false;
		const { session, prompts } = createMockSession(({ promptIndex, emit, state }) => {
			if (promptIndex === 2) {
				// The Stop lands while the reminder is still being dispatched, so the session drops it.
				stopped = true;
				throw new PromptDroppedError();
			}
			endLoop(emit, state, [workingTurn()]);
		});
		Object.defineProperty(session, "explicitlyStopped", { get: () => stopped });
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "empty-final-dropped-reminder" });

		expect({
			prompts: prompts.map(({ text }) => /Reminder (\d) of 2\./.exec(text)?.[0] ?? text),
			exitCode: result.exitCode,
		}).toEqual({ prompts: ["do work", "Reminder 1 of 2."], exitCode: 1 });
	});
});
