import { afterEach, describe, expect, test, vi } from "bun:test";
import { type AgentMessage, fitOutputTokensToContextWindow } from "@oh-my-pi/pi-agent-core";
import { generateSummary } from "@oh-my-pi/pi-agent-core/compaction";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core/thinking";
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

/** A finished Anthropic Messages stream that answers "ok". */
function anthropicStream(model: string, input: number): Response {
	const events = [
		{ type: "message_start", message: { id: "msg", model, usage: { input_tokens: input, output_tokens: 0 } } },
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
		{ type: "message_stop" },
	];
	const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
	return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

interface Call {
	input: number;
	output: number;
	/** The model's output limit as sent: the most a provider may put on the wire, thinking included. */
	ceiling: number;
	rejected: boolean;
	/** Whether the call asked pi-ai to send no Bedrock thinking budget under its minimum. */
	dropsThinking: boolean;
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
		calls.push({
			input,
			output,
			ceiling: sent.maxTokens || Number.POSITIVE_INFINITY,
			rejected,
			dropsThinking: options !== undefined && "dropThinkingUnderMinimumBudget" in options,
		});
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

	test("a nearly full window asks for all the room its count leaves", async () => {
		// No reserve and no margin for an estimate: a host that counts what the fold counts accepts the request, and either
		// would only take output from the summary. A host that counts more refuses it, and the fold retries.
		const model = { ...baseModel(), id: "claude-sonnet-4-20250514", contextWindow: 40_000, maxTokens: 32_000 };
		const { calls } = provider(model, 1_000_000, random(5));
		const messages: AgentMessage[] = [{ role: "user", content: "Preserve this new fact.", timestamp: 1 }];

		await generateSummary(messages, model, 16_384, "key", undefined, " work".repeat(37_000));

		expect(calls).toHaveLength(1);
		expect(calls[0].input + calls[0].ceiling).toBe(40_000);
		expect(calls[0].output).toBe(calls[0].ceiling);
	});

	test("an OAuth request refused for the system blocks Anthropic adds goes once more with the session fitter's limits", async () => {
		// A Claude model older than 4.5 is refused when prompt plus output passes the window, and the strict count leaves
		// out Claude Code's system blocks, which Anthropic adds for an OAuth token. The room left is below the output
		// floor and the window is one message, so neither the output nor the input can shrink.
		const model = { ...baseModel(), id: "claude-sonnet-4-20250514", contextWindow: 200_000, maxTokens: 64_000 };
		const tokenizer = new Tokenizer(model);
		const summarize = async (thinkingLevel: ThinkingLevel | undefined) => {
			const sent: { prompt: string; input: number; maxTokens: number; systemBlocks: number; rejected: boolean }[] =
				[];
			const summary = await generateSummary(
				[{ role: "user", content: "Preserve this new fact.", timestamp: 1 }],
				model,
				16_384,
				"sk-ant-oat01-test",
				undefined,
				" work".repeat(190_000),
				undefined,
				{
					oneshotRetry: false,
					thinkingLevel,
					fetch: async (_input, init) => {
						const bytes = new Uint8Array(await new Response(init?.body).arrayBuffer());
						const gzip = new Headers(init?.headers).get("content-encoding") === "gzip";
						const body = JSON.parse(
							new TextDecoder().decode(gzip ? Bun.gunzipSync(bytes) : bytes),
						) as AnthropicBody;
						const system = body.system?.map(block => block.text).join("\n") ?? "";
						const text = body.messages[0]?.content.map(block => block.text ?? "").join("") ?? "";
						const input = tokenizer.countTokens(`${system}\n${text}`, "strict");
						const rejected = input + body.max_tokens > 200_000;
						const systemBlocks = body.system?.length ?? 0;
						sent.push({ prompt: text, input, maxTokens: body.max_tokens, systemBlocks, rejected });
						if (!rejected) return anthropicStream(model.id, input);
						const message = `prompt is too long: ${input + body.max_tokens} tokens > 200000 maximum`;
						const error = { type: "error", error: { type: "invalid_request_error", message } };
						return new Response(JSON.stringify(error), { status: 400 });
					},
				},
			);
			expect(summary).toBe("ok");
			// The OAuth request carries Claude Code's blocks beside the summary's own system prompt.
			expect(sent[0].systemBlocks).toBeGreaterThan(1);
			expect(sent[0].rejected).toBe(true);
			const last = sent[sent.length - 1];
			// The same prompt, the request around it may differ by a token (Claude Code's blocks).
			expect(last.prompt).toBe(sent[0].prompt);
			expect(last.maxTokens).toBeLessThan(sent[0].maxTokens);
			expect(last.input + last.maxTokens).toBeLessThanOrEqual(200_000);
			return sent;
		};

		// Without thinking, the fitter's limit is the whole output, and one more call fits.
		expect(await summarize(ThinkingLevel.Off)).toHaveLength(2);
		// With thinking, the budget would fill the output limit back up above the fitter's limit, so that call cuts the
		// model's output limit too, and it also fits.
		expect(await summarize(undefined)).toHaveLength(2);
	});

	test("a refused summary the fold can still shrink goes again as before, without the session fitter's limit", async () => {
		// The host bills 16 tokens of framing beyond the strict count. The fold can still drop its output to the floor, so
		// it does that, as before; the fitter's limits are only for a request the fold has nothing left to shrink in.
		const model = { ...baseModel(), id: "claude-sonnet-4-20250514", contextWindow: 40_000, maxTokens: 64_000 };
		const { calls } = provider(model, 40_000 - 16, random(6));
		const messages: AgentMessage[] = [{ role: "user", content: "Preserve this new fact.", timestamp: 1 }];

		await generateSummary(messages, model, 16_384, "key", undefined, " work".repeat(10_000));

		expect(calls.map(call => call.rejected)).toEqual([true, false]);
		expect(calls[1].input).toBe(calls[0].input);
		// 13,107 is the output floor: 80% of the 16,384-token reserve.
		expect(calls[1].output).toBe(13_107);
	});

	test("the call after the fold has nothing left to shrink cuts the model's limit too, and sends no budget under the minimum", async () => {
		// The host bills 16 tokens of framing beyond the strict count. The room left is below the output floor and the
		// window is one message, so the fold as it was fails at its first call. One more call goes out with the session
		// fitter's limits: the output limit and, as a provider's mandatory thinking would fill the output up to it, the
		// model's limit too, even with the summary's thinking off.
		const model = { ...baseModel(), id: "claude-sonnet-4-20250514", contextWindow: 200_000, maxTokens: 64_000 };
		const messages: AgentMessage[] = [{ role: "user", content: "Preserve this new fact.", timestamp: 1 }];
		const { calls } = provider(model, 200_000 - 16, random(7));

		await generateSummary(messages, model, 16_384, "key", undefined, " work".repeat(190_000), undefined, {
			oneshotRetry: false,
			thinkingLevel: ThinkingLevel.Off,
		});

		expect(calls.map(call => call.rejected)).toEqual([true, false]);
		expect(calls[1].input).toBe(calls[0].input);
		expect(calls[1].output).toBeLessThan(calls[0].output);
		expect(calls[1].ceiling).toBe(calls[1].output);
		expect(calls[1].ceiling).toBeLessThan(calls[0].ceiling);
		// Only that call asks pi-ai to drop a thinking budget under Bedrock's minimum; the fold's own calls go as before.
		expect(calls.map(call => call.dropsThinking)).toEqual([false, true]);
	});

	test("a model on the pi-native gateway gets no call after the fold has nothing left to shrink", async () => {
		// The gateway resolves its own copy of the model, so a lowered model limit would not reach the provider.
		const model: Model = {
			...baseModel(),
			id: "claude-sonnet-4-20250514",
			contextWindow: 200_000,
			maxTokens: 64_000,
			transport: "pi-native",
		};
		const messages: AgentMessage[] = [{ role: "user", content: "Preserve this new fact.", timestamp: 1 }];
		const { calls } = provider(model, 200_000 - 16, random(8));

		await expect(
			generateSummary(messages, model, 16_384, "key", undefined, " work".repeat(190_000), undefined, {
				oneshotRetry: false,
				thinkingLevel: ThinkingLevel.Off,
			}),
		).rejects.toThrow(/prompt is too long/);
		expect(calls).toHaveLength(1);
	});

	test("Bedrock's refusal of a thinking budget under its minimum gets the same request once more without the budget", async () => {
		const refusal =
			"ValidationException: thinking.enabled.budget_tokens: Input should be greater than or equal to 1024";
		const bedrock: Model = { ...baseModel(), api: "bedrock-converse-stream", provider: "amazon-bedrock" };
		const summarize = async (model: Model, error: string, status = 400) => {
			const sent: { prompt: unknown; maxTokens: number | undefined; limit: number | null; drops: boolean }[] = [];
			vi.spyOn(ai, "completeSimple").mockImplementation(async (sentModel, context, options) => {
				const drops = options !== undefined && "dropThinkingUnderMinimumBudget" in options;
				sent.push({
					prompt: context.messages[0]?.content,
					maxTokens: options?.maxTokens,
					limit: sentModel.maxTokens,
					drops,
				});
				if (!options?.dropThinkingUnderMinimumBudget) throw new AIError.ProviderHttpError(error, status);
				return createAssistantMessage([{ type: "text", text: "kept the fact" }]);
			});
			const messages: AgentMessage[] = [{ role: "user", content: "Preserve this new fact.", timestamp: 1 }];
			const summary = generateSummary(messages, model, 16_384, "key", undefined, undefined, undefined, {
				oneshotRetry: false,
			});
			return { summary, sent };
		};

		const kept = await summarize(bedrock, refusal);
		expect(await kept.summary).toBe("kept the fact");
		expect(kept.sent.map(call => call.drops)).toEqual([false, true]);
		expect(kept.sent[1].prompt).toEqual(kept.sent[0].prompt);
		expect(kept.sent[1].maxTokens).toBe(kept.sent[0].maxTokens);
		expect(kept.sent[1].limit).toBe(kept.sent[0].limit);
		vi.restoreAllMocks();

		// Another refusal from Bedrock, the same words at another status (an access denial whose body quotes them), or the
		// same words from another API, end the fold as before.
		const other = await summarize(bedrock, "ValidationException: messages.0.content: text must be non-empty");
		await expect(other.summary).rejects.toThrow(/must be non-empty/);
		expect(other.sent).toHaveLength(1);
		vi.restoreAllMocks();
		const denied = await summarize(bedrock, `AccessDeniedException: Access denied on this model (${refusal})`, 403);
		await expect(denied.summary).rejects.toThrow(/Access denied/);
		expect(denied.sent).toHaveLength(1);
		vi.restoreAllMocks();
		const anthropic = await summarize(baseModel(), refusal);
		await expect(anthropic.summary).rejects.toThrow(/budget_tokens/);
		expect(anthropic.sent).toHaveLength(1);
	});

	test("each window of a fold gets its own extra call", async () => {
		// Two windows, each refused by Bedrock for a thinking budget under its minimum: the fold as it was fails at the
		// first. Each window sends its request once more without the budget, and the fold finishes.
		const refusal =
			"ValidationException: thinking.enabled.budget_tokens: Input should be greater than or equal to 1024";
		const model: Model = {
			...baseModel(),
			api: "bedrock-converse-stream",
			provider: "amazon-bedrock",
			contextWindow: 4_000,
			maxTokens: 1_597,
		};
		const sent: { window: string; drops: boolean }[] = [];
		vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, context, options) => {
			const content = context.messages[0]?.content;
			const text = Array.isArray(content) && content[0]?.type === "text" ? content[0].text : "";
			const window = ["FIRST_FACT", "SECOND_FACT"].filter(fact => text.includes(fact)).join("+");
			const drops = options?.dropThinkingUnderMinimumBudget === true;
			sent.push({ window, drops });
			if (!drops) throw new AIError.ProviderHttpError(refusal, 400);
			return createAssistantMessage([{ type: "text", text: `summary ${sent.length}` }]);
		});
		const messages: AgentMessage[] = ["FIRST_FACT", "SECOND_FACT"].map((fact, index) => ({
			role: "user",
			content: `${fact} ${" work".repeat(1_050)}`,
			timestamp: index,
		}));

		const summary = await generateSummary(messages, model, 16_384, "key", undefined, undefined, undefined, {
			oneshotRetry: false,
		});

		expect(sent).toEqual([
			{ window: "FIRST_FACT", drops: false },
			{ window: "FIRST_FACT", drops: true },
			{ window: "SECOND_FACT", drops: false },
			{ window: "SECOND_FACT", drops: true },
		]);
		expect(summary).toBe("summary 4");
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

/**
 * A Gemini model without thinking, for two turns, a carried summary and extra context written in four-byte words of
 * one token each: the byte estimate tests count with (NODE_ENV=test) is then the native count, so the session fitter
 * gives what it gives in production.
 */
function geminiModel(): Model {
	return {
		...getBundledModel("google", "gemini-2.5-flash"),
		reasoning: false,
		thinking: undefined,
		contextWindow: 40_000,
		maxTokens: 32_000,
	};
}

interface FittedCall {
	input: number;
	output: number;
	status: "refused" | "length" | "ok";
}

interface FittingHostOptions {
	/** The stream reports the limit it fitted; a direct call or a remote endpoint does not. */
	report?: boolean;
	/** The conversation's 8,000 words, split into this many turns. */
	turns?: number;
	/** The host also refuses the first call, as a host that counts more than the strict count would. */
	refuseFirst?: boolean;
	/** The answer to this call (counted from 0) is this many words instead of a short summary. */
	longAnswer?: { call: number; words: number };
}

/**
 * A session stream as the coding agent's: it fits the output limit to the window with agent-core's fitter and, unless
 * `report` is false, reports the limit through `onFittedMaxTokens`. The host refuses prompt plus output over
 * `providerWindow` and stops a summary for length when it is given less than `need` output tokens (per call, counted
 * from 0, when `need` is a function).
 */
async function summarizeOverFittingHost(
	providerWindow: number,
	need: number | ((call: number) => number),
	{ report = true, turns = 2, refuseFirst = false, longAnswer }: FittingHostOptions = {},
) {
	const model = geminiModel();
	const tokenizer = new Tokenizer(model);
	const calls: FittedCall[] = [];
	const text = (content: unknown) =>
		typeof content === "string"
			? content
			: Array.isArray(content)
				? content.map(block => (block.type === "text" ? block.text : "")).join("")
				: "";
	const result = await generateSummary(
		Array.from({ length: turns }, (_, i): AgentMessage => ({
			role: "user",
			content: `turn ${i}${" the".repeat(8_000 / turns)}`,
			timestamp: i,
		})),
		model,
		16_384,
		"key",
		undefined,
		undefined,
		" the".repeat(9_000),
		{
			oneshotRetry: false,
			extraContext: [" the".repeat(19_600)],
			completeImpl: async (requestModel, context, options) => {
				const output = fitOutputTokensToContextWindow(requestModel, context, options?.maxTokens, tokenizer) ?? 0;
				if (report) options?.onFittedMaxTokens?.(output);
				const prompt = context.messages.map(message => text(message.content)).join("\n");
				const input = tokenizer.countTokens(`${context.systemPrompt ?? ""}\n${prompt}`, "strict");
				const index = calls.length;
				if (input + output > providerWindow || (refuseFirst && index === 0)) {
					calls.push({ input, output, status: "refused" });
					const message = `prompt is too long: ${input + output} tokens > ${providerWindow} maximum`;
					throw new AIError.ProviderHttpError(message, 400);
				}
				const length = output < (typeof need === "number" ? need : need(index));
				calls.push({ input, output, status: length ? "length" : "ok" });
				const answer = longAnswer?.call === index ? " the".repeat(longAnswer.words) : "short";
				return createAssistantMessage([{ type: "text", text: answer }], length ? "length" : "stop");
			},
		},
	).catch((error: Error) => `error: ${error.message}`);
	return { calls, finished: result === "short", result };
}

/** Calls that went out with more output than the last refused call before them, other than a length extra's. */
function grownAfterRefusal(calls: FittedCall[]): FittedCall[] {
	let refused: FittedCall | undefined;
	return calls.filter((call, i) => {
		const previous = calls[i - 1];
		const lengthExtra = previous?.status === "length" && previous.input === call.input;
		const grown = refused !== undefined && !lengthExtra && call.output > refused.output;
		if (call.status === "refused") refused = call;
		return grown;
	});
}

describe("summary output limit after a refusal, under the session's request fitter", () => {
	test("a retry over the refused call's messages asks for no more output than that call went out with", async () => {
		// Over the smaller prompt of a retry, the fitter gives more output than the refused call went out with, and the
		// host refuses that too. Both later windows cover the refused call's messages, so both keep its limit.
		const capped = await summarizeOverFittingHost(35_500, 0);
		expect(capped.calls[0].status).toBe("refused");
		expect(grownAfterRefusal(capped.calls)).toEqual([]);
		expect(capped.finished).toBe(true);

		// A stream that reports no limit (a direct call, a remote endpoint) leaves the asks as they were: the same first
		// call, and the fitter's growth after the refusal comes back.
		const unreported = await summarizeOverFittingHost(35_500, 0, { report: false });
		expect(unreported.calls[0]).toEqual(capped.calls[0]);
		expect(grownAfterRefusal(unreported.calls).length).toBeGreaterThan(0);
	});

	test("a summary the cap cut short goes once more at the limit the fold would have sent", async () => {
		const { calls, finished } = await summarizeOverFittingHost(37_500, 3_000);
		expect(calls[0].status).toBe("refused");
		const cut = calls.findIndex(call => call.status === "length");
		expect(cut).toBeGreaterThan(0);
		expect(calls[cut].output).toBe(calls[0].output);
		expect(calls[cut + 1].input).toBe(calls[cut].input);
		expect(calls[cut + 1].output).toBeGreaterThan(calls[cut].output);
		expect(finished).toBe(true);
	});

	test("a summary the prompt's size cut short goes once more over a smaller prompt", async () => {
		// The fitter lowers the first call to its 1,024-token floor and the summary stops for length; no call is refused.
		const { calls, finished } = await summarizeOverFittingHost(38_500, 3_000);
		expect(calls[0]).toMatchObject({ status: "length", output: 1_024 });
		expect(calls[1].input).toBeLessThan(calls[0].input);
		expect(calls[1].output).toBeGreaterThan(calls[0].output);
		expect(calls.slice(1).every(call => call.status === "ok")).toBe(true);
		expect(finished).toBe(true);
	});

	test("a window gets one extra call for a summary cut short, whichever the cause", async () => {
		// Cut short at the fitter's floor, then again over the smaller prompt: no third call, though the window still has
		// messages to drop.
		const floor = await summarizeOverFittingHost(40_000, 13_000, { turns: 8 });
		expect(floor.calls.map(call => call.status)).toEqual(["length", "length"]);
		expect(floor.calls[1].input).toBeLessThan(floor.calls[0].input);
		expect(floor.result).toContain("Summarization failed");

		// Cut short at the refused call's limit, then again at the limit the fold would have sent: no re-plan after it.
		const cap = await summarizeOverFittingHost(36_000, 13_000);
		expect(cap.calls.map(call => call.status)).toEqual(["refused", "length", "length"]);
		expect(cap.calls[2].input).toBe(cap.calls[1].input);
		expect(cap.result).toContain("Summarization failed");

		// Re-planned after a summary cut short at the fitter's floor, then cut short at the refused call's limit: no call at
		// the limit the fold would have sent without the cap. The host refuses the first call; the window after it carries
		// a long summary, so its first call goes out at the fitter's floor.
		const both = await summarizeOverFittingHost(60_000, call => (call < 2 ? 1_000 : 1_300), {
			turns: 8,
			refuseFirst: true,
			longAnswer: { call: 1, words: 12_000 },
		});
		expect(both.calls.map(call => call.status)).toEqual(["refused", "ok", "length", "length"]);
		expect(both.calls[3].input).toBeLessThan(both.calls[2].input);
		expect(both.result).toContain("Summarization failed");
	});
});
