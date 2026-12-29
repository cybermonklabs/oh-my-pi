import { expect, test } from "bun:test";
import { generateSummary } from "@oh-my-pi/pi-agent-core/compaction";
import { Tokenizer } from "@oh-my-pi/pi-agent-core/tokenizer";
import type { Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSettingsAwareStreamFn } from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";

test("a compaction summary goes out with the output limit it asked for", async () => {
	// If this regresses, the session's stream function raises the limit of a summary whose window is nearly full back to
	// 1,024 tokens, and a provider that counts prompt and output together refuses the request. A model without thinking:
	// with it, and for most providers, the request is cut to the model's own limit later and hides the raise.
	const model: Model = {
		...getBundledModel("google", "gemini-2.5-flash"),
		reasoning: false,
		thinking: undefined,
		contextWindow: 40_000,
		maxTokens: 32_000,
	};
	const streamFn = createSettingsAwareStreamFn(Settings.isolated());
	const asked: (number | undefined)[] = [];
	const sent: unknown[] = [];
	await generateSummary(
		[{ role: "user", content: "Preserve this new fact.", timestamp: 1 }],
		model,
		16_384,
		"key",
		undefined,
		undefined,
		" work".repeat(39_000),
		{
			oneshotRetry: false,
			completeImpl: async (requestModel, context, options) => {
				asked.push(options?.maxTokens);
				return (await streamFn(requestModel, context, options)).result();
			},
			fetch: async (_input, init) => {
				sent.push(JSON.parse(String(init?.body)).generationConfig.maxOutputTokens);
				return Response.json({ error: { message: "captured" } }, { status: 400 });
			},
		},
	).catch(() => undefined);

	expect(asked).toHaveLength(1);
	expect(asked[0]).toBeLessThan(1_024);
	expect(sent).toEqual(asked);
});

test("the legacy replay of a summary under 1,024 tokens goes out as the legacy fold's did", async () => {
	// If this regresses, the session's stream function fits the legacy replay with this revision's fitter, which keeps
	// the 800 tokens the legacy fold asks for where the legacy fold's fitter sent max(1,024, room); the replay then sends
	// a request the legacy fold never sent.
	const model: Model = {
		...getBundledModel("google", "gemini-2.5-flash"),
		reasoning: false,
		thinking: undefined,
		contextWindow: 8_000,
		maxTokens: 8_000,
	};
	const streamFn = createSettingsAwareStreamFn(Settings.isolated());
	const legacy: { asked: number | undefined; sent: number; body: string }[] = [];
	const summary = await generateSummary(
		[{ role: "user", content: "Preserve this new fact.", timestamp: 1 }],
		model,
		// The legacy fold asks for floor(0.8 × 1,000) = 800 tokens on every call.
		1_000,
		"key",
		undefined,
		undefined,
		" work".repeat(7_000),
		{
			oneshotRetry: false,
			completeImpl: async (requestModel, context, options) => {
				const stream = await streamFn(requestModel, context, options);
				const message = await stream.result();
				const last = legacy.at(-1);
				if (last && last.asked === undefined) last.asked = options?.maxTokens;
				return message;
			},
			fetch: async (_input, init) => {
				const body = String(init?.body);
				// The host refuses the fold's calls for the context's length and takes the legacy fold's.
				if (!body.includes("Update existing handoff summary")) {
					return Response.json({ error: { code: 400, message: "prompt is too long" } }, { status: 400 });
				}
				legacy.push({ asked: undefined, sent: JSON.parse(body).generationConfig.maxOutputTokens, body });
				return new Response(
					`data: ${JSON.stringify({
						candidates: [{ content: { role: "model", parts: [{ text: "summary" }] }, finishReason: "STOP" }],
						usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
					})}\n\n`,
					{ headers: { "content-type": "text/event-stream" } },
				);
			},
		},
	);

	expect(summary).toBe("summary");
	expect(legacy).toHaveLength(1);
	expect(legacy[0].asked).toBe(800);
	expect(legacy[0].sent).toBe(1_024);
	// The option reaches the session's fitter and no further.
	expect(legacy[0].body).not.toContain("legacyFoldOutputFit");
});

/** A Gemini host on the session's path that counts the prompt strictly and refuses prompt plus output over `limit`. */
async function summarizeOnGeminiHost(limit: number, need: number) {
	const model: Model = {
		...getBundledModel("google", "gemini-2.5-flash"),
		reasoning: false,
		thinking: undefined,
		contextWindow: 40_000,
		maxTokens: 32_000,
	};
	const tokenizer = new Tokenizer(model);
	const streamFn = createSettingsAwareStreamFn(Settings.isolated());
	const calls: {
		input: number;
		output: number;
		outcome: "refused" | "length" | "ok";
		legacy: boolean;
		raw: string;
	}[] = [];
	const text = (items: { parts?: { text?: string }[] }[]) =>
		items
			.flatMap(item => item.parts ?? [])
			.map(part => part.text ?? "")
			.join("\n");
	const result = await generateSummary(
		[0, 1].map(i => ({ role: "user" as const, content: `turn ${i}${" the".repeat(4_000)}`, timestamp: i })),
		model,
		16_384,
		"key",
		undefined,
		undefined,
		" the".repeat(9_000),
		{
			oneshotRetry: false,
			extraContext: [" the".repeat(18_000)],
			completeImpl: async (requestModel, context, options) =>
				(await streamFn(requestModel, context, options)).result(),
			fetch: async (_input, init) => {
				const raw = String(init?.body);
				const body = JSON.parse(raw);
				const input = tokenizer.countTokens(`${text([body.systemInstruction])}\n${text(body.contents)}`, "strict");
				const output = body.generationConfig.maxOutputTokens as number;
				const legacy = raw.includes("Update existing handoff summary");
				if (input + output > limit) {
					calls.push({ input, output, outcome: "refused", legacy, raw });
					return Response.json(
						{ error: { code: 400, message: `prompt is too long: ${input + output} tokens > ${limit} maximum` } },
						{ status: 400 },
					);
				}
				// A summary needs `need` tokens: under that, the model stops at its output limit.
				const outcome = output < need ? "length" : "ok";
				calls.push({ input, output, outcome, legacy, raw });
				return new Response(
					`data: ${JSON.stringify({
						candidates: [
							{
								content: { role: "model", parts: [{ text: "summary" }] },
								finishReason: outcome === "length" ? "MAX_TOKENS" : "STOP",
							},
						],
						usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
					})}\n\n`,
					{ headers: { "content-type": "text/event-stream" } },
				);
			},
		},
	).catch((error: Error) => error);
	return { result, calls };
}

test("a summary whose grown retry is refused finishes in the held attempt, which resends no refused call", async () => {
	// If this regresses, the fold that failed for its budget goes straight to the legacy fold, whose single request the
	// host refuses too; or the held attempt starts over and resends the request the host refused first.
	const { result, calls } = await summarizeOnGeminiHost(32_500, 0);

	expect(result).toBe("summary");
	// The fold as at its parent: a refusal, then a retry the session's fitter sends with more output, refused too.
	expect(calls[0].outcome).toBe("refused");
	expect(calls[1].outcome).toBe("refused");
	expect(calls[1].output).toBeGreaterThan(calls[0].output);
	// The held attempt resumes after the first refusal: the fold's retry over the same prompt, held to the output the
	// refused call went out with, then the rest of the conversation.
	expect(calls[2].input).toBe(calls[1].input);
	expect(calls[2].output).toBeLessThanOrEqual(calls[0].output);
	expect(calls.slice(2).every(call => call.outcome === "ok" && !call.legacy)).toBe(true);
	expect(calls.filter(call => call.raw === calls[0].raw)).toHaveLength(1);
});

test("a summary cut short at a limit the prompt's size lowered goes once more over a smaller window", async () => {
	// If this regresses, the fold ends at the first summary cut short and the summary falls to the legacy fold.
	const { result, calls } = await summarizeOnGeminiHost(37_000, 3_000);

	expect(result).toBe("summary");
	expect(calls[0].outcome).toBe("length");
	expect(calls[1].input).toBeLessThan(calls[0].input);
	expect(calls[1].output).toBeGreaterThan(calls[0].output);
	expect(calls[1].outcome).toBe("ok");
	expect(calls.some(call => call.legacy)).toBe(false);
});

test("a second summary cut short in the same attempt ends it, and the legacy fold runs", async () => {
	// If this regresses, the fold re-plans after every summary cut short, one call per halving of its window.
	const { result, calls } = await summarizeOnGeminiHost(37_000, 14_000);

	expect(result).toBeInstanceOf(Error);
	const fold = calls.filter(call => !call.legacy);
	expect(fold.map(call => call.outcome)).toEqual(["length", "length"]);
	expect(calls.filter(call => call.legacy).length).toBeGreaterThan(0);
	expect(calls.findIndex(call => call.legacy)).toBe(2);
});

/** A Gemini reply over the stream, finished for `reason`. */
function geminiReply(reason: "STOP" | "MAX_TOKENS"): Response {
	const chunk = {
		candidates: [{ content: { role: "model", parts: [{ text: "short" }] }, finishReason: reason }],
		usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 2, totalTokenCount: 3 },
	};
	return new Response(`data: ${JSON.stringify(chunk)}\n\n`, { headers: { "content-type": "text/event-stream" } });
}

function geminiModel(maxTokens = 32_000): Model {
	return {
		...getBundledModel("google", "gemini-2.5-flash"),
		reasoning: false,
		thinking: undefined,
		contextWindow: 40_000,
		maxTokens,
	};
}

test("a first attempt over equal turns sends every request the parent's fold sends, a repeat included", async () => {
	// If this regresses, the memo answers the first attempt's repeated request, so a summary that finishes sends fewer
	// calls than the parent's fold: its calls are no longer the parent's.
	const streamFn = createSettingsAwareStreamFn(Settings.isolated());
	const sent: { body: string; output: number }[] = [];
	const messages = Array.from({ length: 9 }, (_, timestamp) => ({
		role: "user" as const,
		timestamp,
		content: " the".repeat(8_000),
	}));
	const summary = await generateSummary(messages, geminiModel(), 16_384, "key", undefined, undefined, "short", {
		oneshotRetry: false,
		completeImpl: async (requestModel, context, options) => (await streamFn(requestModel, context, options)).result(),
		fetch: async (_input, init) => {
			const body = String(init?.body);
			sent.push({ body, output: JSON.parse(body).generationConfig.maxOutputTokens });
			return geminiReply("STOP");
		},
	});

	expect(summary).toBe("short");
	expect(sent.map(request => request.output)).toEqual([15_955, 15_955, 15_955, 15_955, 23_967]);
	expect(new Set(sent.slice(0, 4).map(request => request.body)).size).toBe(1);
});

for (const failure of ["length", "overflow"] as const) {
	test(`the legacy replay sends no body an earlier attempt sent (${failure})`, async () => {
		// If this regresses, the memo tells the legacy replay's request apart from the first attempt's by its fit alone,
		// though both fitters forward the model's 16,000-token limit for it, and the host gets the same bytes again.
		const streamFn = createSettingsAwareStreamFn(Settings.isolated());
		const bodies: string[] = [];
		await generateSummary(
			[{ role: "user", content: "fact", timestamp: 0 }],
			geminiModel(16_000),
			20_000,
			"key",
			undefined,
			undefined,
			undefined,
			{
				oneshotRetry: false,
				completeImpl: async (requestModel, context, options) =>
					(await streamFn(requestModel, context, options)).result(),
				fetch: async (_input, init) => {
					bodies.push(String(init?.body));
					if (failure === "overflow") {
						return Response.json(
							{ error: { code: 400, message: "prompt is too long: 16050 tokens > 15000 maximum" } },
							{ status: 400 },
						);
					}
					return geminiReply("MAX_TOKENS");
				},
			},
		).catch(() => undefined);

		expect(bodies.length).toBeGreaterThan(0);
		expect(new Set(bodies).size).toBe(bodies.length);
	});
}

for (const { limit, reserve, focus, sent } of [
	// Both fitters forward the model's 800-token limit: the legacy fit option changes nothing that is sent.
	{ limit: 800, reserve: 1_000, focus: 0, sent: 1 },
	// The session's fitter sizes the first attempt's ask and the legacy fold's 16,000 alike, and the Gemini body
	// leaves out the model output limit the first attempt lowered.
	{ limit: 32_000, reserve: 20_000, focus: 26_000, sent: 1 },
	// A short focus leaves room for both asks: two bodies, both sent.
	{ limit: 32_000, reserve: 20_000, focus: 400, sent: 2 },
]) {
	test(`the legacy replay sends no body an earlier attempt sent, however its request differs (limit ${limit}, focus ${focus})`, async () => {
		// If this regresses, the memo tells the legacy replay's request from the first attempt's by fields the body does
		// not carry (its fit option, its ask, its model's output limit), and the host gets the same bytes again; or it
		// takes two bodies for one and the legacy replay never sends its own.
		const streamFn = createSettingsAwareStreamFn(Settings.isolated());
		const bodies: string[] = [];
		await generateSummary(
			[{ role: "user", content: "fact", timestamp: 0 }],
			geminiModel(limit),
			reserve,
			"key",
			undefined,
			focus > 0 ? " the".repeat(focus) : undefined,
			undefined,
			{
				oneshotRetry: false,
				completeImpl: async (requestModel, context, options) =>
					(await streamFn(requestModel, context, options)).result(),
				fetch: async (_input, init) => {
					bodies.push(String(init?.body));
					return geminiReply("MAX_TOKENS");
				},
			},
		).catch(() => undefined);

		expect(bodies).toHaveLength(sent);
		expect(new Set(bodies).size).toBe(sent);
	});
}
