import { afterEach, describe, expect, test, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { generateSummary } from "@oh-my-pi/pi-agent-core/compaction";
import { Tokenizer } from "@oh-my-pi/pi-agent-core/tokenizer";
import type { Model } from "@oh-my-pi/pi-ai";
import * as ai from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { createAssistantMessage } from "./helpers";

const SEED = 0x9191_0b0d;
const CASES = 400;

function baseModel(): Model {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Missing bundled Anthropic Claude Sonnet 4.5 model");
	return model;
}

interface Rng {
	next(): number;
	int(lo: number, hi: number): number;
}

/** mulberry32: a small seeded generator, so a failing case can be replayed. */
function random(seed: number): Rng {
	let state = seed >>> 0;
	const next = () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
	};
	return { next, int: (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)) };
}

const WORDS = ["work", "fact", "detail", "file", "test", "error", "change", "the", "a", "summary"];

function words(rng: Rng, count: number): string {
	return Array.from({ length: count }, () => WORDS[rng.int(0, WORDS.length - 1)]).join(" ");
}

/** An assistant tool call and its result flagged useless: the summary input drops both. */
function uselessToolCall(id: string, note: string): AgentMessage[] {
	return [
		createAssistantMessage([{ type: "toolCall", id, name: "wait", arguments: { note } }], "toolUse"),
		{
			role: "toolResult",
			toolCallId: id,
			toolName: "wait",
			content: [{ type: "text", text: "idle" }],
			isError: false,
			useless: true,
			timestamp: 0,
		},
	];
}

interface AnthropicBody {
	max_tokens: number;
	system?: { text: string }[];
	messages: { content: { text?: string }[] }[];
}

interface Call {
	input: number;
	output: number;
	/** The model's output limit as sent: the most a provider may put on the wire, thinking included. */
	ceiling: number;
	rejected: boolean;
}

/** Counts prompts like the summarizer, rejects prompt plus output above `providerWindow`. */
function provider(model: Model, providerWindow: number, rng: Rng) {
	const tokenizer = new Tokenizer(model);
	const calls: Call[] = [];
	const spy = vi.spyOn(ai, "completeSimple").mockImplementation(async (sent, context, options) => {
		if (calls.length > 500) throw new Error("more than 500 summarization calls");
		const content = context.messages[0]?.content;
		if (!Array.isArray(content) || content[0]?.type !== "text") throw new Error("Expected one text prompt");
		const system = Array.isArray(context.systemPrompt) ? context.systemPrompt.join("\n") : "";
		const input = tokenizer.countTokens(`${system}\n${content[0].text}`, "strict");
		const output = options?.maxTokens ?? 0;
		const rejected = input + output > providerWindow;
		calls.push({ input, output, ceiling: sent.maxTokens || Number.POSITIVE_INFINITY, rejected });
		if (rejected) throw new Error(`400 prompt is too long: ${input + output} tokens > ${providerWindow} maximum`);
		return createAssistantMessage([{ type: "text", text: words(rng, rng.int(1, Math.min(output, 4_000))) }]);
	});
	return { calls, spy };
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("summary output budget", () => {
	test(`holds over ${CASES} random folds (seed ${SEED})`, async () => {
		const rng = random(SEED);
		let plans = 0;
		const checkTokenBudget = Tokenizer.prototype.checkTokenBudget;
		vi.spyOn(Tokenizer.prototype, "checkTokenBudget").mockImplementation(function (
			this: Tokenizer,
			text: string | string[],
			budget: number,
		) {
			// Every pass of the fold plans a window: a fold that cannot end trips this bound.
			if (++plans > 5_000) throw new Error("more than 5,000 window plans");
			return checkTokenBudget.call(this, text, budget);
		});
		let settled = 0;
		let summarized = 0;
		let retried = 0;
		for (let i = 0; i < CASES; i++) {
			plans = 0;
			const contextWindow = rng.int(4_000, 120_000);
			const maxTokens = [0, rng.int(64, 2_048), rng.int(2_048, 64_000), contextWindow][rng.int(0, 3)];
			const model = { ...baseModel(), contextWindow, maxTokens };
			const providerWindow =
				rng.next() < 0.5 ? contextWindow : rng.int(Math.floor(contextWindow / 2), contextWindow);
			const previous = rng.next() < 0.2 ? undefined : words(rng, rng.int(1, Math.floor(contextWindow * 1.05)));
			const messages = Array.from({ length: rng.int(previous ? 0 : 1, 8) }, (_, k): AgentMessage[] =>
				// Sometimes a tool call whose result the summary input omits with it.
				rng.next() < 0.2
					? uselessToolCall(`call-${k}`, words(rng, rng.int(5, Math.floor(contextWindow * 0.05))))
					: [
							{
								role: "user",
								// Mostly messages several of which fit one window, sometimes one larger than any window.
								content: words(rng, rng.int(5, Math.floor(contextWindow * (rng.next() < 0.75 ? 0.05 : 0.6)))),
								timestamp: k,
							},
						],
			).flat();
			const reserveTokens = rng.int(1_000, 40_000);
			const { calls, spy } = provider(model, providerWindow, rng);
			const label = `case ${i}: window ${contextWindow}, provider ${providerWindow}, maxTokens ${maxTokens}, reserve ${reserveTokens}, ${messages.length} messages`;

			const outcome = await generateSummary(
				messages,
				model,
				reserveTokens,
				"key",
				undefined,
				undefined,
				previous,
			).then(
				summary => ({ summary }),
				(error: unknown) => ({ error }),
			);

			settled++;
			if ("error" in outcome) {
				// A fold that cannot fit ends in a context overflow, never another failure.
				expect(AIError.is(AIError.classify(outcome.error), AIError.Flag.ContextOverflow), label).toBe(true);
			} else {
				summarized++;
			}
			calls.forEach((call, k) => {
				expect(call.output, label).toBeGreaterThan(0);
				expect(call.output, label).toBeLessThanOrEqual(call.ceiling);
				expect(call.input + call.ceiling, `${label}, call ${k}`).toBeLessThanOrEqual(contextWindow);
				const replaced = calls[k - 1];
				if (!replaced?.rejected) return;
				retried++;
				const retry = `${label}, retry ${k}`;
				expect(call.output, retry).toBeLessThanOrEqual(replaced.output);
				expect(call.ceiling, retry).toBeLessThan(replaced.ceiling);
				expect(call.input + call.output, retry).toBeLessThan(replaced.input + replaced.output);
				expect(call.input + call.ceiling, retry).toBeLessThan(replaced.input + replaced.ceiling);
			});
			spy.mockRestore();
		}
		expect(settled).toBe(CASES);
		// The draw covers both outcomes and the retry path.
		expect(summarized).toBeGreaterThan(CASES / 4);
		expect(summarized).toBeLessThan(CASES);
		expect(retried).toBeGreaterThan(20);
	}, 120_000);

	test("a later window is not held to a retry's smaller allowance", async () => {
		const model = { ...baseModel(), contextWindow: 40_000, maxTokens: 32_000 };
		const { calls } = provider(model, 31_000, random(1));
		const messages = [0, 1].map((i): AgentMessage => ({
			role: "user",
			content: `turn ${i}${" task".repeat(2_000)}`,
			timestamp: i,
		}));

		await generateSummary(messages, model, 16_384, "key", undefined, undefined, " work".repeat(20_000));

		expect(calls.map(call => call.rejected)).toEqual([true, false, false]);
		expect(calls[1].output).toBe(calls[0].output);
		expect(calls[2].output).toBeGreaterThan(calls[1].output);
	});

	test("the thinking a provider adds to the output stays inside the window", async () => {
		const model = { ...baseModel(), contextWindow: 40_000, maxTokens: 32_000 };
		const tokenizer = new Tokenizer(model);
		const sent: { input: number; maxTokens: number }[] = [];
		await generateSummary(
			[{ role: "user", content: "Preserve this new fact.", timestamp: 1 }],
			model,
			16_384,
			"key",
			undefined,
			undefined,
			" work".repeat(37_000),
			{
				oneshotRetry: false,
				fetch: async (_input, init) => {
					const bytes = new Uint8Array(await new Response(init?.body).arrayBuffer());
					const gzip = new Headers(init?.headers).get("content-encoding") === "gzip";
					const body = JSON.parse(new TextDecoder().decode(gzip ? Bun.gunzipSync(bytes) : bytes)) as AnthropicBody;
					const system = body.system?.map(block => block.text).join("\n") ?? "";
					const text = body.messages[0]?.content.map(block => block.text ?? "").join("") ?? "";
					sent.push({ input: tokenizer.countTokens(`${system}\n${text}`, "strict"), maxTokens: body.max_tokens });
					const error = { type: "error", error: { type: "invalid_request_error", message: "captured" } };
					return new Response(JSON.stringify(error), { status: 400 });
				},
			},
		).catch(() => undefined);

		expect(sent).toHaveLength(1);
		expect(sent[0].input).toBeGreaterThan(36_000);
		expect(sent[0].input + sent[0].maxTokens).toBeLessThanOrEqual(40_000);
	});

	test("a retry whose smaller plan serializes no smaller is not sent", async () => {
		const model = { ...baseModel(), contextWindow: 40_000, maxTokens: 4_000 };
		const { calls } = provider(model, 4_000, random(2));
		// Dropping the result shows the call the summary input left out with it.
		const messages = uselessToolCall("call-0", " note".repeat(1_500));

		const result = await generateSummary(messages, model, 16_384, "key").catch((error: Error) => error.message);

		expect(result).toContain("prompt is too long");
		expect(calls).toHaveLength(1);
	});

	test("an overflow on a carried summary with no new messages retries with less output", async () => {
		const model = { ...baseModel(), contextWindow: 200_000, maxTokens: 64_000 };
		const { calls } = provider(model, 50_000, random(3));
		const previous = " work".repeat(10_000);

		const summary = await generateSummary([], model, 16_384, "key", undefined, undefined, previous);

		expect(calls.map(call => call.rejected)).toEqual([true, false]);
		expect(calls[1].output).toBe(13_107);
		expect(summary).not.toBe(previous);
	});

	test("a custom remote endpoint is not bounded by the session model's window", async () => {
		const model = { ...baseModel(), contextWindow: 8_192 };
		let body: Record<string, unknown> | undefined;

		const summary = await generateSummary(
			[{ role: "user", content: "conversation", timestamp: 1 }],
			model,
			16_384,
			"key",
			undefined,
			"focus ".repeat(9_000),
			undefined,
			{
				remoteEndpoint: "https://summarizer.example/compact",
				fetch: async (_input, init) => {
					body = JSON.parse(String(init?.body)) as Record<string, unknown>;
					return new Response(JSON.stringify({ summary: "summary" }));
				},
			},
		);

		expect(summary).toBe("summary");
		expect(body).toBeDefined();
	});
});
