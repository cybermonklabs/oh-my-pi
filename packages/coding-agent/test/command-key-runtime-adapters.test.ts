import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { gunzipSync } from "node:zlib";
import { NO_AUTH_SENTINEL, streamSimple, withAuth } from "@oh-my-pi/pi-ai";
import { streamOpenAIAnthropicShim } from "@oh-my-pi/pi-ai/providers/openai-anthropic-shim";
import type { Api, Context, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import {
	AssignModelRequestSchema,
	AssignModelResponseSchema,
	type GetChatMessageRequest,
	GetChatMessageRequestSchema,
	GetChatMessageResponseSchema,
	GetUserJwtRequestSchema,
	GetUserJwtResponseSchema,
	ModelAssignmentSchema,
	StopReason,
} from "@oh-my-pi/pi-catalog/discovery/devin-proto";
import { create, fromBinary, toBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { ModelRegistry } from "../src/config/model-registry";
import { clearConfigValueCache } from "../src/config/resolve-config-value";
import { AuthStorage } from "../src/session/auth-storage";
import {
	type FakeClocks,
	type KeySource,
	keySource,
	okChatCompletionStream,
	sentHeaders,
	useFakeClocks,
} from "./helpers/command-key";

const context: Context = { messages: [{ role: "user", content: "hi", timestamp: 0 }] };

function sse(events: Record<string, unknown>[]): Response {
	return new Response(
		events.map(event => `${event.type ? `event: ${event.type}\n` : ""}data: ${JSON.stringify(event)}\n\n`).join(""),
		{ headers: { "content-type": "text/event-stream" } },
	);
}

function anthropic(): Response {
	return sse([
		{
			type: "message_start",
			message: {
				id: "message-adapter",
				type: "message",
				role: "assistant",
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

function responses(): Response {
	return sse([
		{ type: "response.created", response: { id: "response-adapter", status: "in_progress", output: [] } },
		{
			type: "response.output_item.added",
			output_index: 0,
			item: { id: "message-adapter", type: "message", role: "assistant", content: [] },
		},
		{ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "ok" },
		{
			type: "response.output_item.done",
			output_index: 0,
			item: {
				id: "message-adapter",
				type: "message",
				role: "assistant",
				status: "completed",
				content: [{ type: "output_text", text: "ok", annotations: [] }],
			},
		},
		{
			type: "response.completed",
			response: {
				id: "response-adapter",
				status: "completed",
				usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
			},
		},
	]);
}

function jwt(org: string): string {
	return [
		Buffer.from("{}").toString("base64url"),
		Buffer.from(JSON.stringify({ external_org_id: org })).toString("base64url"),
		"signature",
	].join(".");
}

/** A Devin user JWT whose `exp` is `expiresAtMs`; the wire renews one that will not outlive the send. */
function userJwtUntil(expiresAtMs: number): string {
	return [
		Buffer.from("{}").toString("base64url"),
		Buffer.from(JSON.stringify({ exp: Math.floor(expiresAtMs / 1000) })).toString("base64url"),
		"signature",
	].join(".");
}

function frame(payload: Uint8Array): Uint8Array {
	const bytes = new Uint8Array(payload.length + 5);
	new DataView(bytes.buffer).setUint32(1, payload.length, false);
	bytes.set(payload, 5);
	return bytes;
}

function chatRequest(body: RequestInit["body"]): GetChatMessageRequest {
	const bytes = new Uint8Array(body as ArrayBuffer);
	const payload = bytes.subarray(5);
	return fromBinary(GetChatMessageRequestSchema, bytes[0] & 1 ? gunzipSync(payload) : payload);
}

describe("command key sources across runtime adapters", () => {
	let dir: string;
	let source: KeySource;
	let clocks: FakeClocks;
	let storage: AuthStorage;
	let registry: ModelRegistry;

	beforeEach(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "command-key-adapters-"));
		source = keySource(dir);
		clocks = useFakeClocks();
		storage = await AuthStorage.create(":memory:");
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
		provider: string,
		id: string,
		mode = "limited",
		literal = source.token(1),
	): Promise<Model> {
		const modelsPath = path.join(dir, "models.json");
		await Bun.write(
			modelsPath,
			JSON.stringify({
				providers: {
					[provider]: {
						api: "openai-completions",
						baseUrl: "https://adapter.example/v1",
						apiKey: mode === "static" ? source.token(1) : `!${source.command}`,
						...(mode === "unlimited" || mode === "static" ? {} : { apiKeyMaxAgeSeconds: 2 }),
						headers: {
							"X-Dynamic": `!${source.command}`,
							"X-Literal": literal,
							"X-Override": `!${source.command}`,
						},
						models: [{ id, name: "Adapter model" }],
					},
				},
			}),
		);
		registry = new ModelRegistry(storage, modelsPath);
		const model = registry.find(provider, id);
		if (!model) throw new Error(`Expected configured adapter model: ${JSON.stringify(registry.getError())}`);
		return buildModel({ ...model, api, compat: model.compatConfig });
	}

	function expire(value = source.token(2)): void {
		source.emit(value);
		clocks.monotonicMs += 3_000;
		clocks.wallMs += 3_000;
	}

	for (const [family, id, api, answer, format, remapBaseUrl] of [
		["Droid Anthropic", "claude-sonnet-5", "factory-droid-agent", anthropic, undefined, false],
		["Droid chat", "kimi-k3", "factory-droid-agent", okChatCompletionStream, undefined, false],
		["Droid Responses", "gpt-5.6-terra", "factory-droid-agent", responses, undefined, false],
		["shim Anthropic", "adapter-model", "openai-completions", anthropic, "anthropic", true],
		["shim remapped chat", "adapter-model", "openai-completions", okChatCompletionStream, "openai", true],
		["shim original chat", "adapter-model", "openai-completions", okChatCompletionStream, "openai", false],
	] as const) {
		for (const mode of ["limited", "unlimited", "static", "runtime", "caller-auth"] as const) {
			test(`${family} ${mode}: inner retry sends current source credentials without rewriting literals`, async () => {
				const droid = api === "factory-droid-agent";
				const first = droid && mode !== "static" ? jwt("org-first") : source.token(1);
				const second = droid ? jwt("org-second") : source.token(2);
				source.emit(first);
				const model = await configured(api, droid ? "factory-droid" : "adapter-provider", id, mode, first);
				const runtime = "runtime-bearer";
				if (mode === "runtime") storage.keys.setRuntime(model.provider, runtime);
				const sent: Headers[] = [];
				const bodies: Record<string, unknown>[] = [];
				let payloads = 0;
				const onPayload = (payload: unknown) =>
					payload && typeof payload === "object" ? { ...payload, adapterMarker: ++payloads } : undefined;
				const fetch = async (input: string | URL | Request, init?: RequestInit) => {
					sent.push(sentHeaders(input, init));
					bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
					if (sent.length === 1) {
						expire(second);
						return new Response(
							JSON.stringify({ error: { type: "rate_limit_error", message: "Too many requests" } }),
							{ status: 429, headers: { "content-type": "application/json", "retry-after": "0" } },
						);
					}
					return answer();
				};
				const headers = {
					"X-Caller": first,
					"X-Override": first,
					...(mode === "caller-auth" ? { Authorization: `Bearer ${first}`, "x-api-key": first } : {}),
				};
				const result = droid
					? await streamSimple(model, context, {
							apiKey: registry.resolver(model),
							fetch,
							headers,
							onPayload,
							forceReasoningOff: true,
							providerRetryWait: async () => {},
						}).result()
					: await withAuth(registry.resolver(model), async (apiKey, rereadApiKey) => {
							const sourceHeaders = await registry.resolveModelHeaders(model);
							const materialized = { ...model, headers: sourceHeaders } as Model<"openai-completions">;
							const rereadOptions =
								rereadApiKey &&
								(async () => ({
									...(await rereadApiKey()),
									headers: {
										...headers,
										"X-Option-Dynamic": (await registry.resolveModelHeaders(model))?.["X-Dynamic"] ?? "",
									},
								}));
							return streamOpenAIAnthropicShim(
								materialized,
								context,
								{
									apiKey,
									rereadApiKey: rereadOptions,
									fetch,
									headers: { ...headers, "X-Option-Dynamic": sourceHeaders?.["X-Dynamic"] ?? "" },
									onPayload,
									format,
								},
								{
									defaultFormat: format ?? "openai",
									anthropicBaseUrl: "https://adapter.example",
									openaiBaseUrl: remapBaseUrl ? "https://adapter.example/v1" : undefined,
									extraHeaders: () => ({ "X-Extra": "extra", "X-Override": "extra" }),
								},
							).result();
						});
				const initialKey = mode === "runtime" ? runtime : mode === "static" ? source.token(1) : first;
				const refreshed = mode === "limited" || mode === "caller-auth";
				const actual = sent.map(header => header.get("authorization"));
				const expected = [initialKey, mode === "caller-auth" ? first : refreshed ? second : initialKey];
				expect(actual).toEqual(expected.map(key => `Bearer ${key}`));
				const keepsModelHeaders = droid || (!remapBaseUrl && format === "openai");
				const dynamic = refreshed ? second : first;
				expect(sent.map(header => header.get("x-dynamic"))).toEqual(
					keepsModelHeaders ? [first, dynamic] : [null, null],
				);
				expect(sent.map(header => header.get("x-literal"))).toEqual(
					keepsModelHeaders ? [first, first] : [null, null],
				);
				expect(sent.map(header => [header.get("x-caller"), header.get("x-override")])).toEqual([
					[first, first],
					[first, first],
				]);
				if (!droid) {
					expect(sent.map(header => header.get("x-option-dynamic"))).toEqual([first, dynamic]);
					expect(sent.map(header => header.get("x-extra"))).toEqual(["extra", "extra"]);
				}
				if (droid && refreshed)
					expect(sent.map(header => header.get("x-factory-org-id"))).toEqual(["org-first", "org-second"]);
				expect(bodies[1]).toEqual(bodies[0]);
				expect(bodies.map(body => body.adapterMarker)).toEqual([1, 1]);
				expect(source.runs()).toBe(refreshed ? 2 : 1);
				expect(result.stopReason).toBe("stop");
			});
		}
	}

	for (const [name, router, gate, large] of [
		["auth to assignment", true, "auth", false],
		["assignment to compressed chat", true, "assignment", true],
		["auth to direct chat", false, "auth", false],
	] as const) {
		for (const mode of ["limited", "unlimited", "static", "runtime"] as const) {
			test(`Devin ${name} ${mode} rebuilds serialized metadata`, async () => {
				const configuredModel = await configured("devin-agent", "devin", "adapter-model", mode);
				const model = buildModel({
					...configuredModel,
					compat: { ...configuredModel.compatConfig, modelRouter: router },
				});
				const initial = mode === "runtime" ? "runtime-bearer" : source.token(1);
				if (mode === "runtime") storage.keys.setRuntime(model.provider, initial);
				const observed: Array<[string, string]> = [];
				const userJwt = userJwtUntil(clocks.wallMs + 3_600_000);
				let chat: GetChatMessageRequest | undefined;
				let cascade: string | undefined;
				let payloads = 0;
				const result = await streamSimple(
					model,
					large ? { ...context, systemPrompt: ["x".repeat(20_000)] } : context,
					{
						apiKey: registry.resolver(model),
						headers: { Authorization: source.token(1), "X-Caller": source.token(1) },
						onPayload: payload => {
							const request = payload as GetChatMessageRequest;
							request.prompt += `hook-${++payloads}`;
						},
						fetch: async (input, init) => {
							const url = String(input);
							if (url.includes("GetUserJwt")) {
								const request = fromBinary(GetUserJwtRequestSchema, new Uint8Array(init?.body as ArrayBuffer));
								observed.push(["auth", request.metadata?.apiKey ?? ""]);
								if (gate === "auth" && observed.length === 1) expire();
								return new Response(
									toBinary(GetUserJwtResponseSchema, create(GetUserJwtResponseSchema, { userJwt })),
								);
							}
							if (url.includes("AssignModel")) {
								const request = fromBinary(AssignModelRequestSchema, new Uint8Array(init?.body as ArrayBuffer));
								observed.push(["assignment", request.metadata?.apiKey ?? ""]);
								cascade = request.cascadeId;
								if (gate === "assignment") expire();
								return new Response(
									toBinary(
										AssignModelResponseSchema,
										create(AssignModelResponseSchema, {
											assignment: create(ModelAssignmentSchema, {
												modelUid: "assigned-model",
												assignmentJwt: "assignment-jwt",
											}),
										}),
									),
								);
							}
							chat = chatRequest(init?.body);
							observed.push(["chat", chat.metadata?.apiKey ?? ""]);
							expect(sentHeaders(input, init).get("authorization")).toBe(source.token(1));
							expect(sentHeaders(input, init).get("x-caller")).toBe(source.token(1));
							expect(new Uint8Array(init?.body as ArrayBuffer)[0] & 1).toBe(large ? 1 : 0);
							return new Response(
								frame(
									toBinary(
										GetChatMessageResponseSchema,
										create(GetChatMessageResponseSchema, {
											deltaText: "ok",
											stopReason: StopReason.STOP_PATTERN,
										}),
									),
								),
							);
						},
					},
				).result();
				const next = mode === "limited" ? source.token(2) : initial;
				expect(observed.find(([operation]) => operation === "assignment")?.[1]).toBe(
					router ? (gate === "auth" ? next : initial) : undefined,
				);
				expect(observed.at(-1)).toEqual(["chat", next]);
				expect(chat?.metadata?.userJwt).toBe(userJwt);
				expect(chat?.prompt.endsWith("hook-1")).toBe(true);
				expect(observed.filter(([operation]) => operation === "auth")).toEqual([["auth", initial]]);
				if (router) expect(chat?.cascadeId).toBe(cascade);
				if (router)
					expect([chat?.chatModelUid, chat?.modelAssignmentJwt]).toEqual(["assigned-model", "assignment-jwt"]);
				expect(result.stopReason).toBe("stop");
			});
		}
	}

	for (const mode of ["limited", "unlimited"] as const) {
		test(`Devin ${mode}: a user JWT that will not outlive the send is renewed at the wire with the current command key`, async () => {
			const model = await configured("devin-agent", "devin", "adapter-model", mode);
			const observed: Array<[string, string]> = [];
			const result = await streamSimple(model, context, {
				apiKey: registry.resolver(model),
				fetch: async (input, init) => {
					if (String(input).includes("GetUserJwt")) {
						const request = fromBinary(GetUserJwtRequestSchema, new Uint8Array(init?.body as ArrayBuffer));
						observed.push(["auth", request.metadata?.apiKey ?? ""]);
						if (observed.length === 1) expire();
						// The first JWT has no `exp`, so it cannot be shown to outlive the send.
						const userJwt = observed.length === 1 ? "user-jwt" : userJwtUntil(clocks.wallMs + 3_600_000);
						return new Response(
							toBinary(GetUserJwtResponseSchema, create(GetUserJwtResponseSchema, { userJwt })),
						);
					}
					const chat = chatRequest(init?.body);
					observed.push(["chat", chat.metadata?.apiKey ?? ""]);
					return new Response(
						frame(
							toBinary(
								GetChatMessageResponseSchema,
								create(GetChatMessageResponseSchema, { deltaText: "ok", stopReason: StopReason.STOP_PATTERN }),
							),
						),
					);
				},
			}).result();
			const next = mode === "limited" ? source.token(2) : source.token(1);
			expect(observed).toEqual([
				["auth", source.token(1)],
				["auth", next],
				["chat", next],
			]);
			expect(source.runs()).toBe(mode === "limited" ? 2 : 1);
			expect(result.stopReason).toBe("stop");
		});
	}

	test("Droid rejects the no-auth runtime override before sending a configured command key", async () => {
		const model = await configured("factory-droid-agent", "factory-droid", "kimi-k3");
		storage.keys.setRuntime(model.provider, NO_AUTH_SENTINEL);
		const sent: Headers[] = [];
		const result = await streamSimple(model, context, {
			apiKey: registry.resolver(model),
			fetch: async (input, init) => {
				sent.push(sentHeaders(input, init));
				return okChatCompletionStream();
			},
		}).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("No Factory Droid credentials found");
		expect(sent).toEqual([]);
	});
});
