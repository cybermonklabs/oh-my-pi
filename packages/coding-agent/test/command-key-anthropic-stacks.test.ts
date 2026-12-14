/**
 * `apiKeyMaxAgeSeconds` through the Anthropic family (direct, Copilot, OpenCode/Umans, the
 * OpenAI/Anthropic shim) and Factory Droid: a later physical send of one call takes its credential
 * fields from the key its source resolves at the final step below every resend wrapper, while
 * caller and wrapper fields stay as sent. A credential failure there is never resent.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { type ApiKeyResolver, streamSimple } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { buildAnthropicClientOptions } from "@oh-my-pi/pi-ai/providers/anthropic";
import { AnthropicConnectionError, AnthropicMessagesClient } from "@oh-my-pi/pi-ai/providers/anthropic-client";
import { streamFactoryDroid } from "@oh-my-pi/pi-ai/providers/factory-droid";
import { streamOpenAIAnthropicShim } from "@oh-my-pi/pi-ai/providers/openai-anthropic-shim";
import * as providers from "@oh-my-pi/pi-ai/providers/register-builtins";
import type { Api, AssistantMessage, Context, FetchImpl, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai/types";
import * as compression from "@oh-my-pi/pi-ai/utils/request-compression";
import * as transport from "@oh-my-pi/pi-ai/utils/transport-fetch";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import * as utils from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../src/config/model-registry";
import { clearConfigValueCache } from "../src/config/resolve-config-value";
import { AuthStorage } from "../src/session/auth-storage";
import { type FakeClocks, type KeySource, keySource, okGoogleStream, useFakeClocks } from "./helpers/command-key";

const context: Context = { messages: [{ role: "user", content: "hi", timestamp: 0 }] };

function sse(events: Record<string, unknown>[]): string {
	return events.map(event => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join("");
}

const MESSAGE_START = {
	type: "message_start",
	message: {
		id: "message-stack",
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

function overloaded(): Response {
	return new Response(JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }), {
		status: 529,
		headers: { "content-type": "application/json" },
	});
}

/** A stream that opens its message, then breaks with a transport error whose text names a truncation. */
function truncatedStream(): Response {
	const encoder = new TextEncoder();
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(encoder.encode(sse([MESSAGE_START])));
			controller.error(new Error("upstream stream truncated"));
		},
	});
	return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

/** An unsigned token in the shape of Factory's WorkOS access token, naming its organization. */
function factoryToken(org: string): string {
	return [
		Buffer.from("{}").toString("base64url"),
		Buffer.from(JSON.stringify({ external_org_id: org })).toString("base64url"),
		"signature",
	].join(".");
}

interface Sent {
	url: string;
	/** The header record the raw fetch received: names with their casing, in order. */
	headers: Array<[string, string]>;
}

function headerEntries(input: string | URL | Request, init: RequestInit | undefined): Array<[string, string]> {
	const headers = init?.headers ?? (input instanceof Request ? input.headers : undefined);
	if (headers === undefined) return [];
	if (headers instanceof Headers) return [...headers];
	if (Array.isArray(headers)) return headers.map(([name, value]): [string, string] => [name, value]);
	return Object.entries(headers);
}

function header(sent: Sent, name: string): string | undefined {
	return sent.headers.find(([candidate]) => candidate.toLowerCase() === name.toLowerCase())?.[1];
}

function observe(sent: Sent[], answer: () => Response): FetchImpl {
	return async (input, init) => {
		sent.push({ url: input instanceof Request ? input.url : String(input), headers: headerEntries(input, init) });
		return answer();
	};
}

async function rejectionOf(request: Promise<unknown>): Promise<unknown> {
	return request.then(
		() => {
			throw new Error("the request resolved");
		},
		(error: unknown) => error,
	);
}

/** The rejection a call's later send gets when its source's resolution fails with `text`: the final step marks it. */
async function markedFailure(text: string): Promise<unknown> {
	const source = utils.createSendCredentialSource({
		admitted: "admitted-key",
		reread: async () => {
			throw new Error(text);
		},
	});
	const send = utils.bindSendCredential(
		async () => new Response("ok"),
		source,
		apiKey => ({
			headers: { set: { "x-api-key": apiKey } },
		}),
	);
	await send("https://stack.example/v1/messages", { method: "POST" });
	return rejectionOf(send("https://stack.example/v1/messages", { method: "POST" }));
}

function credentialBit(message: AssistantMessage): number {
	return (message.errorId ?? 0) & AIError.Flag.CredentialPreparation;
}

type Seam = "compression" | "transport";

interface StackRow {
	name: string;
	provider: string;
	id: string;
	/** The api the call runs on when it differs from the configured provider's. */
	api?: Api;
	baseUrl: string;
	authHeader?: boolean;
	/** models.yml `auth`; without it a custom Anthropic provider is an OAuth one. */
	auth?: "apiKey";
	/** Whether the configured model's own headers ride the request (a router may send only its own). */
	modelHeaders: boolean;
	seam: Seam;
	answer: () => Response;
	options?: Partial<SimpleStreamOptions>;
	/** What the `n`th run of the key command prints. */
	key(source: KeySource, n: number): string;
	/** The credential fields one send carried. */
	credential(sent: Sent): unknown;
	/** What those fields are for the `n`th key. */
	expected(source: KeySource, n: number): unknown;
	/** Lower-case names the call's source owns on this stack; every other header must stay as sent. */
	owned: readonly string[];
}

const ROWS: readonly StackRow[] = [
	{
		name: "4.5 Anthropic OAuth branch",
		provider: "anthropic-stack",
		id: "stack-model",
		baseUrl: "https://anthropic-stack.example",
		modelHeaders: true,
		seam: "compression",
		answer: anthropicAnswer,
		key: (source, n) => source.token(n),
		credential: sent => [header(sent, "authorization"), header(sent, "x-api-key")],
		expected: (source, n) => [`Bearer ${source.token(n)}`, undefined],
		owned: ["authorization", "x-dynamic"],
	},
	{
		name: "4.5 Anthropic API-key bearer branch",
		provider: "anthropic-stack",
		id: "stack-model",
		baseUrl: "https://anthropic-stack.example",
		auth: "apiKey",
		modelHeaders: true,
		seam: "compression",
		answer: anthropicAnswer,
		key: (source, n) => source.token(n),
		credential: sent => [header(sent, "authorization"), header(sent, "x-api-key")],
		expected: (source, n) => [`Bearer ${source.token(n)}`, undefined],
		owned: ["authorization", "x-dynamic"],
	},
	{
		name: "4.5 Anthropic X-Api-Key branch",
		provider: "anthropic-official-stack",
		id: "stack-model",
		baseUrl: "https://api.anthropic.com",
		auth: "apiKey",
		modelHeaders: true,
		seam: "compression",
		answer: anthropicAnswer,
		key: (source, n) => source.token(n),
		credential: sent => [header(sent, "x-api-key"), header(sent, "authorization")],
		expected: (source, n) => [source.token(n), undefined],
		owned: ["x-api-key", "x-dynamic"],
	},
	{
		name: "4.5 Anthropic GitHub Copilot branch",
		provider: "github-copilot",
		id: "stack-model",
		baseUrl: "https://api.githubcopilot.com",
		modelHeaders: true,
		seam: "compression",
		answer: anthropicAnswer,
		key: (source, n) =>
			JSON.stringify({ token: source.token(n), enterpriseUrl: n === 1 ? "one.example" : "two.example" }),
		credential: sent => [new URL(sent.url).origin, new URL(sent.url).pathname, header(sent, "authorization")],
		expected: (source, n) => [
			n === 1 ? "https://copilot-api.one.example" : "https://copilot-api.two.example",
			"/v1/messages",
			`Bearer ${source.token(n)}`,
		],
		owned: ["authorization", "x-dynamic"],
	},
	{
		name: "4.5 Anthropic OpenCode/Umans branch",
		provider: "umans",
		id: "stack-model",
		baseUrl: "https://umans-stack.example",
		authHeader: true,
		modelHeaders: true,
		seam: "compression",
		answer: anthropicAnswer,
		key: (source, n) => source.token(n),
		credential: sent => [header(sent, "x-api-key"), header(sent, "authorization")],
		expected: (source, n) => [source.token(n), undefined],
		owned: ["x-api-key", "x-dynamic"],
	},
	{
		name: "4.5 Synthetic through the OpenAI/Anthropic shim, Anthropic format",
		provider: "synthetic",
		id: "stack-model",
		baseUrl: "https://synthetic-stack.example/v1",
		modelHeaders: false,
		seam: "compression",
		answer: anthropicAnswer,
		options: { syntheticApiFormat: "anthropic" },
		key: (source, n) => source.token(n),
		credential: sent => [header(sent, "authorization"), header(sent, "x-dynamic")],
		expected: (source, n) => [`Bearer ${source.token(n)}`, undefined],
		owned: ["authorization"],
	},
	{
		name: "4.15 Factory Droid Gemini",
		provider: "factory-droid",
		id: "gemini-3.5-flash",
		api: "factory-droid-agent",
		baseUrl: "https://factory-stack.example/api/llm/g/v1",
		modelHeaders: false,
		seam: "transport",
		answer: okGoogleStream,
		key: (_source, n) => factoryToken(n === 1 ? "org-first" : "org-second"),
		credential: sent => [header(sent, "authorization"), header(sent, "x-factory-org-id")],
		expected: (_source, n) => [
			`Bearer ${factoryToken(n === 1 ? "org-first" : "org-second")}`,
			n === 1 ? "org-first" : "org-second",
		],
		owned: ["authorization", "x-factory-org-id", "x-dynamic"],
	},
];

describe("apiKeyMaxAgeSeconds through the Anthropic family and Factory Droid", () => {
	let dir: string;
	let clocks: FakeClocks;
	let storage: AuthStorage;
	let registry: ModelRegistry;
	let source: KeySource;

	beforeEach(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "command-key-anthropic-"));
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

	async function configured(row: StackRow, limited: boolean): Promise<Model<Api>> {
		const modelsPath = path.join(dir, "models.json");
		await Bun.write(
			modelsPath,
			JSON.stringify({
				providers: {
					[row.provider]: {
						api: row.api || row.provider === "synthetic" ? "openai-completions" : "anthropic-messages",
						baseUrl: row.baseUrl,
						apiKey: `!${source.command}`,
						...(limited ? { apiKeyMaxAgeSeconds: 2 } : {}),
						authHeader: row.authHeader,
						auth: row.auth,
						headers: { "X-Dynamic": `!${source.command}`, "X-Literal": row.key(source, 1) },
						models: [{ id: row.id, name: "Stack model" }],
					},
				},
			}),
		);
		registry = new ModelRegistry(storage, modelsPath);
		const model = registry.find(row.provider, row.id);
		if (!model) throw new Error(`Missing stack model: ${JSON.stringify(registry.getError())}`);
		return row.api ? buildModel({ ...model, api: row.api, compat: model.compatConfig }) : model;
	}

	function expire(row: StackRow): void {
		source.emit(row.key(source, 2));
		clocks.monotonicMs += 3_000;
		clocks.wallMs += 3_000;
	}

	/** Sends each request that reaches `base` twice, 3 s apart, and answers with the second response. */
	function sendTwice(base: FetchImpl, row: StackRow): FetchImpl {
		return async (input, init) => {
			const first = await base(input, init);
			await first.body?.cancel();
			expire(row);
			return base(input, init);
		};
	}

	function installSeam(row: StackRow): void {
		if (row.seam === "compression") {
			const wrap = compression.wrapFetchForRequestCompression;
			vi.spyOn(compression, "wrapFetchForRequestCompression").mockImplementation((base, model) =>
				wrap(sendTwice(base, row), model),
			);
			return;
		}
		const build = transport.transportFetch;
		vi.spyOn(transport, "transportFetch").mockImplementation((model, fetchImpl, beforeDispatch) => {
			const built = build(model, fetchImpl, beforeDispatch);
			if (built === fetchImpl) return built;
			const twice = sendTwice(built, row);
			for (const stamp of Object.getOwnPropertySymbols(built)) {
				const descriptor = Object.getOwnPropertyDescriptor(built, stamp);
				if (descriptor) Object.defineProperty(twice, stamp, descriptor);
			}
			return twice;
		});
	}

	interface SeamRun {
		sent: Sent[];
		resolverCalls: number;
		headerCalls: number;
		result: AssistantMessage;
	}

	async function runThroughSeam(row: StackRow, limited: boolean): Promise<SeamRun> {
		source.emit(row.key(source, 1));
		const model = await configured(row, limited);
		let headerCalls = 0;
		const resolveHeaders = model.resolveHeaders;
		const counted: Model<Api> = resolveHeaders
			? {
					...model,
					resolveHeaders: signal => {
						headerCalls++;
						return resolveHeaders(signal);
					},
				}
			: model;
		const resolver = registry.resolver(model);
		let resolverCalls = 0;
		installSeam(row);
		const sent: Sent[] = [];
		const result = await streamSimple(counted, context, {
			apiKey: ctx => {
				resolverCalls++;
				return resolver(ctx);
			},
			headers: { "X-Caller": row.key(source, 1) },
			fetch: observe(sent, row.answer),
			providerRetryWait: async () => {},
			forceReasoningOff: true,
			...row.options,
		}).result();
		return { sent, resolverCalls, headerCalls, result };
	}

	for (const row of ROWS) {
		test(`C4 ${row.name}: a request the seam sends twice, 3 s apart, goes as built, then with the new key`, async () => {
			const { sent, result } = await runThroughSeam(row, true);
			expect(result.stopReason).toBe("stop");
			expect(sent.map(send => row.credential(send))).toEqual([row.expected(source, 1), row.expected(source, 2)]);
			expect(sent.map(send => header(send, "x-dynamic"))).toEqual(
				row.modelHeaders ? [row.key(source, 1), row.key(source, 2)] : [undefined, undefined],
			);
			expect(source.runs()).toBe(2);
		});

		test(`C5 ${row.name}: the later send changes only the fields the source owns`, async () => {
			const { sent } = await runThroughSeam(row, true);
			expect(sent).toHaveLength(2);
			const [first, second] = sent;
			expect(second.headers.map(([name]) => name)).toEqual(first.headers.map(([name]) => name));
			const kept = (send: Sent) => send.headers.filter(([name]) => !row.owned.includes(name.toLowerCase()));
			expect(kept(second)).toEqual(kept(first));
			expect([header(second, "x-caller"), header(second, "x-literal")]).toEqual([
				row.key(source, 1),
				row.modelHeaders ? row.key(source, 1) : undefined,
			]);
			expect(new URL(second.url).pathname + new URL(second.url).search).toBe(
				new URL(first.url).pathname + new URL(first.url).search,
			);
		});

		test(`C6 ${row.name}: without the setting both sends, command runs and resolutions are as before`, async () => {
			const { sent, resolverCalls, headerCalls, result } = await runThroughSeam(row, false);
			expect(result.stopReason).toBe("stop");
			expect(sent.map(send => row.credential(send))).toEqual([row.expected(source, 1), row.expected(source, 1)]);
			expect(sent[1].headers).toEqual(sent[0].headers);
			expect(source.runs()).toBe(1);
			expect(resolverCalls).toBe(1);
			expect(headerCalls).toBe(1);
		});
	}

	const clientModel = (): Model<"anthropic-messages"> =>
		buildModel({
			id: "client-model",
			name: "Client model",
			api: "anthropic-messages",
			provider: "anthropic-stack",
			baseUrl: "https://anthropic-stack.example",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 8_192,
		});

	test("C9 Anthropic client: a marked credential failure on a retry is rethrown as it is, neither retried nor wrapped", async () => {
		const failure = new Error("key command timed out");
		let rereads = 0;
		const credentialSource = utils.createSendCredentialSource({
			admitted: source.token(1),
			reread: async () => {
				rereads++;
				throw failure;
			},
		});
		if (!credentialSource) throw new Error("Expected a send credential source");
		const sent: Sent[] = [];
		let calls = 0;
		const client = new AnthropicMessagesClient(
			buildAnthropicClientOptions({
				model: clientModel(),
				apiKey: source.token(1),
				sendCredential: { source: credentialSource, derive: apiKey => ({ apiKey, patch: {} }) },
				fetch: observe(sent, () => (++calls === 1 ? new Response("busy", { status: 503 }) : new Response("{}"))),
			}),
		);
		const error = await rejectionOf(
			client
				.request("/v1/messages", { model: "client-model", max_tokens: 8, messages: [] }, { maxRetries: 2 })
				.asResponse(),
		);
		expect(error).toBe(failure);
		expect(error).not.toBeInstanceOf(AnthropicConnectionError);
		expect(sent).toHaveLength(1);
		expect(rereads).toBe(1);
	});

	test("C9 Anthropic client: an unmarked network failure is retried and then wrapped, as before", async () => {
		const credentialSource = utils.createSendCredentialSource({
			admitted: source.token(1),
			reread: async () => ({ apiKey: source.token(2) }),
		});
		if (!credentialSource) throw new Error("Expected a send credential source");
		const sent: Sent[] = [];
		const network: FetchImpl = async (input, init) => {
			await observe(sent, () => new Response("{}"))(input, init);
			if (sent.length === 1) return new Response("busy", { status: 503 });
			throw new TypeError("fetch failed");
		};
		const client = new AnthropicMessagesClient(
			buildAnthropicClientOptions({
				model: clientModel(),
				apiKey: source.token(1),
				sendCredential: { source: credentialSource, derive: apiKey => ({ apiKey, patch: {} }) },
				fetch: network,
			}),
		);
		const error = await rejectionOf(
			client
				.request("/v1/messages", { model: "client-model", max_tokens: 8, messages: [] }, { maxRetries: 2 })
				.asResponse(),
		);
		expect(error).toBeInstanceOf(AnthropicConnectionError);
		expect(sent.map(send => header(send, "authorization"))).toEqual([
			`Bearer ${source.token(1)}`,
			`Bearer ${source.token(2)}`,
			`Bearer ${source.token(2)}`,
		]);
	});

	/** A resolver whose first resolution admits a rereadable key and whose `failing`th resolution throws `text`. */
	function rereadableResolver(
		failing: number | undefined,
		text: string,
	): { resolver: ApiKeyResolver; calls(): number } {
		let calls = 0;
		return {
			resolver: async () => {
				calls++;
				if (calls === failing) throw new Error(text);
				return { apiKey: source.token(calls), rereadable: true };
			},
			calls: () => calls,
		};
	}

	test("C9 Anthropic outer loop: a marked failure whose text names a truncation is not retried with retries left", async () => {
		const keys = rereadableResolver(2, "key command output truncated");
		const sent: Sent[] = [];
		let calls = 0;
		const result = await streamSimple(clientModel(), context, {
			apiKey: keys.resolver,
			fetch: observe(sent, () => (++calls === 1 ? overloaded() : anthropicAnswer())),
			providerRetryWait: async () => {},
		}).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("key command output truncated");
		expect(credentialBit(result)).not.toBe(0);
		expect(sent).toHaveLength(1);
		expect(keys.calls()).toBe(2);
	});

	test("C9 Anthropic outer loop: an unmarked transport failure whose text names a truncation is retried, as before", async () => {
		const keys = rereadableResolver(undefined, "unused");
		const sent: Sent[] = [];
		const answers = [overloaded, truncatedStream, anthropicAnswer];
		const result = await streamSimple(clientModel(), context, {
			apiKey: keys.resolver,
			fetch: observe(sent, () => (answers[sent.length - 1] ?? anthropicAnswer)()),
			providerRetryWait: async () => {},
		}).result();
		expect(result.stopReason).toBe("stop");
		expect(sent).toHaveLength(3);
		expect(credentialBit(result)).toBe(0);
	});

	test("C9 factory-droid's catch: a marked failure's message carries the CredentialPreparation bit, an unmarked one's is as before", async () => {
		const row = ROWS.find(candidate => candidate.provider === "factory-droid");
		if (!row) throw new Error("Missing the Factory row");
		source.emit(row.key(source, 1));
		const configuredModel = await configured({ ...row, id: "claude-sonnet-5" }, true);
		const model = configuredModel as Model<"factory-droid-agent">;
		const marked = await markedFailure("key command timed out");
		const unmarked = new Error("Factory proxy refused the session");
		const messages: AssistantMessage[] = [];
		for (const failure of [marked, unmarked]) {
			vi.spyOn(providers, "streamAnthropic").mockImplementation(() => {
				throw failure;
			});
			messages.push(await streamFactoryDroid(model, context, { apiKey: row.key(source, 1) }).result());
		}
		expect(messages.map(message => [message.stopReason, message.errorMessage])).toEqual([
			["error", "key command timed out"],
			["error", "Factory proxy refused the session"],
		]);
		expect(credentialBit(messages[0])).not.toBe(0);
		expect(credentialBit(messages[1])).toBe(0);
	});

	test("C9 the OpenAI/Anthropic shim's catch: a marked failure's message carries the CredentialPreparation bit, an unmarked one's is as before", async () => {
		const model = buildModel({
			id: "shim-model",
			name: "Shim model",
			api: "openai-completions",
			provider: "synthetic",
			baseUrl: "https://synthetic-stack.example/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 8_192,
		});
		const marked = await markedFailure("key command timed out");
		const unmarked = new Error("shim endpoint refused the session");
		const messages: AssistantMessage[] = [];
		for (const failure of [marked, unmarked]) {
			vi.spyOn(providers, "streamAnthropic").mockImplementation(() => {
				throw failure;
			});
			messages.push(
				await streamOpenAIAnthropicShim(
					model,
					context,
					{ apiKey: source.token(1), format: "anthropic" },
					{ anthropicBaseUrl: "https://synthetic-stack.example", defaultFormat: "anthropic" },
				).result(),
			);
		}
		expect(messages.map(message => [message.stopReason, message.errorMessage])).toEqual([
			["error", "key command timed out"],
			["error", "shim endpoint refused the session"],
		]);
		expect(credentialBit(messages[0])).not.toBe(0);
		expect(credentialBit(messages[1])).toBe(0);
	});
});
