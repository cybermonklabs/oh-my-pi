import { afterAll, afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { DispatchHold, SimpleStreamOptions, ThinkingContent } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";

const recordToolSchema = type({ value: type("string") });

type Harness = {
	session: AgentSession;
	tempDir: TempDir;
};
type SettingsOverrides = Record<string, unknown>;

const activeHarnesses: Harness[] = [];
const sharedDir = TempDir.createSync("@pi-empty-stop-guard-shared-");
const sharedAuthStorage = await AuthStorage.create(path.join(sharedDir.path(), "auth.db"));
sharedAuthStorage.keys.setRuntime("mock", "test-key");
const sharedModelRegistry = new ModelRegistry(sharedAuthStorage, path.join(sharedDir.path(), "models.yml"));

afterAll(() => {
	using cleanup = new DisposableStack();
	cleanup.defer(() => sharedDir.removeSync());
	cleanup.defer(() => sharedAuthStorage.close());
});

const recordTool: AgentTool<typeof recordToolSchema, { value: string }> = {
	name: "record",
	label: "Record",
	description: "Record a value",
	parameters: recordToolSchema,
	async execute(_toolCallId, params) {
		return {
			content: [{ type: "text", text: `recorded:${params.value}` }],
			details: { value: params.value },
		};
	},
};

function recordCall(value: string, id: string): MockResponse {
	return {
		content: [{ type: "toolCall", id, name: "record", arguments: { value } }],
		stopReason: "toolUse",
	};
}

function emptyStop(): MockResponse {
	return {
		content: [],
		stopReason: "stop",
		usage: { output: 0, cacheRead: 100 },
	};
}

function reportedOutputEmptyStop(reasoningTokens?: number): MockResponse {
	return {
		content: [],
		stopReason: "stop",
		usage: { output: 126, cacheRead: 100, ...(reasoningTokens === undefined ? {} : { reasoningTokens }) },
	};
}

function orphanedToolUseStop(): MockResponse {
	return {
		content: [{ type: "thinking", thinking: "I should call a tool next." }],
		stopReason: "toolUse",
		usage: { output: 1, cacheRead: 100 },
	};
}

function thinkingOnlyStop(): MockResponse {
	return {
		content: [{ type: "thinking", thinking: "I should inspect the next file." }],
		stopReason: "stop",
		usage: { output: 1, cacheRead: 100 },
	};
}

function emptyProviderResponse(): MockResponse {
	return {
		content: [{ type: "thinking", thinking: "I finished reasoning but omitted the final answer." }],
		stopReason: "error",
		errorMessage: "Cloud Code Assist API returned a thought-only response without final output",
	};
}

function signedThinkingOnlyStop(): MockResponse {
	const content: ThinkingContent = { type: "thinking", thinking: "", thinkingSignature: "nonempty" };
	return {
		content: [content],
		stopReason: "stop",
		usage: { output: 1, cacheRead: 100 },
	};
}

async function createHarness(
	responses: MockResponse[],
	settingsOverrides: SettingsOverrides = {},
	options: {
		persistSession?: boolean;
		extensionRunner?: ExtensionRunner;
		provider?: string;
		id?: string;
		/** False: the stream function reads no dispatch hold, as an extension's own SDK or a native bridge does. */
		reportsDispatch?: boolean;
	} = {},
): Promise<Harness & { mock: MockModel }> {
	const tempDir = TempDir.createSync("@pi-empty-stop-guard-");
	const authStorage = sharedAuthStorage;

	const mock = createMockModel({ provider: options.provider, id: options.id, responses });
	authStorage.keys.setRuntime(mock.provider, "test-key");
	const modelRegistry = sharedModelRegistry;
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"retry.enabled": false,
		"todo.enabled": false,
		"todo.eager": "default",
		"todo.reminders": false,
		...settingsOverrides,
	});
	settings.setModelRole("default", `${mock.provider}/${mock.id}`);

	const sessionManager = options.persistSession
		? SessionManager.create(tempDir.path(), tempDir.path())
		: SessionManager.inMemory(tempDir.path());
	const tools = [recordTool as AgentTool];
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: {
			model: mock,
			systemPrompt: ["Test"],
			tools,
			messages: [],
		},
		convertToLlm,
		// As a transport does: the request goes out past the loop's hold, which hears of it, before the model answers.
		// That is the evidence a run's request left, and only a run with it takes a retry attempt over: an empty stop's
		// continuation carries the attempt it continues that way.
		streamFn: (requestedModel, context, streamOptions?: SimpleStreamOptions) => {
			(streamOptions?.beforeDispatch as DispatchHold | undefined)?.onDispatch?.();
			return mock.stream(requestedModel, context, streamOptions);
		},
	});

	// A stream function that reads no hold (an extension's own SDK, a native bridge) reports nothing: a continuation an
	// end schedules still gives its run the open retry attempt, so every empty-stop row holds both ways.
	if (options.reportsDispatch === false) {
		agent.streamFn = (model, context, streamOptions) => mock.stream(model, context, streamOptions);
	}

	const session = new AgentSession({
		agent,
		sessionManager,
		settings,
		modelRegistry,
		toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
		extensionRunner: options.extensionRunner,
	});
	const harness = { session, tempDir };
	activeHarnesses.push(harness);
	return { ...harness, mock };
}

/**
 * A transport that reports its dispatch, and a stream function that reports nothing (an extension's own SDK, a native
 * bridge). An empty stop carries no output, so only the first gives a run evidence that its request left.
 */
const STREAM_KINDS = [
	["a stream that reports its dispatch", true],
	["a stream that reports no dispatch", false],
] as const;

/** The reasoning share of an empty stop's reported output: none reported, part of it, all of it. */
const REASONING_USAGES = [
	["unknown reasoning usage", undefined],
	["partial reasoning usage", 42],
	["reasoning-only usage", 126],
] as const;

type RetryEndSummary = { success: boolean; attempt: number; finalError: unknown };

/** The end of the open attempt the empty stop cap closes: the attempt the 503 began. */
const CAP_ENDS_ATTEMPT: RetryEndSummary[] = [
	{ success: false, attempt: 1, finalError: expect.stringContaining("empty stop") },
];

/**
 * A reply a retry's run can end on that its end answers with a continuation carrying on the turn, and the retry ends
 * published once that continuation's run hits the empty stop cap. A malformed call and a stream that stalled after its
 * text rendered are failures: the end hands the open attempt on, and the cap ends that attempt once. A stop that holds
 * only signed thinking (unexpected-stop recovery) has output, so it answers the attempt at its message_end: the attempt
 * ends as recovered, and the cap, with no attempt open, publishes an end of its own (its attempt is the cap's count).
 */
const CARRY_ON_REPLIES: ReadonlyArray<readonly [string, MockResponse, RetryEndSummary[]]> = [
	[
		"malformed-call",
		{
			content: ["```call:default_api:record{value:alpha}```"],
			stopReason: "error",
			errorMessage: "Generation failed with finish reason: MALFORMED_FUNCTION_CALL",
		},
		CAP_ENDS_ATTEMPT,
	],
	[
		"stream-stall",
		{
			content: ["Here is the first half of the answ"],
			stopReason: "error",
			errorMessage: "Anthropic stream stalled while waiting for the next event",
		},
		CAP_ENDS_ATTEMPT,
	],
	[
		"unexpected-stop",
		signedThinkingOnlyStop(),
		[
			{ success: true, attempt: 1, finalError: undefined },
			{ success: false, attempt: 3, finalError: expect.stringContaining("empty stop") },
		],
	],
];

function assistantText(messages: AgentMessage[]): string {
	return messages
		.filter((message): message is Extract<AgentMessage, { role: "assistant" }> => message.role === "assistant")
		.flatMap(message => message.content.flatMap(content => (content.type === "text" ? [content.text] : [])))
		.join("\n");
}

function emptyAssistantStops(messages: AgentMessage[]): AgentMessage[] {
	return messages.filter(
		message =>
			message.role === "assistant" &&
			message.stopReason === "stop" &&
			!message.content.some(content => {
				if (content.type === "text") return content.text.trim().length > 0;
				return content.type === "toolCall";
			}),
	);
}
function reminderMessages(messages: AgentMessage[]): AgentMessage[] {
	const isEmptyStopRetryReminder = (text: string): boolean =>
		text.includes("<system-reminder>") || text.includes("<system-injection>");

	return messages.filter(message => {
		if (message.role !== "developer") return false;
		return typeof message.content === "string"
			? isEmptyStopRetryReminder(message.content)
			: message.content.some(content => content.type === "text" && isEmptyStopRetryReminder(content.text));
	});
}

async function expectPromptCompletes(prompt: Promise<boolean>): Promise<void> {
	await withTimeout(prompt, 1_000, "Expected session prompt to settle after empty-stop retry cap");
}

// Every harness is disposed and its directory removed, also when another cleanup throws; mocks are restored last.
// A saga that spent its retries cools its route in the shared registry; no later test inherits that cooldown.
afterEach(async () => {
	await using cleanup = new AsyncDisposableStack();
	cleanup.defer(() => {
		vi.restoreAllMocks();
	});
	cleanup.defer(() => sharedModelRegistry.clearSuppressedSelectors());
	for (const harness of activeHarnesses.splice(0)) {
		cleanup.defer(() => harness.tempDir.removeSync());
		cleanup.defer(() => harness.session.dispose());
	}
}, 30_000);

describe("AgentSession empty stop guard", () => {
	it.each(STREAM_KINDS)(
		"retries an empty assistant stop after a tool result (%s)",
		async (_label, reportsDispatch) => {
			const { session, mock } = await createHarness(
				[
					recordCall("alpha", "call-record-alpha"),
					emptyStop(),
					{ content: ["finished after retry"], stopReason: "stop" },
				],
				{},
				{ reportsDispatch },
			);

			await session.prompt("record alpha");
			await session.waitForIdle();

			expect(mock.calls).toHaveLength(3);
			expect(assistantText(session.agent.state.messages)).toContain("finished after retry");
			expect(emptyAssistantStops(session.agent.state.messages)).toHaveLength(0);
			expect(reminderMessages(session.agent.state.messages)).toHaveLength(1);

			const activeBranchMessages = session.sessionManager
				.getBranch()
				.filter(entry => entry.type === "message")
				.map(entry => entry.message as AgentMessage);
			expect(emptyAssistantStops(activeBranchMessages)).toHaveLength(0);
			// A discarded empty stop stays in the journal off the active branch, and a
			// branch marker appended after it selects its parent: the loader rebuilds
			// the leaf from the last physical entry, so the stop cannot resurface as the
			// active leaf on reload even if the process is killed before the recovery
			// turn lands.
			const journal = session.sessionManager.getEntries();
			const stopIndex = journal.findIndex(
				entry => entry.type === "message" && emptyAssistantStops([entry.message as AgentMessage]).length === 1,
			);
			expect(stopIndex).toBeGreaterThanOrEqual(0);
			expect(journal.slice(stopIndex + 1)).toContainEqual(
				expect.objectContaining({
					type: "branch_summary",
					details: { kind: "discarded-entry-branch", discardedEntryId: journal[stopIndex]?.id },
				}),
			);
		},
		15_000,
	);

	it.each(STREAM_KINDS)(
		"retries a tool-use stop that has no tool call or text (%s)",
		async (_label, reportsDispatch) => {
			const { session, mock } = await createHarness(
				[
					recordCall("orphan", "call-record-orphan"),
					orphanedToolUseStop(),
					{ content: ["finished after orphaned tool-use retry"], stopReason: "stop" },
				],
				{},
				{ reportsDispatch },
			);

			await session.prompt("record orphan");
			await session.waitForIdle();

			expect(mock.calls).toHaveLength(3);
			expect(assistantText(session.agent.state.messages)).toContain("finished after orphaned tool-use retry");
			expect(reminderMessages(session.agent.state.messages)).toHaveLength(1);
		},
	);

	it.each(STREAM_KINDS)("retries a stop that only contains thinking (%s)", async (_label, reportsDispatch) => {
		const { session, mock } = await createHarness(
			[
				recordCall("thinking", "call-record-thinking"),
				thinkingOnlyStop(),
				{ content: ["finished after thinking-only retry"], stopReason: "stop" },
			],
			{},
			{ reportsDispatch },
		);

		await session.prompt("record thinking");
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(3);
		expect(assistantText(session.agent.state.messages)).toContain("finished after thinking-only retry");
		expect(reminderMessages(session.agent.state.messages)).toHaveLength(1);
		expect(emptyAssistantStops(session.agent.state.messages)).toHaveLength(0);
	});

	it.each(STREAM_KINDS)(
		"continues with an output reminder after a Cloud Code Assist empty response (%s)",
		async (_label, reportsDispatch) => {
			const { session, mock } = await createHarness(
				[emptyProviderResponse(), { content: ["finished after provider-empty retry"], stopReason: "stop" }],
				{},
				{ reportsDispatch },
			);

			await session.prompt("finish the response");
			await session.waitForIdle();

			expect(mock.calls).toHaveLength(2);
			expect(assistantText(session.agent.state.messages)).toContain("finished after provider-empty retry");
			expect(reminderMessages(session.agent.state.messages)).toHaveLength(1);
			expect(
				session.agent.state.messages.some(
					message => message.role === "assistant" && message.stopReason === "error",
				),
			).toBe(false);
		},
	);

	it.each(STREAM_KINDS)(
		"caps provider-empty recovery without consuming generic retries and accepts the next prompt (%s)",
		async (_label, reportsDispatch) => {
			mockSchedulerWaitWithClock();
			const { session, mock } = await createHarness(
				[emptyProviderResponse(), emptyProviderResponse(), emptyProviderResponse(), emptyProviderResponse()],
				{
					"retry.enabled": true,
					"retry.baseDelayMs": 5,
					"retry.maxDelayMs": 5_000,
					"retry.maxRetries": 2,
				},
				{ reportsDispatch },
			);
			const retryStartEvents: Array<Extract<AgentSessionEvent, { type: "auto_retry_start" }>> = [];
			const retryEndEvents: Array<Extract<AgentSessionEvent, { type: "auto_retry_end" }>> = [];
			session.subscribe(event => {
				if (event.type === "auto_retry_start") retryStartEvents.push(event);
				if (event.type === "auto_retry_end") retryEndEvents.push(event);
			});

			await expectPromptCompletes(session.prompt("finish the response after reasoning"));
			await session.waitForIdle();

			expect(mock.calls).toHaveLength(4);
			expect(reminderMessages(session.agent.state.messages)).toHaveLength(3);
			expect(retryStartEvents).toHaveLength(0);
			expect(retryEndEvents).toHaveLength(1);
			expect(retryEndEvents[0]).toMatchObject({
				type: "auto_retry_end",
				success: false,
				attempt: 3,
			});
			expect(retryEndEvents[0]?.finalError).toContain("no final output");
			expect(session.isRetrying).toBe(false);
			expect(session.retryAttempt).toBe(0);

			mock.push({ content: ["fresh final answer"], stopReason: "stop" });
			await expectPromptCompletes(session.prompt("continue"));
			await session.waitForIdle();

			expect(mock.calls).toHaveLength(5);
			expect(retryEndEvents).toHaveLength(1);
			expect(session.isRetrying).toBe(false);
			expect(assistantText(session.agent.state.messages)).toContain("fresh final answer");
		},
	);

	it.each(STREAM_KINDS)(
		"keeps a signed thinking-only stop instead of discarding it as empty (%s)",
		async (_label, reportsDispatch) => {
			// Unexpected-stop recovery owns signed thinking-only stops; disable it so
			// only the empty-stop guard decides the turn.
			const { session, mock } = await createHarness(
				[signedThinkingOnlyStop(), { content: ["must not be requested"], stopReason: "stop" }],
				{ "features.unexpectedStopDetection": "none" },
				{ reportsDispatch },
			);

			await session.prompt("finish with signed thinking");
			await session.waitForIdle();

			expect(mock.calls).toHaveLength(1);
			expect(reminderMessages(session.agent.state.messages)).toHaveLength(0);
			expect(session.agent.state.messages.at(-1)?.role).toBe("assistant");
		},
	);

	it.each(STREAM_KINDS)(
		"removes orphaned tool-use stops even when retry cap is hit (%s)",
		async (_label, reportsDispatch) => {
			const { session, mock } = await createHarness(
				[
					recordCall("gamma", "call-record-gamma"),
					orphanedToolUseStop(),
					orphanedToolUseStop(),
					orphanedToolUseStop(),
					orphanedToolUseStop(),
				],
				{},
				{ reportsDispatch },
			);
			await session.prompt("record gamma");
			await session.waitForIdle();
			expect(mock.calls).toHaveLength(5);
			expect(reminderMessages(session.agent.state.messages)).toHaveLength(3);
			const activeBranchMessages = session.sessionManager
				.getBranch()
				.filter(entry => entry.type === "message")
				.map(entry => entry.message as AgentMessage);
			const orphanedToolUseStops = activeBranchMessages.filter(
				message =>
					message.role === "assistant" &&
					message.stopReason === "toolUse" &&
					!message.content.some(content => content.type === "toolCall"),
			);
			expect(orphanedToolUseStops).toHaveLength(0);
		},
	);
	it.each(STREAM_KINDS)(
		"caps empty stop retries at three attempts and discards the final empty turn (%s)",
		async (_label, reportsDispatch) => {
			const { session, mock } = await createHarness(
				[recordCall("beta", "call-record-beta"), emptyStop(), emptyStop(), emptyStop(), emptyStop()],
				{},
				{ reportsDispatch },
			);

			await session.prompt("record beta");
			await session.waitForIdle();

			expect(mock.calls).toHaveLength(5);
			expect(reminderMessages(session.agent.state.messages)).toHaveLength(3);
			expect(emptyAssistantStops(session.agent.state.messages)).toHaveLength(0);

			const activeBranchMessages = session.sessionManager
				.getBranch()
				.filter(entry => entry.type === "message")
				.map(entry => entry.message as AgentMessage);
			expect(emptyAssistantStops(activeBranchMessages)).toHaveLength(0);

			// The loader reconstructs the active branch from the last physical journal
			// entry. Each empty stop stays in the journal off the branch, and a marker
			// appended after it durably selects its parent, so reload cannot reactivate
			// a discarded turn.
			const journalMessages = session.sessionManager
				.getEntries()
				.filter(entry => entry.type === "message")
				.map(entry => entry.message as AgentMessage);
			expect(emptyAssistantStops(journalMessages)).toHaveLength(4);
			const lastJournalEntry = session.sessionManager.getEntries().at(-1);
			// The cap sets its error on the last stop after the session recorded that stop, so the marker records the error.
			expect(lastJournalEntry).toMatchObject({
				type: "branch_summary",
				summary: "",
				details: { kind: "discarded-entry-branch", errorMessage: expect.stringContaining("after retry cap") },
			});
		},
		15_000,
	);

	it.each(STREAM_KINDS)(
		"does not revive capped empty responses through pending todo reminders (%s)",
		async (_label, reportsDispatch) => {
			const { session, mock } = await createHarness(
				[
					emptyStop(),
					emptyStop(),
					emptyStop(),
					emptyStop(),
					{ content: ["Which task should I resume?"], stopReason: "stop" },
				],
				{ "todo.enabled": true, "todo.reminders": true, "todo.remindersMax": 3 },
				{ reportsDispatch },
			);
			session.setTodoPhases([
				{ name: "Work", tasks: [{ content: "Finish the pending change", status: "in_progress" }] },
			]);
			const retryEnds: Array<Extract<AgentSessionEvent, { type: "auto_retry_end" }>> = [];
			const todoReminders: Array<Extract<AgentSessionEvent, { type: "todo_reminder" }>> = [];
			session.subscribe(event => {
				if (event.type === "auto_retry_end") retryEnds.push(event);
				if (event.type === "todo_reminder") todoReminders.push(event);
			});

			await expectPromptCompletes(session.prompt("continue the pending task"));
			await session.waitForIdle();

			expect(mock.calls).toHaveLength(4);
			expect(retryEnds).toEqual([expect.objectContaining({ success: false, attempt: 3 })]);
			expect(todoReminders).toEqual([]);

			await session.prompt("I am ready to resume");
			await session.waitForIdle();
			expect(mock.calls).toHaveLength(5);
		},
	);

	it.each(STREAM_KINDS)(
		"discards the capped empty stop durably without waiting on a stalled message_end hook (%s)",
		async (_label, reportsDispatch) => {
			const releaseMessageEnd = Promise.withResolvers<void>();
			const finalMessageEndEntered = Promise.withResolvers<void>();
			let assistantMessageEnds = 0;
			const extensionRunner = {
				hasHandlers: vi.fn((eventType: string) => eventType === "message_end"),
				emitBeforeAgentStart: vi.fn(async () => undefined),
				emit: vi.fn(async (event: { type: string; message?: AgentMessage }) => {
					if (event.type !== "message_end" || event.message?.role !== "assistant") return undefined;
					assistantMessageEnds++;
					if (assistantMessageEnds !== 4) return undefined;
					finalMessageEndEntered.resolve();
					await releaseMessageEnd.promise;
					return undefined;
				}),
			} as unknown as ExtensionRunner;
			const { session } = await createHarness(
				[emptyStop(), emptyStop(), emptyStop(), emptyStop()],
				{},
				{ extensionRunner, reportsDispatch },
			);

			// Persistence and the capped-stop cleanup run in emission order and must not
			// be owned by extension listeners: a held message_end hook cannot stall the
			// prompt, and the discard already waited for the final turn's persistence.
			const prompt = session.prompt("answer while the final hook is held");
			await finalMessageEndEntered.promise;
			await withTimeout(prompt, 2_000, "Prompt stalled behind a held message_end hook");
			const activeBranchMessages = session.sessionManager
				.getBranch()
				.filter(entry => entry.type === "message")
				.map(entry => entry.message as AgentMessage);
			expect(emptyAssistantStops(activeBranchMessages)).toHaveLength(0);
			expect(session.sessionManager.getEntries().at(-1)).toMatchObject({
				type: "branch_summary",
				details: { kind: "discarded-entry-branch" },
			});

			releaseMessageEnd.resolve();
			await session.waitForIdle();
			const settledBranchMessages = session.sessionManager
				.getBranch()
				.filter(entry => entry.type === "message")
				.map(entry => entry.message as AgentMessage);
			expect(emptyAssistantStops(settledBranchMessages)).toHaveLength(0);
		},
	);

	it.each(STREAM_KINDS)(
		"does not let a capped empty stop anchor the next context estimate (%s)",
		async (_label, reportsDispatch) => {
			const billedEmptyStops = Array.from({ length: 4 }, (): MockResponse => ({
				content: [],
				stopReason: "stop",
				usage: { input: 172_000, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 172_001 },
			}));
			const { session, mock } = await createHarness(billedEmptyStops, {}, { reportsDispatch });

			await expectPromptCompletes(session.prompt("answer from compacted context"));
			await session.waitForIdle();

			expect(mock.calls).toHaveLength(4);
			expect(session.getContextUsage()?.tokens).toBeLessThan(10_000);
			expect(emptyAssistantStops(session.agent.state.messages)).toHaveLength(0);
		},
	);

	it.each(STREAM_KINDS)(
		"emits failed auto-retry end when repeated empty stops exhaust the retry cap (%s)",
		async (_label, reportsDispatch) => {
			const { session, mock } = await createHarness(
				[emptyStop(), emptyStop(), emptyStop(), emptyStop()],
				{},
				{ reportsDispatch },
			);
			const retryEndEvents: Array<Extract<AgentSessionEvent, { type: "auto_retry_end" }>> = [];
			session.subscribe(event => {
				if (event.type === "auto_retry_end") {
					retryEndEvents.push(event);
				}
			});

			await expectPromptCompletes(session.prompt("answer without tools"));
			await session.waitForIdle();

			expect(mock.calls).toHaveLength(4);
			expect(retryEndEvents).toHaveLength(1);
			expect(retryEndEvents[0]).toMatchObject({
				type: "auto_retry_end",
				success: false,
				attempt: 3,
			});
		},
	);

	it.each(
		REASONING_USAGES.flatMap(([usage, reasoningTokens]) =>
			STREAM_KINDS.map(([label, reportsDispatch]) => [usage, label, reasoningTokens, reportsDispatch] as const),
		),
	)(
		"reports capped empty-stop diagnostics without inventing a cause for %s (%s)",
		async (_usage, _label, reasoningTokens, reportsDispatch) => {
			const { session } = await createHarness(
				Array.from({ length: 4 }, () => reportedOutputEmptyStop(reasoningTokens)),
				{},
				{ reportsDispatch },
			);
			const retryEndEvents: Array<Extract<AgentSessionEvent, { type: "auto_retry_end" }>> = [];
			session.subscribe(event => {
				if (event.type === "auto_retry_end") retryEndEvents.push(event);
			});

			await expectPromptCompletes(session.prompt("answer without tools"));
			await session.waitForIdle();

			expect(retryEndEvents).toEqual([expect.objectContaining({ success: false, attempt: 3 })]);
			const diagnostic = retryEndEvents[0]?.finalError ?? "";
			if (reasoningTokens === 126) {
				expect(diagnostic).toContain("/shake images");
				expect(diagnostic).not.toContain("provider reported");
			} else {
				expect(diagnostic).toContain("126 output tokens");
				expect(diagnostic).not.toContain("/shake images");
				if (reasoningTokens === undefined) {
					expect(diagnostic).not.toContain("reasoning tokens");
				} else {
					expect(diagnostic).toContain("42 reasoning tokens");
				}
			}
			expect(diagnostic).not.toMatch(/filter|dropped|generated and/i);
		},
	);

	it.each(STREAM_KINDS)(
		"ends auto-retry state when empty stop retries hit the cap (%s)",
		async (_label, reportsDispatch) => {
			mockSchedulerWaitWithClock();
			const { session, mock } = await createHarness(
				[
					{ throw: "503 service unavailable: overloaded_error" },
					emptyStop(),
					emptyStop(),
					emptyStop(),
					emptyStop(),
				],
				{
					"retry.enabled": true,
					"retry.baseDelayMs": 5,
					"retry.maxDelayMs": 5_000,
					"retry.maxRetries": 2,
				},
				{ reportsDispatch },
			);
			const retryStartEvents: Array<Extract<AgentSessionEvent, { type: "auto_retry_start" }>> = [];
			const retryEndEvents: Array<Extract<AgentSessionEvent, { type: "auto_retry_end" }>> = [];
			session.subscribe(event => {
				if (event.type === "auto_retry_start") {
					retryStartEvents.push(event);
				}
				if (event.type === "auto_retry_end") {
					retryEndEvents.push(event);
				}
			});

			await expectPromptCompletes(session.prompt("recover from transient error"));
			await session.waitForIdle();

			expect(mock.calls).toHaveLength(5);
			expect(session.isRetrying).toBe(false);
			expect(session.retryAttempt).toBe(0);
			expect(retryStartEvents).toHaveLength(1);
			expect(retryStartEvents[0]?.attempt).toBe(1);
			expect(retryEndEvents.filter(event => event.success)).toEqual([]);
			expect(retryEndEvents).toHaveLength(1);
			expect(retryEndEvents[0]).toMatchObject({
				type: "auto_retry_end",
				success: false,
				attempt: 1,
			});
			expect(retryEndEvents[0]?.finalError).toContain("empty stop");
			expect(reminderMessages(session.agent.state.messages)).toHaveLength(3);
			expect(emptyAssistantStops(session.agent.state.messages)).toHaveLength(0);

			mock.push({ content: ["fresh unrelated success"], stopReason: "stop" });
			await session.prompt("start unrelated turn after cap");
			await session.waitForIdle();

			expect(mock.calls).toHaveLength(6);
			expect(retryEndEvents).toHaveLength(1);
			expect(session.isRetrying).toBe(false);
			expect(session.retryAttempt).toBe(0);
			expect(assistantText(session.agent.state.messages)).toContain("fresh unrelated success");

			mock.push({ throw: "503 service unavailable: overloaded_error" });
			mock.push({ content: ["fresh retry success"], stopReason: "stop" });
			await expectPromptCompletes(session.prompt("recover with fresh retry budget"));
			await session.waitForIdle();

			expect(mock.calls).toHaveLength(8);
			expect(retryStartEvents).toHaveLength(2);
			expect(retryStartEvents[1]?.attempt).toBe(1);
			expect(retryEndEvents).toHaveLength(2);
			expect(retryEndEvents[1]).toMatchObject({
				type: "auto_retry_end",
				success: true,
				attempt: 1,
			});
			expect(session.isRetrying).toBe(false);
			expect(session.retryAttempt).toBe(0);
		},
	);

	it.each(STREAM_KINDS)(
		"preserves auto-retry budget across empty stop continuations (%s)",
		async (_label, reportsDispatch) => {
			mockSchedulerWaitWithClock();
			const { session, mock } = await createHarness(
				[
					{ throw: "503 service unavailable: overloaded_error" },
					emptyStop(),
					{ throw: "503 service unavailable: overloaded_error" },
					{ throw: "503 service unavailable: overloaded_error" },
				],
				{
					"retry.enabled": true,
					"retry.baseDelayMs": 5,
					"retry.maxDelayMs": 5_000,
					"retry.maxRetries": 2,
				},
				{ reportsDispatch },
			);
			const retryEndEvents: Array<Extract<AgentSessionEvent, { type: "auto_retry_end" }>> = [];
			session.subscribe(event => {
				if (event.type === "auto_retry_end") {
					retryEndEvents.push(event);
				}
			});

			await expectPromptCompletes(session.prompt("recover without replenishing retries"));
			await session.waitForIdle();

			expect(mock.calls).toHaveLength(4);
			expect(retryEndEvents.filter(event => event.success)).toEqual([]);
			expect(retryEndEvents).toHaveLength(1);
			expect(retryEndEvents[0]).toMatchObject({
				type: "auto_retry_end",
				success: false,
				attempt: 2,
			});
			expect(session.isRetrying).toBe(false);
			expect(reminderMessages(session.agent.state.messages)).toHaveLength(1);
		},
	);

	// The retry's run ends on a reply its end answers with a continuation that carries on the turn; the continuation's
	// run then gets empty stops up to the cap. When the end handed the open attempt on, that run takes it whether or not
	// its request reports that it left, so the cap ends the attempt once.
	it.each(
		CARRY_ON_REPLIES.flatMap(([continuation, reply, ends]) =>
			STREAM_KINDS.map(([label, reportsDispatch]) => [continuation, label, reply, ends, reportsDispatch] as const),
		),
	)(
		"publishes each retry end once when a %s continuation's run hits the empty stop cap (%s)",
		async (_continuation, _label, reply, ends, reportsDispatch) => {
			mockSchedulerWaitWithClock();
			const { session, mock } = await createHarness(
				[
					{ throw: "503 service unavailable: overloaded_error" },
					reply,
					emptyStop(),
					emptyStop(),
					emptyStop(),
					emptyStop(),
				],
				{
					"retry.enabled": true,
					"retry.baseDelayMs": 5,
					"retry.maxDelayMs": 5_000,
					"retry.maxRetries": 2,
				},
				{ reportsDispatch },
			);
			const retryEndEvents: Array<Extract<AgentSessionEvent, { type: "auto_retry_end" }>> = [];
			session.subscribe(event => {
				if (event.type === "auto_retry_end") retryEndEvents.push(event);
			});

			await expectPromptCompletes(session.prompt("recover from transient error"));
			await session.waitForIdle();

			expect(mock.calls).toHaveLength(6);
			const ended: RetryEndSummary[] = retryEndEvents.map(event => ({
				success: event.success,
				attempt: event.attempt,
				finalError: event.finalError,
			}));
			expect(ended).toEqual(ends);
			expect(session.isRetrying).toBe(false);
			expect(session.retryAttempt).toBe(0);
		},
	);

	// A length stop that delivered nothing, below the compaction threshold, is sent again (the incomplete-retry
	// continuation the end's maintenance schedules). A length stop with no output does not answer the open attempt, so
	// the end hands it on; the continuation's run then gets empty stops up to the cap, and the cap ends that attempt
	// once, whether or not the run's request reports that it left.
	it.each(STREAM_KINDS)(
		"publishes each retry end once when an incomplete-retry continuation's run hits the empty stop cap (%s)",
		async (_label, reportsDispatch) => {
			mockSchedulerWaitWithClock();
			const { session, mock } = await createHarness(
				[
					{ throw: "503 service unavailable: overloaded_error" },
					{ content: [], stopReason: "length", usage: { output: 0, cacheRead: 100 } },
					emptyStop(),
					emptyStop(),
					emptyStop(),
					emptyStop(),
				],
				{
					"retry.enabled": true,
					"retry.baseDelayMs": 5,
					"retry.maxDelayMs": 5_000,
					"retry.maxRetries": 2,
					"compaction.enabled": true,
					"compaction.methodOrder": ["shake"],
					"contextPromotion.enabled": false,
				},
				{ reportsDispatch },
			);
			const retryEndEvents: Array<Extract<AgentSessionEvent, { type: "auto_retry_end" }>> = [];
			session.subscribe(event => {
				if (event.type === "auto_retry_end") retryEndEvents.push(event);
			});

			await expectPromptCompletes(session.prompt("recover from transient error"));
			await session.waitForIdle();

			const ended: RetryEndSummary[] = retryEndEvents.map(event => ({
				success: event.success,
				attempt: event.attempt,
				finalError: event.finalError,
			}));
			expect(mock.calls).toHaveLength(6);
			expect(ended).toEqual(CAP_ENDS_ATTEMPT);
			expect(session.isRetrying).toBe(false);
			expect(session.retryAttempt).toBe(0);
		},
	);

	it.each(STREAM_KINDS)(
		"preserves Codex commentary when discarding a colliding empty final stop (%s)",
		async (_label, reportsDispatch) => {
			const timestamp = 1_725_287_000_000;
			vi.spyOn(Date, "now").mockReturnValue(timestamp);
			const commentary = "Codex commentary before the empty final answer.";
			const recovered = "Recovered after the empty final-answer retry.";
			const { session, mock } = await createHarness(
				[{ content: [commentary], stopReason: "stop" }, emptyStop(), { content: [recovered], stopReason: "stop" }],
				{},
				{ provider: "openai-codex", id: "gpt-5.5-codex", reportsDispatch },
			);

			await session.prompt("produce commentary");
			await session.waitForIdle();
			// Persisted identity must win regardless of branch enumeration order. The
			// coarse matcher otherwise selects the commentary when it is encountered first.
			const getBranchView = session.sessionManager.getBranchView.bind(session.sessionManager);
			const branchSpy = vi
				.spyOn(session.sessionManager, "getBranchView")
				.mockImplementation(() => getBranchView().slice().reverse());
			await session.followUp("continue after commentary");
			await session.waitForIdle();
			branchSpy.mockRestore();

			const assistantTexts = (messages: AgentMessage[]): string[] =>
				messages
					.filter(
						(message): message is Extract<AgentMessage, { role: "assistant" }> => message.role === "assistant",
					)
					.flatMap(message => message.content.flatMap(block => (block.type === "text" ? [block.text] : [])));

			expect(mock.calls).toHaveLength(3);
			expect(assistantTexts(session.agent.state.messages)).toEqual([commentary, recovered]);
			expect(emptyAssistantStops(session.agent.state.messages)).toHaveLength(0);

			const persistedMessages = session.sessionManager
				.getBranch()
				.filter(entry => entry.type === "message")
				.map(entry => entry.message as AgentMessage);
			expect(assistantTexts(persistedMessages)).toEqual([commentary, recovered]);
			expect(emptyAssistantStops(persistedMessages)).toHaveLength(0);
		},
	);

	it.each(STREAM_KINDS)("does not retry normal stop or tool-use turns (%s)", async (_label, reportsDispatch) => {
		const normal = await createHarness([{ content: ["already done"], stopReason: "stop" }], {}, { reportsDispatch });

		await normal.session.prompt("answer normally");
		await normal.session.waitForIdle();

		expect(normal.mock.calls).toHaveLength(1);
		expect(reminderMessages(normal.session.agent.state.messages)).toHaveLength(0);

		const withTool = await createHarness(
			[recordCall("gamma", "call-record-gamma"), { content: ["tool path complete"], stopReason: "stop" }],
			{},
			{ reportsDispatch },
		);

		await withTool.session.prompt("record gamma");
		await withTool.session.waitForIdle();

		expect(withTool.mock.calls).toHaveLength(2);
		expect(reminderMessages(withTool.session.agent.state.messages)).toHaveLength(0);
		expect(assistantText(withTool.session.agent.state.messages)).toContain("tool path complete");
	});
});

/** A newer turn's input, stored while an older failed turn's end waits. */
const NEWER_INPUT = "newer turn's input";

/** A classifier refusal with no content, as a provider's refusal stop leaves it. */
function classifierRefusal(index: number): MockResponse {
	return { content: [], stopReason: "error", stopDetails: { type: "refusal" }, errorMessage: `Refused (${index})` };
}

/** A retry policy's close that writes the failed turn it ends as its record, and the run that reaches it. */
type RetryCloseCase = {
	close: string;
	responses: MockResponse[];
	settings: SettingsOverrides;
	/** The failure (1-based) whose end waits in its first step, the usage record, while the newer input is stored. */
	heldFailure: number;
	/** What the close's `auto_retry_end` reports. */
	finalError: string;
	/** Text only the closing failure's record carries. */
	record: string;
	/** Arranged once the session exists, before the prompt. */
	arrange?: (session: AgentSession) => void;
};

// Each retry close that writes its failed turn (`record.terminalTurn`) writes it where the deciding end's own messages
// ended, the place read when that end began. A newer turn's input stored while the end waited (its usage step) gets
// no old failure after it, where it would read as the newer turn's outcome: the close never reads the branch's tail
// itself. The control writes the record once, last.
describe("AgentSession retry close records", () => {
	const retry = {
		"retry.enabled": true,
		"retry.baseDelayMs": 5,
		"retry.maxDelayMs": 5_000,
		"retry.modelFallback": false,
	};
	const cases: RetryCloseCase[] = [
		{
			close: "exhausted budget",
			responses: [
				{ throw: "503 service unavailable: overloaded_error (first)" },
				{ throw: "503 service unavailable: overloaded_error (second)" },
				{ content: ["unused"], stopReason: "stop" },
			],
			settings: { ...retry, "retry.maxRetries": 1 },
			heldFailure: 2,
			finalError: "overloaded_error (second)",
			record: "Retry budget exhausted",
		},
		{
			close: "classifier refusal",
			responses: [
				classifierRefusal(1),
				classifierRefusal(2),
				classifierRefusal(3),
				{ content: ["unused"], stopReason: "stop" },
			],
			settings: { ...retry, "retry.maxRetries": 5 },
			heldFailure: 3,
			finalError: "Refused (3)",
			record: "Refused (3)",
		},
		{
			close: "fallback impossible",
			responses: [
				{ throw: "503 service unavailable: overloaded_error (before the hard error)" },
				{ throw: "unrecoverable model quirk (hard)" },
				{ content: ["unused"], stopReason: "stop" },
			],
			settings: {
				...retry,
				"retry.maxRetries": 3,
				"retry.modelFallback": true,
				"retry.fallbackChains": { default: ["openai/gpt-4o-mini"] },
			},
			heldFailure: 2,
			finalError: "(hard)",
			record: "(hard)",
			arrange: () => {
				// The chain's model has no credential: the hard error consults the chain and finds nothing to switch to.
				const getApiKey = sharedModelRegistry.getApiKey.bind(sharedModelRegistry);
				vi.spyOn(sharedModelRegistry, "getApiKey").mockImplementation((model, sessionId) =>
					model.provider === "openai" ? Promise.resolve(undefined) : getApiKey(model, sessionId),
				);
			},
		},
		{
			close: "delay cap",
			responses: [
				{
					throw: '429 {"type":"error","error":{"type":"rate_limit_error","message":"Please try again later."}} retry-after=11180.0005',
				},
			],
			settings: { ...retry, "retry.maxDelayMs": 100, "retry.maxRetries": 3 },
			heldFailure: 1,
			finalError: "exceeds retry.maxDelayMs",
			record: "rate_limit_error",
		},
		{
			close: "local refusal",
			responses: [
				{ throw: "503 service unavailable: overloaded_error (local)" },
				{ content: ["unused"], stopReason: "stop" },
			],
			settings: { ...retry, "retry.maxRetries": 3 },
			heldFailure: 1,
			finalError: "Retry continuation failed locally",
			record: "(local)",
			arrange: session => {
				vi.spyOn(session.agent, "continue").mockRejectedValueOnce(new Error("Unable to start a retry locally"));
			},
		},
	];

	for (const closeCase of cases) {
		for (const newerInput of [false, true]) {
			it(`writes the ${closeCase.close} close's record on its own input (newer input: ${newerInput})`, async () => {
				mockSchedulerWaitWithClock();
				const { session } = await createHarness(closeCase.responses, closeCase.settings, { persistSession: true });
				closeCase.arrange?.(session);
				const ends: string[] = [];
				session.subscribe(event => {
					if (event.type === "auto_retry_end") ends.push(event.finalError ?? "success");
				});
				const entered = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const usage = TurnRecovery.prototype.recordUsageLimitOutcome;
				const failures = new Set<unknown>();
				let held = false;
				vi.spyOn(TurnRecovery.prototype, "recordUsageLimitOutcome").mockImplementation(async function (
					this: TurnRecovery,
					...args: Parameters<TurnRecovery["recordUsageLimitOutcome"]>
				) {
					const [message] = args;
					if (this.currentEnd !== undefined && message.stopReason === "error") {
						failures.add(message);
						if (!held && failures.size === closeCase.heldFailure) {
							held = true;
							// The end reads its place on the persistence tail as it begins: once the writes in flight
							// settle, that read is done, and the input lands after it.
							await session.settleInFlightMessagePersistence();
							entered.resolve();
							await release.promise;
						}
					}
					return usage.apply(this, args);
				});
				const prompt = session.prompt("Recover from the failure.");
				try {
					await withTimeout(entered.promise, 5_000, `The ${closeCase.close} failure's end did not wait`);
					if (newerInput) {
						session.sessionManager.appendMessage({ role: "user", content: NEWER_INPUT, timestamp: Date.now() });
					}
				} finally {
					release.resolve();
					await prompt.catch(() => undefined);
					await session.waitForIdle();
				}
				const stored: string[] = [];
				for (const entry of session.sessionManager.getBranch()) {
					if (entry.type !== "message") continue;
					const { message } = entry;
					if (message.role === "user" && message.content === NEWER_INPUT) stored.push(NEWER_INPUT);
					if (message.role === "assistant") stored.push(`reply: ${message.errorMessage ?? message.stopReason}`);
				}
				const records = stored.filter(row => row.includes(closeCase.record));
				expect({ lastEnd: ends.at(-1), records: records.length, last: stored.at(-1) }).toEqual({
					lastEnd: expect.stringContaining(closeCase.finalError),
					records: newerInput ? 0 : 1,
					last: newerInput ? NEWER_INPUT : records[0],
				});
			});
		}
	}
});

// The empty-stop retry's reminder is a row the journal guards: it is written at its end's own place (the stored
// branch's end once the run's messages were stored, read as the end began), past the dropped empty turn, and that
// place is never read again after an await. A newer turn's input stored while the end waits, before its empty-stop
// handling or while the empty turn's drop waits, would otherwise be read as the reminder's place, and the old reminder
// written after it would read as that newer turn's instruction. The control (no newer input) writes it once.
describe("AgentSession empty-stop reminder place", () => {
	const holds = ["handleEmptyAssistantStop", "dropPersistedAssistantTurnDurably"] as const;
	for (const hold of holds) {
		for (const newerInput of [false, true]) {
			it(`writes no empty-stop reminder after a newer input (held in ${hold}, newer: ${newerInput})`, async () => {
				const { session } = await createHarness(
					[emptyStop(), { content: ["done"], stopReason: "stop" }, { content: ["spare"], stopReason: "stop" }],
					{},
					{ persistSession: true },
				);
				const entered = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				let held = false;
				const original = TurnRecovery.prototype[hold] as (...args: unknown[]) => Promise<unknown>;
				vi.spyOn(TurnRecovery.prototype, hold).mockImplementation(async function (
					this: TurnRecovery,
					...args: unknown[]
				) {
					if (!held) {
						held = true;
						// The end reads its place on the persistence tail as it begins: once the writes in flight
						// settle, that read is done, and the input lands after it.
						await session.settleInFlightMessagePersistence();
						entered.resolve();
						await release.promise;
					}
					return original.apply(this, args);
				} as never);
				const prompt = session.prompt("Answer the question.");
				try {
					await withTimeout(entered.promise, 5_000, `The empty stop's ${hold} did not run`);
					if (newerInput) {
						session.sessionManager.appendMessage({ role: "user", content: NEWER_INPUT, timestamp: Date.now() });
					}
				} finally {
					release.resolve();
					await prompt.catch(() => undefined);
					await session.waitForIdle();
				}
				const stored: string[] = [];
				for (const entry of session.sessionManager.getBranch()) {
					if (entry.type !== "message") continue;
					const { message } = entry;
					if (message.role === "user" && message.content === NEWER_INPUT) stored.push(NEWER_INPUT);
					else if (message.role === "user") stored.push("user");
					else if (message.role === "developer") stored.push("reminder");
					else if (message.role === "assistant") stored.push(`reply: ${message.stopReason}`);
				}
				const newerAt = stored.indexOf(NEWER_INPUT);
				const reminders = stored.filter(row => row === "reminder").length;
				const afterNewer = newerAt < 0 ? [] : stored.slice(newerAt + 1);
				const remindersAfterNewer = afterNewer.filter(row => row === "reminder").length;
				expect({ reminders, remindersAfterNewer, newerStored: newerAt >= 0 }).toEqual({
					reminders: newerInput ? 0 : 1,
					remindersAfterNewer: 0,
					newerStored: newerInput,
				});
			});
		}
	}
});

/** The stored branch's rows in order: inputs, the newer input, reminders, custom prompts, replies (reason, text). */
function storedRows(session: AgentSession): string[] {
	const stored: string[] = [];
	for (const entry of session.sessionManager.getBranch()) {
		if (entry.type === "custom_message") stored.push(`custom: ${entry.customType}`);
		if (entry.type !== "message") continue;
		const { message } = entry;
		if (message.role === "user" && message.content === NEWER_INPUT) stored.push(NEWER_INPUT);
		else if (message.role === "user") stored.push("user");
		else if (message.role === "developer") stored.push("reminder");
		else if (message.role === "assistant") stored.push(`reply: ${message.stopReason}: ${assistantText([message])}`);
	}
	return stored;
}

/**
 * Holds the first call of `TurnRecovery.prototype[method]` until `release`, once the writes in flight are stored (the
 * end has read its place by then), and resolves `entered` as it holds.
 */
function holdFirstCall(
	session: AgentSession,
	method: "handleEmptyAssistantStop" | "dropPersistedAssistantTurn",
): { entered: Promise<void>; release: () => void } {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let held = false;
	const original = TurnRecovery.prototype[method] as (...args: unknown[]) => Promise<unknown>;
	vi.spyOn(TurnRecovery.prototype, method).mockImplementation(async function (this: TurnRecovery, ...args: unknown[]) {
		if (!held) {
			held = true;
			await session.settleInFlightMessagePersistence();
			entered.resolve();
			await release.promise;
		}
		return original.apply(this, args);
	} as never);
	return { entered: entered.promise, release: () => release.resolve() };
}

// An accepted terminal empty stop takes its empty reply and the custom prompt it answered off the stored branch by
// moving the leaf back past them (`RecoveryJournal.moveLeaf`), at the end's own place. A newer turn's input stored
// while the end waits sits after the reply: it stays on the branch, and only the reply and its prompt leave. The
// control (no newer input) takes both off and stores nothing in their place.
describe("AgentSession accepted empty stop place", () => {
	for (const newerInput of [false, true]) {
		it(`keeps a newer input on the branch when an accepted empty stop leaves it (newer: ${newerInput})`, async () => {
			const { session } = await createHarness(
				[emptyStop(), { content: ["spare"], stopReason: "stop" }],
				{},
				{ persistSession: true },
			);
			const hold = holdFirstCall(session, "handleEmptyAssistantStop");
			const sent = session.sendCustomMessage(
				{ customType: "test.accept", content: "Run an accepted empty turn", display: false, attribution: "agent" },
				{ deliverAs: "nextTurn", triggerTurn: true, acceptTerminalEmptyStop: true },
			);
			try {
				await withTimeout(hold.entered, 5_000, "The accepted empty stop's end did not run");
				if (newerInput) {
					session.sessionManager.appendMessage({ role: "user", content: NEWER_INPUT, timestamp: Date.now() });
				}
			} finally {
				hold.release();
				await sent.catch(() => undefined);
				await session.waitForIdle();
			}
			expect(storedRows(session)).toEqual(newerInput ? [NEWER_INPUT] : []);
		});
	}
});

// The length-stop retry's reminder (`SessionMaintenance.checkCompaction`, a `length` stop below the threshold) is
// stored through the recovery journal after the dropped turn, at the end's own place. A newer turn's input stored
// while the drop waits gets no reminder after it. The control (no newer input) stores the reminder once.
describe("AgentSession length-stop reminder place", () => {
	for (const newerInput of [false, true]) {
		it(`writes no length-stop reminder after a newer input (newer: ${newerInput})`, async () => {
			const { session } = await createHarness(
				[
					{ content: [], stopReason: "length", usage: { output: 50, cacheRead: 100 } },
					{ content: ["done"], stopReason: "stop" },
					{ content: ["spare"], stopReason: "stop" },
				],
				{ "compaction.enabled": true, "compaction.methodOrder": ["shake"], "contextPromotion.enabled": false },
				{ persistSession: true },
			);
			const hold = holdFirstCall(session, "dropPersistedAssistantTurn");
			const prompt = session.prompt("Answer the question.");
			try {
				await withTimeout(hold.entered, 5_000, "The length stop's drop did not run");
				if (newerInput) {
					session.sessionManager.appendMessage({ role: "user", content: NEWER_INPUT, timestamp: Date.now() });
				}
			} finally {
				hold.release();
				await prompt.catch(() => undefined);
				await session.waitForIdle();
			}
			expect(storedRows(session)).toEqual(
				newerInput ? ["user", NEWER_INPUT, "reply: stop: done"] : ["user", "reminder", "reply: stop: done"],
			);
		});
	}
});
