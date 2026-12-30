import { afterEach, describe, expect, it, vi } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm, type CustomMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

// Contract: a turn that an idle `sendCustomMessage(..., { triggerTurn: true })` starts, or that a
// background delivery starts, is prepared like a prompt, so the system prompt `before_agent_start`
// returns reaches the provider for that turn, and a message whose preparation gets no turn is kept.

const OVERRIDE = "OVERRIDE-FROM-BEFORE-AGENT-START";

function createModel(): Model<"openai-responses"> {
	return buildModel({
		id: "mock",
		name: "mock",
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://example.invalid",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 8192,
		maxTokens: 2048,
	});
}

describe("AgentSession turn started by a triggered custom message or a background delivery", () => {
	let session: AgentSession | undefined;

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		vi.restoreAllMocks();
	});

	/** `holdRequest` may hold a request, given its messages as JSON, until the promise it returns settles. */
	function createSession(
		beforeAgentStart: (reason: string) => Promise<{ systemPrompt: string[] }>,
		holdRequest?: (messages: string) => Promise<void> | undefined,
	) {
		const mock = createMockModel({ responses: Array.from({ length: 4 }, () => ({ content: ["Done"] })) });
		const systemPrompts: string[][] = [];
		const requestTexts: string[] = [];
		const hookReasons: string[] = [];
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: createModel(), systemPrompt: ["base"], tools: [], messages: [] },
			convertToLlm,
			streamFn: async (model, context, streamOptions) => {
				const messages = JSON.stringify(context.messages);
				systemPrompts.push([...(context.systemPrompt ?? [])]);
				requestTexts.push(messages);
				await holdRequest?.(messages);
				return mock.stream(model, context, streamOptions);
			},
		});
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({ "compaction.enabled": false, "todo.enabled": false }),
			modelRegistry: {
				find: () => undefined,
				getApiKey: async () => "test-key",
				selectorSuppression: () => undefined,
				// No cooldown runs: a run's route, prepared and committed through the commit point, holds until none ends.
				earliestCooldownEnd: () => Number.POSITIVE_INFINITY,
			} as never,
			extensionRunner: {
				emitBeforeAgentStart: async (
					_prompt: string,
					_images: unknown,
					_systemPrompt: string[],
					reason: string,
				) => {
					hookReasons.push(reason);
					return beforeAgentStart(reason);
				},
				emit: async () => undefined,
			} as unknown as ExtensionRunner,
			rebuildSystemPrompt: async () => ({ systemPrompt: ["base"] }),
		});
		return { session, systemPrompts, requestTexts, hookReasons };
	}

	it("applies the before_agent_start system prompt to a user-attributed message, then drops it", async () => {
		const { session, systemPrompts } = createSession(async () => ({ systemPrompt: [OVERRIDE] }));

		await session.sendCustomMessage(
			{ customType: "relayed-user", content: "hello", display: true, attribution: "user" },
			{ triggerTurn: true },
		);
		await session.waitForIdle();

		expect(systemPrompts).toEqual([[OVERRIDE]]);
		await session.refreshBaseSystemPrompt();
		expect(session.systemPrompt).toEqual(["base"]);
	});

	it("prepares an agent-attributed wake as a wake, so its system prompt reaches the provider", async () => {
		const { session, systemPrompts, hookReasons } = createSession(async () => ({ systemPrompt: [OVERRIDE] }));

		await session.sendCustomMessage(
			{ customType: "wake", content: "job done", display: true },
			{ triggerTurn: true },
		);
		await session.waitForIdle();

		expect(hookReasons).toEqual(["wake"]);
		expect(systemPrompts).toEqual([[OVERRIDE]]);
	});

	it("keeps the message without a turn when abort cancels its preparation", async () => {
		let entered!: () => void;
		const hookEntered = new Promise<void>(resolve => {
			entered = resolve;
		});
		const { session, systemPrompts } = createSession(async () => {
			entered();
			await Bun.sleep(50);
			return { systemPrompt: [OVERRIDE] };
		});

		const sent = session.sendCustomMessage(
			{ customType: "relayed-user", content: "kept", display: true, attribution: "user" },
			{ triggerTurn: true },
		);
		await hookEntered;
		await session.abort();
		await sent;
		await session.waitForIdle();

		expect(systemPrompts).toEqual([]);
		const kept = session.messages.filter(m => m.role === "custom" && m.customType === "relayed-user");
		expect(kept.map(m => (m as { content: unknown }).content)).toEqual(["kept"]);
	});

	it.each([
		["a user-attributed", "user"],
		["an agent-attributed", "agent"],
	] as const)("keeps %s aside once when abort cancels its preparation", async (_kind, attribution) => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { session, systemPrompts } = createSession(async () => {
			entered.resolve();
			await release.promise;
			return { systemPrompt: [OVERRIDE] };
		});

		const sent = session.sendCustomMessage(
			{ customType: "card", content: "kept", display: true, attribution },
			{ deliverAs: "aside", triggerTurn: true },
		);
		// A build that prepares no turn for the aside sends it at once, before the abort.
		await Promise.race([entered.promise, sent]);
		const aborted = session.abort();
		release.resolve();
		await aborted;
		await sent;
		await session.waitForIdle();

		expect(systemPrompts).toEqual([]);
		const kept = session.messages.filter(
			(message): message is CustomMessage => message.role === "custom" && message.customType === "card",
		);
		expect(kept.map(message => message.content)).toEqual(["kept"]);
		const entries = session.sessionManager
			.getEntries()
			.filter(entry => entry.type === "custom_message" && entry.customType === "card");
		expect(entries).toHaveLength(1);
	});

	it.each([
		["a user-attributed", "user"],
		["an agent-attributed", "agent"],
	] as const)(
		"does not read idle while %s message's turn is prepared, before it starts",
		async (_kind, attribution) => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const { session, systemPrompts } = createSession(async () => {
				entered.resolve();
				await release.promise;
				return { systemPrompt: [OVERRIDE] };
			});

			// An extension's `sendMessage` does not await the send; the host then waits for the session to be idle.
			const sent = session.sendCustomMessage(
				{ customType: "card", content: "card text", display: true, attribution },
				{ triggerTurn: true },
			);
			// A build that prepares no turn for the message sends it at once.
			await Promise.race([entered.promise, sent]);
			let requestsWhenIdle: number | undefined;
			const idle = session.waitForIdle().then(() => {
				requestsWhenIdle = systemPrompts.length;
			});
			// One macrotask turn runs every pending microtask, so a wait that read idle has settled by now.
			await setImmediate();
			release.resolve();
			await Promise.all([sent, idle]);

			expect(requestsWhenIdle).toBe(1);
		},
	);

	it.each([
		["a turn-triggering message", undefined],
		["a turn-triggering aside", "aside"],
	] as const)(
		"hands %s to a run that started during its preparation, which keeps its own system prompt",
		async (_kind, deliverAs) => {
			const decided = Promise.withResolvers<void>();
			const { session, systemPrompts, requestTexts } = createSession(
				async reason => {
					// Another run takes the agent while the message's turn is prepared, as a scheduled continue can.
					if (reason === "wake") void session.agent.prompt("other work");
					return { systemPrompt: [OVERRIDE] };
				},
				// That run's requests wait until the send has decided where the message goes.
				messages => (messages.includes("other work") ? decided.promise : undefined),
			);

			let started: boolean | undefined;
			try {
				started = await session.sendCustomMessage(
					{ customType: "card", content: "card text", display: true },
					{ deliverAs, triggerTurn: true },
				);
			} finally {
				decided.resolve();
			}
			await session.waitForIdle();

			expect(started).toBe(false);
			expect(systemPrompts).toEqual([["base"], ["base"]]);
			expect(requestTexts[0]).not.toContain("card text");
			expect(requestTexts[1]).toContain("card text");
		},
	);

	it("hands a background delivery to a run that started during its preparation", async () => {
		const flushed = Promise.withResolvers<void>();
		const { session, systemPrompts, requestTexts, hookReasons } = createSession(
			async reason => {
				if (reason === "wake") void session.agent.prompt("other work");
				return { systemPrompt: [OVERRIDE] };
			},
			// That run's requests wait until the delivery's flush has ended.
			messages => (messages.includes("other work") ? flushed.promise : undefined),
		);
		const flush = session.yieldQueue.flush.bind(session.yieldQueue);
		vi.spyOn(session.yieldQueue, "flush").mockImplementation(async mode => {
			try {
				await flush(mode);
			} finally {
				flushed.resolve();
			}
		});
		// A delivery with no receipt, as an advisor note, an MCP notification or a late diagnostic is sent.
		session.yieldQueue.register<string>("note", {
			build: notes => ({
				role: "custom",
				customType: "note",
				content: notes.join("\n"),
				display: false,
				attribution: "agent",
				timestamp: Date.now(),
			}),
		});
		session.yieldQueue.enqueue("note", "late diagnostic");
		await session.waitForIdle();

		expect(hookReasons).toEqual(["wake"]);
		expect(systemPrompts).toEqual([["base"], ["base"]]);
		expect(requestTexts[0]).not.toContain("late diagnostic");
		expect(requestTexts[1]).toContain("late diagnostic");
	});
});
