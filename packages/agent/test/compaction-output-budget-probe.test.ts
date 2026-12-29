import { afterEach, expect, test, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { generateSummary } from "@oh-my-pi/pi-agent-core/compaction";
import { Tokenizer } from "@oh-my-pi/pi-agent-core/tokenizer";
import type { Model } from "@oh-my-pi/pi-ai";
import * as ai from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { createAssistantMessage } from "./helpers";

function summarizer(): Model & { contextWindow: number } {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Missing bundled Anthropic Claude Sonnet 4.5 model");
	return { ...model, contextWindow: 40_000, maxTokens: 32_000 };
}

/** Rejects requests whose system and user prompts plus requested output exceed the provider's window. */
function enforceProviderWindow(model: Model, providerWindow: number) {
	const tokenizer = new Tokenizer(model);
	const requests: { input: number; output: number }[] = [];
	vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, context, options) => {
		const message = context.messages[0];
		const content = message?.content;
		if (message?.role !== "user" || !Array.isArray(content) || content[0]?.type !== "text") {
			throw new Error("Expected one user message with the summary prompt");
		}
		const system = Array.isArray(context.systemPrompt)
			? context.systemPrompt.join("\n")
			: (context.systemPrompt ?? "");
		const input = tokenizer.countTokens(`${system}\n${content[0].text}`, "strict");
		const output = options?.maxTokens ?? 0;
		requests.push({ input, output });
		const total = input + output;
		if (total > providerWindow) {
			throw new Error(
				`400 prompt is too long: ${total} tokens > ${providerWindow} maximum (${input} prompt + ${output} output)`,
			);
		}
		return createAssistantMessage([{ type: "text", text: "short" }]);
	});
	return requests;
}

afterEach(() => {
	vi.restoreAllMocks();
});

test("fits output beside a carried summary that leaves less than 1,024 tokens", async () => {
	const model = summarizer();
	const requests = enforceProviderWindow(model, model.contextWindow);
	const messages: AgentMessage[] = [{ role: "user", content: "Preserve this new fact.", timestamp: 1 }];
	const previous = " work".repeat(39_000);

	// The same conversation can be summarized with a small output allowance.
	const capped = await generateSummary(
		messages,
		{ ...model, maxTokens: 128 },
		16_384,
		"key",
		undefined,
		undefined,
		previous,
	);
	expect(capped).toBe("short");
	const remaining = model.contextWindow - requests[0]!.input;
	expect(remaining).toBeGreaterThanOrEqual(128);
	expect(remaining).toBeLessThan(1_024);

	expect(await generateSummary(messages, model, 16_384, "key", undefined, undefined, previous)).toBe("short");
});

test("does not raise the rejected request's output allowance on a context-overflow retry", async () => {
	const model = summarizer();
	const providerWindow = 31_000;
	const requests = enforceProviderWindow(model, providerWindow);
	const previous = " work".repeat(20_000);
	const messages = [0, 1].map((i): AgentMessage => ({
		role: "user",
		content: `turn ${i}${" task".repeat(2_000)}`,
		timestamp: i,
	}));

	// With a fixed lower allowance, the provider rejects the first request but accepts a shorter retry.
	const capped = await generateSummary(
		messages,
		{ ...model, maxTokens: 7_800 },
		16_384,
		"key",
		undefined,
		undefined,
		previous,
	);
	expect(capped).toBe("short");
	expect(requests.length).toBeGreaterThan(1);
	expect(requests[0]!.input + requests[0]!.output).toBeGreaterThan(providerWindow);
	expect(requests[1]!.input + requests[1]!.output).toBeLessThanOrEqual(providerWindow);
	requests.length = 0;

	const result = await generateSummary(messages, model, 16_384, "key", undefined, undefined, previous).catch(
		(error: Error) => error.message,
	);
	expect(requests.length).toBeGreaterThan(1);
	const first = requests[0]!;
	const retry = requests[1]!;
	expect(retry.input + first.output).toBeLessThanOrEqual(providerWindow);
	expect(
		retry.output,
		`Provider limit ${providerWindow}; rejected ${first.input} prompt + ${first.output} output; retried ${retry.input} prompt + ${retry.output} output`,
	).toBeLessThanOrEqual(first.output);
	expect(result).toBe("short");
});
