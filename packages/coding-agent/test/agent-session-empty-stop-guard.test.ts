import { afterAll, afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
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

type RetryStart = Extract<AgentSessionEvent, { type: "auto_retry_start" }>;
type RetryEnd = Extract<AgentSessionEvent, { type: "auto_retry_end" }>;

const activeSessions: AgentSession[] = [];
const sharedDir = TempDir.createSync("pi-empty-stop-guard-shared-");
const sharedAuthStorage = await AuthStorage.create(path.join(sharedDir.path(), "auth.db"));
const sharedModelRegistry = new ModelRegistry(sharedAuthStorage, path.join(sharedDir.path(), "models.yml"));

afterAll(() => {
	sharedAuthStorage.close();
	sharedDir.removeSync();
});

afterEach(async () => {
	for (const session of activeSessions.splice(0)) await session.dispose();
	vi.restoreAllMocks();
});

const recordTool: AgentTool = {
	name: "record",
	label: "Record",
	description: "Record a value",
	parameters: type({ value: "string" }),
	execute: async () => ({ content: [{ type: "text", text: "recorded" }] }),
};

const RETRY = { "retry.enabled": true, "retry.baseDelayMs": 5, "retry.maxDelayMs": 5_000, "retry.maxRetries": 2 };
const overloaded: MockResponse = { throw: "503 service unavailable: overloaded_error" };
const reply = (text: string): MockResponse => ({ content: [text] });
const recordCall: MockResponse = { content: [{ type: "toolCall", name: "record", arguments: { value: "x" } }] };
const emptyStop = (usage: MockResponse["usage"] = { output: 0, cacheRead: 100 }): MockResponse => ({
	content: [],
	stopReason: "stop",
	usage,
});
const thinkingStop = (thinking: string, extra: MockResponse = {}): MockResponse => ({
	content: [{ type: "thinking", thinking }],
	stopReason: "stop",
	usage: { output: 1, cacheRead: 100 },
	...extra,
});
const orphanedToolUseStop = () => thinkingStop("I should call a tool next.", { stopReason: "toolUse" });
const thinkingOnlyStop = () => thinkingStop("I should inspect the next file.");
const emptyProviderResponse = (): MockResponse => ({
	content: [{ type: "thinking", thinking: "I finished reasoning but omitted the final answer." }],
	stopReason: "error",
	errorMessage: "Gemini API returned a thought-only response without final output",
});
const times = (count: number, make: () => MockResponse): MockResponse[] => Array.from({ length: count }, make);

async function createHarness(
	responses: MockResponse[],
	options: {
		settings?: Record<string, unknown>;
		extensionRunner?: ExtensionRunner;
		model?: { provider: string; id: string };
		ownedAsyncJobManager?: AsyncJobManager;
	} = {},
) {
	const mock = createMockModel({ ...options.model, responses });
	sharedAuthStorage.keys.setRuntime(mock.provider, "test-key");
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"retry.enabled": false,
		"todo.enabled": false,
		"todo.eager": "default",
		"todo.reminders": false,
		...options.settings,
	});
	settings.setModelRole("default", `${mock.provider}/${mock.id}`);
	const tools = [recordTool];
	const session = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model: mock, systemPrompt: ["Test"], tools, messages: [] },
			convertToLlm,
			streamFn: mock.stream,
		}),
		sessionManager: SessionManager.inMemory(sharedDir.path()),
		settings,
		modelRegistry: sharedModelRegistry,
		toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
		extensionRunner: options.extensionRunner,
		agentId: options.ownedAsyncJobManager ? "Main" : undefined,
		ownedAsyncJobManager: options.ownedAsyncJobManager,
	});
	activeSessions.push(session);
	const retryStarts: RetryStart[] = [];
	const retryEnds: RetryEnd[] = [];
	session.subscribe(event => {
		if (event.type === "auto_retry_start") retryStarts.push(event);
		if (event.type === "auto_retry_end") retryEnds.push(event);
	});
	return {
		session,
		mock,
		retryStarts,
		retryEnds,
		messages: () => session.agent.state.messages,
		/** Hidden retry reminders are the only developer messages these sessions produce. */
		reminderCount: () => session.agent.state.messages.filter(message => message.role === "developer").length,
		async run(prompt: string): Promise<void> {
			await withTimeout(session.prompt(prompt), 1_000, "Expected session prompt to settle");
			await session.waitForIdle();
		},
	};
}

function assistantTexts(messages: AgentMessage[]): string[] {
	return messages.flatMap(message =>
		message.role === "assistant" ? message.content.flatMap(block => (block.type === "text" ? [block.text] : [])) : [],
	);
}

/** Assistant turns with neither visible text nor a tool call: what the guard must discard. */
function blankTurns(messages: AgentMessage[]): AgentMessage[] {
	return messages.filter(
		message =>
			message.role === "assistant" &&
			!message.content.some(block => (block.type === "text" ? block.text.trim() : block.type === "toolCall")),
	);
}

function branchMessages(session: AgentSession): AgentMessage[] {
	return session.sessionManager.getBranch().flatMap(entry => (entry.type === "message" ? [entry.message] : []));
}

/**
 * No blank turn survives in live state or on the active branch. A discarded blank turn stays in the journal off the
 * active branch, and a branch marker appended after it selects its parent: the loader rebuilds the leaf from the last
 * physical entry, so the turn cannot resurface as the active leaf on reload even if the process is killed before the
 * recovery turn lands. The marker also records the turn's final `errorMessage`, when it has one: its own line on disk
 * was written before a retry cap set it. `journaled`, when given, is how many blank turns the journal keeps.
 */
function expectNoBlankTurns(session: AgentSession, journaled?: number): void {
	for (const messages of [session.agent.state.messages, branchMessages(session)]) {
		expect(blankTurns(messages)).toEqual([]);
	}
	const journal = session.sessionManager.getEntries();
	const kept = journal.flatMap((entry, index) =>
		entry.type === "message" && blankTurns([entry.message]).length === 1 ? [index] : [],
	);
	if (journaled !== undefined) expect(kept).toHaveLength(journaled);
	for (const index of kept) {
		const turn = journal[index];
		const errorMessage =
			turn?.type === "message" && turn.message.role === "assistant" ? turn.message.errorMessage : undefined;
		expect(journal.slice(index + 1)).toContainEqual(
			expect.objectContaining({
				type: "branch_summary",
				details: {
					kind: "discarded-entry-branch",
					discardedEntryId: turn?.id,
					...(errorMessage === undefined ? {} : { errorMessage }),
				},
			}),
		);
	}
}

const discardMarker = { type: "branch_summary", summary: "", details: { kind: "discarded-entry-branch" } };

describe("AgentSession empty stop guard", () => {
	it.each<[string, () => MockResponse, number | undefined]>([
		["an empty assistant stop", () => emptyStop(), 1],
		["a tool-use stop that has no tool call or text", orphanedToolUseStop, undefined],
		["a stop that only contains thinking", thinkingOnlyStop, undefined],
		["a provider empty (thought-only error) response", emptyProviderResponse, undefined],
	])(
		"retries %s after a tool result and removes it durably",
		async (_, blankStop, journaled) => {
			const h = await createHarness([recordCall, blankStop(), reply("finished after retry")]);

			await h.run("record alpha");

			expect(h.mock.calls).toHaveLength(3);
			expect(assistantTexts(h.messages())).toEqual(["finished after retry"]);
			expect(h.reminderCount()).toBe(1);
			expectNoBlankTurns(h.session, journaled);
		},
		15_000,
	);

	it.each<[string, () => MockResponse, string, number | undefined]>([
		// Billed like a real turn: a surviving stop would anchor the next context estimate at 172k tokens.
		[
			"empty",
			() => emptyStop({ input: 172_000, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 172_001 }),
			"empty stop",
			4,
		],
		["orphaned tool-use", orphanedToolUseStop, "empty stop", undefined],
		["provider-empty", emptyProviderResponse, "no final output", undefined],
	])(
		"caps %s retries at three, durably discarding the final turn",
		async (_, blankStop, finalError, journaled) => {
			// Generic retries stay enabled: the cap must not consume them.
			mockSchedulerWaitWithClock();
			const h = await createHarness([recordCall, ...times(4, blankStop)], { settings: RETRY });

			await h.run("record beta");

			expect(h.mock.calls).toHaveLength(5);
			expect(h.reminderCount()).toBe(3);
			expectNoBlankTurns(h.session, journaled);
			// The marker durably selects the discarded turn's parent, so reload cannot reactivate it. The cap sets its
			// error on the last stop after the session recorded that stop, so the marker records the error.
			expect(h.session.sessionManager.getEntries().at(-1)).toMatchObject({
				...discardMarker,
				details: { ...discardMarker.details, errorMessage: expect.stringContaining("after retry cap") },
			});
			expect(h.session.sessionManager.getEntries().at(-1)).toMatchObject({
				details: { errorMessage: h.retryEnds[0]?.finalError },
			});
			expect(h.session.getContextUsage()?.tokens).toBeLessThan(10_000);
			expect(h.retryStarts).toEqual([]);
			expect(h.retryEnds).toEqual([expect.objectContaining({ success: false, attempt: 3 })]);
			expect(h.retryEnds[0]?.finalError).toContain(finalError);
			expect(h.retryEnds[0]?.finalError).toContain("after retry cap");
			expect([h.session.isRetrying, h.session.retryAttempt]).toEqual([false, 0]);

			h.mock.push(reply("fresh final answer"));
			await h.run("continue");

			expect(h.mock.calls).toHaveLength(6);
			expect(h.retryEnds).toHaveLength(1);
			expect(assistantTexts(h.messages())).toContain("fresh final answer");
		},
		15_000,
	);

	it("does not revive capped empty responses through pending todo reminders", async () => {
		const h = await createHarness([...times(4, emptyStop), reply("Which task should I resume?")], {
			settings: { "todo.enabled": true, "todo.reminders": true, "todo.remindersMax": 3 },
		});
		h.session.setTodoPhases([
			{ name: "Work", tasks: [{ content: "Finish the pending change", status: "in_progress" }] },
		]);
		const todoReminders: AgentSessionEvent[] = [];
		h.session.subscribe(event => {
			if (event.type === "todo_reminder") todoReminders.push(event);
		});

		await h.run("continue the pending task");

		expect(h.mock.calls).toHaveLength(4);
		expect(h.retryEnds).toEqual([expect.objectContaining({ success: false, attempt: 3 })]);
		expect(todoReminders).toEqual([]);

		await h.run("I am ready to resume");
		expect(h.mock.calls).toHaveLength(5);
	});

	it("discards the capped empty stop durably without waiting on a stalled message_end hook", async () => {
		const releaseMessageEnd = Promise.withResolvers<void>();
		const finalMessageEndEntered = Promise.withResolvers<void>();
		let assistantMessageEnds = 0;
		const extensionRunner = {
			hasHandlers: vi.fn((eventType: string) => eventType === "message_end"),
			emitBeforeAgentStart: vi.fn(async () => undefined),
			emit: vi.fn(async (event: { type: string; message?: AgentMessage }) => {
				if (event.type === "message_end" && event.message?.role === "assistant" && ++assistantMessageEnds === 4) {
					finalMessageEndEntered.resolve();
					await releaseMessageEnd.promise;
				}
			}),
		} as unknown as ExtensionRunner;
		const { session } = await createHarness(times(4, emptyStop), { extensionRunner });

		// Persistence and the capped-stop cleanup run in emission order and must not be owned by extension
		// listeners: a held message_end hook cannot stall the prompt, and the discard already waited for persistence.
		const prompt = session.prompt("answer while the final hook is held");
		await finalMessageEndEntered.promise;
		await withTimeout(prompt, 2_000, "Prompt stalled behind a held message_end hook");
		expect(blankTurns(branchMessages(session))).toEqual([]);
		expect(session.sessionManager.getEntries().at(-1)).toMatchObject(discardMarker);

		releaseMessageEnd.resolve();
		await session.waitForIdle();
		expect(blankTurns(branchMessages(session))).toEqual([]);
	});

	it("retries an empty stop when a background job wakes the session after the retry cap", async () => {
		const manager = new AsyncJobManager({});
		const h = await createHarness([...times(5, emptyStop), reply("recovered after async wake")], {
			ownedAsyncJobManager: manager,
		});

		await h.run("answer without tools");
		expect(h.mock.calls).toHaveLength(4);
		expect(h.retryEnds).toEqual([expect.objectContaining({ success: false, attempt: 3 })]);

		// Owner-routed delivery starts a new turn without submitting a user prompt.
		manager.register("task", "background work", async () => "job completed", { ownerId: "Main" });
		await manager.waitForOwnerJobs("Main");
		await manager.drainDeliveries({ filter: { ownerId: "Main" } });
		await h.session.waitForRunEnd();

		expect(h.retryEnds).toHaveLength(1);
		expect(h.mock.calls).toHaveLength(6);
		expect(assistantTexts(h.messages())).toContain("recovered after async wake");
	});

	it.each([
		["unknown reasoning usage", undefined, ["126 output tokens"], ["/shake images", "reasoning tokens"]],
		["partial reasoning usage", 42, ["126 output tokens", "42 reasoning tokens"], ["/shake images"]],
		["reasoning-only usage", 126, ["/shake images"], ["provider reported"]],
	])("diagnoses capped empty stops with %s without inventing a cause", async (_, reasoningTokens, present, absent) => {
		const h = await createHarness(times(4, () => emptyStop({ output: 126, cacheRead: 100, reasoningTokens })));

		await h.run("answer without tools");

		expect(h.retryEnds).toEqual([expect.objectContaining({ success: false, attempt: 3 })]);
		const diagnostic = h.retryEnds[0]?.finalError ?? "";
		for (const text of present) expect(diagnostic).toContain(text);
		for (const text of absent) expect(diagnostic).not.toContain(text);
		expect(diagnostic).not.toMatch(/filter|dropped|generated and/i);
	});

	it("ends auto-retry state when empty stop retries hit the cap, then grants a fresh retry budget", async () => {
		mockSchedulerWaitWithClock();
		const h = await createHarness([overloaded, ...times(4, emptyStop)], { settings: RETRY });
		const expectIdleRetryState = () => expect([h.session.isRetrying, h.session.retryAttempt]).toEqual([false, 0]);

		await h.run("recover from transient error");

		expect(h.mock.calls).toHaveLength(5);
		expectIdleRetryState();
		expect(h.retryStarts.map(event => event.attempt)).toEqual([1]);
		expect(h.retryEnds).toEqual([expect.objectContaining({ success: false, attempt: 1 })]);
		expect(h.retryEnds[0]?.finalError).toContain("empty stop");

		h.mock.push(overloaded);
		h.mock.push(reply("fresh retry success"));
		await h.run("recover with fresh retry budget");

		expect(h.mock.calls).toHaveLength(7);
		expect(h.retryStarts.map(event => event.attempt)).toEqual([1, 1]);
		expect(h.retryEnds[1]).toMatchObject({ success: true, attempt: 1 });
		expect(h.retryEnds).toHaveLength(2);
		expectIdleRetryState();
	});

	it("preserves auto-retry budget across empty stop continuations", async () => {
		mockSchedulerWaitWithClock();
		const h = await createHarness([overloaded, emptyStop(), overloaded, overloaded], { settings: RETRY });

		await h.run("recover without replenishing retries");

		expect(h.mock.calls).toHaveLength(4);
		expect(h.retryEnds).toEqual([expect.objectContaining({ success: false, attempt: 2 })]);
		expect(h.session.isRetrying).toBe(false);
		expect(h.reminderCount()).toBe(1);
	});

	it("preserves Codex commentary when discarding a colliding empty final stop", async () => {
		vi.spyOn(Date, "now").mockReturnValue(1_725_287_000_000);
		const commentary = "Codex commentary before the empty final answer.";
		const recovered = "Recovered after the empty final-answer retry.";
		const h = await createHarness([reply(commentary), emptyStop(), reply(recovered)], {
			model: { provider: "openai-codex", id: "gpt-5.5-codex" },
		});

		await h.run("produce commentary");
		// Persisted identity must win regardless of branch enumeration order. The coarse matcher
		// otherwise selects the commentary when it is encountered first.
		const getBranchView = h.session.sessionManager.getBranchView.bind(h.session.sessionManager);
		const branchSpy = vi
			.spyOn(h.session.sessionManager, "getBranchView")
			.mockImplementation(() => getBranchView().slice().reverse());
		await h.session.followUp("continue after commentary");
		await h.session.waitForIdle();
		branchSpy.mockRestore();

		expect(h.mock.calls).toHaveLength(3);
		for (const messages of [h.messages(), branchMessages(h.session)]) {
			expect(assistantTexts(messages)).toEqual([commentary, recovered]);
			expect(blankTurns(messages)).toEqual([]);
		}
	});

	it.each([
		["a normal stop", [reply("already done")], ["already done"]],
		["a tool-use turn", [recordCall, reply("tool path complete")], ["tool path complete"]],
		// Unexpected-stop recovery owns signed thinking-only stops; it is off so only the empty-stop guard decides.
		[
			"a signed thinking-only stop",
			[thinkingStop("", { content: [{ type: "thinking", thinking: "", thinkingSignature: "nonempty" }] })],
			[],
		],
	])("does not retry or discard %s", async (_, responses, texts) => {
		const h = await createHarness([...responses, reply("must not be requested")], {
			settings: { "features.unexpectedStopDetection": "none" },
		});

		await h.run("go");

		expect(h.mock.calls).toHaveLength(responses.length);
		expect(h.reminderCount()).toBe(0);
		expect(h.messages().at(-1)?.role).toBe("assistant");
		expect(assistantTexts(h.messages())).toEqual(texts);
	});
});

/** A newer turn's input, stored while an older run's end waits. */
const NEWER_INPUT = "newer turn's input";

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
		else if (message.role === "assistant") stored.push(`reply: ${message.stopReason}: ${assistantTexts([message])}`);
	}
	return stored;
}

/**
 * Sends a custom prompt that accepts an empty reply, holds the run's empty-stop handling once the run's messages are
 * stored, and runs `whileHeld` before it goes on.
 */
async function runAcceptedEmptyStop(session: AgentSession, whileHeld: () => void | Promise<void>): Promise<void> {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const original = TurnRecovery.prototype.handleEmptyAssistantStop;
	let held = false;
	vi.spyOn(TurnRecovery.prototype, "handleEmptyAssistantStop").mockImplementation(async function (
		this: TurnRecovery,
		...args: Parameters<TurnRecovery["handleEmptyAssistantStop"]>
	) {
		if (!held) {
			held = true;
			// The run's messages are stored once the writes in flight settle: what `whileHeld` stores lands after them.
			await session.settleInFlightMessagePersistence();
			entered.resolve();
			await release.promise;
		}
		return original.apply(this, args);
	});
	const sent = session.sendCustomMessage(
		{ customType: "test.accept", content: "Run an accepted empty turn", display: false, attribution: "agent" },
		{ deliverAs: "nextTurn", triggerTurn: true, acceptTerminalEmptyStop: true },
	);
	try {
		await withTimeout(entered.promise, 5_000, "The accepted empty stop's end did not run");
		await whileHeld();
	} finally {
		release.resolve();
		await sent.catch(() => undefined);
		await session.waitForIdle();
	}
}

/** The live context's rows in order: the accepted prompt, custom messages by type, replies (reason, text). */
function liveRows(session: AgentSession): string[] {
	return session.agent.state.messages.flatMap(message => {
		if (message.role === "custom") return [`custom: ${message.customType}`];
		if (message.role === "assistant") return [`reply: ${message.stopReason}: ${assistantTexts([message])}`];
		return [];
	});
}

// An accepted terminal empty stop takes its empty reply and the custom prompt it answered off the stored branch by
// moving the leaf back past them. A newer turn's input stored while the run's end waits sits after the reply: it stays
// on the branch, and only the reply and its prompt leave. The control (no newer input) takes both off and stores
// nothing in their place.
describe("AgentSession accepted empty stop place", () => {
	it.each([false, true])(
		"keeps a newer input on the branch when an accepted empty stop leaves it (newer: %p)",
		async newerInput => {
			const { session } = await createHarness([emptyStop(), reply("spare")]);
			await runAcceptedEmptyStop(session, () => {
				if (newerInput) {
					session.sessionManager.appendMessage({ role: "user", content: NEWER_INPUT, timestamp: Date.now() });
				}
			});
			expect(storedRows(session)).toEqual(newerInput ? [NEWER_INPUT] : []);
		},
	);

	// A row written beside the branch records the leaf it left in place (`activeLeafId`), here the empty reply. Once a
	// branch switch selects that row, the reply's discard copies it back onto the branch: the copy selects itself, so
	// neither the reply nor its prompt come back.
	it("keeps a row written beside the branch and then selected on the branch", async () => {
		const { session } = await createHarness([emptyStop(), reply("spare")]);
		await runAcceptedEmptyStop(session, () => {
			const { sessionManager } = session;
			const rowId = sessionManager.appendMessageToBranch(
				{ role: "user", content: NEWER_INPUT, timestamp: Date.now() },
				sessionManager.getLeafId(),
			);
			sessionManager.branch(rowId);
		});
		expect(storedRows(session)).toEqual([NEWER_INPUT]);
	});

	// A context message that lands after the empty reply while the run's end waits (an advisor card, recorded through
	// message events as `recordWithoutTurn` does) stays in the live context and on the branch; the reply and the prompt
	// leave both.
	it("keeps an advisor card that lands after the empty reply in context", async () => {
		const { session } = await createHarness([emptyStop(), reply("spare")]);
		await runAcceptedEmptyStop(session, async () => {
			const card: AgentMessage = {
				role: "custom",
				customType: "advisor",
				content: "A concern",
				display: true,
				attribution: "agent",
				timestamp: Date.now(),
			};
			session.agent.emitExternalEvent({ type: "message_start", message: card });
			session.agent.emitExternalEvent({ type: "message_end", message: card });
			await session.settleInFlightMessagePersistence();
		});
		expect({ live: liveRows(session), stored: storedRows(session) }).toEqual({
			live: ["custom: advisor"],
			stored: ["custom: advisor"],
		});
	});

	// A display-only fleet row saved while the run waits for its reply (here as soon as the prompt is stored) sits
	// between the prompt and the reply. The prompt leaves the branch; the fleet row stays.
	it("takes the prompt off the branch, not a fleet row stored between it and the reply", async () => {
		const { session } = await createHarness([emptyStop(), reply("spare")]);
		const append = SessionManager.prototype.appendCustomMessageEntry;
		vi.spyOn(SessionManager.prototype, "appendCustomMessageEntry").mockImplementation(function (
			this: SessionManager,
			...args: Parameters<SessionManager["appendCustomMessageEntry"]>
		) {
			const id = append.apply(this, args);
			if (args[0] === "test.accept") {
				append.call(this, "test.fleet", "A fleet row", true, undefined, "agent", Date.now(), true);
			}
			return id;
		});
		await runAcceptedEmptyStop(session, () => {});
		expect({ live: liveRows(session), stored: storedRows(session) }).toEqual({
			live: [],
			stored: ["custom: test.fleet"],
		});
	});
});
