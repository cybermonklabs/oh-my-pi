import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type AgentOptions, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { getLeftOutTurns, withLeftOutTurns } from "@oh-my-pi/pi-coding-agent/session/left-out-turns";
import {
	convertToLlm,
	kPersistedSessionEntryId,
	type PersistedAssistantMessage,
	USER_INTERRUPT_LABEL,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const model = getBundledModel("anthropic", "claude-sonnet-4-5");
const refusal: MockResponse = {
	stopReason: "error",
	stopDetails: { type: "refusal", category: "cyber", explanation: "Declined." },
	errorMessage: "Refusal (cyber): Declined.",
};
// The stream fails after a tool call streamed; the loop appends a synthetic result for the unrun call.
const stalledWrite: MockResponse = {
	content: [{ type: "toolCall", name: "write", arguments: { path: "plan.md", content: "x" } }],
	stopReason: "error",
	errorMessage: "OpenAI completions stream stalled while waiting for the next event",
};

const isAssistant = (message: AgentMessage): message is AssistantMessage => message.role === "assistant";
const user = (content: string): AgentMessage => ({ role: "user", content, timestamp: Date.now() });
const assistant = (overrides: Partial<AssistantMessage>): AssistantMessage => ({
	...createAssistantMessage(""),
	content: [],
	...overrides,
});
const abortedBoundary = () =>
	assistant({ content: [{ type: "text", text: "" }], stopReason: "aborted", errorMessage: "Interrupted by user" });

/** Esc during tool execution: the tool-calling turn, its result, then the aborted boundary. */
function interruptedToolTurn(
	name: string,
	args: Record<string, unknown>,
	resultText: string,
	isError = true,
	details?: Record<string, unknown>,
) {
	return [
		assistant({ content: [{ type: "toolCall", id: "call_1", name, arguments: args }], stopReason: "toolUse" }),
		{
			role: "toolResult",
			toolCallId: "call_1",
			toolName: name,
			content: [{ type: "text", text: resultText }],
			isError,
			details,
			timestamp: Date.now(),
		},
		abortedBoundary(),
	] satisfies AgentMessage[];
}

const valueSchema = type({ value: type("string") });
function recordingTool(name: string, executed: string[]): AgentTool<typeof valueSchema, { value: string }> {
	return {
		name,
		label: name,
		description: `${name} tool`,
		parameters: valueSchema,
		async execute(_toolCallId, params) {
			executed.push(params.value);
			return { content: [{ type: "text", text: `ok:${params.value}` }], details: params };
		},
	};
}

function bareTool(name: string, execute: AgentTool["execute"]): AgentTool {
	return { name, label: name, description: `${name} tool`, parameters: type({}), execute };
}

function lastAgentMessage(session: AgentSession): AssistantMessage {
	const message = session.agent.state.messages.at(-1);
	if (message?.role !== "assistant") throw new Error("Expected trailing assistant message");
	return message;
}

type StartOptions = Pick<AgentOptions, "getToolChoice" | "convertToLlm" | "deadline"> & {
	tools?: AgentTool[];
	messages?: AgentMessage[];
	sessionManager?: SessionManager;
};

/** Custom rows a run took as its input before a gate stopped it ahead of its first request, so no answer follows. */
const STARTED_TURN_ROWS = [
	["a rule injection", "ttsr-injection", "Output interrupted: violated user-defined rule."],
	["a background result", "async-result", "Background job bg_1 finished: build ok"],
] as const;

const startedTurnRow = (customType: string, content: string): AgentMessage => ({
	role: "custom",
	customType,
	content,
	display: false,
	attribution: "agent",
	startedTurn: true,
	timestamp: Date.now(),
});

describe("AgentSession manual retry", () => {
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("anthropic", "test-key");
	const modelRegistry = new ModelRegistry(authStorage);
	const sessions: AgentSession[] = [];

	afterEach(async () => {
		for (const session of sessions.splice(0)) await session.dispose();
	});

	afterAll(() => authStorage.close());

	function startSession(
		mock: MockModel,
		{ tools = [], messages = [], sessionManager = SessionManager.inMemory(), ...agentOptions }: StartOptions = {},
	): AgentSession {
		const agent = new Agent({
			getApiKey: requested => `${requested.provider}-test-key`,
			initialState: { model, systemPrompt: ["Test"], tools, messages },
			streamFn: mock.stream,
			...agentOptions,
		});
		const session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({
				"compaction.enabled": false,
				"retry.enabled": false,
				"retry.modelFallback": false,
			}),
			modelRegistry,
			toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
		});
		session.subscribe(() => {});
		sessions.push(session);
		return session;
	}

	async function prompt(session: AgentSession, text: string): Promise<void> {
		await session.prompt(text);
		await session.waitForIdle();
	}

	it("removes only the selected one of two equal failures whose text differs from the stored one", async () => {
		const manager = SessionManager.inMemory();
		const task = { role: "user", content: "retry the latest failure", timestamp: 1 } as const;
		manager.appendMessage(task);
		const failed = assistant({
			content: [{ type: "text", text: "masked partial reply" }],
			stopReason: "error",
			errorMessage: "request failed",
			timestamp: 2,
		});
		const row = startedTurnRow("peer-card", "another turn");
		const firstId = manager.appendMessage(failed);
		manager.appendCustomMessageEntry(
			"peer-card",
			"another turn",
			false,
			undefined,
			"agent",
			3,
			undefined,
			undefined,
			undefined,
			true,
		);
		const selectedId = manager.appendMessage({ ...failed });
		const restored = (entryId: string): PersistedAssistantMessage => ({
			...failed,
			content: [{ type: "text", text: "unmasked partial reply" }],
			[kPersistedSessionEntryId]: entryId,
		});
		const first = restored(firstId);
		const mock = createMockModel({ responses: [{ content: ["recovered"], stopReason: "stop" }] });
		const session = startSession(mock, {
			sessionManager: manager,
			messages: [withLeftOutTurns(task, [first]), withLeftOutTurns(row, [restored(selectedId)])],
		});

		expect(await session.retry()).toBe(true);
		await session.waitForIdle();

		expect(session.agent.state.messages.map(message => getLeftOutTurns(message))).toEqual([
			[first],
			undefined,
			undefined,
		]);
		const marks = manager
			.getBranch()
			.flatMap(entry => (entry.type === "custom" && entry.customType === "retry-replaced-turn" ? [entry.data] : []));
		expect(marks).toEqual([{ entryId: selectedId }]);
		expect(mock.calls).toHaveLength(1);
		expect(lastAgentMessage(session).content).toEqual([{ type: "text", text: "recovered" }]);
	});

	it.each(STARTED_TURN_ROWS)(
		"retries an aborted tool-call turn past %s no answer followed",
		async (_label, customType, content) => {
			const executed: string[] = [];
			const mock = createMockModel({ responses: [{ content: ["retried past the row"], stopReason: "stop" }] });
			const session = startSession(mock, {
				tools: [recordingTool("ask", executed)],
				messages: [
					user("ask me"),
					...interruptedToolTurn("ask", { value: "which?" }, "Ask tool was cancelled by the user"),
					startedTurnRow(customType, content),
				],
			});
			expect(session.hasAbortedToolCallTail).toBe(true);
			await expect(session.retry()).resolves.toBe(true);
			await session.waitForIdle();
			expect(executed).toEqual([]);
			expect(mock.calls).toHaveLength(1);
			expect(
				session.agent.state.messages.map(message =>
					message.role === "custom" ? message.customType : message.role,
				),
			).toEqual(["user", "assistant", "toolResult", customType, "assistant"]);
			expect(lastAgentMessage(session).content).toContainEqual({ type: "text", text: "retried past the row" });
		},
	);

	it.each(STARTED_TURN_ROWS)(
		"retries a stored failed tool-call turn past %s no answer followed, after a reopen",
		async (_label, customType, content) => {
			const mock = createMockModel({
				responses: [stalledWrite, { content: ["recovered past the row"], stopReason: "stop" }],
			});
			const sessionManager = SessionManager.inMemory();
			let session = startSession(mock, { sessionManager });
			await prompt(session, "write before the row");
			sessionManager.appendCustomMessageEntry(
				customType,
				content,
				false,
				undefined,
				"agent",
				Date.now(),
				undefined,
				undefined,
				undefined,
				true,
			);
			const reopenedManager = SessionManager.inMemory();
			reopenedManager.restoreState(sessionManager.captureState());
			await session.dispose();
			const { messages } = reopenedManager.buildSessionContext();
			expect(messages.map(message => message.role)).toEqual(["user", "custom"]);
			session = startSession(mock, { sessionManager: reopenedManager, messages });
			expect(session.hasAbortedToolCallTail).toBe(true);
			await expect(session.retry()).resolves.toBe(true);
			await session.waitForIdle();
			expect(mock.calls).toHaveLength(2);
			expect(lastAgentMessage(session).content).toContainEqual({ type: "text", text: "recovered past the row" });
		},
	);

	it("does not run a batch again whose calls failed on their own, with no turn cut off", async () => {
		const executed: string[] = [];
		const mock = createMockModel();
		const session = startSession(mock, {
			tools: [recordingTool("probe", executed)],
			messages: [
				user("run the probe"),
				...interruptedToolTurn("probe", { value: "again" }, "probe failed").slice(0, 2),
			],
		});
		await expect(session.retry()).resolves.toBe(false);
		await session.waitForIdle();
		expect(executed).toEqual([]);
		expect(mock.calls).toHaveLength(0);
		expect(session.agent.state.messages.map(message => message.role)).toEqual(["user", "assistant", "toolResult"]);
	});

	it.each([
		{
			failure: "a thrown request",
			response: { throw: "manual retry test failure" },
			tail: "assistant",
			aborted: false,
		},
		{ failure: "a mid-tool-call stream stall", response: stalledWrite, tail: "toolResult", aborted: true },
	] satisfies Array<{ failure: string; response: MockResponse; tail: AgentMessage["role"]; aborted: boolean }>)(
		"replaces the turn failed by $failure with a fresh attempt",
		async ({ response, tail, aborted }) => {
			const mock = createMockModel({ responses: [response, { content: ["recovered"], stopReason: "stop" }] });
			const session = startSession(mock);
			await prompt(session, "fail once");

			const messages = session.agent.state.messages;
			expect(messages.at(-1)?.role).toBe(tail);
			expect(messages.findLast(isAssistant)?.stopReason).toBe("error");
			expect(session.hasAbortedToolCallTail).toBe(aborted);

			await expect(session.retry()).resolves.toBe(true);
			await session.waitForIdle();
			expect(mock.calls).toHaveLength(2);
			expect(lastAgentMessage(session).stopReason).toBe("stop");
			expect(lastAgentMessage(session).content).toContainEqual({ type: "text", text: "recovered" });
		},
	);

	it.each(["retry", "new", "clear", "tree"])("handles a pruned refusal before %s", async action => {
		const mock = createMockModel({
			responses: [
				{ content: ["previous answer"], stopReason: "stop" },
				refusal,
				{ content: ["retried answer"], stopReason: "stop" },
			],
		});
		const session = startSession(mock);
		await prompt(session, "first prompt");
		const previousLeaf = session.sessionManager.getLeafId();
		if (!previousLeaf) throw new Error("Expected the previous answer to be persisted");

		await prompt(session, "second prompt");
		expect(session.getLastAssistantMessage()?.stopReason).toBe("error");
		expect(session.agent.state.messages.at(-1)?.role).toBe("user");
		expect(
			session.sessionManager
				.buildSessionContext({ transcript: true })
				.messages.some(message => message.role === "assistant" && message.stopReason === "error"),
		).toBe(false);

		if (action === "retry") {
			await expect(session.retry()).resolves.toBe(true);
			await session.waitForIdle();

			expect(mock.calls).toHaveLength(3);
			const request = mock.calls[2].context.messages;
			expect(request.filter(message => message.role === "user").map(message => message.content)).toEqual([
				[{ type: "text", text: "first prompt" }],
				[{ type: "text", text: "second prompt" }],
			]);
			expect(request.filter(message => message.role === "assistant").map(message => message.content)).toEqual([
				[{ type: "text", text: "previous answer" }],
			]);
			expect(session.getLastAssistantMessage()?.content).toEqual([{ type: "text", text: "retried answer" }]);
		} else if (action === "new") {
			await session.newSession();
		} else if (action === "clear") {
			await session.resetSessionContext();
		} else {
			await session.navigateTree(previousLeaf, { summarize: false });
		}

		await expect(session.retry()).resolves.toBe(false);
		expect(mock.calls).toHaveLength(action === "retry" ? 3 : 2);
	});

	it("prunes a refused turn together with the synthetic results of its unrun tool calls", async () => {
		const mock = createMockModel({
			responses: [
				{
					...refusal,
					content: [{ type: "toolCall", id: "refused-call", name: "read", arguments: { path: "a.txt" } }],
				},
				{ content: ["next answer"], stopReason: "stop" },
			],
		});
		const session = startSession(mock);
		await prompt(session, "refused prompt");
		expect(session.getLastAssistantMessage()?.stopReason).toBe("error");
		expect(session.agent.state.messages.map(message => message.role)).toEqual(["user"]);
		expect(session.hasAbortedToolCallTail).toBe(true);

		await prompt(session, "next prompt");
		expect(mock.calls[1].context.messages.map(message => message.role)).toEqual(["user", "user"]);
		expect(session.hasAbortedToolCallTail).toBe(false);
	});

	it("returns false when the trailing assistant turn succeeded", async () => {
		const mock = createMockModel({ responses: [{ content: ["already done"], stopReason: "stop" }] });
		const session = startSession(mock);
		await prompt(session, "succeed");

		await expect(session.retry()).resolves.toBe(false);
		expect(mock.calls).toHaveLength(1);
		expect(lastAgentMessage(session).content).toContainEqual({ type: "text", text: "already done" });
	});

	it.each([
		{
			tail: "an errored tool result",
			messages: interruptedToolTurn("bash", { command: "ls" }, "aborted"),
			expected: true,
		},
		// The tool completed; the abort only killed the next model call.
		{
			tail: "a completed tool result",
			messages: interruptedToolTurn("bash", { command: "ls" }, "ok", false),
			expected: false,
		},
		{ tail: "no tool activity", messages: [abortedBoundary()], expected: false },
	])("reports hasAbortedToolCallTail=$expected for an aborted boundary after $tail", ({ messages, expected }) => {
		const session = startSession(createMockModel(), { messages: [user("run the tool"), ...messages] });
		expect(session.hasAbortedToolCallTail).toBe(expected);
	});

	it("executes a tool skipped before dispatch instead of re-issuing it via the model", async () => {
		const executed: string[] = [];
		// One response only: the retry must re-run the tool directly, spending the
		// single model call on the continuation after the fresh result.
		const mock = createMockModel({ responses: [{ content: ["done after replay"], stopReason: "stop" }] });
		const session = startSession(mock, {
			tools: [recordingTool("probe", executed)],
			messages: [
				user("run the probe"),
				// Esc landed after the arguments finished streaming but before the tool started.
				...interruptedToolTurn("probe", { value: "again" }, "Execution interrupted", true, {
					__synthetic: true,
					executed: false,
					source: "interrupt_skipped",
				}),
			],
		});

		await expect(session.retry()).resolves.toBe(true);
		await session.waitForIdle();

		expect(executed).toEqual(["again"]);
		expect(mock.calls).toHaveLength(1);
		const messages = session.agent.state.messages;
		expect(messages.map(message => message.role)).toEqual(["user", "assistant", "toolResult", "assistant"]);
		const replayResult = messages[2];
		if (replayResult.role !== "toolResult") throw new Error("Expected replayed tool result");
		expect(replayResult.isError).not.toBe(true);
		expect(replayResult.content).toContainEqual({ type: "text", text: "ok:again" });
		expect(lastAgentMessage(session).content).toContainEqual({ type: "text", text: "done after replay" });
	});

	const probeCall = (id: string, value: string): MockResponse => ({
		content: [{ type: "toolCall", id, name: "probe", arguments: { value } }],
	});

	it.each([
		{
			ending: "the loop aborts after the forced turns",
			// The reminded turn and all three forced turns call `probe` instead.
			failedTurns: [
				probeCall("call_1", "first"),
				probeCall("call_2", "second"),
				probeCall("call_3", "third"),
				probeCall("call_4", "refused"),
			],
		},
		{
			ending: "the forced turn after a refusal fails",
			failedTurns: [
				probeCall("call_1", "refused"),
				{ content: [], stopReason: "error", errorMessage: "invalid_request_error: bad request" },
			],
		},
	] satisfies Array<{ ending: string; failedTurns: MockResponse[] }>)(
		"does not replay a call the soft tool requirement refused when retrying after $ending",
		async ({ failedTurns }) => {
			const executed: string[] = [];
			let pending = true;
			const resolveTool = bareTool("resolve", async () => {
				pending = false;
				return { content: [{ type: "text", text: "resolved" }] };
			});
			const mock = createMockModel({
				responses: [
					...failedTurns,
					{ content: [{ type: "toolCall", id: "call_5", name: "resolve", arguments: {} }] },
					{ content: ["done"], stopReason: "stop" },
				],
			});
			const session = startSession(mock, {
				tools: [recordingTool("probe", executed), resolveTool],
				getToolChoice: () =>
					pending
						? {
								soft: true,
								id: "preview-1",
								toolName: "resolve",
								reminder: [user("Resolve the pending preview.")],
							}
						: undefined,
			});

			await session.prompt("rename the greeting");
			expect(lastAgentMessage(session).stopReason).toBe("error");
			// The turn's last tool results are refusals, not tools that died mid-run, so no retry hint.
			expect(session.hasAbortedToolCallTail).toBe(false);

			await expect(session.retry()).resolves.toBe(true);
			await session.waitForIdle();
			expect(executed).toEqual([]);
			expect(pending).toBe(false);
			expect(lastAgentMessage(session).content).toContainEqual({ type: "text", text: "done" });
		},
	);

	it("retries an aborted tool-call turn past a background-job result folded in after the interrupt (#17266)", async () => {
		const executed: string[] = [];
		const mock = createMockModel({ responses: [{ content: ["retried with job result"], stopReason: "stop" }] });
		// The user cancelled `ask`, then a background job finished while idle and
		// its async-result was folded in behind the aborted boundary.
		const session = startSession(mock, {
			tools: [recordingTool("ask", executed)],
			messages: [
				user("start the job, then ask me"),
				...interruptedToolTurn("ask", { value: "which?" }, "Ask tool was cancelled by the user"),
				{
					role: "custom",
					customType: "async-result",
					content: "Background job bg_1 finished: build ok",
					display: true,
					timestamp: Date.now(),
				},
			],
		});

		expect(session.hasAbortedToolCallTail).toBe(true);
		await expect(session.retry()).resolves.toBe(true);
		await session.waitForIdle();

		// A tool replay would cut the job result out of history; the retry
		// re-attempts the model call with the result still in context instead.
		expect(executed).toEqual([]);
		expect(mock.calls).toHaveLength(1);
		const messages = session.agent.state.messages;
		expect(messages.map(message => message.role)).toEqual(["user", "assistant", "toolResult", "custom", "assistant"]);
		const delivery = messages[3];
		expect(delivery.role === "custom" ? delivery.customType : undefined).toBe("async-result");
		expect(lastAgentMessage(session).content).toContainEqual({ type: "text", text: "retried with job result" });
	});

	it("does not offer or start a retry of the persisted failed tool call before /clear", async () => {
		const mock = createMockModel({ responses: [stalledWrite] });
		const session = startSession(mock);
		await prompt(session, "discard this write");
		expect(session.hasAbortedToolCallTail).toBe(true);

		await session.resetSessionContext();

		expect(session.hasAbortedToolCallTail).toBe(false);
		await expect(session.retry()).resolves.toBe(false);
	});

	it("retries a persisted failed turn after rebuilding provider context", async () => {
		const mock = createMockModel({
			responses: [stalledWrite, { content: ["recovered after session reopen"], stopReason: "stop" }],
		});
		const sessionManager = SessionManager.inMemory();
		const original = startSession(mock, { sessionManager });
		await prompt(original, "write before reopen");
		expect(original.agent.state.messages.findLast(isAssistant)?.stopReason).toBe("error");

		const reopenedManager = SessionManager.inMemory();
		reopenedManager.restoreState(sessionManager.captureState());
		// The failed tool-call turn AND its synthetic tool result both leave provider
		// context: a stranded tool result with no tool_use is rejected by converters.
		const restoredMessages = reopenedManager.buildSessionContext().messages;
		expect(restoredMessages.map(message => message.role)).toEqual(["user"]);
		const transcriptMessages = reopenedManager.buildSessionContext({ transcript: true }).messages;
		expect(transcriptMessages.at(-1)?.role).toBe("toolResult");
		expect(transcriptMessages.findLast(isAssistant)?.stopReason).toBe("error");

		const session = startSession(mock, { sessionManager: reopenedManager, messages: restoredMessages });
		// The tail predicate falls back to the persisted display transcript (mirrors retry()).
		expect(session.hasAbortedToolCallTail).toBe(true);
		await expect(session.retry()).resolves.toBe(true);
		await session.waitForIdle();
		expect(session.agent.state.messages.map(message => message.role)).toEqual(["user", "assistant"]);
		expect(mock.calls).toHaveLength(2);
		expect(lastAgentMessage(session).stopReason).toBe("stop");
		expect(lastAgentMessage(session).content).toContainEqual({
			type: "text",
			text: "recovered after session reopen",
		});
	});

	it("returns a failure only the saved transcript holds as the turn it serves again", async () => {
		const mock = createMockModel({ responses: [stalledWrite, { content: ["recovered"], stopReason: "stop" }] });
		const sessionManager = SessionManager.inMemory();
		await prompt(startSession(mock, { sessionManager }), "write before reopen");
		const reopenedManager = SessionManager.inMemory();
		reopenedManager.restoreState(sessionManager.captureState());
		const restoredMessages = reopenedManager.buildSessionContext().messages;
		const session = startSession(mock, { sessionManager: reopenedManager, messages: restoredMessages });
		// The live context lost the failed turn: only the saved transcript holds it.
		expect(session.agent.state.messages.some(isAssistant)).toBe(false);

		const attempt = await session.retryWithOutcome();

		expect(attempt?.retried.stopReason).toBe("error");
		expect(attempt?.retried.errorMessage).toBe(stalledWrite.errorMessage);
		expect(await attempt?.ended).toEqual({ kind: "reply", reply: lastAgentMessage(session) });
	});

	it("ends with no reply when the attempt is cut before the model answers, though its rewrite copied an earlier reply", async () => {
		const manager = SessionManager.inMemory();
		const task = { role: "user", content: "answer again", timestamp: 1 } as const;
		manager.appendMessage(task);
		const earlier = assistant({
			content: [{ type: "text", text: "EARLIER ANSWER" }],
			stopReason: "stop",
			timestamp: 2,
		});
		manager.appendMessage(earlier);
		const failed = assistant({ stopReason: "error", errorMessage: "named model failed", timestamp: 3 });
		const carried: PersistedAssistantMessage = {
			...failed,
			[kPersistedSessionEntryId]: manager.appendMessage(failed),
		};
		const carrier = withLeftOutTurns(earlier, [carried]);
		const mock = createMockModel({ responses: [{ content: ["too late"], stopReason: "stop" }] });
		// `--max-time` passed before the retry's turn starts.
		const session = startSession(mock, {
			sessionManager: manager,
			messages: [task, carrier],
			deadline: Date.now() - 1,
		});

		const attempt = await session.retryWithOutcome();

		expect(attempt?.retried).toBe(carried);
		expect(await attempt?.ended).toEqual({ kind: "none" });
		expect(mock.calls).toHaveLength(0);
		// Dropping the carried failure put a copy of the earlier reply where it stood; the attempt never settled it.
		const last = session.getLastAssistantMessage();
		expect(last).not.toBe(carrier);
		expect(last?.content).toEqual(earlier.content);
	});

	it("lets an idle aside start a turn after the user resumes an interrupted run with retry", async () => {
		const firstRunStarted = Promise.withResolvers<void>();
		let probeRuns = 0;
		const probeTool = bareTool("probe", async (_toolCallId, _params, signal) => {
			probeRuns++;
			if (probeRuns === 1) {
				// Blocks until the user interrupt aborts it, like a pending `ask`.
				const aborted = Promise.withResolvers<never>();
				signal?.addEventListener("abort", () => aborted.reject(new Error("aborted")), { once: true });
				firstRunStarted.resolve();
				await aborted.promise;
			}
			return { content: [{ type: "text", text: "probed" }] };
		});
		const mock = createMockModel({
			handler: context => {
				const transcript = JSON.stringify(context.messages);
				if (transcript.includes("LATE_ASIDE")) return { content: ["handled late aside"] };
				if (context.messages.at(-1)?.role === "user") {
					return { content: [{ type: "toolCall", name: "probe", arguments: {} }] };
				}
				return { content: ["done after retry"] };
			},
		});
		const session = startSession(mock, { tools: [probeTool], convertToLlm });

		// The user presses Esc while the tool runs, then resumes with /retry.
		const run = session.prompt("run the probe");
		await firstRunStarted.promise;
		await session.abort({ reason: USER_INTERRUPT_LABEL });
		await run.catch(() => {});
		await session.waitForIdle();
		await expect(session.retry()).resolves.toBe(true);
		await session.waitForIdle();
		// The interrupted call may have had effects: retry answers from its result, not by running it again.
		expect(probeRuns).toBe(1);
		expect(lastAgentMessage(session).content).toContainEqual({ type: "text", text: "done after retry" });

		// The resumed run finished; a late aside must wake the agent, not stay folded
		// as if the earlier interrupt were still in effect.
		const dispatched = await session.sendCustomMessage(
			{ customType: "ext-aside", content: "LATE_ASIDE", display: false, attribution: "agent" },
			{ deliverAs: "aside" },
		);
		await session.waitForIdle();

		expect(dispatched).toBe(true);
		expect(mock.calls.filter(call => JSON.stringify(call.context.messages).includes("LATE_ASIDE"))).toHaveLength(1);
		expect(lastAgentMessage(session).content).toContainEqual({ type: "text", text: "handled late aside" });
	});
});
