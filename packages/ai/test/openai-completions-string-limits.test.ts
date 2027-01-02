import { describe, expect, it } from "bun:test";
import type { AssistantMessage, Context, Model, TJsonSchema, Tool } from "@oh-my-pi/pi-ai/types";
import type { OpenAIStringLimits } from "@oh-my-pi/pi-ai/utils/openai-string-limits";
import {
	assistantMessage,
	capturePayload,
	completionsModel,
	fromGpt4oMini,
	gpt4oMini,
	toolResult,
	type WireMessage,
} from "./helpers/tai8";

const SMALL: OpenAIStringLimits = { string: 400, text: 1_000 };

/** History as a resumed session reads it back from its file, frozen so a request cannot write to it. */
function persisted<T>(value: T): T {
	const freeze = (node: unknown): void => {
		if (!node || typeof node !== "object") return;
		for (const child of Object.values(node)) freeze(child);
		Object.freeze(node);
	};
	const copy = JSON.parse(JSON.stringify(value)) as T;
	freeze(copy);
	return copy;
}

/** Text of a Chat Completions message, whether its content is a string or a list of text parts. */
function contentText(message: WireMessage | undefined): string {
	const content = message?.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map(part => (part && typeof part === "object" && "text" in part ? String(part.text) : "")).join("");
}

const writeCall = (id: string, content: string) => ({
	type: "toolCall" as const,
	id,
	name: "write",
	arguments: { path: `${id}.txt`, content },
});

// OpenAI refuses the whole request when one string is over its limit (`string_above_max_length`). A gateway
// that serves Chat Completions from the Responses API has the same limits: 1,048,576 code points in most strings,
// tool call arguments among them, and 10,485,760 in message text and tool results. The builder fits the finished
// request; stored history keeps the whole text.
describe("Chat Completions strings over OpenAI's length limits", () => {
	// A provider checks a signed thinking text against its signature, and decrypts an encrypted reasoning trace back
	// into the prompt: a cut one is not what it issued. The builder replays these whole, and still shortens tool call
	// arguments over 1,048,576 characters in the same assistant message.
	describe("signed and encrypted reasoning beside arguments over the limit", () => {
		const big = "x".repeat(1_100_000);
		const signed = `a${" ".repeat(1_048_576)}z`;
		/** The assistant message a same-model turn with `reasoning` and one write call over the limit replays as. */
		async function replayed(
			model: Model<"openai-completions">,
			reasoning: AssistantMessage["content"],
		): Promise<WireMessage> {
			const turn = { api: model.api, provider: model.provider, model: model.id };
			const context = persisted<Context>({
				messages: [
					{ role: "user", content: "Write the file.", timestamp: 0 },
					assistantMessage([...reasoning, writeCall("call_big", big)], turn),
					toolResult("call_big", "wrote call_big.txt", { toolName: "write" }),
					{ role: "user", content: "Continue", timestamp: 0 },
				],
			});
			const { messages } = await capturePayload(model, context);
			const index = messages.findIndex(entry => entry.role === "assistant");
			const message = messages[index];
			const sent = String(message?.tool_calls?.[0]?.function.arguments);
			expect([...sent].length).toBeLessThanOrEqual(1_048_576);
			expect(JSON.parse(sent)).toMatchObject({ path: "call_big.txt" });
			expect(JSON.parse(sent).content).toContain("of 1100000 characters left out here");
			const result = messages.findIndex(entry => entry.role === "tool" && entry.tool_call_id === "call_big");
			expect(result).toBeGreaterThan(index);
			if (!message) throw new Error("The request replays no assistant message");
			return message;
		}

		it("replays an encrypted reasoning trace whole on the configured reasoning field", async () => {
			const model = completionsModel({
				id: "subq-savant-1.4",
				provider: "subq",
				baseUrl: "https://api.subq.ai/v1",
				reasoning: true,
			});
			const trace = `rt1.0.${Buffer.alloc(800_000, 5).toString("base64")}`;
			expect(trace.length).toBeGreaterThan(1_048_576);

			const message = await replayed(model, [{ type: "redactedThinking", data: trace }]);

			expect(message.reasoning).toBe(trace);
		});

		it("shortens reasoning text shaped like a trace on a route that encodes no traces", async () => {
			const model = completionsModel({
				id: "reasoner",
				provider: "compat-reasoner",
				baseUrl: "https://reasoner.example/v1",
				reasoning: true,
				compat: { reasoningContentField: "reasoning_content", replayReasoningContent: true },
			});
			const text = `rt1.0.${Buffer.alloc(800_000, 5).toString("base64")}`;

			const message = await replayed(model, [{ type: "thinking", thinking: text }]);

			const sent = String(message.reasoning_content);
			expect([...sent].length).toBeLessThanOrEqual(1_048_576);
			expect(sent).toContain(`of ${text.length} characters left out here`);
		});

		it("replays LiteLLM thinking text whole beside its signature", async () => {
			const model = completionsModel({
				id: "claude-sonnet-4-5",
				provider: "litellm-proxy",
				baseUrl: "https://litellm.example/v1",
				reasoning: true,
			});

			const message = await replayed(model, [
				{ type: "thinking", thinking: signed, thinkingSignature: "provider-signature" },
			]);

			expect(message.thinking_blocks).toEqual([
				{ type: "thinking", thinking: signed, signature: "provider-signature" },
			]);
		});

		it("replays signed OpenRouter reasoning detail text whole", async () => {
			const model = completionsModel({
				id: "anthropic/claude-sonnet-4-5",
				provider: "openrouter",
				baseUrl: "https://openrouter.ai/api/v1",
				reasoning: true,
			});
			const detail = {
				type: "reasoning.text",
				text: signed,
				signature: "provider-signature",
				format: "anthropic-claude-v1",
				index: 0,
			};
			const thinkingSignature = JSON.stringify({ reasoningDetails: [detail] });

			const message = await replayed(model, [{ type: "thinking", thinking: signed, thinkingSignature }]);

			expect(message.reasoning_details).toEqual([detail]);
		});

		it("replays Copilot reasoning text whole beside its opaque state", async () => {
			const model = fromGpt4oMini({ compat: { reasoningOpaqueReplay: true } });
			const thinkingSignature = JSON.stringify({ reasoningOpaque: "opaque-state", field: "reasoning_text" });

			const message = await replayed(model, [{ type: "thinking", thinking: signed, thinkingSignature }]);

			expect(message.reasoning_opaque).toBe("opaque-state");
			expect(message.reasoning_text).toBe(signed);
		});
	});

	it("sends tool call arguments over 1,048,576 characters shortened, and arguments at that limit as stored", async () => {
		const big = "x".repeat(1_100_000);
		const exact = "y".repeat(1_048_576 - JSON.stringify({ path: "call_exact.txt", content: "" }).length);
		const context = persisted<Context>({
			messages: [
				{ role: "user", content: "Write the files.", timestamp: 0 },
				assistantMessage([writeCall("call_big", big), writeCall("call_exact", exact)]),
				toolResult("call_big", "wrote call_big.txt", { toolName: "write" }),
				toolResult("call_exact", "wrote call_exact.txt", { toolName: "write" }),
				{ role: "user", content: "Continue", timestamp: 0 },
			],
		});

		const { messages } = await capturePayload(gpt4oMini, context);

		const calls = messages.find(message => message.role === "assistant")?.tool_calls ?? [];
		expect(calls).toHaveLength(2);
		const sent = calls[0]!.function.arguments;
		expect(sent.length).toBeLessThanOrEqual(1_048_576);
		const args = JSON.parse(sent);
		expect(args.path).toBe("call_big.txt");
		expect(args.content.startsWith("x".repeat(1_000_000))).toBe(true);
		expect(args.content).toContain("of 1100000 characters left out here");
		expect(calls[1]!.function.arguments).toBe(JSON.stringify({ path: "call_exact.txt", content: exact }));
		expect(calls[1]!.function.arguments).toHaveLength(1_048_576);
	});

	it("fits the system prompt, message text, tool results and arguments, keeps each result after its call, and keeps stored history", async () => {
		const over = "t".repeat(1_001);
		const exact = "e".repeat(1_000);
		const context = persisted<Context>({
			systemPrompt: ["s".repeat(1_001)],
			messages: [
				{ role: "user", content: over, timestamp: 0 },
				assistantMessage([writeCall("call_big", "x".repeat(500)), writeCall("call_small", "small")]),
				toolResult("call_big", over, { toolName: "write" }),
				toolResult("call_small", exact, { toolName: "write" }),
				{ role: "user", content: "Continue", timestamp: 0 },
			],
		});
		const before = JSON.stringify(context);

		const { messages } = await capturePayload(gpt4oMini, context, { stringLimits: SMALL });

		const system = messages.find(message => message.role === "system" || message.role === "developer");
		expect(contentText(system).length).toBeLessThanOrEqual(1_000);
		expect(contentText(system)).toContain("of 1001 characters left out here");
		const user = messages.find(message => message.role === "user");
		expect(contentText(user).startsWith("t".repeat(800))).toBe(true);
		expect(contentText(user)).toContain("of 1001 characters left out here");
		const assistantIndex = messages.findIndex(message => message.role === "assistant");
		const calls = messages[assistantIndex]?.tool_calls ?? [];
		const args = JSON.parse(calls[0]!.function.arguments);
		expect(calls[0]!.function.arguments.length).toBeLessThanOrEqual(400);
		expect(args.path).toBe("call_big.txt");
		expect(args.content).toContain("at most 400 characters in the arguments of one tool call");
		expect(calls[1]!.function.arguments).toBe(JSON.stringify({ path: "call_small.txt", content: "small" }));
		const results = messages.slice(assistantIndex + 1, assistantIndex + 3);
		expect(results.map(message => [message.role, message.tool_call_id])).toEqual([
			["tool", calls[0]!.id],
			["tool", calls[1]!.id],
		]);
		expect(contentText(results[0]).length).toBeLessThanOrEqual(1_000);
		expect(contentText(results[0])).toContain("of 1001 characters left out here");
		expect(contentText(results[1])).toBe(exact);
		expect(JSON.stringify(context)).toBe(before);
	});

	// OpenRouter's Gemini models get each tool result as a JSON envelope (`{"output": …}`): the value inside it is
	// shortened, so the envelope stays valid JSON.
	it("keeps a JSON-wrapped tool result valid JSON when it is shortened", async () => {
		const model = fromGpt4oMini({
			id: "google/gemini-3.1-pro",
			provider: "openrouter",
			baseUrl: "https://openrouter.ai/api/v1",
		});
		expect(model.compat.wrapToolResultJson).toBe(true);
		const call = assistantMessage(
			[{ type: "toolCall", id: "call_log", name: "read", arguments: { path: "a.log" } }],
			{
				provider: model.provider,
				model: model.id,
			},
		);
		const sent = async (text: string, isError: boolean) => {
			const { messages } = await capturePayload(
				model,
				persisted<Context>({
					messages: [
						{ role: "user", content: "Read the log.", timestamp: 0 },
						call,
						toolResult("call_log", text, { toolName: "read", isError }),
					],
				}),
				{ stringLimits: SMALL },
			);
			return contentText(messages.find(message => message.role === "tool"));
		};

		for (const [isError, key] of [
			[false, "output"],
			[true, "error"],
		] as const) {
			const over = await sent("o".repeat(1_100), isError);
			expect(over.length, key).toBeLessThanOrEqual(1_000);
			const value = String(JSON.parse(over)[key]);
			expect(value.startsWith("o".repeat(800)), key).toBe(true);
			expect(value, key).toContain("of 1100 characters left out here");
			// `{"output":""}` is 13 characters and `{"error":""}` 12: this envelope is exactly at the limit.
			const atLimit = "a".repeat(1_000 - JSON.stringify({ [key]: "" }).length);
			expect(await sent(atLimit, isError), key).toBe(JSON.stringify({ [key]: atLimit }));
		}
	});

	// Copilot's reasoning state is an opaque token the provider issued: a cut one is not the state it issued, so the
	// builder replays it whole at OpenAI's limits, as it replays encrypted reasoning.
	it("replays opaque reasoning state whole", async () => {
		const model = fromGpt4oMini({ compat: { reasoningOpaqueReplay: true } });
		const opaque = `opaque.${"Q".repeat(1_048_576)}`;
		const thinkingSignature = JSON.stringify({ reasoningOpaque: opaque, field: "reasoning_text" });
		const context = persisted<Context>({
			messages: [
				{ role: "user", content: "Check the input.", timestamp: 0 },
				assistantMessage([
					{ type: "thinking", thinking: "Check it.", thinkingSignature },
					{ type: "text", text: "ok" },
				]),
				{ role: "user", content: "Continue", timestamp: 0 },
			],
		});

		const { messages } = await capturePayload(model, context);

		const replayed = messages.find(message => message.role === "assistant");
		expect(replayed?.reasoning_text).toBe("Check it.");
		expect(replayed?.reasoning_opaque).toBe(opaque);
	});

	// Only the assistant message replays opaque reasoning state whole: the same keys in a tool's parameter schema hold
	// strings like any other.
	it("sends look-alikes of opaque reasoning state in a tool schema within the limit", async () => {
		const model = fromGpt4oMini({ compat: { reasoningOpaqueReplay: true } });
		const opaque = `opaque.${"Q".repeat(1_048_576)}`;
		const prose = `a${" ".repeat(1_048_576)}z`;
		const lookalike = {
			thought_signature: prose,
			thinking_signature: prose,
			reasoning_signature: prose,
			reasoning_opaque: prose,
			reasoning_details: [{ type: "reasoning.encrypted", data: prose, signature: prose }],
		};
		const inspect: Tool = {
			name: "inspect",
			description: "Inspect stored defaults",
			strict: false,
			parameters: {
				type: "object",
				properties: { options: { type: "object", default: lookalike } },
			} as TJsonSchema,
		};
		const context = persisted<Context>({
			messages: [
				{ role: "user", content: "Check the input.", timestamp: 0 },
				assistantMessage([
					{
						type: "thinking",
						thinking: "Check it.",
						thinkingSignature: JSON.stringify({ reasoningOpaque: opaque, field: "reasoning_text" }),
					},
					{ type: "text", text: "ok" },
				]),
				{ role: "user", content: "Continue", timestamp: 0 },
			],
			tools: [inspect],
		});

		const payload = await capturePayload(model, context);

		expect(payload.messages.find(message => message.role === "assistant")?.reasoning_opaque).toBe(opaque);
		expect(JSON.stringify(payload.tools)).toContain('"reasoning_details":[{"type":"reasoning.encrypted"');
		const strings = (value: unknown): string[] =>
			typeof value === "string"
				? [value]
				: value && typeof value === "object"
					? Object.values(value).flatMap(strings)
					: [];
		const longest = Math.max(...strings(payload.tools).map(text => [...text].length));
		expect(longest).toBeLessThanOrEqual(1_048_576);
	});
});
