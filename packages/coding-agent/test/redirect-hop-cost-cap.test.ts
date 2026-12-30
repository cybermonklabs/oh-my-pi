/**
 * A redirect hop of a model POST is a send of its own: it passes the cost cap again before it goes out. Native fetch
 * follows an HTTP 307 or 308 inside one call and sends the POST again, so a cap crossed while the redirect comes back
 * would not stop the hop. Each model send path follows its redirects itself and reads the cap before each hop.
 *
 * Every row runs native fetch against a local Bun server and a real `CostGate` with a $1 cap that a process-wide
 * model-call guard reads (the guard counts each read that refused: in a session, each one is a cost-cap notice). The
 * server answers the send's POST with a same-origin 307 or 308 to `/redirected<path>`, and later requests with the
 * redirect target's answer. Each path has two rows per status:
 * - capped: the server records $2 of spend while it answers the POST, so the cap closes during that response. Only
 *   that POST went out, the send ends on one held refusal that carries the cap's message, and no answer arrives.
 * - control: no cap is crossed. The hop is followed with the same POST, and the redirect target's answer arrives.
 *
 * The paths: the transport fetch (Anthropic messages through `streamSimple`), `guardedFetch`, `ticketedFetch` (direct,
 * and the Perplexity ask of `searchPerplexity`, whose `params.fetch` takes each hop URL), `fetchBehindHold` with an
 * open hold, and the sends that read the guards right before a plain fetch: V2 streaming compaction, V1
 * `/responses/compact`, a configured remote compaction endpoint, `streamProxy`, the native judgment POST, Gemini CLI's
 * empty-response replay, Google's `openStreamAt`, and Mnemopi's `ExtractionClient.callApi`. A last table runs a
 * session's main loop on an Anthropic-messages model: a cap crossed while the 307 comes back stops the hop, and the
 * session reports the cap once.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	buildCompactionV2Request,
	requestCompactionV2Streaming,
	requestOpenAiRemoteCompaction,
	requestRemoteCompaction,
} from "@oh-my-pi/pi-agent-core/compaction/openai";
import { type ProxyAssistantMessageEvent, streamProxy } from "@oh-my-pi/pi-agent-core/proxy";
import { type AuthStorage, type DispatchHold, type JudgmentRequest, NativeJudge, streamSimple } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { addModelCallGuard, guardedFetch, guardModelCall } from "@oh-my-pi/pi-ai/model-call-guard";
import { streamGoogle } from "@oh-my-pi/pi-ai/providers/google";
import { streamGoogleGeminiCli } from "@oh-my-pi/pi-ai/providers/google-gemini-cli";
import type { Api, AssistantMessage, Context, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession, initializeExtensions } from "@oh-my-pi/pi-coding-agent/sdk";
import { CostGate } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import { noConversation, ticketedFetch } from "@oh-my-pi/pi-coding-agent/session/provider-send";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { searchPerplexity } from "@oh-my-pi/pi-coding-agent/web/search/providers/perplexity";
import { ExtractionClient } from "@oh-my-pi/pi-mnemopi/core/extraction/client";
import { fetchBehindHold } from "@oh-my-pi/pi-mnemopi/core/remote-dispatch";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

/** What the redirect target answers: a send that followed the redirect ends on it. */
const ANSWER = "answer from the redirect target";
const PROMPT = "redirect hop prompt";
const context: Context = { messages: [{ role: "user", content: PROMPT, timestamp: 1 }] };

const cleanups: Array<() => void | Promise<void>> = [];
const savedAntigravityVersion = process.env.PI_AI_ANTIGRAVITY_VERSION;

beforeEach(() => {
	// Gemini CLI on one Antigravity endpoint: the pinned client version keeps the manifest lookup off the wire.
	process.env.PI_AI_ANTIGRAVITY_VERSION = "2.19.1";
});

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	if (savedAntigravityVersion === undefined) delete process.env.PI_AI_ANTIGRAVITY_VERSION;
	else process.env.PI_AI_ANTIGRAVITY_VERSION = savedAntigravityVersion;
});

function testModel(api: Api, provider: string, id: string, baseUrl: string, extra: Record<string, unknown> = {}) {
	return buildModel({
		id,
		name: id,
		api,
		provider,
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8192,
		...extra,
	} as Parameters<typeof buildModel>[0]) as Model<Api>;
}

function sse(events: unknown[], eventNames?: string[]): Response {
	const body = events
		.map((data, index) => `${eventNames ? `event: ${eventNames[index]}\n` : ""}data: ${JSON.stringify(data)}\n\n`)
		.join("");
	return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

/** One Anthropic message that streams {@link ANSWER}. */
function anthropicAnswer(): Response {
	const frames: Array<[string, Record<string, unknown>]> = [
		[
			"message_start",
			{
				type: "message_start",
				message: {
					id: "msg_redirect",
					type: "message",
					role: "assistant",
					model: "redirect-model",
					content: [],
					stop_reason: null,
					stop_sequence: null,
					usage: { input_tokens: 5, output_tokens: 1 },
				},
			},
		],
		["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
		["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: ANSWER } }],
		["content_block_stop", { type: "content_block_stop", index: 0 }],
		[
			"message_delta",
			{
				type: "message_delta",
				delta: { stop_reason: "end_turn", stop_sequence: null },
				usage: { output_tokens: 5 },
			},
		],
		["message_stop", { type: "message_stop" }],
	];
	return sse(
		frames.map(([, data]) => data),
		frames.map(([event]) => event),
	);
}

/** One Gemini CLI (Cloud Code Assist) answer that stops with `parts`. */
function geminiCliAnswer(parts: Array<{ text: string }>): Response {
	return sse([
		{
			response: {
				candidates: [{ content: { parts }, finishReason: "STOP" }],
				usageMetadata: { promptTokenCount: 10, candidatesTokenCount: parts.length, totalTokenCount: 11 },
			},
		},
	]);
}

/** How a send ended: what it returned, or the failure it ended on (a thrown error or a failed reply). */
type Outcome = { value: unknown } | { failure: unknown };

function settle(sent: Promise<unknown>): Promise<Outcome> {
	return sent.then(
		value => ({ value }),
		failure => ({ failure }),
	);
}

function replyOutcome(reply: AssistantMessage): Outcome {
	return reply.stopReason === "error" || reply.stopReason === "aborted" ? { failure: reply } : { value: reply };
}

function failureText(failure: unknown): string | undefined {
	if (failure === undefined) return undefined;
	if (failure instanceof Error) return failure.message;
	const reply = failure as { errorMessage?: unknown };
	return typeof reply.errorMessage === "string" ? reply.errorMessage : String(failure);
}

/** A model send path, run against the local server. */
interface SendPath {
	name: string;
	/** The answers to the requests the send makes before the one the server redirects (the replay's first answer). */
	prelude?: Array<() => Response>;
	/** What the redirect target answers. */
	answer(): Response;
	/**
	 * Makes the send. `wire` sends each request to its URL's path on the local server with native fetch (a redirect it
	 * answers is followed natively unless the init asks for another mode); `origin` is the server's own address.
	 */
	send(wire: FetchImpl, origin: string): Promise<Outcome>;
}

const PERPLEXITY_AUTH = {
	oauth: { access: async () => ({ accessToken: "loopback-fixture" }) },
	keys: { get: async () => undefined, source: () => undefined },
} as unknown as AuthStorage;

const COMPACTION_INPUT = [{ type: "message", role: "user", content: [{ type: "input_text", text: PROMPT }] }];

const JUDGMENT_REQUEST = {
	state: PROMPT,
	questions: { q: { type: "noul", instructions: "Question?" } },
} as unknown as JudgmentRequest;

const PATHS: SendPath[] = [
	{
		name: "the transport fetch: Anthropic messages through streamSimple",
		answer: anthropicAnswer,
		send: async (_wire, origin) =>
			replyOutcome(
				await streamSimple(
					testModel(
						"anthropic-messages",
						"redirect-proxy",
						"redirect-model",
						origin,
					) as Model<"anthropic-messages">,
					context,
					{ apiKey: "fixture-only" },
				).result(),
			),
	},
	{
		name: "guardedFetch(model, fetch)",
		answer: () => new Response(ANSWER),
		send: wire =>
			settle(
				guardedFetch(
					testModel("openai-completions", "openai", "text-embedding-3-small", "https://api.openai.com/v1"),
					wire,
				)("https://api.openai.com/v1/embeddings", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ input: PROMPT }),
				}).then(response => response.text()),
			),
	},
	{
		name: "ticketedFetch(ticket, fetch, model)",
		answer: () => new Response(ANSWER),
		send: wire =>
			settle(
				ticketedFetch(
					noConversation("tts-tool"),
					wire,
					testModel("openai-completions", "openai", "gpt-4o-mini-tts", "https://api.openai.com/v1"),
				)("https://api.openai.com/v1/audio/speech", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ input: PROMPT }),
				}).then(response => response.text()),
			),
	},
	{
		name: "ticketedFetch in searchPerplexity's ask",
		answer: () =>
			sse([
				{
					final: true,
					display_model: "pplx_pro",
					blocks: [{ intended_usage: "ask_text", markdown_block: { answer: ANSWER } }],
				},
			]),
		send: wire =>
			settle(
				searchPerplexity({
					query: PROMPT,
					authStorage: PERPLEXITY_AUTH,
					subscription_model: "pplx_pro",
					// Each request, a hop included, comes back through here with its own URL.
					fetch: (input, init) => {
						const url = input instanceof Request ? input.url : String(input);
						if (new URL(url).origin !== "https://www.perplexity.ai") throw new Error(`Unexpected URL ${url}`);
						return wire(input, init);
					},
				}),
			),
	},
	{
		name: "fetchBehindHold(fetch, open hold, model)",
		answer: () => Response.json({ choices: [{ message: { content: ANSWER } }] }),
		send: wire => {
			const openHold: DispatchHold = () => undefined;
			return settle(
				fetchBehindHold(
					wire,
					openHold,
					testModel("openai-completions", "openai", "gpt-4o-mini", "https://mnemopi.example.test/v1"),
				)("https://mnemopi.example.test/v1/chat/completions", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ messages: [{ role: "user", content: PROMPT }] }),
				}).then(response => response.text()),
			);
		},
	},
	{
		name: "V2 streaming compaction (requestCompactionV2Streaming)",
		answer: () =>
			sse([
				{
					type: "response.output_item.done",
					output_index: 0,
					item: { type: "compaction", encrypted_content: ANSWER },
				},
				{ type: "response.completed" },
			]),
		send: wire => {
			const model = testModel("openai-responses", "openai", "gpt-5", "https://api.openai.com/v1", {
				remoteCompaction: {
					enabled: true,
					v2StreamingEnabled: true,
					v2Endpoint: "https://compact.example/v1/responses",
				},
			});
			return settle(
				requestCompactionV2Streaming(
					model,
					"test-key",
					buildCompactionV2Request(model, COMPACTION_INPUT, "instructions"),
					undefined,
					{ fetch: wire, retryWait: async () => {} },
				),
			);
		},
	},
	{
		name: "V1 /responses/compact (requestOpenAiRemoteCompaction)",
		answer: () => Response.json({ output: [{ type: "compaction", encrypted_content: ANSWER }] }),
		send: wire =>
			settle(
				requestOpenAiRemoteCompaction(
					testModel("openai-responses", "openai", "gpt-5", "https://api.openai.com/v1"),
					"test-key",
					COMPACTION_INPUT,
					"instructions",
					undefined,
					{ fetch: wire },
				),
			),
	},
	{
		name: "a configured remote compaction endpoint (requestRemoteCompaction)",
		answer: () => Response.json({ summary: ANSWER }),
		send: wire =>
			settle(
				requestRemoteCompaction(
					"https://summarizer.example/compact",
					{ systemPrompt: "system", prompt: PROMPT, maxTokens: 64 },
					undefined,
					{
						fetch: wire,
						model: testModel("openai-responses", "openai", "gpt-5", "https://api.openai.com/v1"),
						apiKey: "not-a-secret",
					},
				),
			),
	},
	{
		name: "streamProxy",
		answer: () => {
			const usage = {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			};
			const events: ProxyAssistantMessageEvent[] = [
				{ type: "start" },
				{ type: "text_start", contentIndex: 0 },
				{ type: "text_delta", contentIndex: 0, delta: ANSWER },
				{ type: "text_end", contentIndex: 0 },
				{ type: "done", reason: "stop", usage },
			];
			return sse(events);
		},
		send: async wire =>
			replyOutcome(
				await streamProxy(
					testModel("openai-completions", "proxy-redirect", "proxy-redirect", "https://proxy.example/v1"),
					context,
					{ proxyUrl: "https://proxy.example", authToken: "test-token", fetch: wire },
				).result(),
			),
	},
	{
		name: "the native judgment POST (NativeJudge.judge)",
		answer: () =>
			Response.json({
				model: ANSWER,
				answers: { q: { type: "noul", noul: 0.5 } },
				usage: { input_tokens: 5, output_tokens: 1 },
			}),
		send: wire =>
			settle(
				new NativeJudge({
					api: "typesafe",
					provider: "typesafe",
					model: "typesafe/jev-latest",
					baseUrl: "https://judge.example",
					apiKey: "test",
					catalogModel: testModel("openai-completions", "typesafe", "jev-latest", "https://judge.example"),
					fetch: wire,
				}).judge(JUDGMENT_REQUEST),
			),
	},
	{
		name: "Gemini CLI's empty-response replay (streamGoogleGeminiCli)",
		// The first answer stops with no content, so the call replays its request after a backoff: the server
		// redirects that replay.
		prelude: [() => geminiCliAnswer([])],
		answer: () => geminiCliAnswer([{ text: ANSWER }]),
		send: async wire => {
			const model = testModel(
				"google-gemini-cli",
				"google-antigravity",
				"gpt-oss-120b-medium",
				"https://daily-cloudcode-pa.googleapis.com",
			) as Model<"google-gemini-cli">;
			return replyOutcome(
				await guardModelCall(model, () =>
					streamGoogleGeminiCli(model, context, {
						apiKey: JSON.stringify({ token: "token", projectId: "proj-123" }),
						antigravityEndpointMode: "production",
						fetch: wire,
					}),
				).result(),
			);
		},
	},
	{
		name: "Google's openStreamAt (streamGoogle)",
		answer: () => sse([{ candidates: [{ content: { parts: [{ text: ANSWER }] }, finishReason: "STOP" }] }]),
		send: async wire => {
			const model = testModel(
				"google-generative-ai",
				"google",
				"gemini-3-flash",
				"",
			) as Model<"google-generative-ai">;
			return replyOutcome(
				await guardModelCall(model, () => streamGoogle(model, context, { apiKey: "k", fetch: wire })).result(),
			);
		},
	},
	{
		name: "Mnemopi extraction (ExtractionClient.callApi)",
		answer: () => Response.json({ choices: [{ message: { content: ANSWER } }] }),
		send: wire =>
			settle(
				new ExtractionClient({
					model: "google/gemini-2.5-flash",
					apiKey: "sk-test",
					baseUrl: "http://openrouter.test/api/v1",
					fetch: wire,
				}).callApi("google/gemini-2.5-flash", [{ role: "user", content: PROMPT }], 0, 64, "sk-test"),
			),
	},
];

/**
 * Runs `path` against a cost cap (`session.maxCost` 1) that a model-call guard reads, with native fetch as the wire: a
 * local server answers the send's POST with an HTTP `status` redirect to `/redirected<path>`. With `crossCap`, the
 * server records $2 of spend while it answers that POST. Answers the requests on the wire, how many of them came
 * before the redirected one, whether the answer arrived, whether the send ended on a held refusal carrying the cap's
 * message, and how many reads of the guard refused.
 */
async function runRedirected(path: SendPath, status: 307 | 308, crossCap: boolean) {
	const gate = new CostGate(Settings.isolated({ "session.maxCost": 1 }), 0, () => {});
	let refusals = 0;
	cleanups.push(
		addModelCallGuard({
			refuse: () => {
				const message = gate.check()?.message;
				if (message !== undefined) refusals++;
				return message;
			},
		}),
	);
	const prelude = path.prelude ?? [];
	const wire: Array<{ method: string; path: string; body: string }> = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const url = new URL(request.url);
			wire.push({ method: request.method, path: url.pathname, body: await request.text() });
			const index = wire.length - 1;
			if (index < prelude.length) return prelude[index]();
			if (index > prelude.length) return path.answer();
			if (crossCap) gate.record(2);
			return new Response(null, { status, headers: { location: `/redirected${url.pathname}${url.search}` } });
		},
	});
	cleanups.push(() => server.stop(true));
	// Each request goes to the server with its own path and init. Every send here passes a URL and an init; a
	// `Request` would carry its own, so it fails here.
	const wireFetch: FetchImpl = (input, init) => {
		if (input instanceof Request) throw new Error("the redirect wire takes a URL and an init, not a Request");
		const url = new URL(String(input));
		return globalThis.fetch(new URL(`${url.pathname}${url.search}`, server.url), init);
	};
	const outcome = await path.send(wireFetch, server.url.origin);
	const cap = gate.check()?.message;
	const failure = "failure" in outcome ? outcome.failure : undefined;
	return {
		wire,
		before: prelude.length,
		answered: "value" in outcome && JSON.stringify(outcome.value ?? null).includes(ANSWER),
		held: failure !== undefined && AIError.isHeldModelCall(failure),
		refusedByCap: cap !== undefined && failureText(failure)?.includes(cap) === true,
		refusals,
		failure: failureText(failure),
	};
}

describe.each(PATHS.map(path => [path.name, path] as const))("%s, redirected", (_name, path) => {
	it.each([307, 308] as const)(
		"control: with the cap never crossed, an HTTP %i is followed with the same POST and the answer arrives",
		async status => {
			const { wire, before, answered, held, refusedByCap, refusals, failure } = await runRedirected(
				path,
				status,
				false,
			);
			const redirected = wire.slice(before);
			expect({
				methods: wire.map(request => request.method),
				hop: redirected[1]?.path,
				sameBody: redirected.length === 2 && redirected[0].body !== "" && redirected[1].body === redirected[0].body,
				answered,
				held,
				refusedByCap,
				refusals,
				failure,
			}).toEqual({
				methods: Array(before + 2).fill("POST"),
				hop: `/redirected${redirected[0]?.path}`,
				sameBody: true,
				answered: true,
				held: false,
				refusedByCap: false,
				refusals: 0,
				failure: undefined,
			});
		},
	);

	it.each([307, 308] as const)(
		"the cap closed while an HTTP %i comes back: only that POST went out, one held refusal with the cap's message, no answer",
		async status => {
			const { wire, before, answered, held, refusedByCap, refusals, failure } = await runRedirected(
				path,
				status,
				true,
			);
			expect({ requests: wire.length, answered, held, refusedByCap, refusals, failure }).toEqual({
				requests: before + 1,
				answered: false,
				held: true,
				refusedByCap: true,
				refusals: 1,
				failure: expect.any(String),
			});
		},
	);
});

describe("a session's main loop on an Anthropic-messages model, redirected", () => {
	/**
	 * Runs one prompt of a session with a $1 cap on an Anthropic-messages model whose server answers the first model
	 * POST with a 307 to `/redirected<path>`; with `crossCap`, the session records $2 of spend while that 307 comes
	 * back. Answers the model POSTs on the wire, the last reply, and the session's cost-cap error notices.
	 */
	async function runSession(crossCap: boolean) {
		const dir = TempDir.createSync("@pi-redirect-hop-cost-cap-");
		cleanups.push(() => dir.removeSync());
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("redirect-proxy", "fixture-only");
		const settings = Settings.isolated({
			"session.maxCost": 1,
			"compaction.enabled": false,
			"providers.cacheWarming": "off",
			"retry.enabled": false,
		});
		let onRedirect = () => {};
		const posts: string[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				const path = new URL(request.url).pathname;
				const body = request.method === "POST" ? await request.text() : "";
				if (!body.includes(PROMPT)) return new Response("not a model request", { status: 404 });
				posts.push(path);
				if (posts.length > 1) return anthropicAnswer();
				onRedirect();
				return new Response(null, { status: 307, headers: { location: `/redirected${path}` } });
			},
		});
		cleanups.push(() => server.stop(true));
		const { session } = await createAgentSession({
			cwd: dir.path(),
			agentDir: dir.path(),
			sessionManager: SessionManager.inMemory(dir.path()),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			cacheWarming: false,
			toolNames: [],
			authStorage,
			modelRegistry: new ModelRegistry(authStorage, dir.join("models.yml"), { settings }),
			settings,
			model: testModel("anthropic-messages", "redirect-proxy", "redirect-model", server.url.origin),
		});
		cleanups.push(async () => {
			await session.dispose();
			authStorage.close();
		});
		await initializeExtensions(session, { reportSendError: () => {}, reportRuntimeError: () => {} });
		let capNotices = 0;
		session.subscribe(event => {
			if (event.type === "notice" && event.source === "cost-gate" && event.level === "error") capNotices++;
		});
		if (crossCap) onRedirect = () => session.costGate.record(2);
		await session.prompt(PROMPT).catch(() => {});
		await session.waitForIdle();
		const last = session.agent.state.messages.filter(message => message.role === "assistant").at(-1) as
			| AssistantMessage
			| undefined;
		const text = (last?.content ?? []).flatMap(block => (block.type === "text" ? [block.text] : []));
		return { posts, stop: last?.stopReason, text, capNotices };
	}

	it("control: with the cap never crossed, the 307 is followed and the session gets the answer", async () => {
		const { posts, stop, text, capNotices } = await runSession(false);
		expect({ posts, stop, text, capNotices }).toEqual({
			posts: ["/v1/messages", "/redirected/v1/messages"],
			stop: "stop",
			text: [ANSWER],
			capNotices: 0,
		});
	});

	it("the cap closed while the 307 comes back: only the first POST went out, no answer, one cost-cap notice", async () => {
		const { posts, text, capNotices } = await runSession(true);
		expect({ posts: posts.length, gotAnswer: text.includes(ANSWER), capNotices }).toEqual({
			posts: 1,
			gotAnswer: false,
			capNotices: 1,
		});
	});
});
