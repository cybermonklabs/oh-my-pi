import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { scheduler } from "node:timers/promises";
import { complete, completeSimple, stream, streamSimple, withAuth } from "@oh-my-pi/pi-ai";
import { buildAnthropicClientOptions } from "@oh-my-pi/pi-ai/providers/anthropic";
import { clearGitLabDuoDirectAccessCache } from "@oh-my-pi/pi-ai/providers/gitlab-duo";
import { AnthropicMessagesClient } from "@oh-my-pi/pi-ai/providers/anthropic-client";
import type { Api, Context, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { credentialHeaderValues } from "@oh-my-pi/pi-ai/utils/transport-fetch";
import { NativeJudge } from "@oh-my-pi/pi-ai/judgment/native";
import {
	buildCompactionV2Request,
	requestCompactionV2Streaming,
} from "@oh-my-pi/pi-agent-core/compaction/compaction-v2-streaming";
import { embed, resetEmbeddingProviderForTests } from "@oh-my-pi/pi-mnemopi/core/embeddings";
import { callRemoteLlm } from "@oh-my-pi/pi-mnemopi/core/local-llm";
import { withMnemopiRuntimeOptions } from "@oh-my-pi/pi-mnemopi/core/runtime-options";
import { searchGemini } from "../src/web/search/providers/gemini";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { createSendCredentialSource } from "@oh-my-pi/pi-utils";
import { routeThroughGateway, unauthorizedResponse } from "./helpers/command-key";
import { ModelRegistry } from "../src/config/model-registry";
import { clearConfigValueCache } from "../src/config/resolve-config-value";
import { AuthStorage } from "../src/session/auth-storage";
import {
	type FakeClocks,
	type KeySource,
	keySource,
	okChatCompletionStream,
	okGoogleStream,
	sentCredential,
	sentHeaders,
	useFakeClocks,
} from "./helpers/command-key";

const context: Context = { messages: [{ role: "user", content: "hi", timestamp: 0 }] };

function sse(events: Record<string, unknown>[]): Response {
	return new Response(
		events.map(event => `${event.type ? `event: ${event.type}\n` : ""}data: ${JSON.stringify(event)}\n\n`).join(""),
		{
			headers: { "content-type": "text/event-stream" },
		},
	);
}

function responses(text = "ok"): Response {
	return sse([
		{ type: "response.created", response: { id: "response-loop", status: "in_progress", output: [] } },
		{
			type: "response.output_item.added",
			output_index: 0,
			item: { id: "message-loop", type: "message", role: "assistant", content: [] },
		},
		{ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: text },
		{
			type: "response.output_item.done",
			output_index: 0,
			item: {
				id: "message-loop",
				type: "message",
				role: "assistant",
				status: "completed",
				content: [{ type: "output_text", text, annotations: [] }],
			},
		},
		{
			type: "response.completed",
			response: {
				id: "response-loop",
				status: "completed",
				usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
			},
		},
	]);
}

function anthropic(): Response {
	return sse([
		{
			type: "message_start",
			message: {
				id: "message-loop",
				type: "message",
				role: "assistant",
				model: "loop-model",
				content: [],
				usage: { input_tokens: 1, output_tokens: 0 },
			},
		},
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
		{ type: "message_stop" },
	]);
}

function rateLimited(): Response {
	return new Response(JSON.stringify({ error: { type: "rate_limit_error", message: "Too many requests" } }), {
		status: 429,
		headers: { "content-type": "application/json", "retry-after": "0" },
	});
}

function emptyChat(): Response {
	return sse([{ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }]);
}

// Each response is delayed by advancing both clocks, not by waiting on wall-clock timers.
describe("apiKeyMaxAgeSeconds inside provider retry loops", () => {
	let dir: string;
	let clocks: FakeClocks;
	let storage: AuthStorage;
	let registry: ModelRegistry;
	let source: KeySource;

	beforeEach(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "command-key-loops-"));
		clocks = useFakeClocks();
		storage = await AuthStorage.create(":memory:");
		source = keySource(dir);
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		clearConfigValueCache();
		storage.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	async function configured(
		api: Api,
		options: {
			provider?: string;
			authHeader?: boolean;
			limited?: boolean;
			baseUrl?: string;
			headers?: Record<string, string>;
		} = {},
	): Promise<Model<Api>> {
		const provider = options.provider ?? "loop-provider";
		const modelsPath = path.join(dir, "models.json");
		await Bun.write(
			modelsPath,
			JSON.stringify({
				providers: {
					[provider]: {
						api: api === "ollama-chat" ? "openai-completions" : api,
						baseUrl: options.baseUrl ?? "https://provider.example/v1",
						apiKey: `!${source.command}`,
						...(options.limited === false ? {} : { apiKeyMaxAgeSeconds: 2 }),
						authHeader: options.authHeader,
						headers: options.headers,
						models: [{ id: "loop-model", name: "Loop model" }],
					},
				},
			}),
		);
		registry = new ModelRegistry(storage, modelsPath);
		const model = registry.find(provider, "loop-model");
		if (!model) throw new Error("Expected configured loop model");
		return api === "ollama-chat" ? buildModel({ ...model, api, compat: model.compatConfig }) : model;
	}

	function expire(value = source.token(2)): void {
		clocks.monotonicMs += 3_000;
		clocks.wallMs += 3_000;
		source.emit(value);
	}

	function retrying(first: () => Response, second: () => Response, sent: string[]): FetchImpl {
		return async (input, init) => {
			sent.push(sentHeaders(input, init).get("api-key") ?? sentCredential(input, init));
			if (sent.length === 1) {
				expire();
				return first();
			}
			return second();
		};
	}

	for (const [name, api, second] of [
		["Anthropic provider retry", "anthropic-messages", anthropic],
		["fetchWithRetry through chat completions", "openai-completions", okChatCompletionStream],
		["fetchWithRetry through Responses", "openai-responses", responses],
		["Azure Responses transport retry", "azure-openai-responses", responses],
		[
			"Ollama transport retry",
			"ollama-chat",
			() =>
				new Response(
					`${JSON.stringify({ message: { role: "assistant", content: "ok" }, done: true, done_reason: "stop" })}\n`,
				),
		],
	] as const) {
		test(`${name} sends a new key after its first attempt lasts 3 s`, async () => {
			const model = await configured(api);
			const sent: string[] = [];
			const result = await streamSimple(model, context, {
				apiKey: registry.resolver(model),
				fetch: retrying(rateLimited, second, sent),
				preferWebsockets: false,
			}).result();
			expect(sent).toEqual([source.token(1), source.token(2)]);
			expect(source.runs()).toBe(2);
			expect(result.stopReason).toBe("stop");
		});
	}

	test("Anthropic client's own retry rebuilds its key and authHeader bearer after 3 s", async () => {
		const model = await configured("anthropic-messages", { authHeader: true });
		const sent: string[] = [];
		await withAuth(registry.resolver(model), async (key, rereadApiKey) => {
			const headers = await registry.resolveModelHeaders(model);
			const credentialSource = createSendCredentialSource({ admitted: key, reread: rereadApiKey });
			const client = new AnthropicMessagesClient(
				buildAnthropicClientOptions({
					model: { ...model, headers } as Model<"anthropic-messages">,
					apiKey: key,
					sendCredential: credentialSource && {
						source: credentialSource,
						derive: apiKey => {
							const marked = credentialHeaderValues(model, apiKey, undefined);
							return { apiKey, patch: marked ? { headers: { set: marked } } : {} };
						},
					},
					fetch: retrying(rateLimited, () => new Response("{}"), sent),
				}),
			);
			await client.request("/v1/messages", { model: model.id, max_tokens: 8, messages: [] }).asResponse();
		});
		expect(sent).toEqual([source.token(1), source.token(2)]);
		expect(source.runs()).toBe(2);
	});

	test("replay-safe empty-completion retry re-resolves instead of reusing its options key", async () => {
		const model = await configured("openai-completions");
		const sent: string[] = [];
		const result = await streamSimple(model, context, {
			apiKey: registry.resolver(model),
			fetch: retrying(emptyChat, okChatCompletionStream, sent),
		}).result();
		expect(sent).toEqual([source.token(1), source.token(2)]);
		expect(source.runs()).toBe(2);
		expect(result.stopReason).toBe("stop");
	});

	test("authHeader bearer and api-key copies both change on an HTTP retry", async () => {
		const model = await configured("azure-openai-responses", { authHeader: true });
		const sent: Array<[string | null, string | null]> = [];
		const result = await streamSimple(model, context, {
			apiKey: registry.resolver(model),
			fetch: async (input, init) => {
				const headers = sentHeaders(input, init);
				sent.push([headers.get("api-key"), headers.get("authorization")]);
				if (sent.length === 1) {
					expire();
					return rateLimited();
				}
				return responses();
			},
		}).result();
		expect(sent).toEqual([1, 2].map(n => [source.token(n), `Bearer ${source.token(n)}`]));
		expect(result.stopReason).toBe("stop");
	});

	test("aged retry refreshes sourced credentials without replacing equal literal headers", async () => {
		const model = await configured("azure-openai-responses", {
			authHeader: true,
			headers: {
				"X-Literal": source.token(1),
				"X-Dynamic": `!${source.command}`,
				"X-Override": `!${source.command}`,
			},
		});
		const sent: Array<Record<string, string | null>> = [];
		const result = await streamSimple(model, context, {
			apiKey: registry.resolver(model),
			headers: { "X-Caller": source.token(1), "X-Override": source.token(1) },
			fetch: async (input, init) => {
				const headers = sentHeaders(input, init);
				sent.push(
					Object.fromEntries(
						["api-key", "authorization", "x-literal", "x-dynamic", "x-caller", "x-override"].map(name => [
							name,
							headers.get(name),
						]),
					),
				);
				if (sent.length === 1) {
					expire();
					return rateLimited();
				}
				return responses();
			},
		}).result();
		expect(sent).toEqual(
			[1, 2].map(n => ({
				"api-key": source.token(n),
				authorization: `Bearer ${source.token(n)}`,
				"x-literal": source.token(1),
				"x-dynamic": source.token(n),
				"x-caller": source.token(1),
				"x-override": source.token(1),
			})),
		);
		expect(result.stopReason).toBe("stop");
	});

	test("aged retry preserves caller authentication overrides even when they equal the first key", async () => {
		const model = await configured("azure-openai-responses", { authHeader: true });
		const sent: Array<[string | null, string | null]> = [];
		const result = await streamSimple(model, context, {
			apiKey: registry.resolver(model),
			headers: { "api-key": source.token(1), Authorization: `Bearer ${source.token(1)}` },
			fetch: async (input, init) => {
				const headers = sentHeaders(input, init);
				sent.push([headers.get("api-key"), headers.get("authorization")]);
				if (sent.length === 1) {
					expire();
					return rateLimited();
				}
				return responses();
			},
		}).result();
		expect(sent).toEqual([
			[source.token(1), `Bearer ${source.token(1)}`],
			[source.token(1), `Bearer ${source.token(1)}`],
		]);
		expect(source.runs()).toBe(2);
		expect(result.stopReason).toBe("stop");
	});

	test("Google empty-stream retry sends a new x-goog-api-key", async () => {
		const model = await configured("google-generative-ai");
		const sent: string[] = [];
		const result = await streamSimple(model, context, {
			apiKey: registry.resolver(model),
			fetch: retrying(
				() => sse([{ candidates: [{ content: { parts: [{ text: "" }] }, finishReason: "STOP" }] }]),
				okGoogleStream,
				sent,
			),
		}).result();
		expect(sent).toEqual([source.token(1), source.token(2)]);
		expect(source.runs()).toBe(2);
		expect(result.stopReason).toBe("stop");
	});

	for (const mode of ["transport", "empty-stream"] as const) {
		test(`Gemini CLI ${mode} retry derives the new access token from a command's JSON key`, async () => {
			const document = (n: number) => JSON.stringify({ token: source.token(n), projectId: "project-loop" });
			source.emit(document(1));
			const model = await configured("google-gemini-cli");
			const sent: string[] = [];
			const result = await streamSimple(model, context, {
				apiKey: registry.resolver(model),
				fetch: async (input, init) => {
					sent.push(sentCredential(input, init));
					if (sent.length === 1) {
						expire(document(2));
						if (mode === "transport") return rateLimited();
					}
					const response = sse([
						{
							response: {
								candidates: [
									{
										content: {
											parts: [{ text: mode === "empty-stream" && sent.length === 1 ? "" : "ok" }],
										},
										finishReason: "STOP",
									},
								],
							},
						},
					]);
					Object.defineProperty(response, "url", { value: String(input) });
					return response;
				},
			}).result();
			expect(sent).toEqual([source.token(1), source.token(2)]);
			expect(source.runs()).toBe(2);
			expect(result.stopReason).toBe("stop");
		});
	}

	test("Responses transient stream retry sends a new key after an eventless first stream", async () => {
		const model = await configured("openai-responses");
		const sent: string[] = [];
		const result = await streamSimple(model, context, {
			apiKey: registry.resolver(model),
			preferWebsockets: false,
			fetch: retrying(
				() =>
					sse([
						{ type: "response.created", response: { id: "response-loop", status: "in_progress", output: [] } },
					]),
				responses,
				sent,
			),
		}).result();
		expect(sent).toEqual([source.token(1), source.token(2)]);
		expect(source.runs()).toBe(2);
		expect(result.stopReason).toBe("stop");
	});

	test("Responses resume polls resolve the key for the first GET and again after an in-progress GET", async () => {
		const configuredModel = (await configured("openai-responses")) as Model<"openai-responses">;
		const model: Model<"openai-responses"> = {
			...configuredModel,
			compat: { ...configuredModel.compat, storeResponses: true },
		};
		const sent: string[] = [];
		const responseId = "response-loop";
		const result = await withAuth(registry.resolver(model), (apiKey, rereadApiKey) =>
			stream(model, context, {
				apiKey,
				rereadApiKey,
				preferWebsockets: false,
				storeResponses: true,
				providerRetryWait: async () => {},
				fetch: async (input, init) => {
					sent.push(sentCredential(input, init));
					if (sent.length === 1) {
						let delivered = false;
						return new Response(
							new ReadableStream<Uint8Array>({
								pull(controller) {
									if (!delivered) {
										delivered = true;
										const frames = [
											{
												type: "response.created",
												response: { id: responseId, status: "in_progress", output: [] },
											},
											{
												type: "response.output_item.added",
												output_index: 0,
												item: { id: "reason-loop", type: "reasoning", summary: [] },
											},
											{
												type: "response.reasoning_summary_text.delta",
												output_index: 0,
												item_id: "reason-loop",
												summary_index: 0,
												delta: "partial plan",
											},
										];
										controller.enqueue(
											new TextEncoder().encode(
												frames.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""),
											),
										);
										return;
									}
									expire();
									controller.error(new Error("The socket connection was closed unexpectedly"));
								},
							}),
							{ headers: { "content-type": "text/event-stream" } },
						);
					}
					if (sent.length === 2) {
						expire(source.token(3));
						return Response.json({ id: responseId, status: "in_progress" });
					}
					return Response.json({
						id: responseId,
						status: "completed",
						output: [
							{
								type: "message",
								id: "message-loop",
								role: "assistant",
								status: "completed",
								content: [{ type: "output_text", text: "ok", annotations: [] }],
							},
						],
						usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
					});
				},
			}).result(),
		);
		expect(sent).toEqual([1, 2, 3].map(n => source.token(n)));
		expect(source.runs()).toBe(3);
		expect(result.stopReason).toBe("stop");
	});

	test("native judge retry rebuilds its credential after 3 s", async () => {
		const model = await configured("openai-completions");
		const sent: string[] = [];
		const judge = new NativeJudge({
			apiKey: registry.resolver(model),
			fetch: retrying(
				rateLimited,
				() =>
					Response.json({
						model: "loop-model",
						answers: { q: { type: "noul", noul: 1 } },
						usage: { input_tokens: 1, output_tokens: 1 },
					}),
				sent,
			),
		});
		await judge.judge({ state: "state", questions: { q: { type: "noul", instructions: "Is it valid?" } } });
		expect(sent).toEqual([source.token(1), source.token(2)]);
		expect(source.runs()).toBe(2);
	});

	test.each(["complete", "completeSimple"] as const)(
		"%s thinking-loop retry rereads its key instead of repeating the string",
		async driver => {
			const model = await configured("openai-responses");
			const sent: string[] = [];
			const cycle =
				"Read the input, inspect the output, compare the result, then repeat the same inspection without doing other work. ";
			const looping = (): Response =>
				sse([
					{
						type: "response.output_item.added",
						output_index: 0,
						item: { id: "reason-loop", type: "reasoning", summary: [] },
					},
					...Array.from({ length: 100 }, () => ({
						type: "response.reasoning_summary_text.delta",
						output_index: 0,
						item_id: "reason-loop",
						delta: cycle,
					})),
					{
						type: "response.completed",
						response: {
							status: "completed",
							usage: { input_tokens: 1, output_tokens: 1000, total_tokens: 1001 },
						},
					},
				]);
			const result = await withAuth(registry.resolver(model), (apiKey, rereadApiKey) =>
				(driver === "complete" ? complete : completeSimple)(model as Model<"openai-responses">, context, {
					apiKey,
					rereadApiKey,
					preferWebsockets: false,
					loopGuard: { enabled: true },
					fetch: retrying(looping, responses, sent),
				}),
			);
			expect(sent).toEqual([source.token(1), source.token(2)]);
			expect(source.runs()).toBe(2);
			expect(result.stopReason).toBe("stop");
		},
	);

	for (const firstFailure of ["transport", "stream"] as const) {
		test(`Codex ${firstFailure} retry sends the reread key`, async () => {
			const model = await configured("openai-codex-responses");
			const sent: string[] = [];
			const result = await streamSimple(model, context, {
				apiKey: registry.resolver(model),
				preferWebsockets: false,
				fetch: retrying(
					firstFailure === "transport"
						? rateLimited
						: () =>
								sse([
									{
										type: "response.created",
										response: { id: "response-loop", status: "in_progress", output: [] },
									},
								]),
					responses,
					sent,
				),
			}).result();
			expect(sent).toEqual([source.token(1), source.token(2)]);
			expect(source.runs()).toBe(2);
			expect(result.stopReason).toBe("stop");
		});
	}

	test("Bedrock bearer transport retry sends the new key before the terminal response", async () => {
		const model = await configured("bedrock-converse-stream");
		const sent: string[] = [];
		const result = await streamSimple(model, context, {
			apiKey: registry.resolver(model),
			providerOptions: { region: "us-east-1" },
			fetch: retrying(rateLimited, () => new Response("terminal fixture", { status: 400 }), sent),
		}).result();
		expect(sent).toEqual([source.token(1), source.token(2)]);
		expect(source.runs()).toBe(2);
		expect(result.stopReason).toBe("error");
		expect(result.errorStatus).toBe(400);
	});

	test("V2 compaction retry resolves the key again after a retryable response", async () => {
		const configuredModel = await configured("openai-responses");
		const model = {
			...configuredModel,
			remoteCompaction: {
				enabled: true,
				v2StreamingEnabled: true,
				v2Endpoint: "https://provider.example/v1/responses",
			},
		};
		const history = [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }];
		const request = buildCompactionV2Request(model, history, "Summarize");
		const sent: string[] = [];
		const response = await withAuth(registry.resolver(model), (key, rereadApiKey) =>
			requestCompactionV2Streaming(model, key, request, undefined, {
				rereadApiKey,
				retryWait: async () => {},
				fetch: retrying(
					() => new Response("overloaded", { status: 503 }),
					() =>
						sse([
							{
								type: "response.output_item.done",
								output_index: 0,
								item: { type: "compaction", encrypted_content: "summary" },
							},
							{
								type: "response.completed",
								response: { usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } },
							},
						]),
					sent,
				),
			}),
		);
		expect(sent).toEqual([source.token(1), source.token(2)]);
		expect(source.runs()).toBe(2);
		expect(response.replacementHistory).toContainEqual({ type: "compaction", encrypted_content: "summary" });
	});

	test("Mnemopi embedding transport retry resolves its command key again", async () => {
		const model = await configured("openai-completions");
		const sent: string[] = [];
		resetEmbeddingProviderForTests();
		const fetchImpl = retrying(
			rateLimited,
			() => Response.json({ data: [{ index: 0, embedding: [1, 0, 0] }] }),
			sent,
		);
		const fetchMock: typeof fetch = Object.assign(
			(input: string | URL | Request, init?: RequestInit) => fetchImpl(input, init),
			{ preconnect: globalThis.fetch.preconnect },
		);
		vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);
		try {
			const result = await withMnemopiRuntimeOptions(
				{
					embeddings: {
						apiUrl: "https://embedding.example/v1",
						model: "loop-embedding",
						apiKey: registry.resolver(model),
					},
				},
				() => embed(["input"]),
			);
			expect(sent).toEqual([source.token(1), source.token(2)]);
			expect(source.runs()).toBe(2);
			expect(result).toEqual([Float32Array.of(1, 0, 0)]);
		} finally {
			resetEmbeddingProviderForTests();
		}
	});

	test("Mnemopi remote LLM transport retry resolves its command key again", async () => {
		const model = await configured("openai-completions");
		const sent: string[] = [];
		const result = await withMnemopiRuntimeOptions(
			{
				llm: {
					baseUrl: "https://llm.example/v1",
					model: "loop-model",
					apiKey: registry.resolver(model),
				},
			},
			() =>
				callRemoteLlm("input", 0, {
					fetch: retrying(rateLimited, () => Response.json({ choices: [{ message: { content: "ok" } }] }), sent),
				}),
		);
		expect(sent).toEqual([source.token(1), source.token(2)]);
		expect(source.runs()).toBe(2);
		expect(result).toBe("ok");
	});

	test("Gemini developer search retry resolves the key again", async () => {
		const model = await configured("google-generative-ai");
		const sent: string[] = [];
		await searchGemini({
			query: "query",
			model,
			modelRegistry: registry,
			authStorage: storage,
			fetch: retrying(
				rateLimited,
				() => sse([{ candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] }]),
				sent,
			),
		});
		expect(sent).toEqual([source.token(1), source.token(2)]);
		expect(source.runs()).toBe(2);
	});

	test("request preparation derives a new wire key from the reread JSON credential", async () => {
		const document = (n: number) => JSON.stringify({ oauthAccessToken: `account-${n}`, apiKey: source.token(n) });
		source.emit(document(1));
		const model = await configured("openai-responses", { provider: "muse-code" });
		const sent: string[] = [];
		const result = await streamSimple(model, context, {
			apiKey: registry.resolver(model),
			preferWebsockets: false,
			fetch: async (input, init) => {
				sent.push(sentCredential(input, init));
				if (sent.length === 1) {
					expire(document(2));
					return rateLimited();
				}
				return responses();
			},
		}).result();
		expect(sent).toEqual([source.token(1), source.token(2)]);
		expect(source.runs()).toBe(2);
		expect(result.stopReason).toBe("stop");
	});

	test("gateway transport retries reread the key rather than the admission snapshot", async () => {
		const model = await configured("openai-completions");
		const sent: string[] = [];
		expect(await routeThroughGateway(storage, model, retrying(rateLimited, okChatCompletionStream, sent))).toBe(true);
		expect(sent).toEqual([source.token(1), source.token(2)]);
		expect(source.runs()).toBe(2);
	});

	test("a 401 after an aged transport retry refreshes the key that retry sent", async () => {
		const model = await configured("openai-completions");
		const sent: string[] = [];
		const result = await streamSimple(model, context, {
			apiKey: registry.resolver(model),
			fetch: async (input, init) => {
				sent.push(sentCredential(input, init));
				if (sent.length === 1) {
					expire();
					return rateLimited();
				}
				if (sent.length === 2) {
					source.emit(source.token(3));
					return unauthorizedResponse();
				}
				return okChatCompletionStream();
			},
		}).result();
		expect(sent).toEqual([1, 2, 3].map(n => source.token(n)));
		expect(source.runs()).toBe(3);
		expect(result.stopReason).toBe("stop");
	});

	test("GitLab Duo's transport retry, after the first PAT's token expired and its exchange broke, mints from the current PAT with no exchange for the old one", async () => {
		const modelsPath = path.join(dir, "models.json");
		await Bun.write(
			modelsPath,
			JSON.stringify({
				providers: {
					"gitlab-duo": {
						api: "openai-completions",
						baseUrl: "https://gitlab.example",
						apiKey: `!${source.command}`,
						apiKeyMaxAgeSeconds: 2,
						models: [{ id: "duo-chat-gpt-5-1", name: "GitLab Duo fixture" }],
					},
				},
			}),
		);
		registry = new ModelRegistry(storage, modelsPath);
		const model = registry.find("gitlab-duo", "duo-chat-gpt-5-1");
		if (!model) throw new Error("Expected the configured GitLab Duo model");
		const tokenOf = (pat: string) => ["token", "of", pat].join("-");
		const exchanges = new Map<string, number>();
		const log: string[] = [];
		clearGitLabDuoDirectAccessCache();
		try {
			const result = await streamSimple(model, context, {
				apiKey: registry.resolver(model),
				fetch: async (input, init) => {
					const authorization = sentHeaders(input, init).get("authorization") ?? "";
					const url = new URL(input instanceof Request ? input.url : String(input));
					if (url.pathname === "/api/v4/ai/third_party_agents/direct_access") {
						const pat = authorization.replace(/^Bearer /, "");
						log.push(`exchange ${pat}`);
						exchanges.set(pat, (exchanges.get(pat) ?? 0) + 1);
						// The first PAT's exchange is down once its first token has expired; the current PAT's answers.
						if (pat === source.token(1) && (exchanges.get(pat) ?? 0) > 1) {
							return new Response("upstream unavailable", { status: 503 });
						}
						return Response.json({ token: tokenOf(pat), headers: {} });
					}
					log.push(`send ${authorization}`);
					if (log.filter(entry => entry.startsWith("send ")).length > 1) return okChatCompletionStream();
					// The first token outlives its 25 minutes, and the PAT its 2 s, before the retry.
					clocks.monotonicMs += 26 * 60_000;
					clocks.wallMs += 26 * 60_000;
					source.emit(source.token(2));
					return rateLimited();
				},
			}).result();

			expect(result.stopReason).toBe("stop");
			expect(log).toEqual([
				`exchange ${source.token(1)}`,
				`send Bearer ${tokenOf(source.token(1))}`,
				`exchange ${source.token(2)}`,
				`send Bearer ${tokenOf(source.token(2))}`,
			]);
			expect(source.runs()).toBe(2);
		} finally {
			clearGitLabDuoDirectAccessCache();
		}
	});

	test("without the setting retries keep the first key and do not resolve command headers again", async () => {
		const model = await configured("openai-completions", { limited: false, authHeader: true });
		const sent: string[] = [];
		const resolveHeaders = vi.fn(model.resolveHeaders!);
		const resolver = vi.fn(registry.resolver(model));
		await streamSimple({ ...model, resolveHeaders }, context, {
			apiKey: resolver,
			fetch: retrying(rateLimited, okChatCompletionStream, sent),
		}).result();
		expect(sent).toEqual([source.token(1), source.token(1)]);
		expect(source.runs()).toBe(1);
		expect(resolveHeaders).toHaveBeenCalledTimes(1);
		expect(resolver).toHaveBeenCalledTimes(1);
	});
});
