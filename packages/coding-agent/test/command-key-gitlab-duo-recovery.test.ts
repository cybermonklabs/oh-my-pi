/**
 * `apiKeyMaxAgeSeconds` through GitLab Duo (note row 4.13): the direct-access token exchange is a
 * derived step of the routed model send, so it takes no first-send claim, and a later model send
 * mints its token again from the PAT its own preparation resolves. A failed mint ends the call: no
 * recovery branch of the routed provider that reads the failure's message sends again, and the
 * replay-safe retry does not replay it, while an unmarked failure of the send itself still recovers
 * as before.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { streamSimple } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { clearGitLabDuoDirectAccessCache } from "@oh-my-pi/pi-ai/providers/gitlab-duo";
import * as providers from "@oh-my-pi/pi-ai/providers/register-builtins";
import type {
	Api,
	AssistantMessage,
	Context,
	FetchImpl,
	Model,
	OpenAICompat,
	ProviderSessionState,
	Tool,
} from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import * as requestCompression from "@oh-my-pi/pi-ai/utils/request-compression";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import * as utils from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../src/config/model-registry";
import { clearConfigValueCache } from "../src/config/resolve-config-value";
import { AuthStorage } from "../src/session/auth-storage";
import {
	type FakeClocks,
	type KeySource,
	keySource,
	okChatCompletionStream,
	useFakeClocks,
} from "./helpers/command-key";

const context: Context = { messages: [{ role: "user", content: "hi", timestamp: 0 }] };

const echoTool: Tool = {
	name: "echo",
	description: "Echo input",
	parameters: {
		type: "object",
		additionalProperties: false,
		properties: { text: { type: "string" } },
		required: ["text"],
	},
};

/** GitLab's routed Completions model sends no strict tools by default; the strict-tools cases opt in. */
const STRICT_TOOLS: OpenAICompat = { supportsStrictMode: true, toolStrictMode: "all_strict" };

function sse(events: Record<string, unknown>[]): string {
	return events.map(event => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join("");
}

const MESSAGE_START = {
	type: "message_start",
	message: {
		id: "message-duo",
		type: "message",
		role: "assistant",
		content: [],
		usage: { input_tokens: 1, output_tokens: 0 },
	},
};

function anthropicAnswer(): Response {
	return new Response(
		sse([
			MESSAGE_START,
			{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
			{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
			{ type: "content_block_stop", index: 0 },
			{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
			{ type: "message_stop" },
		]),
		{ headers: { "content-type": "text/event-stream" } },
	);
}

/** An Anthropic stream that opens its message, then breaks with a transport error whose text names a truncation. */
function truncatedAnthropicStream(): Response {
	const encoder = new TextEncoder();
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(encoder.encode(sse([MESSAGE_START])));
			controller.error(new Error("upstream stream truncated"));
		},
	});
	return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

function responsesAnswer(id = "response-duo"): Response {
	const item = {
		id: `message-${id}`,
		type: "message",
		role: "assistant",
		status: "completed",
		content: [{ type: "output_text", text: "ok", annotations: [] }],
	};
	return new Response(
		[
			{ type: "response.created", response: { id, status: "in_progress", output: [] } },
			{ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
			{ type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: item.id, delta: "ok" },
			{ type: "response.output_item.done", output_index: 0, item },
			{
				type: "response.completed",
				response: {
					id,
					status: "completed",
					output: [item],
					usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
				},
			},
		]
			.map(event => `data: ${JSON.stringify(event)}\n\n`)
			.join(""),
		{ headers: { "content-type": "text/event-stream" } },
	);
}

interface Route {
	name: string;
	id: string;
	api: Api;
	answer: () => Response;
}

const ANTHROPIC: Route = {
	name: "Anthropic",
	id: "duo-chat-sonnet-4-6",
	api: "anthropic-messages",
	answer: anthropicAnswer,
};
const COMPLETIONS: Route = {
	name: "Completions",
	id: "duo-chat-gpt-5-1",
	api: "openai-completions",
	answer: okChatCompletionStream,
};
const RESPONSES: Route = {
	name: "Responses",
	id: "duo-chat-gpt-5-codex",
	api: "openai-responses",
	answer: () => responsesAnswer(),
};

const EXCHANGE_PATH = "/api/v4/ai/third_party_agents/direct_access";

/** One model send the raw fetch below the transport saw. */
interface ModelSend {
	/** The header record the raw fetch received: names with their casing, in order. */
	headers: Array<[string, string]>;
	body: Record<string, unknown> | undefined;
}

function headerEntries(input: string | URL | Request, init: RequestInit | undefined): Array<[string, string]> {
	const headers = init?.headers ?? (input instanceof Request ? input.headers : undefined);
	if (headers === undefined) return [];
	if (headers instanceof Headers) return [...headers];
	if (Array.isArray(headers)) return headers.map(([name, value]): [string, string] => [name, value]);
	return Object.entries(headers);
}

function header(send: ModelSend, name: string): string | undefined {
	return send.headers.find(([candidate]) => candidate.toLowerCase() === name.toLowerCase())?.[1];
}

/** The names whose values differ between two sends, lower-cased and sorted. */
function changedNames(first: ModelSend, second: ModelSend): string[] {
	return second.headers
		.filter(([name, value]) => header(first, name) !== value)
		.map(([name]) => name.toLowerCase())
		.sort();
}

function strictFlags(body: Record<string, unknown> | undefined): Array<boolean | undefined> {
	const tools = body?.tools as Array<{ strict?: boolean; function?: { strict?: boolean } }> | undefined;
	return (tools ?? []).map(tool => tool.function?.strict ?? tool.strict);
}

function carriesFlag(message: AssistantMessage, flag: number): boolean {
	return ((message.errorId ?? 0) & flag) !== 0;
}

/** The token GitLab's exchange answers for the `n`th PAT. */
function directAccessToken(n: number): string {
	return ["direct", "token", String(n)].join("-");
}

/** GitLab's server headers for the `n`th PAT: only the first grants a feature, so a later send drops that header by name. */
function serverHeaders(n: number): Record<string, string> {
	return n === 1
		? { "X-Gitlab-Instance-Id": "instance-1", "X-Gitlab-Feature-Grant": "grant-1" }
		: { "X-Gitlab-Instance-Id": `instance-${n}` };
}

/** What the raw fetch below the transport saw, in order: each exchange's PAT and each model send's bearer. */
type WireEvent = ["exchange", string] | ["send", string | undefined];

interface GitLabWire {
	fetch: FetchImpl;
	log: WireEvent[];
	/** The PAT each token exchange carried. */
	exchanges: string[];
	sends: ModelSend[];
}

/**
 * The raw fetch a test passes as `options.fetch`: GitLab's token exchange answers the token of the PAT it
 * carries, except that `refuse` answers its PAT's first exchange with its status and detail; every other
 * request is a model send, recorded and answered by `answer` (1-based index).
 */
function gitlabWire(
	source: KeySource,
	answer: (index: number, send: ModelSend) => Response | Promise<Response>,
	refuse?: { pat: string; status: number; detail: string },
): GitLabWire {
	const log: WireEvent[] = [];
	const exchanges: string[] = [];
	const sends: ModelSend[] = [];
	let refusing = refuse;
	const fetch: FetchImpl = async (input, init) => {
		const headers = headerEntries(input, init);
		const bearer = headers.find(([name]) => name.toLowerCase() === "authorization")?.[1];
		if (new URL(input instanceof Request ? input.url : String(input)).pathname === EXCHANGE_PATH) {
			const pat = bearer?.replace(/^Bearer /, "") ?? "";
			exchanges.push(pat);
			log.push(["exchange", pat]);
			if (refusing && refusing.pat === pat) {
				const { status, detail } = refusing;
				refusing = undefined;
				return new Response(detail, { status });
			}
			const n = [1, 2].find(candidate => source.token(candidate) === pat) ?? 0;
			return Response.json({ token: directAccessToken(n), headers: serverHeaders(n) });
		}
		const send: ModelSend = {
			headers,
			body: typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined,
		};
		sends.push(send);
		log.push(["send", bearer]);
		return answer(sends.length, send);
	};
	return { fetch, log, exchanges, sends };
}

/** The note's C4 seam for the routed stacks (4.1, 4.2, 4.5): directly above the final send step, below every resend wrapper. */
interface Seam {
	/** The body of each model request that reached the seam: what the routed provider tried to send. */
	readonly bodies: Array<Record<string, unknown> | undefined>;
}

/**
 * A namespace spy on `wrapFetchForRequestCompression` whose base sends the first request `selects`
 * accepts twice, `between` running after the first; the caller gets the second outcome. Every other
 * request passes once.
 */
function sendFirstTwice(
	between: () => void,
	selects: (body: Record<string, unknown> | undefined) => boolean = () => true,
): Seam {
	let used = false;
	const bodies: Array<Record<string, unknown> | undefined> = [];
	const original = requestCompression.wrapFetchForRequestCompression;
	vi.spyOn(requestCompression, "wrapFetchForRequestCompression").mockImplementation((base, model) =>
		original(async (input, init) => {
			const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
			bodies.push(body);
			if (used || !selects(body)) return base(input, init);
			used = true;
			const first = await base(input, init);
			await first.body?.cancel();
			between();
			return base(input, init);
		}, model),
	);
	return { bodies };
}

describe("apiKeyMaxAgeSeconds through GitLab Duo's token exchange and its routed providers", () => {
	let dir: string;
	let clocks: FakeClocks;
	let storage: AuthStorage;
	let registry: ModelRegistry;
	let source: KeySource;
	let waits: number;

	beforeEach(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "command-key-gitlab-duo-recovery-"));
		clocks = useFakeClocks();
		storage = await AuthStorage.create(":memory:");
		source = keySource(dir);
		waits = 0;
		vi.spyOn(scheduler, "wait").mockImplementation(async () => {
			waits++;
		});
		clearGitLabDuoDirectAccessCache();
		requestCompression.resetRequestCompressionForTesting();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		clearConfigValueCache();
		clearGitLabDuoDirectAccessCache();
		requestCompression.resetRequestCompressionForTesting();
		storage.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	async function configured(
		route: Route,
		options: { limited?: boolean; compat?: OpenAICompat } = {},
	): Promise<Model<Api>> {
		const modelsPath = path.join(dir, "models.json");
		await Bun.write(
			modelsPath,
			JSON.stringify({
				providers: {
					"gitlab-duo": {
						api: "openai-completions",
						baseUrl: "https://gitlab.example",
						apiKey: `!${source.command}`,
						...(options.limited === false ? {} : { apiKeyMaxAgeSeconds: 2 }),
						headers: { "X-Dynamic": `!${source.command}`, "X-Literal": source.token(1) },
						models: [{ id: route.id, name: "GitLab Duo fixture" }],
					},
				},
			}),
		);
		registry = new ModelRegistry(storage, modelsPath);
		const model = registry.find("gitlab-duo", route.id);
		if (!model) throw new Error(`Expected configured GitLab Duo model: ${JSON.stringify(registry.getError())}`);
		return buildModel({ ...model, api: route.api, compat: { ...model.compatConfig, ...options.compat } });
	}

	function expire(): void {
		clocks.monotonicMs += 3_000;
		clocks.wallMs += 3_000;
		source.emit(source.token(2));
	}

	describe("C4/C5/C6: one model request sent twice, 3 s apart, below the routed provider's resend wrappers", () => {
		for (const route of [ANTHROPIC, COMPLETIONS, RESPONSES]) {
			test(`C4/C5 4.13 GitLab Duo through ${route.name}: the copy carries a token minted from the new PAT, and only the token, GitLab's server headers and the key's own header change`, async () => {
				const model = await configured(route);
				sendFirstTwice(() => expire());
				const wire = gitlabWire(source, () => route.answer());
				const result = await streamSimple(model, context, {
					apiKey: registry.resolver(model),
					headers: { "X-Caller": source.token(1) },
					fetch: wire.fetch,
				}).result();

				expect(result.stopReason).toBe("stop");
				expect(wire.exchanges).toEqual([source.token(1), source.token(2)]);
				expect(wire.sends.map(send => header(send, "authorization"))).toEqual([
					`Bearer ${directAccessToken(1)}`,
					`Bearer ${directAccessToken(2)}`,
				]);
				const [first, second] = wire.sends;
				expect(header(first, "x-gitlab-feature-grant")).toBe("grant-1");
				expect(second.headers.map(([name]) => name)).toEqual(
					first.headers.map(([name]) => name).filter(name => name.toLowerCase() !== "x-gitlab-feature-grant"),
				);
				expect(changedNames(first, second)).toEqual(["authorization", "x-dynamic", "x-gitlab-instance-id"]);
				expect([header(second, "x-dynamic"), header(second, "x-gitlab-instance-id")]).toEqual([
					source.token(2),
					"instance-2",
				]);
				expect([header(second, "x-literal"), header(second, "x-caller")]).toEqual([
					source.token(1),
					source.token(1),
				]);
				expect(source.runs()).toBe(2);
			});
		}

		for (const route of [ANTHROPIC, COMPLETIONS, RESPONSES]) {
			test(`C6 4.13 GitLab Duo through ${route.name} without the setting: both copies carry the first token, with one exchange, one command run, one resolution and one header resolution`, async () => {
				const configuredModel = await configured(route, { limited: false });
				const resolver = vi.fn(registry.resolver(configuredModel));
				const resolveHeaders = vi.fn(configuredModel.resolveHeaders!);
				const model = { ...configuredModel, resolveHeaders };
				sendFirstTwice(() => expire());
				const wire = gitlabWire(source, () => route.answer());
				const result = await streamSimple(model, context, { apiKey: resolver, fetch: wire.fetch }).result();

				expect(result.stopReason).toBe("stop");
				expect(wire.log).toEqual([
					["exchange", source.token(1)],
					["send", `Bearer ${directAccessToken(1)}`],
					["send", `Bearer ${directAccessToken(1)}`],
				]);
				expect(source.runs()).toBe(1);
				expect(resolver).toHaveBeenCalledTimes(1);
				expect(resolveHeaders).toHaveBeenCalledTimes(1);
			});
		}
	});

	test("Derived steps (iv) GitLab Duo with a cold token cache and no hold: the exchange takes no claim, so the model send goes as built with no resolution, and a later send that resolves a new PAT mints its token again from that PAT", async () => {
		const model = await configured(COMPLETIONS);
		const resolver = vi.fn(registry.resolver(model));
		sendFirstTwice(() => expire());
		const resolutionsAtSend: number[] = [];
		const wire = gitlabWire(source, () => {
			resolutionsAtSend.push(resolver.mock.calls.length);
			return okChatCompletionStream();
		});
		const result = await streamSimple(model, context, { apiKey: resolver, fetch: wire.fetch }).result();

		expect(result.stopReason).toBe("stop");
		expect(wire.log).toEqual([
			["exchange", source.token(1)],
			["send", `Bearer ${directAccessToken(1)}`],
			["exchange", source.token(2)],
			["send", `Bearer ${directAccessToken(2)}`],
		]);
		expect(resolutionsAtSend).toEqual([1, 2]);
	});

	describe("B5: a token mint that fails at a later send, under recovery branches that read its message", () => {
		test("(i) Anthropic upstream: a marked exchange failure whose detail names a truncation ends the call with one model send and no provider retry, though the retry budget is unspent", async () => {
			const model = await configured(ANTHROPIC);
			sendFirstTwice(() => expire());
			const wire = gitlabWire(source, () => anthropicAnswer(), {
				pat: source.token(2),
				status: 503,
				detail: "upstream stream truncated",
			});
			const result = await streamSimple(model, context, {
				apiKey: registry.resolver(model),
				fetch: wire.fetch,
			}).result();

			expect(result.stopReason).toBe("error");
			expect(result.errorMessage).toContain("upstream stream truncated");
			expect(carriesFlag(result, AIError.Flag.CredentialPreparation)).toBe(true);
			expect(wire.log).toEqual([
				["exchange", source.token(1)],
				["send", `Bearer ${directAccessToken(1)}`],
				["exchange", source.token(2)],
			]);
			expect(waits).toBe(0);
		});

		test("(i) baseline: when the later model send itself breaks with an unmarked transport error that names a truncation, a further model attempt reaches the wire, as before", async () => {
			const model = await configured(ANTHROPIC);
			sendFirstTwice(() => expire());
			const wire = gitlabWire(source, index => (index === 2 ? truncatedAnthropicStream() : anthropicAnswer()));
			const result = await streamSimple(model, context, {
				apiKey: registry.resolver(model),
				fetch: wire.fetch,
			}).result();

			expect(result.stopReason).toBe("stop");
			expect(wire.sends).toHaveLength(3);
		});

		test("(ii) Responses upstream on a chained request: a marked exchange failure that names a blocked request ends the call with one model send and no full-transcript resend", async () => {
			const model = await configured(RESPONSES);
			const seam = sendFirstTwice(
				() => expire(),
				body => body?.previous_response_id !== undefined,
			);
			const providerSessionState = new Map<string, ProviderSessionState>();
			const options = { statefulResponses: true, providerSessionState, sessionId: "duo-session" };
			try {
				const wire = gitlabWire(source, () => responsesAnswer(`response-${wire.sends.length}`), {
					pat: source.token(2),
					status: 503,
					detail: "Request blocked",
				});
				const opened = await streamSimple(model, context, {
					apiKey: registry.resolver(model),
					fetch: wire.fetch,
					...options,
				}).result();
				expect(opened.stopReason).toBe("stop");
				const chained: Context = {
					messages: [...context.messages, opened, { role: "user", content: "again", timestamp: 1 }],
				};
				const failed = await streamSimple(model, chained, {
					apiKey: registry.resolver(model),
					fetch: wire.fetch,
					...options,
				}).result();

				expect(failed.stopReason).toBe("error");
				expect(failed.errorMessage).toContain("Request blocked");
				expect(carriesFlag(failed, AIError.Flag.CredentialPreparation)).toBe(true);
				expect(wire.log).toEqual([
					["exchange", source.token(1)],
					["send", `Bearer ${directAccessToken(1)}`],
					["send", `Bearer ${directAccessToken(1)}`],
					["exchange", source.token(2)],
				]);
				expect(wire.sends[1].body?.previous_response_id).toBe("response-1");
				expect(seam.bodies.slice(1).map(body => body?.previous_response_id)).toEqual(["response-1"]);
			} finally {
				for (const state of providerSessionState.values()) state.close();
			}
		});

		test("(ii) baseline: when the chained request itself is rejected with an unmarked blocked-request error, the full transcript is sent once more, as before", async () => {
			const model = await configured(RESPONSES);
			sendFirstTwice(
				() => expire(),
				body => body?.previous_response_id !== undefined,
			);
			const providerSessionState = new Map<string, ProviderSessionState>();
			const options = { statefulResponses: true, providerSessionState, sessionId: "duo-session" };
			try {
				const wire = gitlabWire(source, index =>
					index === 3
						? Response.json(
								{
									error: { message: "Request blocked", type: "invalid_request_error", code: "invalid_prompt" },
								},
								{ status: 400 },
							)
						: responsesAnswer(`response-${index}`),
				);
				const opened = await streamSimple(model, context, {
					apiKey: registry.resolver(model),
					fetch: wire.fetch,
					...options,
				}).result();
				const chained: Context = {
					messages: [...context.messages, opened, { role: "user", content: "again", timestamp: 1 }],
				};
				const recovered = await streamSimple(model, chained, {
					apiKey: registry.resolver(model),
					fetch: wire.fetch,
					...options,
				}).result();

				expect(recovered.stopReason).toBe("stop");
				expect(wire.sends.map(send => send.body?.previous_response_id)).toEqual([
					undefined,
					"response-1",
					"response-1",
					undefined,
				]);
				expect(wire.sends[3].body?.input).toHaveLength(3);
			} finally {
				for (const state of providerSessionState.values()) state.close();
			}
		});

		test("(iii) Completions upstream with strict tools: a marked exchange failure that names an invalid function schema ends the call with one model send and no reopen, and the next request still applies strict tools", async () => {
			const model = await configured(COMPLETIONS, { compat: STRICT_TOOLS });
			const tooled: Context = { ...context, tools: [echoTool] };
			const seam = sendFirstTwice(() => expire());
			const providerSessionState = new Map<string, ProviderSessionState>();
			try {
				const wire = gitlabWire(source, () => okChatCompletionStream(), {
					pat: source.token(2),
					status: 400,
					detail: "invalid schema for function 'echo'",
				});
				const failed = await streamSimple(model, tooled, {
					apiKey: registry.resolver(model),
					fetch: wire.fetch,
					providerSessionState,
				}).result();

				expect(failed.stopReason).toBe("error");
				expect(failed.errorMessage).toContain("invalid schema for function");
				expect(carriesFlag(failed, AIError.Flag.CredentialPreparation)).toBe(true);
				expect(wire.log).toEqual([
					["exchange", source.token(1)],
					["send", `Bearer ${directAccessToken(1)}`],
					["exchange", source.token(2)],
				]);
				expect(seam.bodies.map(strictFlags)).toEqual([[true]]);

				const next = await streamSimple(model, tooled, {
					apiKey: registry.resolver(model),
					fetch: wire.fetch,
					providerSessionState,
				}).result();
				expect(next.stopReason).toBe("stop");
				expect(wire.sends.map(send => strictFlags(send.body))).toEqual([[true], [true]]);
			} finally {
				for (const state of providerSessionState.values()) state.close();
			}
		});

		test("(iii) baseline: when the request itself is rejected with an unmarked 400 that names an invalid function schema, the stream opens again without strict tools, as before", async () => {
			const model = await configured(COMPLETIONS, { compat: STRICT_TOOLS });
			const tooled: Context = { ...context, tools: [echoTool] };
			sendFirstTwice(() => expire());
			const providerSessionState = new Map<string, ProviderSessionState>();
			try {
				const wire = gitlabWire(source, index =>
					index === 2
						? Response.json(
								{
									error: {
										message: "Invalid schema for function 'echo'",
										type: "invalid_request_error",
									},
								},
								{ status: 400 },
							)
						: okChatCompletionStream(),
				);
				const recovered = await streamSimple(model, tooled, {
					apiKey: registry.resolver(model),
					fetch: wire.fetch,
					providerSessionState,
				}).result();

				expect(recovered.stopReason).toBe("stop");
				expect(wire.sends.map(send => strictFlags(send.body))).toEqual([
					[true],
					[true],
					expect.not.arrayContaining([true]),
				]);
			} finally {
				for (const state of providerSessionState.values()) state.close();
			}
		});
	});

	describe("B5: replay-safe retry with budget left", () => {
		test("a marked exchange failure answered 503 ends the call with one model send and no replay, though one replay remains, and the final message carries the bit and Transient", async () => {
			const model = await configured(COMPLETIONS);
			sendFirstTwice(() => expire());
			const wire = gitlabWire(source, () => okChatCompletionStream(), {
				pat: source.token(2),
				status: 503,
				detail: "Service Unavailable",
			});
			const result = await streamSimple(model, context, {
				apiKey: registry.resolver(model),
				fetch: wire.fetch,
			}).result();

			expect(result.stopReason).toBe("error");
			expect(carriesFlag(result, AIError.Flag.CredentialPreparation)).toBe(true);
			expect(carriesFlag(result, AIError.Flag.Transient)).toBe(true);
			expect(wire.log).toEqual([
				["exchange", source.token(1)],
				["send", `Bearer ${directAccessToken(1)}`],
				["exchange", source.token(2)],
			]);
		});

		test("baseline: when every later model send is answered with an unmarked 503, the transport retries it as before, and once its attempts end the call is replayed once, as before", async () => {
			const model = await configured(COMPLETIONS);
			sendFirstTwice(() => expire());
			const wire = gitlabWire(source, index =>
				index === 1
					? okChatCompletionStream()
					: Response.json({ error: { message: "Service Unavailable" } }, { status: 503 }),
			);
			const result = await streamSimple(model, context, {
				apiKey: registry.resolver(model),
				fetch: wire.fetch,
			}).result();

			expect(result.stopReason).toBe("error");
			expect(result.errorMessage).toContain("503");
			// One send as built, then the transport's 6 attempts, then the replay's 6 attempts.
			expect(wire.sends).toHaveLength(1 + 6 + 6);
		});
	});

	test("C9 GitLab Duo's catch: a marked failure the routed stream throws reaches the final message with the CredentialPreparation bit; an unmarked one's message is as before", async () => {
		const model = await configured(COMPLETIONS);
		const credentialSource = utils.createSendCredentialSource({
			admitted: source.token(1),
			reread: async () => ({ apiKey: source.token(2) }),
		});
		if (!credentialSource) throw new Error("Expected a credential source");
		// On M's successor no derived step of GitLab Duo marks a failure (its exchange before the first send goes as
		// built), so the routed stream throws one here.
		const failures = [
			utils.markCredentialFailure(new Error("key command timed out"), credentialSource),
			new Error("key command timed out"),
		];
		vi.spyOn(providers, "streamOpenAICompletions").mockImplementation(() => {
			const routed = new AssistantMessageEventStream();
			routed.fail(failures.shift());
			return routed;
		});
		const wire = gitlabWire(source, () => okChatCompletionStream());
		const [marked, unmarked] = [
			await streamSimple(model, context, { apiKey: registry.resolver(model), fetch: wire.fetch }).result(),
			await streamSimple(model, context, { apiKey: registry.resolver(model), fetch: wire.fetch }).result(),
		];

		expect([marked.stopReason, unmarked.stopReason]).toEqual(["error", "error"]);
		expect([marked.errorMessage, unmarked.errorMessage]).toEqual(["key command timed out", "key command timed out"]);
		expect([
			carriesFlag(marked, AIError.Flag.CredentialPreparation),
			carriesFlag(unmarked, AIError.Flag.CredentialPreparation),
		]).toEqual([true, false]);
		expect(wire.sends).toHaveLength(0);
	});
});
