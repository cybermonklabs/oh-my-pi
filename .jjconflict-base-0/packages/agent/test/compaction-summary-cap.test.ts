import { afterEach, describe, expect, test, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import {
	type CompactionPreparation,
	compact,
	DEFAULT_COMPACTION_SETTINGS,
	generateSummary,
	MAX_SUMMARY_TOKENS,
} from "@oh-my-pi/pi-agent-core/compaction";
import { Tokenizer } from "@oh-my-pi/pi-agent-core/tokenizer";
import * as snapcompact from "@oh-my-pi/snapcompact";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import * as ai from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";

function createAssistantMessage(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		timestamp: Date.now(),
		provider: "mock",
		model: "mock",
		api: "mock",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
	};
}

function getModel(): Model {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected built-in anthropic/claude-sonnet-4-5 to exist");
	return model;
}

const modelMaxTokens = getModel().maxTokens ?? 0;

const messages: AgentMessage[] = [
	{ role: "user", content: "start work", timestamp: 1 },
	createAssistantMessage("started"),
];

afterEach(() => {
	vi.restoreAllMocks();
});

describe("compaction summary output budget", () => {
	test("gives a regular summary the model's own output limit", async () => {
		const spy = vi.spyOn(ai, "completeSimple").mockResolvedValue(createAssistantMessage("summary"));
		await generateSummary(messages, getModel(), 16_384, "test-key");
		expect(modelMaxTokens).toBeGreaterThan(MAX_SUMMARY_TOKENS);
		expect(spy.mock.calls[0]?.[2]?.maxTokens).toBe(modelMaxTokens);
	});

	test("keeps the input whole and inside the window when it fills the input room", async () => {
		const spy = vi.spyOn(ai, "completeSimple").mockResolvedValue(createAssistantMessage("summary"));
		const model = { ...getModel(), contextWindow: 100_000, maxTokens: 64_000 };
		const long: AgentMessage[] = [{ role: "user", content: `start ${"work ".repeat(60_000)}`, timestamp: 1 }];
		await generateSummary(long, model, 16_384, "test-key");

		expect(spy.mock.calls.length).toBe(1);
		const [, context, options] = spy.mock.calls[0];
		expect(JSON.stringify(context)).not.toContain("characters truncated");
		const maxTokens = options?.maxTokens ?? 0;
		expect(maxTokens).toBeGreaterThanOrEqual(MAX_SUMMARY_TOKENS);
		expect(maxTokens).toBeLessThan(model.maxTokens);
		const promptTokens = new Tokenizer(model).countTokens(JSON.stringify(context), "strict");
		expect(promptTokens + maxTokens).toBeLessThanOrEqual(model.contextWindow);
	});

	test("keeps the fallback cap for a custom remote endpoint, which runs its own model", async () => {
		let requestBody: Record<string, unknown> | undefined;
		await generateSummary(messages, getModel(), 150_000, "test-key", undefined, undefined, undefined, {
			remoteEndpoint: "https://compaction.example.test/summarize",
			fetch: async (_input, init) => {
				requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
				return new Response(JSON.stringify({ summary: "summary" }));
			},
		});

		expect(requestBody?.maxTokens).toBe(MAX_SUMMARY_TOKENS);
	});

	test("caps the split-turn prefix and gives the history summary the model's limit", async () => {
		const spy = vi.spyOn(ai, "completeSimple").mockResolvedValue(createAssistantMessage("summary"));
		const preparation: CompactionPreparation = {
			firstKeptEntryId: "kept",
			messagesToSummarize: messages,
			turnPrefixMessages: [{ role: "user", content: "continue", timestamp: 2 }],
			recentMessages: [{ role: "user", content: "recent", timestamp: 3 }],
			isSplitTurn: true,
			tokensBefore: 900_000,
			fileOps: snapcompact.createFileOps(),
			settings: {
				...DEFAULT_COMPACTION_SETTINGS,
				reserveTokens: 150_000,
				remoteEnabled: false,
			},
		};

		await compact(preparation, getModel(), "test-key");

		const budgets = spy.mock.calls.map(call => call[2]?.maxTokens).sort((a, b) => (a ?? 0) - (b ?? 0));
		expect(budgets).toEqual([512, MAX_SUMMARY_TOKENS, modelMaxTokens]);
	});

	test("delivers extension context to every split-turn summary request", async () => {
		const spy = vi.spyOn(ai, "completeSimple").mockResolvedValue(createAssistantMessage("summary"));
		const preparation: CompactionPreparation = {
			firstKeptEntryId: "kept",
			messagesToSummarize: messages,
			turnPrefixMessages: [{ role: "user", content: "continue", timestamp: 2 }],
			recentMessages: [{ role: "user", content: "recent", timestamp: 3 }],
			isSplitTurn: true,
			tokensBefore: 900_000,
			fileOps: snapcompact.createFileOps(),
			settings: {
				...DEFAULT_COMPACTION_SETTINGS,
				reserveTokens: 16_384,
				remoteEnabled: false,
			},
		};
		const extraContext = "Extension note: the deploy freeze stays in place until Friday.";

		await compact(preparation, getModel(), "test-key", undefined, undefined, { extraContext: [extraContext] });

		expect(spy.mock.calls.length).toBe(3);
		for (const call of spy.mock.calls) {
			expect(JSON.stringify(call[1].messages)).toContain(extraContext);
		}
	});

	test("falls back to a cap proportional to the reserve when the catalog has no output limit", async () => {
		const spy = vi.spyOn(ai, "completeSimple").mockResolvedValue(createAssistantMessage("summary"));
		await generateSummary(messages, { ...getModel(), maxTokens: 0 }, 10_000, "test-key");
		expect(spy.mock.calls[0]?.[2]?.maxTokens).toBe(8_000);
	});
});
