import { afterEach, describe, expect, test, vi } from "bun:test";
import {
	type AgentMessage,
	asksLegacyFoldOutputFit,
	fitOutputTokensAsLegacyFold,
	fitOutputTokensToContextWindow,
} from "@oh-my-pi/pi-agent-core";
import { generateSummary } from "@oh-my-pi/pi-agent-core/compaction";
import { resolveTelemetry } from "@oh-my-pi/pi-agent-core/telemetry";
import { Tokenizer } from "@oh-my-pi/pi-agent-core/tokenizer";
import type { Context, Model } from "@oh-my-pi/pi-ai";
import * as ai from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { logger } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers";

const SEED = 0x9191_0b0d;
const CASES = 400;

function baseModel(): Model {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Missing bundled Anthropic Claude Sonnet 4.5 model");
	return model;
}

/** A Gemini model without thinking, so no provider raises the output a summary asks for. */
function geminiModel(): Model {
	const model = getBundledModel("google", "gemini-2.5-flash");
	if (!model) throw new Error("Missing bundled Google Gemini 2.5 Flash model");
	return { ...model, reasoning: false, thinking: undefined, contextWindow: 40_000, maxTokens: 32_000 };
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
	/** The call's prompt, so a test can read which summarization prompt it carried. */
	prompt: string;
	/** Whether the call asked a request fitter for the legacy fold's fit: the mark of the legacy replay. */
	legacy: boolean;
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
			prompt: content[0].text,
			legacy: asksLegacyFoldOutputFit(options),
		});
		if (rejected) throw new Error(`400 prompt is too long: ${input + output} tokens > ${providerWindow} maximum`);
		return createAssistantMessage([{ type: "text", text: words(rng, rng.int(1, Math.min(output, 4_000))) }]);
	});
	return { calls, spy };
}

type Outcome = "ok" | "length" | "overflow";

/**
 * A host that answers each summary call it receives with the next scripted outcome (a call the memo answers never
 * reaches it); the legacy fold's calls succeed and are marked "legacy".
 */
function scriptedHost(model: Model, script: Outcome[]) {
	const tokenizer = new Tokenizer(model);
	const calls: { outcome: Outcome | "legacy"; input: number; output: number; ceiling: number }[] = [];
	vi.spyOn(ai, "completeSimple").mockImplementation(async (sent, context, options) => {
		const content = context.messages[0]?.content;
		const text = Array.isArray(content) && content[0]?.type === "text" ? content[0].text : "";
		const input = tokenizer.countTokens(text, "strict");
		const output = options?.maxTokens ?? 0;
		const ceiling = sent.maxTokens || Number.POSITIVE_INFINITY;
		if (asksLegacyFoldOutputFit(options)) {
			calls.push({ outcome: "legacy", input, output, ceiling });
			return createAssistantMessage([{ type: "text", text: "summary" }]);
		}
		const outcome = script[calls.length] ?? "ok";
		calls.push({ outcome, input, output, ceiling });
		if (outcome === "overflow") throw new Error(`400 prompt is too long: ${input + output} tokens > 30000 maximum`);
		return createAssistantMessage([{ type: "text", text: "summary" }], outcome === "length" ? "length" : "stop");
	});
	return calls;
}

/** The coding agent's session fitter (`settings-stream-fn.ts`): the legacy fold's fit for its replay, else the fit to the window. */
function sessionFit(model: Model, context: Context, options: ai.SimpleStreamOptions | undefined): number | undefined {
	const fit = asksLegacyFoldOutputFit(options) ? fitOutputTokensAsLegacyFold : fitOutputTokensToContextWindow;
	return fit(model, context, options?.maxTokens, new Tokenizer(model));
}

/**
 * A provider as pi-ai runs one: it builds the request's body (the prompt and the output it sends, sized by `fit` where
 * a host's fitter sizes it, and `extra`), hands it to the payload hook (unless it is one that calls none), ends the
 * request when the hook fails or (when it reads it) its signal has ended, and else sends it to `answer`.
 */
function payloadHost(
	fit:
		| ((model: Model, context: Context, options: ai.SimpleStreamOptions | undefined) => number | undefined)
		| undefined,
	answer: (body: object, options: ai.SimpleStreamOptions | undefined) => Promise<ai.AssistantMessage>,
	extra: object = {},
	readsSignal = true,
	callsHook = true,
) {
	return async (model: Model, context: Context, options?: ai.SimpleStreamOptions) => {
		const content = context.messages[0]?.content;
		const body = {
			system: context.systemPrompt,
			prompt: Array.isArray(content) && content[0]?.type === "text" ? content[0].text : "",
			maxOutputTokens: fit ? fit(model, context, options) : options?.maxTokens,
			...extra,
		};
		try {
			if (callsHook) await options?.onPayload?.(body, model);
		} catch {
			return createAssistantMessage([], options?.signal?.aborted ? "aborted" : "error");
		}
		if (readsSignal && options?.signal?.aborted) return createAssistantMessage([], "aborted");
		return await answer(body, options);
	};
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
		let replayed = 0;
		let held = 0;
		let skipped = 0;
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
			// Where the held attempt starts: the call count when generateSummary announces it.
			let heldStart = -1;
			const warn = vi.spyOn(logger, "warn").mockImplementation((message: string) => {
				if (message.includes("running it again held")) heldStart = calls.length;
			});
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
				// The legacy replay's calls are the legacy fold's, with its fixed output cap, and are held to nothing here.
				if (call.legacy) return;
				expect(call.output, label).toBeGreaterThan(0);
				expect(call.output, label).toBeLessThanOrEqual(call.ceiling);
				expect(call.input + call.ceiling, `${label}, call ${k}`).toBeLessThanOrEqual(contextWindow);
				const replaced = calls[k - 1];
				// The held attempt's first call replaces no call of its own attempt.
				if (!replaced?.rejected || k === heldStart) return;
				retried++;
				const retry = `${label}, retry ${k}`;
				expect(call.output, retry).toBeLessThanOrEqual(replaced.output);
				expect(call.ceiling, retry).toBeLessThan(replaced.ceiling);
				expect(call.input + call.output, retry).toBeLessThan(replaced.input + replaced.output);
				expect(call.input + call.ceiling, retry).toBeLessThan(replaced.input + replaced.ceiling);
			});
			// Before the legacy fold, no request goes out twice: the held attempt gets each request the fold already sent
			// from the memo, refused or answered.
			const legacyAt = calls.findIndex(call => call.legacy);
			const own = legacyAt < 0 ? calls : calls.slice(0, legacyAt);
			own.forEach((call, k) => {
				const resent = own
					.slice(0, k)
					.some(
						earlier =>
							earlier.prompt === call.prompt &&
							earlier.output === call.output &&
							earlier.ceiling === call.ceiling,
					);
				expect(resent, `${label}, call ${k}`).toBe(false);
			});
			if (heldStart >= 0 && heldStart < own.length) {
				// The held attempt sent a request the fold never sent.
				held++;
			} else if (heldStart >= 0) {
				// The held attempt ran and every request it made was one the fold had sent.
				skipped++;
			}
			warn.mockRestore();
			// The legacy fold runs once, after the fold's own calls and the held attempt's, and only where the host refused
			// the last call before it or the fold sent none (a prompt that leaves no output room).
			const first = calls.findIndex(call => call.legacy);
			if (first >= 0) {
				replayed++;
				expect(
					calls.slice(first).every(call => call.legacy),
					label,
				).toBe(true);
				expect(calls[first - 1]?.rejected, label).not.toBe(false);
			}
			spy.mockRestore();
		}
		expect(settled).toBe(CASES);
		// The draw covers both outcomes, the retry path, the held attempt run, and the legacy replay. A request the
		// held attempt sends that the fold never sent needs the hold to bind, so it needs a later window to ask for
		// more than the session fitter gave the refused call. This draw's model stops its output at the context
		// window, so the fitter returns every ask unchanged and the hold almost never binds here (1 case of 400 at
		// this seed, 0 at seeds 1, 2 and 3): a count over this draw would be a coin flip, and the binding hold is
		// covered instead by "the hold covers the refused call's messages and no later window" and by "a later
		// refusal lowers the hold", which script the host.
		expect(summarized).toBeGreaterThan(CASES / 4);
		expect(summarized).toBeLessThan(CASES);
		expect(retried).toBeGreaterThan(20);
		expect(replayed).toBeGreaterThan(20);
		expect(held + skipped).toBeGreaterThan(20);
		expect(skipped).toBeGreaterThan(5);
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

	test("the held attempt sends no request the fold already sent", async () => {
		const model = { ...baseModel(), contextWindow: 8_000, maxTokens: 0 };
		const { calls } = provider(model, 4_800, random(7));
		const warned: string[] = [];
		vi.spyOn(logger, "warn").mockImplementation((message: string) => {
			warned.push(message);
		});
		const messages: AgentMessage[] = [{ role: "user", content: `turn 0${" the".repeat(1_200)}`, timestamp: 0 }];

		// The fold's retry after its first refusal asks for no more than the refused call was fitted to, and the host
		// refuses it too: the held attempt, run again from the start, makes the same two requests and sends neither.
		await generateSummary(messages, model, 2_000, "key", undefined, undefined, " the".repeat(2_400)).catch(
			() => undefined,
		);

		expect(warned.some(message => message.includes("running it again held"))).toBe(true);
		expect(calls.map(call => [call.rejected, call.legacy])).toEqual([
			[true, false],
			[true, false],
			[true, true],
		]);
		expect(calls[1].output).toBeLessThanOrEqual(calls[0].output);
	});

	test("a request the held attempt gets from the memo opens no chat span", async () => {
		const model = { ...baseModel(), contextWindow: 8_000, maxTokens: 0 };
		const { calls } = provider(model, 4_800, random(7));
		vi.spyOn(logger, "warn").mockImplementation(() => undefined);
		let chatSpans = 0;
		const telemetry = resolveTelemetry(
			{
				onSpanStart: span => {
					if (span.kind === "chat") chatSpans++;
				},
			},
			undefined,
		);
		const messages: AgentMessage[] = [{ role: "user", content: `turn 0${" the".repeat(1_200)}`, timestamp: 0 }];

		// The held attempt makes the fold's two refused requests again and gets both from the memo: telemetry reports
		// only the three calls that went out.
		await generateSummary(messages, model, 2_000, "key", undefined, undefined, " the".repeat(2_400), {
			telemetry,
		}).catch(() => undefined);

		expect(calls).toHaveLength(3);
		expect(chatSpans).toBe(calls.length);
	});

	test("the held attempt re-plans one summary cut short, not one per window", async () => {
		const model = { ...baseModel(), contextWindow: 40_000, maxTokens: 32_000 };
		vi.spyOn(logger, "warn").mockImplementation(() => undefined);
		const calls = scriptedHost(model, ["length", "ok", "length", "ok"]);
		const messages = [0, 1].map((k): AgentMessage => ({
			role: "user",
			content: `turn ${k}${" the".repeat(8_000)}`,
			timestamp: k,
		}));

		// Attempt 1 ends at its first summary cut short. The held attempt gets that call from the memo, re-plans the
		// window smaller, finishes it, and ends at the next window's summary cut short: the legacy fold follows.
		await generateSummary(messages, model, 16_384, "key", undefined, undefined, undefined, { oneshotRetry: false });

		expect(calls.slice(0, 4).map(call => call.outcome)).toEqual(["length", "ok", "length", "legacy"]);
		expect(calls[1].input).toBeLessThan(calls[0].input);
	});

	test("the held attempt ends at its second summary cut short", async () => {
		const model = { ...baseModel(), contextWindow: 40_000, maxTokens: 32_000 };
		vi.spyOn(logger, "warn").mockImplementation(() => undefined);
		const calls = scriptedHost(model, ["length", "length", "ok"]);
		const messages = [0, 1].map((k): AgentMessage => ({
			role: "user",
			content: `turn ${k}${" the".repeat(8_000)}`,
			timestamp: k,
		}));

		// The re-planned window is cut short too: no second re-plan, the legacy fold follows.
		await generateSummary(messages, model, 16_384, "key", undefined, undefined, undefined, { oneshotRetry: false });

		expect(calls.slice(0, 3).map(call => call.outcome)).toEqual(["length", "length", "legacy"]);
	});

	test("the hold covers the refused call's messages and no later window", async () => {
		const model = { ...baseModel(), contextWindow: 40_000, maxTokens: 32_000 };
		vi.spyOn(logger, "warn").mockImplementation(() => undefined);
		const calls = scriptedHost(model, ["overflow", "ok", "overflow", "overflow", "overflow", "overflow"]);
		const messages = Array.from({ length: 14 }, (_, k): AgentMessage => ({
			role: "user",
			content: `turn ${k}${" the".repeat(2_000)}`,
			timestamp: k,
		}));

		// Attempt 1 fails after six calls. The held attempt gets its first two from the memo; the next window starts
		// inside the first refused call's messages, so it asks for no more than that call did; the window after it
		// starts past them and asks for the fold's full output again.
		await generateSummary(messages, model, 16_384, "key", undefined, undefined, " the".repeat(20_000), {
			oneshotRetry: false,
		});

		expect(calls.map(call => call.outcome)).toEqual([
			"overflow",
			"ok",
			"overflow",
			"overflow",
			"overflow",
			"overflow",
			"ok",
			"ok",
		]);
		expect(calls[6].input).toBe(calls[2].input);
		expect(calls[6].output).toBe(calls[0].output);
		expect(calls[6].output).toBeLessThan(calls[2].output);
		expect(calls[7].output).toBe(13_107);
	});

	test("the memo tells apart requests that differ only in their prompt", async () => {
		const model = { ...baseModel(), contextWindow: 40_000, maxTokens: 32_000 };
		vi.spyOn(logger, "warn").mockImplementation(() => undefined);
		const calls = scriptedHost(model, ["overflow", "ok", "ok", "overflow", "overflow", "ok"]);
		const messages = Array.from({ length: 8 }, (_, k): AgentMessage => ({
			role: "user",
			content: `turn ${k}${" the".repeat(2_000)}`,
			timestamp: k,
		}));

		// Attempt 1's third and fourth calls ask for the same output under the same model limit over different
		// prompts; the host takes the first and refuses the second. The held attempt makes every request attempt 1
		// made and gets each one's own outcome from the memo, so it sends nothing and the legacy fold follows.
		await generateSummary(messages, model, 16_384, "key", undefined, undefined, undefined, { oneshotRetry: false });

		expect(calls[2].output).toBe(calls[3].output);
		expect(calls[2].ceiling).toBe(calls[3].ceiling);
		expect(calls[2].input).not.toBe(calls[3].input);
		expect(calls.slice(0, 5).map(call => call.outcome)).toEqual(["overflow", "ok", "ok", "overflow", "overflow"]);
		expect(calls.slice(5).every(call => call.outcome === "legacy")).toBe(true);
	});

	test("a later refusal lowers the hold", async () => {
		const model = { ...baseModel(), contextWindow: 40_000, maxTokens: 8_000 };
		vi.spyOn(logger, "warn").mockImplementation(() => undefined);
		const calls = scriptedHost(model, ["overflow", "overflow", "ok", "length"]);
		const messages = Array.from({ length: 4 }, (_, k): AgentMessage => ({
			role: "user",
			content: `turn ${k}${" the".repeat(2_000)}`,
			timestamp: k,
		}));

		// Attempt 1's retry is refused with less output than the first call, and attempt 1 ends at a summary cut
		// short at the model's whole limit. The held attempt holds each later window over those messages to the
		// retry's output, the lower of the two, and finishes without the legacy fold.
		await generateSummary(messages, model, 16_384, "key", undefined, undefined, undefined, { oneshotRetry: false });

		expect(calls.slice(0, 4).map(call => call.outcome)).toEqual(["overflow", "overflow", "ok", "length"]);
		expect(calls[1].output).toBeLessThan(calls[0].output);
		expect(calls.length).toBeGreaterThan(4);
		for (const call of calls.slice(4)) {
			expect(call.outcome).toBe("ok");
			expect(call.output).toBe(calls[1].output);
		}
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
		expect(calls.filter(call => !call.legacy)).toHaveLength(1);
		// The fold failed for its output budget, so the legacy fold ran once; it has no smaller plan either.
		expect(calls.filter(call => call.legacy)).toHaveLength(1);
	});

	test("a fold the host refuses until nothing is left to shrink replays the legacy fold", async () => {
		const model = { ...baseModel(), contextWindow: 40_000, maxTokens: 32_000 };
		const calls: { legacy: boolean; prompt: string; maxTokens: number | undefined }[] = [];
		vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, context, options) => {
			const legacy = asksLegacyFoldOutputFit(options);
			const content = context.messages[0]?.content;
			const prompt = Array.isArray(content) && content[0]?.type === "text" ? content[0].text : "";
			calls.push({ legacy, prompt, maxTokens: options?.maxTokens });
			// A host that refuses every call of the fold for the context's length and takes the legacy fold's.
			if (!legacy) throw new Error("400 prompt is too long: 41000 tokens > 40000 maximum");
			return createAssistantMessage([{ type: "text", text: "summary" }]);
		});

		const summary = await generateSummary(
			[0, 1].map((i): AgentMessage => ({
				role: "user",
				content: `turn ${i}${" task".repeat(3_000)}`,
				timestamp: i,
			})),
			model,
			16_384,
			"key",
			undefined,
			undefined,
			" work".repeat(1_000),
			{ oneshotRetry: false },
		);

		expect(summary).toBe("summary");
		const first = calls.findIndex(call => call.legacy);
		// The fold ran to its own end, and only then the legacy fold, once, to the end of the conversation.
		expect(first).toBeGreaterThan(1);
		expect(calls.slice(first).every(call => call.legacy)).toBe(true);
		const legacy = calls.slice(first);
		// The legacy fold's own cap on each call, and its prompt: the update prompt, the carried summary after the
		// conversation.
		expect(legacy.every(call => call.maxTokens === 13_107)).toBe(true);
		expect(legacy[0].prompt).toContain("Update existing handoff summary in <previous-summary> tags");
		expect(legacy[0].prompt.indexOf("<previous-summary>")).toBeGreaterThan(
			legacy[0].prompt.indexOf("</conversation>"),
		);
		// The fold's own calls carry this revision's prompt, and the carried summary inside the conversation.
		expect(calls[0].prompt).not.toContain("Update existing handoff summary");
		expect(calls[0].prompt.indexOf("<previous-summary>")).toBeLessThan(calls[0].prompt.indexOf("</conversation>"));
	});

	test("a summary cut short at its output limit replays the legacy fold", async () => {
		const model = { ...baseModel(), contextWindow: 40_000, maxTokens: 32_000 };
		const seen: { maxTokens: number | undefined; legacy: boolean }[] = [];
		vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, _context, options) => {
			const legacy = asksLegacyFoldOutputFit(options);
			seen.push({ maxTokens: options?.maxTokens, legacy });
			// Only the fold's own call stops at its limit; the legacy fold's larger cap finishes.
			return legacy
				? createAssistantMessage([{ type: "text", text: "summary" }])
				: createAssistantMessage([{ type: "text", text: "cut" }], "length");
		});

		const summary = await generateSummary(
			[{ role: "user", content: "Preserve this new fact.", timestamp: 1 }],
			model,
			16_384,
			"key",
			undefined,
			undefined,
			" work".repeat(39_000),
		);

		expect(summary).toBe("summary");
		expect(seen.map(call => call.legacy)).toEqual([false, true]);
		// The legacy fold's cap is its own: floor(0.8 × 16,384), not the room the fold counted.
		expect(seen[0].maxTokens).toBeLessThan(1_024);
		expect(seen[1].maxTokens).toBe(13_107);
	});

	test("a provider error worded like a summary cut short is not replayed", async () => {
		const model = { ...baseModel(), contextWindow: 40_000, maxTokens: 32_000 };
		let calls = 0;
		vi.spyOn(ai, "completeSimple").mockImplementation(async () => {
			calls++;
			// Word for word the fold's own error for a summary cut short, once the summarizer adds its prefix.
			return {
				...createAssistantMessage([], "error"),
				errorMessage: "model output ended incomplete (stopReason: length)",
			};
		});

		const error = await generateSummary(
			[{ role: "user", content: "fact", timestamp: 1 }],
			model,
			16_384,
			"key",
			undefined,
			undefined,
			undefined,
			{ oneshotRetry: false },
		).catch((error: Error) => error.message);

		expect(error).toBe("Summarization failed: model output ended incomplete (stopReason: length)");
		expect(calls).toBe(1);
	});

	test("a thinking-budget refusal at another status than 400 is not replayed", async () => {
		const model = { ...baseModel(), contextWindow: 40_000, maxTokens: 32_000 };
		const legacyCalls: boolean[] = [];
		vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, _context, options) => {
			legacyCalls.push(asksLegacyFoldOutputFit(options));
			throw new AIError.ProviderHttpError(
				"500 upstream error: thinking.enabled.budget_tokens: Input should be greater than or equal to 1024",
				500,
			);
		});

		const error = await generateSummary(
			[{ role: "user", content: "fact", timestamp: 1 }],
			model,
			16_384,
			"key",
			undefined,
			undefined,
			undefined,
			{ oneshotRetry: false },
		).catch((error: Error) => error.message);

		expect(error).toContain("500 upstream error");
		expect(legacyCalls).toEqual([false]);
	});

	test("the legacy fold halves its window after an overflow, as at the release base", async () => {
		// A window large enough that half the refused window stays above the 16,384-token input floor.
		const model = { ...baseModel(), contextWindow: 200_000, maxTokens: 32_000 };
		const tokenizer = new Tokenizer(model);
		const legacyInputs: number[] = [];
		vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, context, options) => {
			// The fold's call stops at its limit, so the legacy fold runs; its first call is refused for its length.
			if (!asksLegacyFoldOutputFit(options))
				return createAssistantMessage([{ type: "text", text: "cut" }], "length");
			const content = context.messages[0]?.content;
			const text = Array.isArray(content) && content[0]?.type === "text" ? content[0].text : "";
			legacyInputs.push(tokenizer.countTokens(text, "strict"));
			if (legacyInputs.length === 1) throw new Error("400 prompt is too long: 41000 tokens > 40000 maximum");
			return createAssistantMessage([{ type: "text", text: "summary" }]);
		});
		const messages = [0, 1, 2, 3].map((i): AgentMessage => ({
			role: "user",
			content: `turn ${i}${" the".repeat(10_000)}`,
			timestamp: i,
		}));

		const summary = await generateSummary(messages, model, 16_384, "key", undefined, undefined, undefined, {
			oneshotRetry: false,
		});

		expect(summary).toBe("summary");
		expect(legacyInputs.length).toBeGreaterThan(2);
		expect(Math.max(...legacyInputs.slice(1))).toBeLessThan(legacyInputs[0]);
	});

	test("a thinking budget under the provider's minimum replays the legacy fold", async () => {
		const model = { ...baseModel(), contextWindow: 40_000, maxTokens: 32_000 };
		const legacyCalls: boolean[] = [];
		vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, _context, options) => {
			const legacy = asksLegacyFoldOutputFit(options);
			legacyCalls.push(legacy);
			if (!legacy) {
				throw new AIError.ProviderHttpError(
					"400 validation error: thinking.enabled.budget_tokens: Input should be greater than or equal to 1024",
					400,
				);
			}
			return createAssistantMessage([{ type: "text", text: "summary" }]);
		});

		const summary = await generateSummary([{ role: "user", content: "fact", timestamp: 1 }], model, 16_384, "key");

		expect(summary).toBe("summary");
		expect(legacyCalls).toEqual([false, true]);
	});

	test("a refused authorization and a cancellation are never replayed", async () => {
		const model = { ...baseModel(), contextWindow: 40_000, maxTokens: 32_000 };
		const legacy: boolean[] = [];
		vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, _context, options) => {
			legacy.push(asksLegacyFoldOutputFit(options));
			// Worded as an overflow: the fold itself retries it as one, as at its parent, but the status ends the summary.
			throw new AIError.ProviderHttpError("403 prompt is too long for this key's quota", 403);
		});
		const messages: AgentMessage[] = [{ role: "user", content: "fact", timestamp: 1 }];

		const refused = await generateSummary(messages, model, 16_384, "key", undefined, undefined, undefined, {
			oneshotRetry: false,
		}).catch((error: Error) => error.message);

		expect(refused).toContain("403");
		expect(legacy.length).toBeGreaterThan(0);
		expect(legacy.every(call => !call)).toBe(true);

		const calls = legacy.length;
		const aborted = AbortSignal.abort(new Error("cancelled"));
		const stopped = await generateSummary(messages, model, 16_384, "key", aborted).catch(
			(error: Error) => error.name,
		);

		expect(stopped).toBe("AbortError");
		expect(legacy).toHaveLength(calls);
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

	test("an overflow the provider marks only in its error class is a budget failure", async () => {
		const model = { ...baseModel(), contextWindow: 40_000, maxTokens: 32_000 };
		vi.spyOn(logger, "warn").mockImplementation(() => undefined);
		const legacy: boolean[] = [];
		vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, _context, options) => {
			legacy.push(asksLegacyFoldOutputFit(options));
			if (asksLegacyFoldOutputFit(options)) return createAssistantMessage([{ type: "text", text: "summary" }]);
			// HTTP 400 whose text names no overflow: only the provider's classification says the context was too long.
			return {
				...createAssistantMessage([], "error"),
				errorStatus: 400,
				errorMessage: "invalid_argument",
				errorId: AIError.create(AIError.Flag.ContextOverflow),
			};
		});

		const summary = await generateSummary(
			[{ role: "user", content: "fact", timestamp: 1 }],
			model,
			16_384,
			"key",
			undefined,
			undefined,
			undefined,
			{ oneshotRetry: false },
		);

		expect(summary).toBe("summary");
		expect(legacy.at(-1)).toBe(true);
	});

	test("no request goes out twice in one compaction", async () => {
		// Nine identical turns: windows over them build the same request after the first one.
		const model = { ...baseModel(), contextWindow: 40_000, maxTokens: 32_000 };
		vi.spyOn(logger, "warn").mockImplementation(() => undefined);
		const tokenizer = new Tokenizer(model);
		const sent: string[] = [];
		vi.spyOn(ai, "completeSimple").mockImplementation(async (sentModel, context, options) => {
			const content = context.messages[0]?.content;
			const text = Array.isArray(content) && content[0]?.type === "text" ? content[0].text : "";
			const input = tokenizer.countTokens(text, "strict");
			const output = options?.maxTokens ?? 0;
			// The request by its model limit, its output, its fit and its prompt (hashed, so a failure stays readable).
			sent.push(`${sentModel.maxTokens}|${output}|${asksLegacyFoldOutputFit(options)}|${input}|${Bun.hash(text)}`);
			if (input + output > 40_000)
				throw new Error(`400 prompt is too long: ${input + output} tokens > 40000 maximum`);
			// The summary needs 18,000 output tokens: less stops it at the limit.
			return createAssistantMessage([{ type: "text", text: "short" }], output < 18_000 ? "length" : "stop");
		});
		const messages = Array.from({ length: 9 }, (_, k): AgentMessage => ({
			role: "user",
			content: " the".repeat(8_000),
			timestamp: k,
		}));

		await generateSummary(messages, model, 16_384, "key", undefined, undefined, undefined, {
			oneshotRetry: false,
		}).catch(() => undefined);

		expect(sent.length).toBeGreaterThan(1);
		expect(sent.filter((request, i) => sent.indexOf(request) !== i)).toEqual([]);
	});

	test("a refused authorization worded like an overflow ends the held attempt", async () => {
		const model = { ...baseModel(), contextWindow: 40_000, maxTokens: 32_000 };
		vi.spyOn(logger, "warn").mockImplementation(() => undefined);
		const outcomes: string[] = [];
		vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, _context, options) => {
			if (asksLegacyFoldOutputFit(options)) {
				outcomes.push("legacy");
				return createAssistantMessage([{ type: "text", text: "summary" }]);
			}
			if (outcomes.length === 0) {
				outcomes.push("length");
				return createAssistantMessage([{ type: "text", text: "cut" }], "length");
			}
			outcomes.push("403");
			throw new AIError.ProviderHttpError("403 prompt is too long for this key's quota", 403);
		});
		const messages = [0, 1].map((k): AgentMessage => ({
			role: "user",
			content: `turn ${k}${" the".repeat(8_000)}`,
			timestamp: k,
		}));

		// Attempt 1 ends at a summary cut short; the held attempt re-plans the window and the host refuses the key.
		const error = await generateSummary(messages, model, 16_384, "key", undefined, undefined, undefined, {
			oneshotRetry: false,
		}).catch((error: Error) => error.message);

		expect(error).toContain("403");
		expect(outcomes).toEqual(["length", "403"]);
	});

	test("a cancellation whose cause reads like an overflow enters no fallback", async () => {
		// No output to shrink and one message: the fold's own retry has nothing to re-plan.
		const model = { ...baseModel(), contextWindow: 40_000, maxTokens: 0 };
		const warned: string[] = [];
		vi.spyOn(logger, "warn").mockImplementation((message: string) => {
			warned.push(message);
		});
		const legacy: boolean[] = [];
		vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, _context, options) => {
			legacy.push(asksLegacyFoldOutputFit(options));
			if (legacy.length > 1) return createAssistantMessage([{ type: "text", text: "summary" }]);
			throw new AIError.AbortError("Request aborted", {
				cause: new Error("400 prompt is too long: 50000 tokens > 40000 maximum"),
			});
		});
		const messages: AgentMessage[] = [{ role: "user", content: "fact", timestamp: 1 }];

		const stopped = await generateSummary(messages, model, 16_384, "key", undefined, undefined, undefined, {
			oneshotRetry: false,
		}).catch((error: Error) => error.name);

		expect(stopped).toBe("AbortError");
		expect(legacy).toEqual([false]);

		// A signal aborted before the first call, with a reason worded as an overflow: nothing is sent or retried.
		const aborted = AbortSignal.abort(new Error("400 prompt is too long: 50000 tokens > 40000 maximum"));
		const before = await generateSummary(messages, model, 16_384, "key", aborted).catch((error: Error) => error.name);

		expect(before).toBe("AbortError");
		expect(legacy).toEqual([false]);
		expect(warned).toEqual([]);
	});

	test("a window re-planned after a summary cut short gets one call", async () => {
		const model = { ...baseModel(), contextWindow: 40_000, maxTokens: 32_000 };
		vi.spyOn(logger, "warn").mockImplementation(() => undefined);
		const calls = scriptedHost(model, ["length", "overflow", "ok", "ok", "ok", "ok"]);
		const messages = [0, 1].map((k): AgentMessage => ({
			role: "user",
			content: `turn ${k}${" the".repeat(8_000)}`,
			timestamp: k,
		}));

		// Attempt 1 ends at a summary cut short. The held attempt re-plans the window once; the host refuses that
		// call for its length, and the held attempt ends there: the legacy fold follows.
		await generateSummary(messages, model, 16_384, "key", undefined, undefined, undefined, { oneshotRetry: false });

		expect(calls.slice(0, 3).map(call => call.outcome)).toEqual(["length", "overflow", "legacy"]);
		expect(calls[1].input).toBeLessThan(calls[0].input);
	});

	test("a call refused for its size after the compaction was cancelled enters no fallback", async () => {
		// No output to shrink and one message: the fold has nothing to re-plan and ends at the refusal.
		const model = { ...baseModel(), contextWindow: 40_000, maxTokens: 0 };
		const warned: string[] = [];
		vi.spyOn(logger, "warn").mockImplementation((message: string) => {
			warned.push(message);
		});
		const controller = new AbortController();
		let calls = 0;
		vi.spyOn(ai, "completeSimple").mockImplementation(async () => {
			calls++;
			// The user cancels while the host refuses the call for its size; the refusal itself is no AbortError.
			controller.abort(new Error("cancelled"));
			throw new Error("400 prompt is too long: 50000 tokens > 40000 maximum");
		});
		const messages: AgentMessage[] = [{ role: "user", content: "fact", timestamp: 1 }];

		const error = await generateSummary(messages, model, 16_384, "key", controller.signal, undefined, undefined, {
			oneshotRetry: false,
		}).catch((error: Error) => error);

		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toContain("prompt is too long");
		expect(calls).toBe(1);
		expect(warned).toEqual([]);
	});

	test("the legacy fold does not send again a remote request the fold sent", async () => {
		const model = { ...baseModel(), contextWindow: 200_000 };
		const warned: string[] = [];
		vi.spyOn(logger, "warn").mockImplementation((message: string) => {
			warned.push(message);
		});
		const bodies: string[] = [];
		const messages: AgentMessage[] = [{ role: "user", content: "fact", timestamp: 1 }];

		await generateSummary(messages, model, 16_384, "key", undefined, undefined, undefined, {
			oneshotRetry: false,
			remoteEndpoint: "https://summarizer.example/compact",
			fetch: async (_input, init) => {
				bodies.push(String(init?.body));
				// The endpoint refuses every request for its length.
				return new Response(
					JSON.stringify({ error: { message: "prompt is too long: 50000 tokens > 40000 maximum" } }),
					{ status: 400 },
				);
			},
		}).catch(() => undefined);

		// The legacy fold's first request is the fold's first one (the same prompt and output): the memo answers it.
		expect(warned).toContain("Compaction summary failed for its output budget; replaying the legacy fold");
		expect(bodies.length).toBeGreaterThan(0);
		expect(bodies.filter((body, i) => bodies.indexOf(body) !== i)).toEqual([]);
	});

	for (const { host, reserve, focus, sent } of [
		// No request fitter reads the legacy fit, so the legacy fold's first request builds the first attempt's body.
		{ host: false, reserve: 20_000, focus: 0, sent: [false] },
		{ host: false, reserve: 1_000, focus: 0, sent: [false] },
		// Through a host's request path both fitters forward an ask that fits, under their floor or not...
		{ host: true, reserve: 20_000, focus: 0, sent: [false] },
		{ host: true, reserve: 1_000, focus: 0, sent: [false] },
		// ...and the legacy fit raises an ask under the floor that does not fit to the floor: another body.
		{ host: true, reserve: 1_000, focus: 36_500, sent: [false, true] },
	]) {
		test(`the memo stops a legacy fold request whose body the first attempt sent (host ${host}, reserve ${reserve}, focus ${focus})`, async () => {
			// If this regresses, the memo tells the legacy fold's first request from the first attempt's by its fit option
			// alone and the host gets the same body again; or it takes two bodies for one and the legacy fold never sends
			// the request its fit raised. The model's output limit is the legacy fold's cap (80% of the reserve), so the
			// legacy fold's first request has the first attempt's model limit, output and prompt, and differs in its fit.
			const model = { ...geminiModel(), maxTokens: reserve * 0.8 };
			vi.spyOn(logger, "warn").mockImplementation(() => undefined);
			const legacy: boolean[] = [];
			const fit = host ? sessionFit : undefined;
			const answer = payloadHost(fit, async (_body, options) => {
				legacy.push(asksLegacyFoldOutputFit(options));
				// The host takes the legacy fold's request as the release base sized it.
				if (asksLegacyFoldOutputFit(options)) return createAssistantMessage([{ type: "text", text: "summary" }]);
				throw new Error("400 prompt is too long: 50000 tokens > 40000 maximum");
			});
			vi.spyOn(ai, "completeSimple").mockImplementation(answer);
			const messages: AgentMessage[] = [{ role: "user", content: "fact", timestamp: 1 }];

			const summary = await generateSummary(
				messages,
				model,
				reserve,
				"key",
				undefined,
				focus > 0 ? " the".repeat(focus) : undefined,
				undefined,
				{ oneshotRetry: false, ...(host ? { completeImpl: answer as never } : {}) },
			).catch((error: Error) => error.message);

			expect(legacy).toEqual(sent);
			expect(summary).toBe(sent.length > 1 ? "summary" : "400 prompt is too long: 50000 tokens > 40000 maximum");
		});
	}

	for (const { host, reserve, focus, sent } of [
		// No request fitter reads the legacy fit: the legacy fold's first request has the first attempt's fields.
		{ host: false, reserve: 20_000, focus: 0, sent: [false] },
		{ host: false, reserve: 1_000, focus: 0, sent: [false] },
		// Through a host's request path both fitters forward an ask at or over their floor alike...
		{ host: true, reserve: 20_000, focus: 0, sent: [false] },
		// ...but the legacy fit can raise an ask under it, so the fields tell the requests apart, and without a body to
		// read the memo sends the request (here the host builds the first attempt's body again)...
		{ host: true, reserve: 1_000, focus: 0, sent: [false, true] },
		// ...as it must where the legacy fit raises the ask: another body.
		{ host: true, reserve: 1_000, focus: 36_500, sent: [false, true] },
	]) {
		test(`without a payload hook the memo tells a legacy fold request apart by its fields (host ${host}, reserve ${reserve}, focus ${focus})`, async () => {
			// If this regresses, the memo gives a provider that calls no payload hook another request's outcome (a fit
			// that can change what is sent is left out of the request's key), or sends a request the compaction already
			// sent (a fit that cannot change it is put in).
			const model = { ...geminiModel(), maxTokens: reserve * 0.8 };
			vi.spyOn(logger, "warn").mockImplementation(() => undefined);
			const legacy: boolean[] = [];
			const fit = host ? sessionFit : undefined;
			const answer = payloadHost(
				fit,
				async (_body, options) => {
					legacy.push(asksLegacyFoldOutputFit(options));
					if (asksLegacyFoldOutputFit(options)) return createAssistantMessage([{ type: "text", text: "summary" }]);
					throw new Error("400 prompt is too long: 50000 tokens > 40000 maximum");
				},
				{},
				true,
				false,
			);
			vi.spyOn(ai, "completeSimple").mockImplementation(answer);
			const messages: AgentMessage[] = [{ role: "user", content: "fact", timestamp: 1 }];

			const summary = await generateSummary(
				messages,
				model,
				reserve,
				"key",
				undefined,
				focus > 0 ? " the".repeat(focus) : undefined,
				undefined,
				{ oneshotRetry: false, ...(host ? { completeImpl: answer as never } : {}) },
			).catch((error: Error) => error.message);

			expect(legacy).toEqual(sent);
			expect(summary).toBe(sent.length > 1 ? "summary" : "400 prompt is too long: 50000 tokens > 40000 maximum");
		});
	}

	for (const { extra, stopped } of [
		// The signal a provider carries in its request object is not sent: the body is still read.
		{ extra: { abortSignal: new AbortController().signal }, stopped: true },
		// A body whose JSON text could stand for more than one body is never taken for one sent before.
		{ extra: { count: 1n }, stopped: false },
		{ extra: { parts: new Map([["a", 1]]) }, stopped: false },
		{ extra: { bytes: new Uint8Array([1]) }, stopped: false },
		{ extra: { at: new Date(0) }, stopped: false },
		{ extra: { list: [undefined] }, stopped: false },
		{ extra: { ratio: Number.NaN }, stopped: false },
		{ extra: { limit: Number.POSITIVE_INFINITY }, stopped: false },
	]) {
		test(`the memo reads a body only as JSON data (${Object.keys(extra)[0]})`, async () => {
			// If this regresses, a body the memo cannot read whole is taken for the first attempt's, and the legacy fold
			// gets an answer to another request; or the signal a provider keeps in its request object hides every body.
			// Through the host's path, the legacy fold's first request asks for the same 800 tokens as the first attempt's
			// with the legacy fit, which both fitters leave as it is: only its body tells the two apart.
			const model = { ...geminiModel(), maxTokens: 800 };
			vi.spyOn(logger, "warn").mockImplementation(() => undefined);
			const sent: boolean[] = [];
			const answer = payloadHost(
				sessionFit,
				async (_body, options) => {
					sent.push(asksLegacyFoldOutputFit(options));
					throw new Error("400 prompt is too long: 50000 tokens > 40000 maximum");
				},
				extra,
			);
			vi.spyOn(ai, "completeSimple").mockImplementation(answer);
			const messages: AgentMessage[] = [{ role: "user", content: "fact", timestamp: 1 }];

			await generateSummary(messages, model, 1_000, "key", undefined, undefined, undefined, {
				oneshotRetry: false,
				completeImpl: answer as never,
			}).catch(() => undefined);

			expect(sent).toEqual(stopped ? [false] : [false, true]);
		});
	}

	test("the memo stops a request whose body was sent before on a provider that does not read its signal", async () => {
		// If this regresses, the memo only ends the request's signal, and a provider that does not read it before sending
		// sends the legacy fold's first request, whose body the first attempt sent.
		const model = { ...geminiModel(), maxTokens: 800 };
		vi.spyOn(logger, "warn").mockImplementation(() => undefined);
		const sent: boolean[] = [];
		const answer = payloadHost(
			sessionFit,
			async (_body, options) => {
				sent.push(asksLegacyFoldOutputFit(options));
				throw new Error("400 prompt is too long: 50000 tokens > 40000 maximum");
			},
			{},
			false,
		);
		vi.spyOn(ai, "completeSimple").mockImplementation(answer);
		const messages: AgentMessage[] = [{ role: "user", content: "fact", timestamp: 1 }];

		await generateSummary(messages, model, 1_000, "key", undefined, undefined, undefined, {
			oneshotRetry: false,
			completeImpl: answer as never,
		}).catch(() => undefined);

		expect(sent).toEqual([false]);
	});

	for (const step of ["first attempt", "legacy fold"] as const) {
		test(`a refused authorization the provider flags as an overflow ends the ${step}`, async () => {
			// If this regresses, the fold kept from the parent or the release base reads the provider's class on the error,
			// takes the 403 for an overflow, sends again and returns a summary where both bases stop at the refusal.
			const run = async (flagged: boolean) => {
				const calls: boolean[] = [];
				const messages = Array.from({ length: 6 }, (_, timestamp): AgentMessage => ({
					role: "user",
					timestamp,
					content: `turn ${timestamp}${" the".repeat(8_000)}`,
				}));
				const result = await generateSummary(
					messages,
					{ ...geminiModel(), contextWindow: 100_000 },
					16_384,
					"key",
					undefined,
					undefined,
					undefined,
					{
						oneshotRetry: false,
						completeImpl: (async (_model: unknown, _context: unknown, options: object | undefined) => {
							const legacy = asksLegacyFoldOutputFit(options);
							calls.push(legacy);
							// The legacy fold is reached through summaries cut short in the first two attempts.
							if (step === "legacy fold" && !legacy) return createAssistantMessage([], "length");
							if (calls.filter(call => call === (step === "legacy fold")).length === 1) {
								return {
									...createAssistantMessage([], "error"),
									errorStatus: 403,
									errorMessage: "opaque refusal",
									...(flagged ? { errorId: AIError.create(AIError.Flag.ContextOverflow) } : {}),
								};
							}
							return createAssistantMessage([{ type: "text", text: "short" }]);
						}) as never,
					},
				).catch((error: Error) => error.message);
				return { result, calls };
			};
			const plain = await run(false);
			expect(plain.result).toContain("opaque refusal");
			expect(await run(true)).toEqual(plain);
		});
	}

	test("a cancellation leaves the class of the same error in a later compaction as it was", async () => {
		// If this regresses, a class read with a cancelled compaction's signal is kept for the error object, and a later
		// compaction that meets the same object skips the legacy fold a fresh error with the same text gets.
		vi.spyOn(logger, "warn").mockImplementation(() => undefined);
		const reused = new Error("400 prompt is too long: 50000 tokens > 40000 maximum");
		const model = { ...geminiModel(), maxTokens: 0 };
		const messages: AgentMessage[] = [{ role: "user", content: "fact", timestamp: 0 }];
		const compare = async (error: Error, cancel?: AbortController) => {
			let summaryCalls = 0;
			let replayCalls = 0;
			const result = await generateSummary(messages, model, 16_384, "key", cancel?.signal, undefined, undefined, {
				oneshotRetry: false,
				completeImpl: (async (_model: unknown, _context: unknown, options: object | undefined) => {
					if (asksLegacyFoldOutputFit(options)) {
						replayCalls++;
						return createAssistantMessage([{ type: "text", text: "short" }]);
					}
					summaryCalls++;
					cancel?.abort(new Error("cancelled"));
					throw error;
				}) as never,
			}).catch((failure: Error) => failure.message);
			return { result, summaryCalls, replayCalls };
		};
		const fresh = await compare(new Error(reused.message));
		const cancelled = await compare(reused, new AbortController());
		const healthy = await compare(reused);
		expect(fresh).toEqual({ result: "short", summaryCalls: 1, replayCalls: 1 });
		expect(cancelled.replayCalls).toBe(0);
		expect(healthy).toEqual(fresh);
	});

	test("the first attempt sends a retry and the next window that share a prompt and an ask, as the parent's fold does", async () => {
		// If this regresses, the first attempt answers a request it already sent from the memo, and its calls are no
		// longer the parent's. The retry over the first turn and the window over the second build the same prompt (equal
		// turns, the same carried summary) and ask; only the model limit the retry lowered tells them apart.
		const calls: { modelLimit: number | null; ask: number | undefined; prompt: number }[] = [];
		const messages = [0, 1].map((timestamp): AgentMessage => ({
			role: "user",
			content: " the".repeat(8_000),
			timestamp,
		}));
		const summary = await generateSummary(messages, geminiModel(), 16_384, "key", undefined, undefined, "short", {
			oneshotRetry: false,
			completeImpl: (async (model: Model, context: Context, options: { maxTokens?: number }) => {
				const content = context.messages[0]?.content;
				const prompt = Array.isArray(content) && content[0]?.type === "text" ? content[0].text : "";
				calls.push({ modelLimit: model.maxTokens, ask: options?.maxTokens, prompt: Bun.hash(prompt) as number });
				if (prompt.split("<start_of_turn>user").length - 1 === 2) {
					throw new Error("400 prompt is too long: 41000 tokens > 40000 maximum");
				}
				return createAssistantMessage([{ type: "text", text: "short" }]);
			}) as never,
		});

		expect(summary).toBe("short");
		expect(calls.map(({ modelLimit, ask }) => [modelLimit, ask])).toEqual([
			[23_617, 15_955],
			[23_616, 13_107],
			[32_000, 13_107],
		]);
		expect(calls[1].prompt).toBe(calls[2].prompt);
	});

	test("the memo tells apart two requests that differ only in the model's output limit, which caps the thinking on the wire", async () => {
		// If this regresses, the held attempt gets the answer of the first attempt's second window for its retry over the
		// first turn: the two share a prompt and an ask, but at high effort the retry's lower model limit cuts the output
		// plus thinking on the wire (23,574 against 29,491), so the host answers them differently. The held attempt then
		// carries the wrong summary and sends a window the first attempt never built.
		const budget = 16_384;
		const calls: string[] = [];
		const messages: AgentMessage[] = [
			{ role: "user", content: `§${" the".repeat(8_000)}`, timestamp: 0 },
			{ role: "user", content: `§${" the".repeat(8_000)}`, timestamp: 1 },
			{ role: "user", content: `¤${" a".repeat(4_000)}`, timestamp: 2 },
		];
		const model = { ...baseModel(), contextWindow: 40_000, maxTokens: 32_000 };
		const result = await generateSummary(messages, model, 16_384, "key", undefined, undefined, "short 23574", {
			oneshotRetry: false,
			thinkingLevel: "high" as never,
			completeImpl: (async (
				callModel: Model,
				context: Context,
				options: { maxTokens?: number; reasoning?: string },
			) => {
				const content = context.messages[0]?.content;
				const prompt = Array.isArray(content) && content[0]?.type === "text" ? content[0].text : "";
				const limit = callModel.maxTokens ?? 0;
				const ask = options?.maxTokens ?? limit;
				// pi-ai's budget thinking: the asked output plus the budget, capped at the model's output limit.
				const wire = options?.reasoning === "high" ? Math.min(ask + budget, limit) : ask;
				const turns = prompt.split("§").length - 1;
				const legacy = asksLegacyFoldOutputFit(options) ? "L" : "";
				calls.push(`${legacy}${callModel.maxTokens}/${ask}/${wire}/${turns}${prompt.includes("¤") ? "u" : ""}`);
				if (turns >= 2 || (prompt.includes("¤") && wire > 2_000)) {
					throw new Error("400 prompt is too long: 41000 tokens > 40000 maximum");
				}
				return createAssistantMessage([{ type: "text", text: `short ${wire}` }]);
			}) as never,
		}).catch((error: Error) => error.message);

		expect(result).toBe("400 prompt is too long: 41000 tokens > 40000 maximum");
		expect(calls).toEqual([
			"23575/15965/23575/2",
			"23574/13107/23574/1",
			"31968/13107/29491/1",
			"32000/13107/29491/0u",
			"L32000/13107/29491/1",
			"L32000/13107/29491/1",
			"L32000/13107/29491/0u",
		]);
	});
});
