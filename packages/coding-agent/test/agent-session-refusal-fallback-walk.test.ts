import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { type AssistantMessage, type Model, streamSimple } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { createMockModel, type MockModel, type MockResponse, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

/**
 * OpenAI's usage-policy refusal of a prompt ("Your prompt was flagged as potentially violating our usage policy") ends
 * the request it answers: the refused model is not sent it again, neither by the transport nor by the session. The
 * turn goes on to the next model of its fallback chain, as it did before the refusal was classed as blocked content.
 */
const MOCK_API_SOURCE = "test/agent-session-refusal-fallback-walk";
const USAGE_POLICY =
	"Invalid prompt: your prompt was flagged as potentially violating our usage policy. Please try again with a different prompt.";
const USAGE_POLICY_400 = `400 ${USAGE_POLICY}`;
const USAGE_POLICY_RELAYED_5XX = `500 litellm.InternalServerError: OpenAIException - ${USAGE_POLICY}`;
const USAGE_POLICY_FAILED_EVENT = `invalid_prompt: ${USAGE_POLICY}`;
const CYBER_POLICY =
	"Codex error event: This content was flagged for possible cybersecurity risk. Join Trusted Access for Cyber. (code=cyber_policy)";

const REFUSALS = [
	{ shape: "a 400 invalid_prompt", errorMessage: USAGE_POLICY_400 },
	{ shape: "a gateway's 5xx relay", errorMessage: USAGE_POLICY_RELAYED_5XX },
	{ shape: "a failed event without a status", errorMessage: USAGE_POLICY_FAILED_EVENT },
];

/** The gateway's HTTP answers, as OpenAI gives the refusal and as a LiteLLM gateway relays it. */
const HTTP_REFUSALS = [
	{
		shape: "a 400 invalid_prompt",
		status: 400,
		error: { message: USAGE_POLICY, type: "invalid_request_error", param: null, code: "invalid_prompt" },
	},
	{
		shape: "a gateway's 500 relay",
		status: 500,
		error: {
			message: `litellm.InternalServerError: OpenAIException - ${USAGE_POLICY}`,
			type: null,
			param: null,
			code: "500",
		},
	},
];

/** A LiteLLM gateway's relay of a failure: its wording reads as a transient server fault, whatever code it carries. */
const RELAYED = "litellm.InternalServerError: OpenAIException - Request rejected.";

/** A Codex access token naming a ChatGPT account, as the Codex transport reads one. */
const CODEX_TOKEN = `aaa.${Buffer.from(
	JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-refusal-walk" } }),
	"utf8",
).toBase64()}.bbb`;

/** A whole HTTP 200 answer whose event stream holds the one event `event`. */
function eventStream(event: unknown): Response {
	return new Response(`data: ${JSON.stringify(event)}\n\n`, {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});
}

/**
 * The shapes a gateway relays a failure in, each with the route that answers it (`gateway`: the OpenAI Responses
 * provider over HTTP; `codex`: the Codex transport) and the HTTP answer for a code. The refusal's code is
 * `cyber_policy`; the twin carries an ordinary code in the same shape, and `ordinarySends` is how many requests the
 * twin's turn sends with `retry.maxRetries` 1, the same number as before the code was read in these shapes.
 */
const CODE_SHAPES = [
	{
		shape: "an error frame without a status",
		route: "gateway",
		answer: (code: string) => eventStream({ type: "error", error: { code, message: RELAYED } }),
		ordinaryCode: "server_error",
		ordinarySends: 4,
	},
	{
		shape: "an error frame with a 503 status",
		route: "gateway",
		answer: (code: string) => eventStream({ type: "error", error: { code, status: 503, message: RELAYED } }),
		ordinaryCode: "server_is_overloaded",
		ordinarySends: 4,
	},
	{
		shape: "an HTTP 503 a gateway wraps a second time",
		route: "gateway",
		answer: (code: string) =>
			Response.json(
				{ error: { message: "Upstream request failed", error: { code, message: "Request rejected." } } },
				{ status: 503, headers: { "retry-after-ms": "1" } },
			),
		ordinaryCode: "server_is_overloaded",
		ordinarySends: 12,
	},
	{
		shape: "a Codex failure with its error under response.status_details",
		route: "codex",
		answer: (code: string) =>
			eventStream({
				type: "response.failed",
				response: { status: "failed", status_details: { error: { code, message: "Request rejected." } } },
			}),
		ordinaryCode: "server_is_overloaded",
		ordinarySends: 1,
	},
] as const;

function selector(model: Model): string {
	return `${model.provider}/${model.id}`;
}

function failure(errorMessage: string): MockResponse {
	return { stopReason: "error", errorMessage };
}

function lastAssistant(session: AgentSession): AssistantMessage {
	const message = session.messages.findLast(entry => entry.role === "assistant");
	if (message?.role !== "assistant") throw new Error("Expected an assistant message");
	return message;
}

/** The assistant replies of the session's journal, in order. */
function journalReplies(manager: SessionManager): AssistantMessage[] {
	const replies: AssistantMessage[] = [];
	for (const entry of manager.getBranch()) {
		if (entry.type === "message" && entry.message.role === "assistant") replies.push(entry.message);
	}
	return replies;
}

describe("AgentSession after an OpenAI usage-policy refusal", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession | undefined;
	let server: Bun.Server<undefined>;
	/** The gateway's answer to the next HTTP request, and the requests it got. */
	let httpAnswer: () => Response = () => new Response(null, { status: 500 });
	let httpRequests = 0;

	beforeAll(async () => {
		registerMockApi(MOCK_API_SOURCE);
		server = Bun.serve({
			port: 0,
			fetch() {
				httpRequests++;
				return httpAnswer();
			},
		});
		tempDir = TempDir.createSync("@pi-refusal-walk-");
		fs.writeFileSync(
			path.join(tempDir.path(), "models.yml"),
			`providers:
  gateway-openai:
    api: openai-responses
    baseUrl: http://127.0.0.1:${server.port}/v1
    auth: none
    models:
      - id: openai/gpt-6.1-sol
        name: gpt-6.1-sol
        contextWindow: 400000
        maxTokens: 128000
`,
		);
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
	});

	beforeEach(() => {
		vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
		authStorage.keys.setRuntime("anthropic", "anthropic-test-key");
		authStorage.keys.setRuntime("openai", "openai-test-key");
		authStorage.keys.setRuntime("openai-codex", "codex-test-key");
		modelRegistry.clearSuppressedSelectors();
		httpRequests = 0;
	});

	afterEach(async () => {
		if (session) {
			await session.dispose();
			session = undefined;
		}
		setSystemTime();
		vi.restoreAllMocks();
	});

	afterAll(() => {
		server.stop(true);
		authStorage.close();
		tempDir.removeSync();
		unregisterCustomApis(MOCK_API_SOURCE);
	});

	function models() {
		const gateway = modelRegistry.find("gateway-openai", "openai/gpt-6.1-sol");
		if (!gateway) throw new Error("Expected the gateway route from models.yml");
		const codex = getBundledModel("openai-codex", "gpt-5.6-sol");
		const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5");
		for (const model of [gateway, codex]) expect(model.identity.class).toBe("openai");
		expect(sonnet.identity.class).toBe("anthropic");
		return { gateway, codex, sonnet };
	}

	/**
	 * A session whose requests go through `streamSimple` to a mock-API model per route answered by `answer`;
	 * `requested` records each request that reached a mock. With `httpGateway`, the gateway's requests go to its
	 * real provider and the HTTP server above instead; with `codexFetch`, the Codex model's go to the real Codex
	 * transport and that fetch.
	 */
	function startSession(options: {
		primary: Model;
		chains: Record<string, string[]>;
		maxRetries?: number;
		httpGateway?: boolean;
		codexFetch?: FetchImpl;
		answer: (model: Model, routeAttempt: number) => MockResponse;
	}): { live: AgentSession; manager: SessionManager; requested: string[]; fallbacks: string[] } {
		const requested: string[] = [];
		const fallbacks: string[] = [];
		const attempts = new Map<string, number>();
		const mocks = new Map<string, MockModel>();
		const mockFor = (model: Model): MockModel => {
			const route = selector(model);
			let mock = mocks.get(route);
			if (!mock) {
				mock = createMockModel({
					provider: model.provider,
					id: model.id,
					handler: () => {
						requested.push(route);
						const attempt = (attempts.get(route) ?? 0) + 1;
						attempts.set(route, attempt);
						return options.answer(model, attempt);
					},
				});
				mocks.set(route, mock);
			}
			return mock;
		};
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: { model: options.primary, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: (model, context, streamOptions) =>
				options.httpGateway && model.provider === "gateway-openai"
					? streamSimple(model, context, streamOptions)
					: options.codexFetch && model.provider === "openai-codex"
						? streamSimple(model, context, {
								...streamOptions,
								apiKey: CODEX_TOKEN,
								fetch: options.codexFetch,
								preferWebsockets: false,
							})
						: streamSimple(mockFor(model), context, streamOptions),
		});
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 1,
			"retry.maxRetries": options.maxRetries ?? 3,
			"retry.modelFallback": true,
			"retry.fallbackChains": options.chains,
		});
		settings.setModelRole("default", selector(options.primary));
		const manager = SessionManager.inMemory();
		const live = new AgentSession({
			agent,
			sessionManager: manager,
			settings,
			modelRegistry,
			sideStreamFn: (model, context, streamOptions) => streamSimple(mockFor(model), context, streamOptions),
		});
		session = live;
		live.subscribe(event => {
			if (event.type === "retry_fallback_applied") fallbacks.push(event.to);
		});
		return { live, manager, requested, fallbacks };
	}

	it.each(REFUSALS)(
		"walks $shape to the next model of the chain, with one send to the refused model",
		async ({ errorMessage }) => {
			const { gateway, sonnet } = models();
			const { live, requested, fallbacks } = startSession({
				primary: gateway,
				chains: { [selector(gateway)]: [selector(sonnet)] },
				answer: model =>
					model.provider === gateway.provider
						? failure(errorMessage)
						: { content: [`answered by ${selector(model)}`] },
			});

			await live.prompt("Review this change");
			await live.waitForIdle();

			expect({ requested, fallbacks, stopReason: lastAssistant(live).stopReason }).toEqual({
				requested: [selector(gateway), selector(sonnet)],
				fallbacks: [selector(sonnet)],
				stopReason: "stop",
			});
			expect(lastAssistant(live).content).toContainEqual({ type: "text", text: `answered by ${selector(sonnet)}` });
		},
	);

	// The OpenAI Responses provider reads the gateway's answer: no transport resend, then the walk.
	it.each(HTTP_REFUSALS)(
		"walks $shape from the provider, with one HTTP request to the gateway",
		async ({ status, error }) => {
			httpAnswer = () => Response.json({ error }, { status });
			const { gateway, sonnet } = models();
			const { live, requested } = startSession({
				primary: gateway,
				chains: { [selector(gateway)]: [selector(sonnet)] },
				httpGateway: true,
				answer: () => ({ content: ["answered by Claude"] }),
			});

			await live.prompt("Review this change");
			await live.waitForIdle();

			expect({ httpRequests, requested, stopReason: lastAssistant(live).stopReason }).toEqual({
				httpRequests: 1,
				requested: [selector(sonnet)],
				stopReason: "stop",
			});
		},
	);

	// A refused next model walks on: every model of the chain gets the request once, in the chain's order.
	it("walks a usage-policy refusal through the chain in its order, one send to each model", async () => {
		const { gateway, codex, sonnet } = models();
		const { live, requested } = startSession({
			primary: gateway,
			chains: { [selector(gateway)]: [selector(codex), selector(sonnet)] },
			answer: model =>
				model.identity.class === "openai" ? failure(USAGE_POLICY_400) : { content: ["answered by Claude"] },
		});

		await live.prompt("Review this change");
		await live.waitForIdle();

		expect({ requested, stopReason: lastAssistant(live).stopReason }).toEqual({
			requested: [selector(gateway), selector(codex), selector(sonnet)],
			stopReason: "stop",
		});
	});

	// The walk moves only its own turn: once the refused route's cooldown ends, the next prompt goes to the model the
	// session asks for.
	it("sends a later prompt to the requested model once the refused route's cooldown ends", async () => {
		const { gateway, sonnet } = models();
		const { live, requested } = startSession({
			primary: gateway,
			chains: { [selector(gateway)]: [selector(sonnet)] },
			answer: (model, attempt) =>
				model.provider === gateway.provider && attempt === 1
					? failure(USAGE_POLICY_400)
					: { content: [`answered by ${selector(model)}`] },
		});

		await live.prompt("First request");
		await live.waitForIdle();
		expect(requested).toEqual([selector(gateway), selector(sonnet)]);
		const before = requested.length;
		setSystemTime(new Date(Date.now() + 3 * 3_600_000));
		modelRegistry.clearSuppressedSelectors();
		await live.prompt("A distinct next request");
		await live.waitForIdle();

		expect(requested.slice(before)).toEqual([selector(gateway)]);
		expect(lastAssistant(live).stopReason).toBe("stop");
	});

	describe("controls", () => {
		// With no fallback the turn ends on the refusal after one send.
		it.each([...REFUSALS, { shape: "a cyber_policy refusal", errorMessage: CYBER_POLICY }])(
			"ends the turn on $shape after one send when no fallback is configured",
			async ({ errorMessage }) => {
				const { gateway } = models();
				const { live, requested } = startSession({
					primary: gateway,
					chains: {},
					answer: () => failure(errorMessage),
				});

				await live.prompt("Review this change");
				await live.waitForIdle();

				expect(requested).toEqual([selector(gateway)]);
				expect(lastAssistant(live)).toMatchObject({ stopReason: "error", errorMessage });
				expect(live.isRetrying).toBe(false);
			},
		);

		// The transport does not resend a relayed 5xx refusal either.
		it("sends a gateway's 500 relay once over HTTP when no fallback is configured", async () => {
			const relay = HTTP_REFUSALS[1]!;
			httpAnswer = () => Response.json({ error: relay.error }, { status: relay.status });
			const { gateway } = models();
			const { live } = startSession({
				primary: gateway,
				chains: {},
				httpGateway: true,
				answer: () => ({ content: ["unused"] }),
			});

			await live.prompt("Review this change");
			await live.waitForIdle();

			expect(httpRequests).toBe(1);
			expect(lastAssistant(live).stopReason).toBe("error");
			expect(lastAssistant(live).errorMessage).toContain("usage policy");
		});

		// The classification an extension reads from a refused turn's last reply.
		it("keeps isCyberPolicyRefusal on a turn and its journal entry that end on a cyber_policy refusal", async () => {
			const { gateway } = models();
			const { live, manager } = startSession({
				primary: gateway,
				chains: {},
				answer: () => failure(CYBER_POLICY),
			});

			await live.prompt("Review this change");
			await live.waitForIdle();

			expect(AIError.isCyberPolicyRefusal(lastAssistant(live))).toBe(true);
			expect(journalReplies(manager).map(reply => AIError.isCyberPolicyRefusal(reply))).toEqual([true]);
		});

		it("keeps a usage-policy refusal out of the cyber_policy class", async () => {
			const { gateway } = models();
			const { live } = startSession({
				primary: gateway,
				chains: {},
				answer: () => failure(USAGE_POLICY_400),
			});

			await live.prompt("Review this change");
			await live.waitForIdle();

			expect(AIError.isCyberPolicyRefusal(lastAssistant(live))).toBe(false);
		});

		// After a cyber_policy refusal the walk passes over every OpenAI model to another family, with one OpenAI
		// send, and the journal keeps the refused attempt with its class.
		it("still walks a cyber_policy refusal past the chain's other OpenAI model to Claude", async () => {
			const { gateway, codex, sonnet } = models();
			const { live, manager, requested } = startSession({
				primary: gateway,
				chains: { [selector(gateway)]: [selector(codex), selector(sonnet)] },
				answer: model =>
					model.identity.class === "openai" ? failure(CYBER_POLICY) : { content: ["answered by Claude"] },
			});

			await live.prompt("Review this change");
			await live.waitForIdle();

			expect({ requested, stopReason: lastAssistant(live).stopReason }).toEqual({
				requested: [selector(gateway), selector(sonnet)],
				stopReason: "stop",
			});
			expect(journalReplies(manager).map(reply => [reply.stopReason, AIError.isCyberPolicyRefusal(reply)])).toEqual([
				["error", true],
				["stop", false],
			]);
		});

		// A failure that is no refusal keeps its own path: a 503 walks the chain at once, a 429 retries the model.
		it("still walks a 503 to the next model", async () => {
			const { gateway, sonnet } = models();
			const { live, requested } = startSession({
				primary: gateway,
				chains: { [selector(gateway)]: [selector(sonnet)] },
				maxRetries: 1,
				answer: model =>
					model.provider === gateway.provider
						? failure("503 Service Unavailable: the server is overloaded")
						: { content: ["answered by Claude"] },
			});

			await live.prompt("Review this change");
			await live.waitForIdle();

			expect({ requested, stopReason: lastAssistant(live).stopReason }).toEqual({
				requested: [selector(gateway), selector(sonnet)],
				stopReason: "stop",
			});
		});

		it("still retries a 429 on the same model", async () => {
			const { gateway } = models();
			const { live, requested } = startSession({
				primary: gateway,
				chains: {},
				maxRetries: 1,
				answer: (_model, attempt) =>
					attempt === 1
						? failure("429 Too Many Requests: rate limit exceeded, retry-after-ms=1")
						: { content: ["answered after the retry"] },
			});

			await live.prompt("Review this change");
			await live.waitForIdle();

			expect(requested).toEqual([selector(gateway), selector(gateway)]);
			expect(lastAssistant(live).stopReason).toBe("stop");
		});
	});

	// The `cyber_policy` code has to reach the classifiers as a field in every shape a gateway relays it in: a refusal
	// is sent to OpenAI once and then walks past every OpenAI route; an ordinary failure in the same shape is handled as
	// before.
	describe("the cyber_policy code in the shapes a gateway relays it in", () => {
		let codexAnswer: () => Response = () => new Response(null, { status: 500 });
		let codexRequests = 0;
		const codexFetch: FetchImpl = async input => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (!url.endsWith("/responses")) return new Response("not found", { status: 404 });
			codexRequests++;
			return codexAnswer();
		};

		beforeEach(() => {
			codexRequests = 0;
		});

		/** Has `route` answer every request with `answer`; returns a reader of the requests that reached it. */
		function answerOn(route: "gateway" | "codex", answer: () => Response): () => number {
			if (route === "gateway") {
				httpAnswer = answer;
				return () => httpRequests;
			}
			codexAnswer = answer;
			return () => codexRequests;
		}

		it.each(CODE_SHAPES)(
			"sends a refusal in $shape to OpenAI once, then walks past every OpenAI route",
			async ({ route, answer }) => {
				const sends = answerOn(route, () => answer("cyber_policy"));
				const { gateway, codex, sonnet } = models();
				const [primary, otherOpenAI] = route === "gateway" ? [gateway, codex] : [codex, gateway];
				const { live, manager, requested } = startSession({
					primary,
					chains: { [selector(primary)]: [selector(otherOpenAI), selector(sonnet)] },
					httpGateway: route === "gateway",
					codexFetch: route === "codex" ? codexFetch : undefined,
					answer: model => ({ content: [`answered by ${selector(model)}`] }),
				});

				await live.prompt("Review this change");
				await live.waitForIdle();

				expect({ sends: sends(), requested }).toEqual({ sends: 1, requested: [selector(sonnet)] });
				expect(journalReplies(manager).map(reply => AIError.isCyberPolicyRefusal(reply))).toEqual([true, false]);
			},
		);

		it.each(CODE_SHAPES)(
			"handles an ordinary $ordinaryCode in $shape as before",
			async ({ route, answer, ordinaryCode, ordinarySends }) => {
				const sends = answerOn(route, () => answer(ordinaryCode));
				const { gateway, codex } = models();
				const { live } = startSession({
					primary: route === "gateway" ? gateway : codex,
					chains: {},
					maxRetries: 1,
					httpGateway: route === "gateway",
					codexFetch: route === "codex" ? codexFetch : undefined,
					answer: () => ({ content: ["unused"] }),
				});

				await live.prompt("Review this change");
				await live.waitForIdle();

				expect(sends()).toBe(ordinarySends);
				expect(lastAssistant(live).stopReason).toBe("error");
				expect(AIError.isCyberPolicyRefusal(lastAssistant(live))).toBe(false);
			},
		);
	});
});
