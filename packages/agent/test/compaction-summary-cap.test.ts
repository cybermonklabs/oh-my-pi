import { afterEach, describe, expect, test, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import {
	type CompactionSettings,
	compact,
	generateSummary,
	MAX_SUMMARY_TOKENS,
} from "@oh-my-pi/pi-agent-core/compaction";
import { Tokenizer } from "@oh-my-pi/pi-agent-core/tokenizer";
import type { SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { captureFetch, makePreparation, SPLIT_TURN, sonnet, spyComplete, textReply } from "./helpers/tagent2";

const messages: AgentMessage[] = [{ role: "user", content: "start work", timestamp: 1 }, textReply("started")];
const modelMaxTokens = sonnet().maxTokens ?? 0;

afterEach(() => {
	vi.restoreAllMocks();
});

const budgetsOf = (calls: unknown[][]) =>
	calls.map(call => (call[2] as SimpleStreamOptions | undefined)?.maxTokens ?? 0).sort((a, b) => a - b);

/** Runs a split-turn compaction and returns every request's sorted output budget. */
async function splitTurnBudgets(settings: Partial<CompactionSettings>, summaryMaxTokens?: number) {
	const spy = spyComplete();
	const preparation = makePreparation(
		{ ...SPLIT_TURN, messagesToSummarize: messages, tokensBefore: 900_000 },
		settings,
	);
	await compact(preparation, sonnet(), "test-key", undefined, undefined, { summaryMaxTokens });
	return budgetsOf(spy.mock.calls);
}

describe("compaction summary output budget", () => {
	test.each([
		// The model's own output limit, whatever the reserve.
		{ reserve: 16_384, model: sonnet(), expected: modelMaxTokens },
		// Without one in the catalog: the cap, or less for a smaller reserve.
		{ reserve: 150_000, model: { ...sonnet(), maxTokens: 0 }, expected: MAX_SUMMARY_TOKENS },
		{ reserve: 10_000, model: { ...sonnet(), maxTokens: 0 }, expected: 8_000 },
		// A configured budget is bounded by the model's output limit.
		{ reserve: 16_384, model: { ...sonnet(), maxTokens: 24_000 }, summaryMaxTokens: 100_000, expected: 24_000 },
	])(
		"generateSummary budgets $expected output tokens for reserve $reserve",
		async ({ reserve, model, summaryMaxTokens, expected }) => {
			const spy = spyComplete();
			await generateSummary(messages, model, reserve, "test-key", undefined, undefined, undefined, {
				summaryMaxTokens,
			});
			expect(budgetsOf(spy.mock.calls)).toEqual([expected]);
		},
	);

	test("keeps the input whole and prompt plus output inside the window when the input fills its room", async () => {
		expect(modelMaxTokens).toBeGreaterThan(MAX_SUMMARY_TOKENS);
		const spy = spyComplete();
		const model = { ...sonnet(), contextWindow: 100_000, maxTokens: 64_000 };
		const long: AgentMessage[] = [{ role: "user", content: `start ${"work ".repeat(60_000)}`, timestamp: 1 }];
		await generateSummary(long, model, 16_384, "test-key");

		expect(spy.mock.calls).toHaveLength(1);
		const context = JSON.stringify(spy.mock.calls[0]![1]);
		expect(context).not.toContain("characters truncated");
		const [maxTokens] = budgetsOf(spy.mock.calls);
		expect(maxTokens).toBeGreaterThanOrEqual(MAX_SUMMARY_TOKENS);
		expect(maxTokens).toBeLessThan(model.maxTokens);
		expect(new Tokenizer(model).countTokens(context, "strict") + maxTokens!).toBeLessThanOrEqual(model.contextWindow);
	});

	test("keeps the cap for a custom remote endpoint, which runs its own model", async () => {
		const { fetch, requests } = captureFetch({ summary: "summary" });
		await generateSummary(messages, sonnet(), 150_000, "test-key", undefined, undefined, undefined, {
			remoteEndpoint: "https://compaction.example.test/summarize",
			fetch,
		});
		expect(requests[0].body.maxTokens).toBe(MAX_SUMMARY_TOKENS);
	});

	test.each([
		{ setting: undefined, option: undefined, expected: modelMaxTokens },
		{ setting: 32_768, option: undefined, expected: 32_768 },
		{ setting: undefined, option: 32_768, expected: 32_768 },
		{ setting: 32_768, option: 24_576, expected: 24_576 },
	])(
		"split turn resolves the regular budget from setting $setting and option $option",
		async ({ setting, option, expected }) => {
			expect(await splitTurnBudgets({ reserveTokens: 150_000, summaryMaxTokens: setting }, option)).toEqual([
				512,
				MAX_SUMMARY_TOKENS,
				expected,
			]);
		},
	);

	test("delivers extension context to every split-turn summary request", async () => {
		const spy = spyComplete();
		const extraContext = "Extension note: the deploy freeze stays in place until Friday.";
		await compact(makePreparation(SPLIT_TURN), sonnet(), "test-key", undefined, undefined, {
			extraContext: [extraContext],
		});
		expect(spy.mock.calls.length).toBe(3);
		for (const call of spy.mock.calls) {
			expect(JSON.stringify(call[1].messages)).toContain(extraContext);
		}
	});
});
