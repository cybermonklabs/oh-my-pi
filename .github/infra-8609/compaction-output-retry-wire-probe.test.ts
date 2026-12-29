import { expect, test } from "bun:test";
import { generateSummary } from "@oh-my-pi/pi-agent-core/compaction";
import { Tokenizer } from "@oh-my-pi/pi-agent-core/tokenizer";
import type { Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSettingsAwareStreamFn } from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";

// Run with NODE_ENV=production so the session fitter uses the production tokenizer.
function geminiReply(): Response {
	const payload = {
		candidates: [{ content: { role: "model", parts: [{ text: "short" }] }, finishReason: "STOP" }],
		usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
	};
	return new Response(`data: ${JSON.stringify(payload)}\n\n`, { headers: { "content-type": "text/event-stream" } });
}

test("a compaction retry does not grow the output cap sent by the session stream", async () => {
	const model: Model = {
		...getBundledModel("google", "gemini-2.5-flash"),
		reasoning: false,
		thinking: undefined,
		contextWindow: 40_000,
		maxTokens: 32_000,
	};
	const tokenizer = new Tokenizer(model);
	const stream = createSettingsAwareStreamFn(Settings.isolated());
	const asked: number[] = [];
	const sent: { input: number; output: number }[] = [];
	const providerWindow = 35_500;
	const parts = (items: { parts?: { text?: string }[] }[]) =>
		items
			.flatMap(item => item.parts ?? [])
			.map(part => part.text ?? "")
			.join("\n");
	const summarize = async (keepFirstWireCap: boolean) =>
		generateSummary(
			[0, 1].map(i => ({ role: "user" as const, content: `turn ${i}${" task".repeat(4_000)}`, timestamp: i })),
			model,
			16_384,
			"key",
			undefined,
			undefined,
			" work".repeat(9_000),
			{
				oneshotRetry: false,
				extraContext: [" extra".repeat(19_600)],
				completeImpl: async (requestModel, context, options) => {
					const requested = options?.maxTokens ?? 0;
					asked.push(requested);
					const firstWireCap = sent[0]?.output;
					const maxTokens =
						keepFirstWireCap && firstWireCap !== undefined ? Math.min(requested, firstWireCap) : requested;
					return (await stream(requestModel, context, { ...options, maxTokens })).result();
				},
				fetch: async (_input, init) => {
					const body = JSON.parse(String(init?.body)) as {
						contents: { parts?: { text?: string }[] }[];
						systemInstruction: { parts?: { text?: string }[] };
						generationConfig: { maxOutputTokens: number };
					};
					const input = tokenizer.countTokens(
						`${parts([body.systemInstruction])}\n${parts(body.contents)}`,
						"strict",
					);
					const output = body.generationConfig.maxOutputTokens;
					sent.push({ input, output });
					const total = input + output;
					if (total <= providerWindow) return geminiReply();
					return Response.json(
						{ error: { code: 400, message: `prompt is too long: ${total} tokens > ${providerWindow} maximum` } },
						{ status: 400 },
					);
				},
			},
		).catch((error: Error) => error.message);
	const control = await summarize(true);
	const controlSent = sent.splice(0);
	asked.length = 0;
	expect(control, JSON.stringify(controlSent)).toBe("short");
	expect(controlSent.length).toBeGreaterThan(1);
	expect(controlSent[0]!.input + controlSent[0]!.output).toBeGreaterThan(providerWindow);
	expect(controlSent[1]!.input + controlSent[1]!.output).toBeLessThanOrEqual(providerWindow);

	const result = await summarize(false);
	const trace = JSON.stringify({ providerWindow, asked, sent, result, controlSent });
	expect(sent.length, trace).toBeGreaterThan(1);
	expect(sent[0]!.input + sent[0]!.output, trace).toBeGreaterThan(providerWindow);
	expect(sent[1]!.input + sent[0]!.output, trace).toBeLessThanOrEqual(providerWindow);
	expect(sent[1]!.output, trace).toBeLessThanOrEqual(sent[0]!.output);
	expect(result, trace).toBe("short");
});
