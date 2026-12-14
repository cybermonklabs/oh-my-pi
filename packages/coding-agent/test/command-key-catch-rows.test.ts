/**
 * The C9 rows of note §6.2 no earlier case covers: the wrappers with no catch around their send
 * (request compression, the GitHub Copilot identity fallback), each provider's terminal catch, and
 * Z.AI search's shape retry. A failure to prepare a later send's credential reaches the caller
 * unchanged and marked; a failure that is not marked behaves as before.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { type ApiKeyResolver, streamSimple } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { wrapFetchForCopilotFallback } from "@oh-my-pi/pi-ai/providers/github-copilot-headers";
import type { Api, AssistantMessage, Context, FetchImpl, Model, ModelSpec } from "@oh-my-pi/pi-ai/types";
import * as requestCompression from "@oh-my-pi/pi-ai/utils/request-compression";
import { transportFetch } from "@oh-my-pi/pi-ai/utils/transport-fetch";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { COPILOT_CAPI_IDENTITY_HEADERS, COPILOT_CHAT_INTEGRATION_ID } from "@oh-my-pi/pi-catalog/wire/github-copilot";
import {
	bindSendCredential,
	type CredentialPatchBuilder,
	createSendCredentialSource,
	isCredentialFailure,
} from "@oh-my-pi/pi-utils";
import { AuthStorage } from "../src/session/auth-storage";
import { searchZai } from "../src/web/search/providers/zai";
import { okChatCompletionStream, sentCredential, sentHeaders } from "./helpers/command-key";

const context: Context = { messages: [{ role: "user", content: "hi", timestamp: 0 }] };

function key(n: number): string {
	return ["catch", "key", String(n)].join("-");
}

const bearer: CredentialPatchBuilder = apiKey => ({ headers: { set: { Authorization: `Bearer ${apiKey}` } } });

/** The source of a call admitted with `key(1)`, whose every later resolution fails with `failure`. */
function failingSource(failure: Error) {
	return createSendCredentialSource({
		admitted: key(1),
		reread: async () => {
			throw failure;
		},
	});
}

/**
 * A rereadable key resolver: the call is admitted with `key(1)`; each later resolution (1-based
 * `resolution` > 1) fails with `failure()` while `failing(resolution)` holds, else returns `key(2)`.
 */
function resolverFailingOn(failing: (resolution: number) => boolean, failure: () => Error): ApiKeyResolver {
	let resolutions = 0;
	return () => {
		resolutions++;
		if (resolutions > 1 && failing(resolutions)) throw failure();
		return { apiKey: key(Math.min(resolutions, 2)), rereadable: true };
	};
}

function carriesCredentialFailure(message: AssistantMessage): boolean {
	return ((message.errorId ?? 0) & AIError.Flag.CredentialPreparation) !== 0;
}

function model<TApi extends Api>(
	api: TApi,
	provider = "catch-provider",
	baseUrl = "https://catch.example/v1",
): Model<TApi> {
	return buildModel({
		id: "catch-model",
		name: "Catch model",
		api,
		provider,
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 4096,
	} as ModelSpec<TApi>);
}

describe("C9 rows of note §6.2 with no earlier case", () => {
	beforeEach(() => {
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		requestCompression.resetRequestCompressionForTesting();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		requestCompression.resetRequestCompressionForTesting();
	});

	describe("wrappers with no catch around their send", () => {
		const copilotModel = model("openai-responses", "github-copilot", "https://api.individual.githubcopilot.com");
		const url = "https://api.individual.githubcopilot.com/responses";
		const large = JSON.stringify({ input: "x".repeat(4096) });

		/** Raw sends below T: answers the first with `first`, and each later one with `later`. */
		function raw(sent: Headers[], first: () => Response, later: () => Response): FetchImpl {
			return async (input, init) => {
				sent.push(sentHeaders(input, init));
				return sent.length === 1 ? first() : later();
			};
		}

		const encodingRejected = () => Response.json({ error: { message: "invalid_request_body" } }, { status: 400 });
		const identityDenied = () => Response.json({ error: { message: "integration not allowed" } }, { status: 403 });

		test("compression: a marked failure of the uncompressed resend's preparation reaches the caller unchanged", async () => {
			const failure = new Error("key vault timed out");
			const sent: Headers[] = [];
			const base = bindSendCredential(
				transportFetch(
					copilotModel,
					raw(sent, encodingRejected, () => new Response("ok")),
				),
				failingSource(failure),
				bearer,
			);
			const send = requestCompression.wrapFetchForRequestCompression(base, copilotModel);
			const rejection = await send(url, {
				method: "POST",
				headers: { Authorization: `Bearer ${key(1)}`, "Content-Type": "application/json" },
				body: large,
			}).catch((error: unknown) => error);

			expect(rejection).toBe(failure);
			expect(isCredentialFailure(rejection)).toBe(true);
			expect(sent.map(headers => [headers.get("content-encoding"), headers.get("authorization")])).toEqual([
				["zstd", `Bearer ${key(1)}`],
			]);
		});

		test("compression: an unmarked rejection of the uncompressed resend reaches the caller unchanged, as before", async () => {
			const failure = new TypeError("fetch failed");
			const sent: Headers[] = [];
			const send = requestCompression.wrapFetchForRequestCompression(
				transportFetch(
					copilotModel,
					raw(sent, encodingRejected, () => {
						throw failure;
					}),
				),
				copilotModel,
			);
			const rejection = await send(url, {
				method: "POST",
				headers: { Authorization: `Bearer ${key(1)}`, "Content-Type": "application/json" },
				body: large,
			}).catch((error: unknown) => error);

			expect(rejection).toBe(failure);
			expect(isCredentialFailure(rejection)).toBe(false);
			expect(sent.map(headers => headers.get("content-encoding"))).toEqual(["zstd", null]);
		});

		const cliIntegrationId = COPILOT_CAPI_IDENTITY_HEADERS["Copilot-Integration-Id"];

		test("Copilot: a marked failure of the identity fallback's preparation reaches the caller unchanged", async () => {
			const failure = new Error("key vault timed out");
			const sent: Headers[] = [];
			const base = bindSendCredential(
				transportFetch(
					copilotModel,
					raw(sent, identityDenied, () => new Response("ok")),
				),
				failingSource(failure),
				bearer,
			);
			const send = wrapFetchForCopilotFallback(base, true);
			const rejection = await send(url, {
				method: "POST",
				headers: { Authorization: `Bearer ${key(1)}`, "Copilot-Integration-Id": COPILOT_CHAT_INTEGRATION_ID },
				body: "{}",
			}).catch((error: unknown) => error);

			expect(rejection).toBe(failure);
			expect(isCredentialFailure(rejection)).toBe(true);
			expect(sent.map(headers => [headers.get("copilot-integration-id"), headers.get("authorization")])).toEqual([
				[COPILOT_CHAT_INTEGRATION_ID, `Bearer ${key(1)}`],
			]);
		});

		test("Copilot: an unmarked rejection of the identity fallback reaches the caller unchanged, as before", async () => {
			const failure = new TypeError("fetch failed");
			const sent: Headers[] = [];
			const send = wrapFetchForCopilotFallback(
				transportFetch(
					copilotModel,
					raw(sent, identityDenied, () => {
						throw failure;
					}),
				),
				true,
			);
			const rejection = await send(url, {
				method: "POST",
				headers: { Authorization: `Bearer ${key(1)}`, "Copilot-Integration-Id": COPILOT_CHAT_INTEGRATION_ID },
				body: "{}",
			}).catch((error: unknown) => error);

			expect(rejection).toBe(failure);
			expect(isCredentialFailure(rejection)).toBe(false);
			expect(sent.map(headers => headers.get("copilot-integration-id"))).toEqual([
				COPILOT_CHAT_INTEGRATION_ID,
				cliIntegrationId,
			]);
		});
	});

	describe("each provider's terminal catch", () => {
		/** Note §8.1 seam of 4.1, 4.2 and 4.5: the `base` below compression sends the call's first request twice. */
		function sendFirstTwiceBelowCompression(): void {
			let used = false;
			const original = requestCompression.wrapFetchForRequestCompression;
			vi.spyOn(requestCompression, "wrapFetchForRequestCompression").mockImplementation((base, wrapped) => {
				const twice: FetchImpl = async (input, init) => {
					if (used) return base(input, init);
					used = true;
					await (await base(input, init)).body?.cancel();
					return base(input, init);
				};
				if (base.preconnect) twice.preconnect = base.preconnect;
				return original(twice, wrapped);
			});
		}

		const answers: Record<"openai-completions" | "openai-responses" | "anthropic-messages", () => Response> = {
			"openai-completions": okChatCompletionStream,
			"openai-responses": () =>
				new Response(
					[
						{ type: "response.created", response: { id: "response-catch", status: "in_progress", output: [] } },
						{
							type: "response.completed",
							response: {
								id: "response-catch",
								status: "completed",
								output: [],
								usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
							},
						},
					]
						.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
						.join(""),
					{ headers: { "content-type": "text/event-stream" } },
				),
			"anthropic-messages": () =>
				new Response(
					[
						{
							type: "message_start",
							message: {
								id: "msg-catch",
								type: "message",
								role: "assistant",
								content: [],
								model: "catch-model",
								stop_reason: null,
								usage: { input_tokens: 1, output_tokens: 0 },
							},
						},
						{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
						{ type: "message_stop" },
					]
						.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
						.join(""),
					{ headers: { "content-type": "text/event-stream" } },
				),
		};

		for (const api of ["openai-completions", "openai-responses", "anthropic-messages"] as const) {
			test(`${api}: a marked failure of a later send's preparation reaches the final message with the CredentialPreparation bit and its own text`, async () => {
				sendFirstTwiceBelowCompression();
				const sent: string[] = [];
				const message = await streamSimple(model(api), context, {
					apiKey: resolverFailingOn(
						() => true,
						() => new Error("key vault timed out"),
					),
					preferWebsockets: false,
					fetch: async (input, init) => {
						sent.push(sentCredential(input, init));
						return answers[api]();
					},
				}).result();

				expect(message.stopReason).toBe("error");
				expect(message.errorMessage).toContain("key vault timed out");
				expect(carriesCredentialFailure(message)).toBe(true);
				expect(sent).toEqual([key(1)]);
			});

			test(`${api}: an unmarked failure of a later send reaches the final message without the bit, as before`, async () => {
				sendFirstTwiceBelowCompression();
				const sent: string[] = [];
				const message = await streamSimple(model(api), context, {
					apiKey: resolverFailingOn(
						() => false,
						() => new Error("unused"),
					),
					preferWebsockets: false,
					fetch: async (input, init) => {
						sent.push(sentCredential(input, init));
						if (sent.length === 1) return answers[api]();
						return Response.json(
							{ error: { message: "malformed request", type: "invalid_request_error" } },
							{ status: 400 },
						);
					},
				}).result();

				expect(message.stopReason).toBe("error");
				expect(carriesCredentialFailure(message)).toBe(false);
				expect(sent).toEqual([key(1), key(2)]);
			});
		}
	});

	describe("Z.AI search shape retry", () => {
		let dir: string;
		let storage: AuthStorage;

		beforeEach(async () => {
			dir = fs.mkdtempSync(path.join(os.tmpdir(), "command-key-catch-zai-"));
			storage = await AuthStorage.create(":memory:");
		});

		afterEach(() => {
			storage.close();
			fs.rmSync(dir, { recursive: true, force: true });
		});

		interface McpSend {
			method: string;
			key: string;
			args?: Record<string, unknown>;
		}

		/** Z.AI's MCP endpoint: records each POST; `rejectShape` answers the matching tool call with an argument error. */
		function mcp(sent: McpSend[], rejectShape: (args: Record<string, unknown>) => boolean): FetchImpl {
			return async (input, init) => {
				const body = JSON.parse(String(init?.body)) as {
					method: string;
					id?: string;
					params?: { arguments?: Record<string, unknown> };
				};
				sent.push({ method: body.method, key: sentCredential(input, init), args: body.params?.arguments });
				const headers = { "Mcp-Session-Id": "session", "content-type": "application/json" };
				if (body.method === "notifications/initialized") return new Response(null, { status: 202, headers });
				if (body.method === "initialize")
					return Response.json({ jsonrpc: "2.0", id: body.id, result: {} }, { headers });
				if (body.params?.arguments && rejectShape(body.params.arguments)) {
					return Response.json(
						{ jsonrpc: "2.0", id: body.id, error: { code: 400, message: "invalid argument: query" } },
						{ headers },
					);
				}
				return Response.json(
					{
						jsonrpc: "2.0",
						id: body.id,
						result: {
							content: [
								{ type: "text", text: JSON.stringify([{ link: "https://example.com/zai", title: "Z" }]) },
							],
						},
					},
					{ headers },
				);
			};
		}

		test("a marked failure whose text names an invalid argument ends the search with no next shape", async () => {
			const failure = new Error("key vault rejected an invalid argument");
			vi.spyOn(storage.keys, "resolver").mockReturnValue(
				resolverFailingOn(
					resolution => resolution === 2,
					() => failure,
				),
			);
			const sent: McpSend[] = [];
			const rejection = await searchZai({
				query: "catch rows",
				authStorage: storage,
				num_results: 1,
				fetch: mcp(sent, () => false),
			}).catch((error: unknown) => error);

			expect(rejection).toBe(failure);
			expect(isCredentialFailure(rejection)).toBe(true);
			expect(sent).toEqual([{ method: "initialize", key: key(1), args: undefined }]);
		});

		test("an unmarked argument rejection still sends the next shape, as before", async () => {
			vi.spyOn(storage.keys, "resolver").mockReturnValue(
				resolverFailingOn(
					() => false,
					() => new Error("unused"),
				),
			);
			const sent: McpSend[] = [];
			const result = await searchZai({
				query: "catch rows",
				authStorage: storage,
				num_results: 1,
				fetch: mcp(sent, args => "query" in args),
			});

			expect(result.sources.map(source => source.url)).toEqual(["https://example.com/zai"]);
			expect(sent.filter(send => send.method === "tools/call").map(send => Object.keys(send.args ?? {}))).toEqual([
				["query", "count"],
				["search_query", "count"],
			]);
		});
	});
});
