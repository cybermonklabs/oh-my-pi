import { afterEach, describe, expect, it, vi } from "bun:test";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { logger } from "@oh-my-pi/pi-utils";

/**
 * INFRA-9191: a run's first request that was accepted above its route's window leaves one warning line (the
 * residual line), whatever opened the run: a prompt, a queued batch, or a continuation. The line counts the whole
 * request locally (system prompt, tools and messages), because a usage anchor misses framing that grew after it.
 */
const RESIDUAL = "First request of a run accepted above the context window";
const WINDOW = 2_000;
/** About 12,000 tokens of text: far past the window. */
const LARGE = "the quick brown fox jumps over the lazy dog ".repeat(1_200);
/** A 1x1 PNG. */
const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==";

const user = (text: string): AgentMessage => ({
	role: "user",
	content: [{ type: "text", text }],
	timestamp: Date.now(),
});

function assistant(text: string, input = 10): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "mock",
		provider: "mock",
		model: "mock-model",
		stopReason: "stop",
		usage: {
			input,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: input + 1,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
	} as AssistantMessage;
}

function agentOn(options: { responses?: MockResponse[]; systemPrompt?: string[]; messages?: AgentMessage[] } = {}) {
	const model = createMockModel({ contextWindow: WINDOW, responses: options.responses ?? [{ content: ["done"] }] });
	const agent = new Agent({
		initialState: {
			model,
			systemPrompt: options.systemPrompt ?? ["Test"],
			tools: [],
			messages: options.messages ?? [],
		},
		streamFn: (...args) => model.stream(...args),
	});
	return { agent, model };
}

/** The residual lines logged so far, with their fields. */
function residualLines(calls: ReadonlyArray<readonly unknown[]>): Array<Record<string, unknown>> {
	const lines: Array<Record<string, unknown>> = [];
	for (const [message, fields] of calls) {
		if (message === RESIDUAL) lines.push({ ...(typeof fields === "object" ? fields : {}) });
	}
	return lines;
}

describe("INFRA-9191: the residual line for a first request accepted above the window", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("A10: a prompt above the window logs one line naming the prompt as the opener", async () => {
		const warn = vi.spyOn(logger, "warn");
		const { agent, model } = agentOn();
		await agent.prompt(user(LARGE));
		expect(model.calls).toHaveLength(1);
		const lines = residualLines(warn.mock.calls);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toMatchObject({ route: "mock/mock-model", contextWindow: WINDOW, opener: "prompt" });
		expect(Number(lines[0]?.estimatedPromptTokens)).toBeGreaterThan(WINDOW);
	});

	it("A11: a continuation above the window logs one line naming the continuation as the opener", async () => {
		const warn = vi.spyOn(logger, "warn");
		const { agent, model } = agentOn({ messages: [user(LARGE)] });
		await agent.continue();
		expect(model.calls).toHaveLength(1);
		expect(residualLines(warn.mock.calls).map(line => line.opener)).toEqual(["continue"]);
	});

	it.each(["steer", "followUp"] as const)(
		"A12a: a dequeued %s batch that opens a run above the window logs one line naming the queue as the opener",
		async queue => {
			const warn = vi.spyOn(logger, "warn");
			const { agent, model } = agentOn({ messages: [user("hello"), assistant("hi")] });
			agent[queue](user(LARGE));
			await agent.continue();
			expect(model.calls).toHaveLength(1);
			expect(residualLines(warn.mock.calls).map(line => line.opener)).toEqual(["queued"]);
		},
	);

	it("A12b: a batch a stopped run handed off opens the next run with no dequeue: the opener is the queue", async () => {
		const warn = vi.spyOn(logger, "warn");
		const { agent, model } = agentOn({ messages: [user("hello"), assistant("hi")] });
		agent.queuedMessageGate = { claim: () => [], release: () => {} };
		agent.prepareQueuedMessages = messages => {
			const preview = {
				systemPrompt: ["Test"],
				baseSystemPrompt: ["Test"],
				claimsRecall: false,
				messages: [...messages],
				isCurrent: () => true,
				commit: () => true,
			};
			return {
				commit: () => [],
				inputContext: { owners: messages, initial: preview, isOwned: () => true, prepare: () => preview },
			};
		};
		const removeGate = agent.addBeforeModelCall(() => ({ stop: true, requeueUndelivered: true }));
		agent.followUp(user(LARGE));
		await agent.continue();
		removeGate();
		expect(model.calls).toHaveLength(0);
		expect(agent.hasHandedOffQueuedMessages("followUp")).toBe(true);

		await agent.continue();
		expect(model.calls).toHaveLength(1);
		expect(residualLines(warn.mock.calls).map(line => line.opener)).toEqual(["queued"]);
	});

	it("A13: the line counts framing that grew after the usage anchor", async () => {
		// The last reply reports 10 input tokens; the system prompt grew past the window since.
		const warn = vi.spyOn(logger, "warn");
		const { agent, model } = agentOn({
			systemPrompt: [LARGE],
			messages: [user("hello"), assistant("hi", 10), user("go on")],
		});
		await agent.continue();
		expect(model.calls).toHaveLength(1);
		const lines = residualLines(warn.mock.calls);
		expect(lines).toHaveLength(1);
		expect(Number(lines[0]?.estimatedPromptTokens)).toBeGreaterThan(WINDOW);
	});

	it("logs once per run: a tool loop's later requests above the window log nothing more", async () => {
		const warn = vi.spyOn(logger, "warn");
		const { agent, model } = agentOn({
			responses: [
				{ content: [{ type: "toolCall", id: "call-1", name: "missing_tool", arguments: {} }] },
				{ content: ["done"] },
			],
		});
		await agent.prompt(user(LARGE));
		expect(model.calls).toHaveLength(2);
		expect(residualLines(warn.mock.calls)).toHaveLength(1);
	});

	it("control: a first request within the window logs no line", async () => {
		const warn = vi.spyOn(logger, "warn");
		const { agent, model } = agentOn();
		await agent.prompt(user("a short prompt"));
		expect(model.calls).toHaveLength(1);
		expect(residualLines(warn.mock.calls)).toEqual([]);
	});

	it("an observer that throws is logged, and the request is sent", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation((message: string) => {
			if (message === RESIDUAL) throw new Error("observer failed");
		});
		const { agent, model } = agentOn();
		await agent.prompt(user(LARGE));
		expect(model.calls).toHaveLength(1);
		expect(warn.mock.calls.some(call => call[0] === "First-request observer failed")).toBe(true);
	});

	describe("A14: replayed native history counts as the request sends it", () => {
		/** A summary message whose stored Responses history (`provider`'s) holds the large text, with a compaction item. */
		const nativeSummary = (provider: string): AgentMessage => ({
			role: "user",
			content: [{ type: "text", text: "short display summary" }],
			providerPayload: {
				type: "openaiResponsesHistory",
				provider,
				items: [
					{ type: "message", role: "user", content: [{ type: "input_text", text: LARGE }] },
					{ type: "compaction", encrypted_content: "opaque-state" },
				],
			},
			timestamp: Date.now(),
		});

		async function promptOnGpt(summary: AgentMessage) {
			const bundled = getBundledModel("openai", "gpt-5.4");
			if (!bundled) throw new Error("Expected the bundled OpenAI model");
			const gpt = { ...bundled, contextWindow: WINDOW };
			const mock = createMockModel({ responses: [{ content: ["done"] }] });
			const warn = vi.spyOn(logger, "warn");
			const agent = new Agent({
				initialState: { model: gpt, systemPrompt: ["Test"], tools: [], messages: [summary] },
				streamFn: (model, context, options) => mock.stream(model, context, options),
			});
			await agent.prompt(user("a short prompt"));
			return { requests: mock.calls.length, lines: residualLines(warn.mock.calls) };
		}

		it("an OpenAI route replaying its own history above the window logs one line", async () => {
			const { requests, lines } = await promptOnGpt(nativeSummary("openai"));
			expect(requests).toBe(1);
			expect(lines).toHaveLength(1);
			expect(Number(lines[0]?.estimatedPromptTokens)).toBeGreaterThan(WINDOW);
		});

		it("control: another provider's history is not replayed, so the visible summary is counted and no line logs", async () => {
			const { requests, lines } = await promptOnGpt(nativeSummary("another-provider"));
			expect(requests).toBe(1);
			expect(lines).toEqual([]);
		});
	});

	it("A15: the line counts by the model the request went to, after the agent switched models", async () => {
		const sent = createMockModel({ id: "route-a", contextWindow: WINDOW, responses: [{ content: ["done"] }] });
		const other = createMockModel({ id: "route-b", contextWindow: WINDOW });
		const warn = vi.spyOn(logger, "warn");
		const agent = new Agent({
			initialState: { model: sent, systemPrompt: ["Test"], tools: [] },
			// Route A's requests carry each image as the large text, route B's as a short one.
			imagePlaceholder: model => (model.id === sent.id ? LARGE : "short"),
			streamFn: (model, context, options) => sent.stream(model, context, options),
		});
		agent.addBeforeModelCall(() => {
			agent.setModel(other);
		});
		await agent.prompt({
			role: "user",
			content: [{ type: "image", mimeType: "image/png", data: PIXEL }],
			timestamp: Date.now(),
		});
		expect(sent.calls).toHaveLength(1);
		expect(agent.state.model?.id).toBe(other.id);
		const lines = residualLines(warn.mock.calls);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toMatchObject({ route: `${sent.provider}/${sent.id}` });
	});
});
