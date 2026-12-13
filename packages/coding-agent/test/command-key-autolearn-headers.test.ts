import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { type FetchImpl, type Model, streamSimple } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "../src/config/model-registry";
import { clearConfigValueCache } from "../src/config/resolve-config-value";
import { createAutoLearnCaptureRunner } from "../src/sdk";
import { AuthStorage } from "../src/session/auth-storage";
import { convertToLlm } from "../src/session/messages";
import {
	type FakeClocks,
	type KeySource,
	keySource,
	okChatCompletionStream,
	sentHeaders,
	useFakeClocks,
} from "./helpers/command-key";

function tool(name: string, execute: AgentTool["execute"]): AgentTool {
	return { name, label: name, description: name, parameters: type({}), execute };
}

function chatToolResponse(name: string): Response {
	const chunks = [
		{
			id: "capture-tool",
			object: "chat.completion.chunk",
			choices: [
				{
					index: 0,
					delta: {
						role: "assistant",
						tool_calls: [{ index: 0, id: "call_capture", type: "function", function: { name, arguments: "{}" } }],
					},
					finish_reason: null,
				},
			],
		},
		{
			id: "capture-tool",
			object: "chat.completion.chunk",
			choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
		},
	];
	return new Response(`${chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`, {
		headers: { "content-type": "text/event-stream" },
	});
}

function anthropicResponse(toolName?: string): Response {
	const events = [
		{
			type: "message_start",
			message: {
				id: "capture-message",
				type: "message",
				role: "assistant",
				content: [],
				model: "capture-model",
				usage: { input_tokens: 1, output_tokens: 0 },
			},
		},
		{
			type: "content_block_start",
			index: 0,
			content_block: toolName
				? { type: "tool_use", id: "call_refused", name: toolName, input: {} }
				: { type: "text", text: "" },
		},
		...(toolName
			? [{ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{}" } }]
			: [{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Captured" } }]),
		{ type: "content_block_stop", index: 0 },
		{
			type: "message_delta",
			delta: { stop_reason: toolName ? "tool_use" : "end_turn" },
			usage: { output_tokens: 1 },
		},
		{ type: "message_stop" },
	];
	return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

describe("command headers in auto-learn capture requests", () => {
	let dir: string;
	let storage: AuthStorage;
	let source: KeySource;
	let clocks: FakeClocks;

	beforeEach(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "command-key-autolearn-"));
		storage = await AuthStorage.create(":memory:");
		source = keySource(dir, "capture-source");
		clocks = useFakeClocks();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		clearConfigValueCache();
		storage.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	async function configure(
		mode: "limited" | "unlimited" | "key-only" | "runtime" | "static",
	): Promise<{ registry: ModelRegistry; model: Model }> {
		const commandHeaders = mode === "limited" || mode === "unlimited";
		const modelsPath = path.join(dir, "models.yml");
		await Bun.write(
			modelsPath,
			JSON.stringify({
				providers: {
					"capture-provider": {
						api: "openai-completions",
						baseUrl: "https://capture.example/v1",
						apiKey: mode === "static" ? source.token(1) : `!${source.command}`,
						...(mode === "unlimited" ? {} : { apiKeyMaxAgeSeconds: 2 }),
						headers: {
							"x-source": commandHeaders ? `!${source.command}` : source.token(1),
							"x-equal-literal": source.token(1),
							"x-caller-override": commandHeaders ? `!${source.command}` : source.token(1),
						},
						models: [{ id: "capture-model", name: "Capture model" }],
					},
				},
			}),
		);
		if (mode === "runtime") storage.keys.setRuntime("capture-provider", source.token(1));
		const registry = new ModelRegistry(storage, modelsPath);
		const model = registry.find("capture-provider", "capture-model");
		if (!model) throw new Error("Expected a configured capture model");
		return { registry, model };
	}

	for (const mode of ["limited", "unlimited", "key-only", "runtime", "static"] as const) {
		test(`${mode} capture credentials preserve their sources across a tool round`, async () => {
			const { registry, model } = await configure(mode);
			const freshKey = mode === "limited" || mode === "key-only";
			let dynamicHeader = source.token(1);
			const configuredHeaders = model.resolveHeaders;
			const captureModel: Model = freshKey
				? model
				: {
						...model,
						resolveHeaders: async signal => ({
							...(await configuredHeaders?.(signal)),
							"x-dynamic": dynamicHeader,
						}),
					};
			let learned = 0;
			const learn = tool("learn", async () => {
				learned++;
				clocks.monotonicMs += 3_000;
				clocks.wallMs += 3_000;
				source.emit(source.token(2));
				dynamicHeader = source.token(2);
				return { content: [{ type: "text", text: "Lesson recorded" }] };
			});
			const sourceAgent = new Agent({
				initialState: { model: captureModel, tools: [learn] },
				getApiKey: requestModel => registry.resolver(requestModel),
			});
			const sent: Headers[] = [];
			const times: number[] = [];
			const bodies: { messages: { role: string; content: unknown }[] }[] = [];
			const fetch: FetchImpl = async (input, init) => {
				sent.push(sentHeaders(input, init));
				times.push(clocks.monotonicMs);
				bodies.push(JSON.parse(String(init?.body)));
				return sent.length === 1 ? chatToolResponse("learn") : okChatCompletionStream();
			};
			const runCapture = createAutoLearnCaptureRunner({
				sourceAgent,
				captureTools: () => [learn],
				createAgent: options =>
					new Agent({
						...options,
						convertToLlm,
						streamFn: (requestModel, context, streamOptions) =>
							streamSimple(requestModel, context, {
								...streamOptions,
								fetch,
								headers: { "x-caller": source.token(1), "x-caller-override": source.token(1) },
							}),
					}),
			});
			await runCapture("Record the lesson");
			expect(sent.map(headers => headers.get("authorization"))).toEqual([
				`Bearer ${source.token(1)}`,
				`Bearer ${source.token(freshKey ? 2 : 1)}`,
			]);
			expect(sent.map(headers => headers.get("x-source"))).toEqual([
				source.token(1),
				source.token(mode === "limited" ? 2 : 1),
			]);
			expect(sent.map(headers => headers.get("x-dynamic"))).toEqual(
				freshKey ? [null, null] : [source.token(1), source.token(1)],
			);
			for (const name of ["x-equal-literal", "x-caller", "x-caller-override"]) {
				expect(sent.map(headers => headers.get(name))).toEqual([source.token(1), source.token(1)]);
			}
			expect(times[1] - times[0]).toBe(3_000);
			expect(bodies[1].messages).toContainEqual(
				expect.objectContaining({ role: "tool", content: "Lesson recorded" }),
			);
			expect(learned).toBe(1);
			expect(source.runs()).toBe(freshKey ? 2 : mode === "unlimited" ? 1 : 0);
			expect(sourceAgent.state.messages).toEqual([]);
		});
	}

	test("capture drops host-run search and refuses a client tool request without executing it", async () => {
		const modelsPath = path.join(dir, "models.yml");
		await Bun.write(
			modelsPath,
			JSON.stringify({
				providers: {
					umans: {
						api: "anthropic-messages",
						baseUrl: "https://api.umans.ai",
						apiKey: source.token(1),
						headers: { "X-Umans-Websearch-Provider": "exa" },
						models: [{ id: "capture-model", name: "Capture model" }],
					},
				},
			}),
		);
		const registry = new ModelRegistry(storage, modelsPath);
		const model = registry.find("umans", "capture-model");
		if (!model) throw new Error("Expected a host-run tool model");
		let unsafeExecutions = 0;
		const unsafe = async () => {
			unsafeExecutions++;
			return { content: [{ type: "text" as const, text: "Unsafe tool ran" }] };
		};
		const learn = tool("learn", async () => ({ content: [{ type: "text", text: "Lesson recorded" }] }));
		const sourceAgent = new Agent({
			initialState: { model, tools: [tool("web_search", unsafe), tool("read", unsafe), learn] },
			getApiKey: requestModel => registry.resolver(requestModel),
		});
		const bodies: { tools: { name: string }[]; messages: unknown[] }[] = [];
		const sent: Headers[] = [];
		const fetch: FetchImpl = async (input, init) => {
			sent.push(sentHeaders(input, init));
			bodies.push(JSON.parse(String(init?.body)));
			return anthropicResponse(bodies.length === 1 ? "_read" : undefined);
		};
		const runCapture = createAutoLearnCaptureRunner({
			sourceAgent,
			captureTools: () => [learn],
			createAgent: options =>
				new Agent({
					...options,
					convertToLlm,
					streamFn: (requestModel, context, streamOptions) =>
						streamSimple(requestModel, context, { ...streamOptions, fetch }),
				}),
		});
		await runCapture("Record the lesson");
		expect(bodies).toHaveLength(2);
		for (const body of bodies) expect(body.tools.map(item => item.name)).toEqual(["_read", "_learn"]);
		expect(sent.map(headers => headers.get("x-umans-websearch-provider"))).toEqual(["exa", "exa"]);
		expect(bodies[1].messages).toContainEqual(
			expect.objectContaining({
				role: "user",
				content: expect.arrayContaining([
					expect.objectContaining({ type: "tool_result", tool_use_id: "call_refused", is_error: true }),
				]),
			}),
		);
		expect(unsafeExecutions).toBe(0);
	});
});
