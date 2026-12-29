import { expect, test } from "bun:test";
import { generateSummary } from "@oh-my-pi/pi-agent-core/compaction";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core/thinking";
import { Tokenizer } from "@oh-my-pi/pi-agent-core/tokenizer";
import type { Context, Model } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSettingsAwareStreamFn } from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";
import { bedrockTestModel, capturingBedrockFetch, withSkippedBedrockAuth } from "../../ai/test/helpers/bedrock-stream";

// Run with NODE_ENV=production so the session fitter uses the production tokenizer.

const history = [{ role: "user" as const, content: "Preserve this new fact.", timestamp: 1 }];

function anthropicStream(model: string, input: number): Response {
	const events = [
		{ type: "message_start", message: { id: "msg", model, usage: { input_tokens: input, output_tokens: 0 } } },
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
		{ type: "message_stop" },
	];
	return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

test("retries an unshrinkable OAuth summary after the provider adds system blocks", async () => {
	const model: Model = {
		...getBundledModel("anthropic", "claude-sonnet-4-5"),
		id: "claude-sonnet-4-20250514",
		contextWindow: 200_000,
		maxTokens: 64_000,
	};
	const tokenizer = new Tokenizer(model);
	const sent: { prompt: string; input: number; output: number; systemBlocks: number }[] = [];
	const summarize = async (requestModel: Model) =>
		generateSummary(
			history,
			requestModel,
			16_384,
			"sk-ant-oat01-test",
			undefined,
			undefined,
			" work".repeat(150_000),
			{
				oneshotRetry: false,
				thinkingLevel: ThinkingLevel.Off,
				extraContext: [" extra".repeat(40_000)],
				fetch: async (_input, init) => {
					const bytes = new Uint8Array(await new Response(init?.body).arrayBuffer());
					const gzip = new Headers(init?.headers).get("content-encoding") === "gzip";
					const body = JSON.parse(new TextDecoder().decode(gzip ? Bun.gunzipSync(bytes) : bytes)) as {
						max_tokens: number;
						system?: { text: string }[];
						messages: { content: { text?: string }[] }[];
					};
					const system = body.system?.map(block => block.text).join("\n") ?? "";
					const prompt = body.messages[0]?.content.map(block => block.text ?? "").join("") ?? "";
					const input = tokenizer.countTokens(`${system}\n${prompt}`, "strict");
					sent.push({ prompt, input, output: body.max_tokens, systemBlocks: body.system?.length ?? 0 });
					const total = input + body.max_tokens;
					if (total <= model.contextWindow) return anthropicStream(model.id, input);
					return Response.json(
						{
							type: "error",
							error: {
								type: "invalid_request_error",
								message: `prompt is too long: ${total} tokens > ${model.contextWindow} maximum`,
							},
						},
						{ status: 400 },
					);
				},
			},
		).catch((error: Error) => error.message);
	const control = await summarize({ ...model, maxTokens: 1_024 });
	expect(control).toBe("ok");
	const controlPrompt = sent.pop()?.prompt;
	const result = await summarize(model);
	expect(sent[0]?.prompt).toBe(controlPrompt);
	const numbers = sent.map(({ input, output, systemBlocks }) => ({ input, output, systemBlocks }));
	expect(sent[0]?.systemBlocks).toBeGreaterThan(1);
	expect(sent[0]!.input + sent[0]!.output).toBeGreaterThan(model.contextWindow);
	expect(result, JSON.stringify(numbers)).toBe("ok");
	expect(sent).toHaveLength(2);
	expect(sent[1]!.prompt).toBe(sent[0]!.prompt);
	expect(sent[1]!.output).toBeLessThan(sent[0]!.output);
});

test("recovers from a Bedrock refusal of a sub-1,024 thinking budget", async () => {
	await withSkippedBedrockAuth(async () => {
		const model = bedrockTestModel({
			id: "anthropic.claude-sonnet-4-5-v1",
			reasoning: true,
			maxTokens: 1_597,
			thinking: { mode: "budget", efforts: [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High] },
		});
		const sent: { output: number | undefined; budget: number | undefined }[] = [];
		const success = capturingBedrockFetch({});
		const summarize = async (thinkingLevel: ThinkingLevel) =>
			generateSummary(history, model, 16_384, "key", undefined, undefined, undefined, {
				oneshotRetry: false,
				thinkingLevel,
				fetch: async (input, init) => {
					const body = (await new Response(init?.body).json()) as {
						inferenceConfig?: { maxTokens?: number };
						additionalModelRequestFields?: { thinking?: { budget_tokens?: number } };
					};
					const budget = body.additionalModelRequestFields?.thinking?.budget_tokens;
					sent.push({ output: body.inferenceConfig?.maxTokens, budget });
					if (budget === undefined || budget >= 1_024) return success(input, init);
					return Response.json(
						{ message: "thinking.enabled.budget_tokens: Input should be greater than or equal to 1024" },
						{
							status: 400,
							headers: { "x-amzn-errortype": "ValidationException" },
						},
					);
				},
			}).catch((error: Error) => error.message);
		expect(await summarize(ThinkingLevel.Off)).toBe("hi");
		expect(sent.pop()).toEqual({ output: 1_597, budget: undefined });
		const result = await summarize(ThinkingLevel.High);
		expect(result, JSON.stringify(sent)).toBe("hi");
		expect(sent.at(-1)?.budget).toBeUndefined();
		expect(sent.at(-1)?.output).toBe(1_597);
	});
});

test("fits an output cap with the tokenizer of a re-registered model", async () => {
	const cl100k: Model = { ...getBundledModel("openai", "gpt-4o-mini"), contextWindow: 10_000, tokenizer: "cl100k" };
	const o200k: Model = { ...cl100k, tokenizer: "o200k" };
	const context: Context = {
		systemPrompt: ["한국의 아름다운 자연과 문화를 소개합니다. ".repeat(300)],
		messages: history,
	};
	function capture() {
		const caps: (number | undefined)[] = [];
		const stream = createSettingsAwareStreamFn(Settings.isolated(), (_model, _context, options) => {
			caps.push(options?.maxTokens);
			return new AssistantMessageEventStream();
		});
		return { caps, stream };
	}
	const cached = capture();
	const fresh = capture();
	await cached.stream(cl100k, context, { maxTokens: 8_000 });
	await fresh.stream(o200k, context, { maxTokens: 8_000 });
	await cached.stream(o200k, context, { maxTokens: 8_000 });
	expect(cached.caps[0]).not.toBe(fresh.caps[0]);
	expect(cached.caps[1], `First cap ${cached.caps[0]}, fresh re-registration cap ${fresh.caps[0]}`).toBe(
		fresh.caps[0],
	);
});
