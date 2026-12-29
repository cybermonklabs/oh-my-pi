import { expect, test } from "bun:test";
import type { SimpleStreamOptions } from "@oh-my-pi/pi-ai/types";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { bedrockTestModel, BEDROCK_TEST_CONTEXT } from "./helpers/bedrock-stream";
import { simplePayload } from "./helpers/uai4";

type Payload = {
	inferenceConfig?: { maxTokens?: number };
	additionalModelRequestFields?: { thinking?: { type?: string }; reasoning?: unknown };
};
const efforts = [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High];
const budget = bedrockTestModel({
	id: "anthropic.claude-sonnet-4-5-v1",
	reasoning: true,
	maxTokens: 64_000,
	thinking: { mode: "budget", efforts },
});
const adaptive = bedrockTestModel({
	id: "anthropic.claude-opus-4-7",
	reasoning: true,
	maxTokens: 64_000,
	thinking: { mode: "anthropic-adaptive", efforts: [...efforts, Effort.XHigh] },
});
const options = { maxTokens: 32, reasoning: Effort.Medium };

const cases: [string, typeof budget, SimpleStreamOptions][] = [
	["disableReasoning", budget, { disableReasoning: true }],
	["forceReasoningOff", budget, { forceReasoningOff: true }],
	["adaptive thinking off", adaptive, { reasoning: Effort.High, disableReasoning: true }],
];
test.each(cases)("keeps the caller output cap and omits reasoning for %s", async (_case, model, flags) => {
	const payload = await simplePayload<Payload>(model, BEDROCK_TEST_CONTEXT, { ...options, ...flags });
	expect(payload.inferenceConfig?.maxTokens).toBe(32);
	expect(payload.additionalModelRequestFields?.thinking).toBeUndefined();
	expect(payload.additionalModelRequestFields?.reasoning).toBeUndefined();
});

test("requested budget reasoning can inflate the cap when not disabled", async () => {
	const payload = await simplePayload<Payload>(budget, BEDROCK_TEST_CONTEXT, options);
	expect(payload.additionalModelRequestFields?.thinking).toMatchObject({ type: "enabled" });
	expect(payload.inferenceConfig?.maxTokens).toBeGreaterThan(32);
});

describe("Bedrock budget thinking under the 1,024-token minimum", () => {
	test("without dropThinkingUnderMinimumBudget, a budget under the minimum goes out as computed", async () => {
		const lowered = await capture(
			{ ...budgetModel(), maxTokens: 1_597 },
			{ maxTokens: 1_597, reasoning: Effort.High },
		);
		expect(lowered.inferenceConfig?.maxTokens).toBe(1_597);
		expect(lowered.additionalModelRequestFields?.thinking).toMatchObject({ type: "enabled", budget_tokens: 573 });
		const configured = await capture(budgetModel(), {
			maxTokens: 512,
			reasoning: Effort.High,
			thinkingBudgets: { high: 573 },
		});
		expect(configured.inferenceConfig?.maxTokens).toBe(1_597);
		expect(configured.additionalModelRequestFields?.thinking).toMatchObject({ type: "enabled", budget_tokens: 573 });
	});

	test("a model limit too small for the minimum budget sends no thinking at that limit", async () => {
		// A compaction summary's extra call lowers the model's limit to the room its window has left: 1,597 leaves a
		// 573-token budget, which Bedrock refuses as an invalid request.
		const payload = await capture(
			{ ...budgetModel(), maxTokens: 1_597 },
			{ maxTokens: 1_597, reasoning: Effort.High, dropThinkingUnderMinimumBudget: true },
		);
		expect(payload.inferenceConfig?.maxTokens).toBe(1_597);
		expect(payload.additionalModelRequestFields?.thinking).toBeUndefined();
	});

	test("a model limit that leaves the minimum budget keeps thinking", async () => {
		const payload = await capture(
			{ ...budgetModel(), maxTokens: 2_048 },
			{ maxTokens: 2_048, reasoning: Effort.High, dropThinkingUnderMinimumBudget: true },
		);
		expect(payload.inferenceConfig?.maxTokens).toBe(2_048);
		expect(payload.additionalModelRequestFields?.thinking).toMatchObject({ type: "enabled", budget_tokens: 1_024 });
	});

	test("a configured budget under the minimum sends no thinking, at the output limit it would have had", async () => {
		// Without the option this request goes out at 1,597 with a 573-token budget: the budget plus 1,024.
		const payload = await capture(budgetModel(), {
			maxTokens: 512,
			reasoning: Effort.High,
			thinkingBudgets: { high: 573 },
			dropThinkingUnderMinimumBudget: true,
		});
		expect(payload.inferenceConfig?.maxTokens).toBe(1_597);
		expect(payload.additionalModelRequestFields?.thinking).toBeUndefined();
	});
});
