import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { type AssistantMessage, type Model, streamSimple } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { guardModelCall } from "@oh-my-pi/pi-ai/model-call-guard";
import { createMockModel, type MockModel, type MockResponse, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { modelCooldownHoldMessage } from "@oh-my-pi/pi-coding-agent/session/model-cooldown-guard";
import {
	activeRefusalScope,
	newRefusalScope,
	type RefusalScope,
	runInRefusalScope,
} from "@oh-my-pi/pi-coding-agent/session/refusal-scope";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as imageVision from "@oh-my-pi/pi-coding-agent/utils/image-vision-fallback";
import * as titleGenerator from "@oh-my-pi/pi-coding-agent/utils/title-generator";

/** A 1x1 PNG, for a prompt that carries an image. */
const PIXEL_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

/** Requests go through the real model-call checkpoint to mock provider responses. */
const MOCK_API_SOURCE = "test/agent-session-cyber-policy";
const CYBER_POLICY: MockResponse = {
	stopReason: "error",
	errorMessage:
		"cyber_policy: This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request.",
};
const OVERLOADED: MockResponse = {
	stopReason: "error",
	errorMessage: "503 Service Unavailable: the server is overloaded",
};

// Two provider names for one OpenAI-compatible gateway route, as a machine can declare them, and a
// gateway whose OpenAI model has an alias the catalog cannot classify, beside a Claude model on it.
const GATEWAY_MODELS_YML = `providers:
  gateway-openai:
    api: openai-responses
    baseUrl: http://127.0.0.1:1/v1
    auth: none
    models:
      - id: openai/gpt-6.1-sol
        name: gpt-6.1-sol
        contextWindow: 400000
        maxTokens: 128000
  gateway:
    api: openai-responses
    baseUrl: http://127.0.0.1:1/v1
    auth: none
    models:
      - id: openai/gpt-6.1-sol
        name: gpt-6.1-sol
        contextWindow: 400000
        maxTokens: 128000
  gw-a:
    api: openai-responses
    baseUrl: http://127.0.0.1:2/v1
    auth: none
    models:
      - id: sol-review
        name: sol-review
        contextWindow: 400000
        maxTokens: 128000
      - id: claude-sonnet-4-5
        name: claude-sonnet-4-5
        contextWindow: 200000
        maxTokens: 64000
  gw-b:
    api: openai-responses
    baseUrl: http://127.0.0.1:2/v1
    auth: none
    models:
      - id: sol-review
        name: sol-review
        contextWindow: 400000
        maxTokens: 128000
`;

const OUTSIDE = { origin: "outside" } as const;

function selector(model: Model): string {
	return `${model.provider}/${model.id}`;
}

function lastAssistant(session: AgentSession): AssistantMessage {
	const message = session.messages.findLast(entry => entry.role === "assistant");
	if (message?.role !== "assistant") throw new Error("Expected an assistant message");
	return message;
}

describe("AgentSession after a cyber_policy refusal", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession | undefined;
	const others: AgentSession[] = [];

	beforeAll(async () => {
		registerMockApi(MOCK_API_SOURCE);
		tempDir = TempDir.createSync("@pi-cyber-policy-");
		fs.writeFileSync(path.join(tempDir.path(), "models.yml"), GATEWAY_MODELS_YML);
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
	});

	beforeEach(async () => {
		vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
		await authStorage.credentials.remove("openai-codex");
		authStorage.keys.setRuntime("anthropic", "anthropic-test-key");
		authStorage.keys.setRuntime("openai", "openai-test-key");
		authStorage.keys.setRuntime("openai-codex", "codex-test-key");
		modelRegistry.clearSuppressedSelectors();
	});

	afterEach(async () => {
		if (session) {
			await session.dispose();
			session = undefined;
		}
		for (const other of others.splice(0)) await other.dispose();
		vi.restoreAllMocks();
	});

	afterAll(() => {
		authStorage.close();
		tempDir.removeSync();
		unregisterCustomApis(MOCK_API_SOURCE);
	});

	function models() {
		const gateway = modelRegistry.find("gateway-openai", "openai/gpt-6.1-sol");
		const gatewayAlias = modelRegistry.find("gateway", "openai/gpt-6.1-sol");
		const codex = getBundledModel("openai-codex", "gpt-6.1-sol");
		const openai = getBundledModel("openai", "gpt-5.5");
		const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5");
		const opus = getBundledModel("anthropic", "claude-opus-4-5");
		const daybreak = getBundledModel("openai", "daybreak-blue-latest");
		const aliasA = modelRegistry.find("gw-a", "sol-review");
		const aliasB = modelRegistry.find("gw-b", "sol-review");
		const gatewayClaude = modelRegistry.find("gw-a", "claude-sonnet-4-5");
		if (
			!gateway ||
			!gatewayAlias ||
			!codex ||
			!openai ||
			!sonnet ||
			!opus ||
			!daybreak ||
			!aliasA ||
			!aliasB ||
			!gatewayClaude
		) {
			throw new Error("Expected the gateway routes from models.yml and the bundled test models");
		}
		// The catalog puts every OpenAI route below in one lineage, whatever provider serves it.
		for (const model of [gateway, gatewayAlias, codex, openai]) expect(model.identity.class).toBe("openai");
		// It cannot classify OpenAI's Daybreak models or a gateway's own alias names.
		for (const model of [daybreak, aliasA, aliasB]) expect(model.identity.class).toBe("unknown");
		for (const model of [sonnet, opus, gatewayClaude]) expect(model.identity.class).toBe("anthropic");
		return { gateway, gatewayAlias, codex, openai, sonnet, opus, daybreak, aliasA, aliasB, gatewayClaude };
	}

	/**
	 * A session whose requests go through `streamSimple` to a mock-API model per route answered by
	 * `answer`; `requested` records each request that got past the model-call checkpoint.
	 */
	function startSession(options: {
		primary: Model;
		chains: Record<string, string[]>;
		maxRetries?: number;
		answer: (model: Model, routeAttempt: number) => MockResponse;
		tools?: AgentTool[];
		/** Keeps an earlier session alive beside this one. */
		keepOthers?: boolean;
		/** A file-backed journal when the row compares a reopened session. */
		sessionManager?: SessionManager;
	}): { live: AgentSession; requested: string[]; fallbacks: string[]; nextRequest: () => Promise<void> } {
		const requested: string[] = [];
		const fallbacks: string[] = [];
		let waiter: PromiseWithResolvers<void> | undefined;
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
						waiter?.resolve();
						return options.answer(model, attempt);
					},
				});
				// The checkpoint reads the family of the model it is given: the mock's must be the route's.
				expect(mock.identity.class).toBe(model.identity.class);
				mocks.set(route, mock);
			}
			return mock;
		};
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: { model: options.primary, systemPrompt: ["Test"], tools: options.tools ?? [], messages: [] },
			streamFn: (model, context, streamOptions) => streamSimple(mockFor(model), context, streamOptions),
		});
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 1,
			"retry.maxRetries": options.maxRetries ?? 3,
			"retry.modelFallback": true,
			"retry.fallbackChains": options.chains,
		});
		settings.setModelRole("default", selector(options.primary));
		const live = new AgentSession({
			agent,
			sessionManager: options.sessionManager ?? SessionManager.inMemory(),
			settings,
			modelRegistry,
			// Side turns (`runEphemeralTurn`, the idle recap) go to the same mock-API models as the agent's turns.
			sideStreamFn: (model, context, streamOptions) => streamSimple(mockFor(model), context, streamOptions),
		});
		if (options.keepOthers) others.push(live);
		else session = live;
		live.subscribe(event => {
			if (event.type === "retry_fallback_applied") fallbacks.push(event.to);
		});
		const nextRequest = () => {
			waiter = Promise.withResolvers<void>();
			return waiter.promise;
		};
		return { live, requested, fallbacks, nextRequest };
	}

	it("dropping a cooldown-held turn keeps a copied refresh's usage and cache outcome without billing it twice", async () => {
		const { gateway, sonnet } = models();
		const manager = SessionManager.create(tempDir.path(), tempDir.join("copied-refresh"));
		let before = manager.getUsageStatistics();
		let atDrop = manager.getUsageStatistics();
		let refreshId: string | undefined;
		const sentAt = Date.now() + 60_000;
		let touchedBefore: number | undefined;
		const { live, requested } = startSession({
			primary: gateway,
			chains: { [selector(gateway)]: [selector(sonnet)] },
			sessionManager: manager,
			answer: (model, attempt) => {
				if (model.provider === gateway.provider) {
					if (attempt === 1) return { content: ["Earlier cached answer."], usage: { cacheRead: 4096 } };
					const untilMs = Date.now() + 60_000;
					modelRegistry.suppressSelector(selector(gateway), untilMs, "test cooldown");
					return {
						stopReason: "error",
						errorMessage: modelCooldownHoldMessage(selector(gateway), untilMs, "test cooldown"),
						content: ["Held request."],
					};
				}
				atDrop = manager.getUsageStatistics();
				return { content: ["Answered by the fallback."] };
			},
		});
		await live.prompt("Earlier task");
		await live.waitForIdle();
		const append = manager.appendMessage.bind(manager);
		vi.spyOn(manager, "appendMessage").mockImplementation(message => {
			const id = append(message);
			if (message.role === "assistant" && message.stopReason === "error") {
				refreshId = manager.appendModelUsage(
					{
						purpose: "cache-warm",
						stopReason: "stop",
						api: gateway.api,
						provider: gateway.provider,
						model: gateway.id,
						usage: {
							input: 3,
							output: 1,
							cacheRead: 0,
							cacheWrite: 4096,
							totalTokens: 4100,
							cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0.03, total: 0.06 },
						},
						// A missed read that wrote the prefix still refreshes it.
						cacheRefresh: { sentAt, hit: false },
					},
					{ sessionId: manager.getSessionId(), parentId: manager.getLeafId() },
				);
				before = manager.getUsageStatistics();
				touchedBefore = live.observedPromptCacheEntry()?.touchedAt;
			}
			return id;
		});
		await live.prompt("The held task");
		await live.waitForIdle();
		await manager.flush();
		const file = manager.getSessionFile();
		if (!file || !refreshId) throw new Error("Expected the refresh and a persisted session");
		const reopened = await SessionManager.open(file);
		const copy = reopened.getBranch().find(entry => entry.copyOf === refreshId);
		const resumed = new AgentSession({
			agent: new Agent({ initialState: { model: sonnet, messages: reopened.buildSessionContext().messages } }),
			sessionManager: reopened,
			settings: Settings.isolated({ "providers.cacheRetention": "long" }),
			modelRegistry,
		});
		others.push(resumed);
		expect({
			requested,
			atDrop,
			live: manager.getUsageStatistics(),
			reopened: reopened.getUsageStatistics(),
			usageKept: copy?.type === "model_usage" ? copy.usage.cacheWrite : undefined,
			touchedBefore,
			touchedAfter: resumed.observedPromptCacheEntry()?.touchedAt,
		}).toEqual({
			requested: [selector(gateway), selector(gateway), selector(sonnet)],
			atDrop: before,
			live: before,
			reopened: before,
			usageKept: 4096,
			touchedBefore: sentAt,
			touchedAfter: sentAt,
		});
	});

	it("still walks to another OpenAI route on a 503, as before", async () => {
		const { gateway, gatewayAlias, sonnet } = models();
		const { live, requested, fallbacks } = startSession({
			primary: gateway,
			chains: { [selector(gateway)]: [selector(gatewayAlias), selector(sonnet)] },
			maxRetries: 0,
			answer: model =>
				model.provider === gateway.provider ? OVERLOADED : { content: [`answered by ${selector(model)}`] },
		});

		await live.prompt("Review this change");
		await live.waitForIdle();

		expect(requested).toEqual([selector(gateway), selector(gatewayAlias)]);
		expect(fallbacks).toEqual([selector(gatewayAlias)]);
		expect(lastAssistant(live).stopReason).toBe("stop");
	});

	it("still retries the same route after a 429, as before", async () => {
		const { gateway } = models();
		const { live, requested } = startSession({
			primary: gateway,
			chains: {},
			maxRetries: 1,
			answer: (_model, attempt) =>
				attempt === 1
					? { stopReason: "error", errorMessage: "429 Too Many Requests: rate limit exceeded, retry-after-ms=1" }
					: { content: ["answered after the retry"] },
		});

		await live.prompt("Review this change");
		await live.waitForIdle();

		expect(requested).toEqual([selector(gateway), selector(gateway)]);
		expect(lastAssistant(live).stopReason).toBe("stop");
	});

	it("still walks a classifier refusal to the next model, OpenAI included, once its same-model retries are refused", async () => {
		const { codex, openai, sonnet } = models();
		const { live, requested, fallbacks } = startSession({
			primary: codex,
			chains: { [selector(codex)]: [selector(openai), selector(sonnet)] },
			answer: model =>
				model.provider === codex.provider
					? {
							stopReason: "error",
							stopDetails: { type: "refusal", category: "cyber", explanation: "Declined." },
							errorMessage: "Refusal (cyber): Declined.",
						}
					: { content: [`answered by ${selector(model)}`] },
		});

		await live.prompt("Review this change");
		await live.waitForIdle();

		expect(requested).toEqual([selector(codex), selector(codex), selector(codex), selector(openai)]);
		expect(fallbacks).toEqual([selector(openai)]);
		expect(lastAssistant(live).stopReason).toBe("stop");
	});

	// Two session trees in one process (an SDK host, an ACP agent, a server): one tree's refusal leaves the other
	// tree's requests to its OpenAI model as they were.
	it("another session tree in the same process is neither held nor closed by this tree's refusal", async () => {
		const { gateway, openai } = models();
		const refusing = startSession({ primary: gateway, chains: {}, answer: () => CYBER_POLICY });
		const other = startSession({
			primary: openai,
			chains: {},
			answer: () => ({ content: ["answered"] }),
			keepOthers: true,
		});

		await refusing.live.prompt("Review this change");
		await refusing.live.waitForIdle();

		await other.live.prompt("Unrelated work");
		await other.live.waitForIdle();

		expect(other.requested).toEqual([selector(openai)]);
		expect(lastAssistant(other.live).stopReason).toBe("stop");
	});

	// A host can start a run on the session's agent itself (`session.agent.prompt`, public in the SDK),
	// past every session entry point: another tree's refusal leaves that run as it was.
	it("a run started on another tree's agent itself is not held by this tree's refusal", async () => {
		const { gateway, openai } = models();
		const refusing = startSession({ primary: gateway, chains: {}, answer: () => CYBER_POLICY });
		const other = startSession({
			primary: openai,
			chains: {},
			answer: () => ({ content: ["answered"] }),
			keepOthers: true,
		});

		await refusing.live.prompt("Review this change");
		await refusing.live.waitForIdle();

		await other.live.agent.prompt("Unrelated work");

		expect(other.requested).toEqual([selector(openai)]);
		expect(lastAssistant(other.live).stopReason).toBe("stop");
	});

	// `runEphemeralTurn` (`/btw`, `/omfg`, an extension's context) is public and called directly: another tree's
	// refusal leaves its model call as it was.
	it("another tree's ephemeral side turn is not held by this tree's refusal", async () => {
		const { gateway, openai } = models();
		const refusing = startSession({ primary: gateway, chains: {}, answer: () => CYBER_POLICY });
		const other = startSession({
			primary: openai,
			chains: {},
			answer: () => ({ content: ["answered"] }),
			keepOthers: true,
		});

		await refusing.live.prompt("Review this change");
		await refusing.live.waitForIdle();

		await other.live.runEphemeralTurn({ promptText: "A side question", tools: false });

		expect(other.requested).toEqual([selector(openai)]);
	});

	// A side turn (a `/btw` turn, the handoff summary) runs as its own operation: its image-source retries, which
	// re-send the same request to the same OpenAI model with another image source, are skipped after a refusal.
	it("sends a refused side turn to no second OpenAI image source", async () => {
		const { openai } = models();
		const sent: string[] = [];
		const mock = createMockModel({
			provider: openai.provider,
			id: openai.id,
			handler: () => {
				sent.push(selector(openai));
				return CYBER_POLICY;
			},
		});
		const agent = new Agent({
			getApiKey: () => "openai-test-key",
			initialState: { model: openai, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: (model, context, streamOptions) => streamSimple(mock, context, streamOptions),
		});
		// The session's side stream retries a refused image request with the next image source, as the SDK's
		// blob-broker wrapper does: both attempts go to the same OpenAI model.
		const live = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({ "compaction.enabled": false, "retry.maxRetries": 0 }),
			modelRegistry,
			sideStreamFn: (model, context, streamOptions) => {
				const first = streamSimple(mock, context, streamOptions);
				void first.result().then(result => {
					if (result.stopReason === "error") void streamSimple(mock, context, streamOptions).result();
				});
				return first;
			},
		});
		others.push(live);

		// The refused side turn throws; the detached image-source retry runs after it.
		await live.runEphemeralTurn({ promptText: "Describe this image", tools: false }).catch(() => {});
		await live.waitForIdle();
		await Bun.sleep(50);

		// One send: the image-source retry beneath the side turn was skipped on the OpenAI model.
		expect(sent).toEqual([selector(openai)]);
	});

	// The session's other own model calls that hosts reach directly: `navigateTree`'s branch summary (ACP, RPC, an
	// extension's context), `generateTitle` (the TUI's first-message title) and the description of an image sent to
	// a text-only model. Another tree's refusal leaves each as it was.
	describe("another tree's own model calls are not held by this tree's refusal", () => {
		async function refuseThenStartOther() {
			const { gateway, openai } = models();
			const refusing = startSession({ primary: gateway, chains: {}, answer: () => CYBER_POLICY });
			const other = startSession({
				primary: openai,
				chains: {},
				answer: () => ({ content: ["answered"] }),
				keepOthers: true,
			});
			return { refusing, other, openai };
		}
		async function refuse(refusing: ReturnType<typeof startSession>) {
			await refusing.live.prompt("Review this change");
			await refusing.live.waitForIdle();
		}
		/** A model call on an OpenAI model, as the title and vision helpers make: sent unless a guard holds it. */
		function openAICall(openai: Model, sent: string[]) {
			const mock = createMockModel({
				provider: openai.provider,
				id: openai.id,
				handler: () => {
					sent.push(selector(openai));
					return { content: ["done"] };
				},
			});
			return () =>
				streamSimple(mock.model, { messages: [{ role: "user", content: "x", timestamp: Date.now() }] }).result();
		}

		it("its branch summary", async () => {
			const { refusing, other, openai } = await refuseThenStartOther();
			await other.live.prompt("First task");
			await other.live.waitForIdle();
			const firstUser = other.live.sessionManager
				.getEntries()
				.find(entry => entry.type === "message" && entry.message.role === "user");
			if (!firstUser) throw new Error("Expected the first user entry");
			await refuse(refusing);

			await other.live.navigateTree(firstUser.id, { summarize: true });

			expect(other.requested).toEqual([selector(openai), selector(openai)]);
		});

		it("its title", async () => {
			const { refusing, other, openai } = await refuseThenStartOther();
			const sent: string[] = [];
			const call = openAICall(openai, sent);
			vi.spyOn(titleGenerator, "generateSessionTitle").mockImplementation(async () =>
				(await call()).stopReason === "stop" ? "A title" : null,
			);
			await refuse(refusing);

			expect(await other.live.generateTitle("A first message")).toBe("A title");
			expect(sent).toEqual([selector(openai)]);
		});

		// A host calls `followUp` (and `steer`) directly, outside the session's own entry scope (`prompt` enters it
		// through its admission): the description of an image queued that way must still run in the tree's scope.
		it("its image description", async () => {
			const { refusing, other, openai } = await refuseThenStartOther();
			const sent: string[] = [];
			const call = openAICall(openai, sent);
			vi.spyOn(imageVision, "shouldDescribeImagesForTextModel").mockReturnValue(true);
			vi.spyOn(imageVision, "describeAttachedImagesForTextModel").mockImplementation(async () =>
				(await call()).stopReason === "stop" ? [{ type: "text", text: "a pixel" }] : [],
			);
			await refuse(refusing);

			await other.live.followUp("Look at this", [{ type: "image", data: PIXEL_PNG, mimeType: "image/png" }]);

			expect(sent).toEqual([selector(openai)]);
		});
	});

	// Control 4a: an OpenAI cyber_policy refusal ends with its operation. The next prompt is a new operation and
	// reaches the requested OpenAI model.
	it("the next prompt reaches the requested OpenAI model after a cyber_policy refusal", async () => {
		const { codex, sonnet } = models();
		const { live, requested } = startSession({
			primary: codex,
			chains: { [selector(codex)]: [selector(sonnet)] },
			answer: (model, attempt) =>
				model.provider === codex.provider && attempt === 1 ? CYBER_POLICY : { content: ["answered"] },
		});
		await live.prompt("First request");
		await live.waitForIdle();
		expect(requested).toEqual([selector(codex), selector(sonnet)]);
		const before = requested.length;
		await live.prompt("A distinct next request", OUTSIDE);
		await live.waitForIdle();
		expect(requested.slice(before)).toEqual([selector(codex)]);
		expect(lastAssistant(live).stopReason).toBe("stop");
	});

	// Row 1: within one operation, the refusal skips the chain's other OpenAI route (no request goes to it) and the
	// walk goes on to the Anthropic model, which answers.
	it("walks an OpenAI cyber_policy refusal past the chain's other OpenAI route to the Anthropic model, with one OpenAI send", async () => {
		const { codex, openai, sonnet } = models();
		const { live, requested } = startSession({
			primary: codex,
			chains: { [selector(codex)]: [selector(openai), selector(sonnet)] },
			answer: model =>
				model.provider === codex.provider ? CYBER_POLICY : { content: [`answered by ${selector(model)}`] },
		});
		await live.prompt("Refused request");
		await live.waitForIdle();
		expect(requested).toEqual([selector(codex), selector(sonnet)]);
		expect(lastAssistant(live).stopReason).toBe("stop");
		expect(lastAssistant(live).content).toContainEqual({ type: "text", text: `answered by ${selector(sonnet)}` });
	});

	// Row 2: with no candidate outside the OpenAI and unknown families, the operation sends once and ends with the
	// refusal.
	it("ends with the refusal after one send when the chain holds only OpenAI and unknown-family routes", async () => {
		const { codex, openai, daybreak } = models();
		const { live, requested } = startSession({
			primary: codex,
			chains: { [selector(codex)]: [selector(openai), selector(daybreak)] },
			answer: () => CYBER_POLICY,
		});
		await live.prompt("Refused request");
		await live.waitForIdle();
		expect(requested).toEqual([selector(codex)]);
		expect(lastAssistant(live).stopReason).toBe("error");
		expect(lastAssistant(live).errorMessage).toContain("cyber_policy");
	});

	// Control 4b: a sibling session's operation is not part of this session's operation.
	it("a sibling session's prompt still reaches its OpenAI routes after this session's refusal", async () => {
		const { codex, openai, sonnet } = models();
		const refusing = startSession({
			primary: codex,
			chains: { [selector(codex)]: [selector(sonnet)] },
			answer: model => (model.provider === codex.provider ? CYBER_POLICY : { content: ["answered by Claude"] }),
		});
		await refusing.live.prompt("Refused request");
		await refusing.live.waitForIdle();
		const sibling = startSession({
			primary: openai,
			chains: {},
			answer: () => ({ content: ["sibling answer"] }),
			keepOthers: true,
		});
		await sibling.live.prompt("Sibling task", OUTSIDE);
		await sibling.live.waitForIdle();
		expect(sibling.requested).toEqual([selector(openai)]);
		expect(lastAssistant(sibling.live).stopReason).toBe("stop");
	});

	// One turn is one operation: its model sends AND its tool execution run in the turn's refusal scope. A tool that
	// calls a model (the read tool's image question, the edit tool's auto-repair) is part of the turn.
	describe("a turn's refusal scope covers its tools", () => {
		/** A tool that asks an OpenAI model through the real model-call checkpoint, recording each call it reaches. */
		function openAiAskingTool() {
			const asked = createMockModel({ provider: "openai", id: "gpt-5.5", handler: { content: ["tool answer"] } });
			expect(asked.identity.class).toBe("openai");
			const tool: AgentTool = {
				name: "probe",
				label: "Probe",
				description: "Asks a model a question",
				parameters: type({}),
				execute: async () => {
					const reply = await streamSimple(asked, {
						messages: [{ role: "user", content: "a question", timestamp: 0 }],
					}).result();
					return { content: [{ type: "text", text: reply.stopReason }] };
				},
			};
			return { asked, tool };
		}
		const toolCallThenDone = (attempt: number): MockResponse =>
			attempt === 1
				? { content: [{ type: "toolCall", id: "call_probe", name: "probe", arguments: {} }] }
				: { content: ["done"] };

		it("a tool's OpenAI call in the same turn as the turn's refused send is skipped", async () => {
			const { codex, sonnet } = models();
			const { asked, tool } = openAiAskingTool();
			const { live, requested } = startSession({
				primary: codex,
				chains: { [selector(codex)]: [selector(sonnet)] },
				tools: [tool],
				answer: (model, attempt) => (model.provider === codex.provider ? CYBER_POLICY : toolCallThenDone(attempt)),
			});

			await live.prompt("Refused request");
			await live.waitForIdle();

			// The turn walked to Claude, whose tool call ran: the tool's OpenAI call is the same operation and is skipped.
			// (The next turn is an operation of its own and goes to the requested model again.)
			expect(requested.slice(0, 2)).toEqual([selector(codex), selector(sonnet)]);
			expect(asked.calls).toHaveLength(0);
		});

		it("a turn started inside another operation's refused scope runs its tools in a fresh scope", async () => {
			const { openai } = models();
			const { asked, tool } = openAiAskingTool();
			const { live, requested } = startSession({
				primary: openai,
				chains: {},
				tools: [tool],
				answer: (_model, attempt) => toolCallThenDone(attempt),
			});
			const outer = newRefusalScope();
			outer.openAiFamilyRefused = true;

			await runInRefusalScope(async () => {
				await live.prompt("A request made from inside another operation");
				await live.waitForIdle();
			}, outer);

			expect(requested).toEqual([selector(openai), selector(openai)]);
			expect(asked.calls).toHaveLength(1);
		});
	});

	// Everything of a turn is that turn's operation: its sends, its tools, and the hooks around them. A hook that
	// calls a model (an extension's `tool_call` handler) runs in the turn whose tool call it prepares, so a refusal
	// it meets arms that turn and no later one — also when both turns run inside one prompt.
	describe("a turn's refusal scope covers its hooks", () => {
		/**
		 * One run of two tool-calling turns. The `beforeToolCall` hook and the tool body each ask an OpenAI model
		 * through the real model-call checkpoint; the hook's first question is refused.
		 */
		function twoTurnRunWithHook() {
			const { openai } = models();
			const hookModel = createMockModel({
				provider: "openai",
				id: "gpt-5.5",
				handler: { content: ["hook answer"] },
			});
			const toolModel = createMockModel({
				provider: "openai",
				id: "gpt-5.4-mini",
				handler: { content: ["tool answer"] },
			});
			const probe: AgentTool = {
				name: "probe",
				label: "Probe",
				description: "Asks a model a question",
				parameters: type({}),
				execute: async () => {
					const reply = await streamSimple(toolModel, {
						messages: [{ role: "user", content: "a tool question", timestamp: 0 }],
					})
						.result()
						.catch(() => undefined);
					return { content: [{ type: "text", text: reply?.stopReason ?? "skipped" }] };
				},
			};
			// Turn 1 and turn 2 each call the tool; the third response ends the run.
			const started = startSession({
				primary: openai,
				chains: {},
				tools: [probe],
				answer: (_model, attempt) =>
					attempt <= 2
						? { content: [{ type: "toolCall", id: `call_probe_${attempt}`, name: "probe", arguments: {} }] }
						: { content: ["done"] },
			});
			const hookScopes: Array<RefusalScope | undefined> = [];
			const sessionHook = started.live.agent.beforeToolCall;
			started.live.agent.beforeToolCall = async (ctx, signal) => {
				hookScopes.push(activeRefusalScope());
				await streamSimple(hookModel, { messages: [{ role: "user", content: "hook question", timestamp: 0 }] })
					.result()
					.catch(() => undefined);
				return sessionHook?.(ctx, signal);
			};
			// The hook's question is refused in the first turn only.
			hookModel.push(CYBER_POLICY);
			return { ...started, openai, hookModel, toolModel, hookScopes };
		}

		it("a later turn's hook is not blocked by the refusal an earlier turn's hook met", async () => {
			const { live, hookModel, hookScopes } = twoTurnRunWithHook();

			await live.prompt("One prompt, two tool-calling turns");
			await live.waitForIdle();

			// Turn 2's hook ran in turn 2's own object, which no earlier refusal armed, and reached the model.
			expect(hookScopes).toHaveLength(2);
			expect(hookScopes[1]).not.toBe(hookScopes[0]);
			expect(hookScopes[1]?.openAiFamilyRefused).toBe(false);
			expect(hookModel.calls).toHaveLength(2);
			expect(lastAssistant(live).stopReason).toBe("stop");
		});

		it("the refusal a hook meets arms the rest of its own turn", async () => {
			const { live, toolModel, hookScopes } = twoTurnRunWithHook();

			await live.prompt("One prompt, two tool-calling turns");
			await live.waitForIdle();

			// Turn 1: the hook's refusal skipped the tool's own OpenAI call, which belongs to the same turn.
			// Turn 2: a fresh object, so the tool's call goes out.
			expect(hookScopes[0]?.openAiFamilyRefused).toBe(true);
			expect(toolModel.calls).toHaveLength(1);
		});

		// An event a turn emits is part of that turn: a `turn_end` listener (an extension's `turn_end` handler)
		// that asks OpenAI and is refused arms the turn that ended, never the next one, though the session moves on
		// to the next turn's object before the listener runs.
		it("a turn_end listener's refusal does not block the next turn's request", async () => {
			const { openai } = models();
			const listenerModel = createMockModel({ provider: "openai", id: "gpt-5.5", handler: CYBER_POLICY });
			const noop: AgentTool = {
				name: "noop",
				label: "Noop",
				description: "Does nothing",
				parameters: type({}),
				execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
			};
			const { live, requested } = startSession({
				primary: openai,
				chains: {},
				tools: [noop],
				answer: (_model, attempt) =>
					attempt === 1
						? { content: [{ type: "toolCall", id: "call_noop", name: "noop", arguments: {} }] }
						: { content: ["done"] },
			});
			const turnEndScopes: Array<RefusalScope | undefined> = [];
			live.agent.subscribe(event => {
				if (event.type !== "turn_end" || turnEndScopes.length > 0) return;
				turnEndScopes.push(activeRefusalScope());
				void streamSimple(listenerModel, {
					messages: [{ role: "user", content: "listener question", timestamp: 0 }],
				})
					.result()
					.catch(() => undefined);
			});

			await live.prompt("One tool turn, then an answer");
			await live.waitForIdle();

			expect(listenerModel.calls).toHaveLength(1);
			expect(turnEndScopes[0]?.openAiFamilyRefused).toBe(true);
			expect(requested).toEqual([selector(openai), selector(openai)]);
			expect(lastAssistant(live).stopReason).toBe("stop");
		});
	});

	// Each turn is an entry point with its own scope object. A request one turn's tool leaves pending arms, when it
	// settles, the scope its call started in: never a later turn's.
	describe("a late refusal from an earlier turn's tool", () => {
		/**
		 * `start` begins an OpenAI request and leaves it pending; `settle` ends it with OpenAI's `cyber_policy` refusal
		 * (as a late answer arrives), waits until the guards have seen it, then makes a fresh OpenAI request.
		 * `scopes` records the refusal scope each tool ran in.
		 */
		function lateRefusalTools() {
			const { openai } = models();
			const pending = new AssistantMessageEventStream();
			let pendingCall: AssistantMessageEventStream | undefined;
			const asked = createMockModel({ provider: "openai", id: "gpt-5.5", handler: { content: ["fresh answer"] } });
			const scopes: Array<RefusalScope | undefined> = [];
			const tool = (name: string, run: () => Promise<string>): AgentTool => ({
				name,
				label: name,
				description: name,
				parameters: type({}),
				execute: async () => {
					scopes.push(activeRefusalScope());
					return { content: [{ type: "text", text: await run() }] };
				},
			});
			const start = tool("start", async () => {
				pendingCall = guardModelCall(openai, () => pending);
				return "started";
			});
			const settle = tool("settle", async () => {
				const failure: AssistantMessage = {
					role: "assistant",
					content: [],
					api: openai.api,
					provider: openai.provider,
					model: openai.id,
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "error",
					errorMessage: CYBER_POLICY.errorMessage,
					timestamp: Date.now(),
				};
				pending.push({ type: "error", reason: "error", error: failure });
				// The guards hear the outcome first: their callback was registered when the call started.
				await pendingCall?.result();
				const reply = await streamSimple(asked, {
					messages: [{ role: "user", content: "a fresh question", timestamp: 0 }],
				}).result();
				return reply.stopReason;
			});
			return { openai, asked, scopes, start, settle };
		}
		const callTool = (name: string): MockResponse => ({
			content: [{ type: "toolCall", id: `call_${name}`, name, arguments: {} }],
		});

		it("in a later turn of the same prompt, neither that turn's tool nor the next send is blocked", async () => {
			const { openai, asked, scopes, start, settle } = lateRefusalTools();
			const { live, requested } = startSession({
				primary: openai,
				chains: {},
				tools: [start, settle],
				answer: (_model, attempt) =>
					attempt === 1 ? callTool("start") : attempt === 2 ? callTool("settle") : { content: ["done"] },
			});

			await live.prompt("Start, then settle");
			await live.waitForIdle();

			// The late refusal armed the first turn's scope only: the second turn's tool reached OpenAI, and so did the
			// third turn's send.
			expect(asked.calls).toHaveLength(1);
			expect(requested).toEqual([selector(openai), selector(openai), selector(openai)]);
			expect(lastAssistant(live).stopReason).toBe("stop");
			expect(scopes).toHaveLength(2);
			expect(scopes[0]).toBeDefined();
			expect(scopes[1]).not.toBe(scopes[0]);
		});

		it("in the next prompt, neither its tool nor its send is blocked", async () => {
			const { openai, asked, scopes, start, settle } = lateRefusalTools();
			const { live, requested } = startSession({
				primary: openai,
				chains: {},
				tools: [start, settle],
				answer: (_model, attempt) =>
					attempt === 1
						? callTool("start")
						: attempt === 2
							? { content: ["first done"] }
							: attempt === 3
								? callTool("settle")
								: { content: ["second done"] },
			});

			await live.prompt("Start a request");
			await live.waitForIdle();
			await live.prompt("Settle it, then ask again", OUTSIDE);
			await live.waitForIdle();

			expect(asked.calls).toHaveLength(1);
			expect(requested).toEqual([selector(openai), selector(openai), selector(openai), selector(openai)]);
			expect(lastAssistant(live).stopReason).toBe("stop");
			expect(scopes).toHaveLength(2);
			expect(scopes[1]).not.toBe(scopes[0]);
		});

		// Everything a turn runs is that turn's operation, a hook added with `addBeforeModelCallHook` included (it runs
		// before each model call: an extension's handler, the session's own preparation). The late refusal arms the
		// first turn's object; the third turn's hook runs in its own object and its OpenAI call goes out.
		it("a before-model-call hook of a later turn of the same prompt is not blocked by the late refusal", async () => {
			const { openai, start, settle } = lateRefusalTools();
			const hookModel = createMockModel({
				provider: "openai",
				id: "gpt-5.4-mini",
				handler: { content: ["hook answer"] },
			});
			const { live } = startSession({
				primary: openai,
				chains: {},
				tools: [start, settle],
				answer: (_model, attempt) =>
					attempt === 1 ? callTool("start") : attempt === 2 ? callTool("settle") : { content: ["done"] },
			});
			const hookScopes: Array<RefusalScope | undefined> = [];
			live.agent.addBeforeModelCallHook(async () => {
				hookScopes.push(activeRefusalScope());
				await streamSimple(hookModel, { messages: [{ role: "user", content: "hook question", timestamp: 0 }] })
					.result()
					.catch(() => undefined);
			});

			await live.prompt("Start, then settle");
			await live.waitForIdle();

			expect(hookScopes).toHaveLength(3);
			expect(new Set(hookScopes).size).toBe(3);
			expect(hookScopes[0]?.openAiFamilyRefused).toBe(true);
			expect(hookScopes[2]?.openAiFamilyRefused).toBe(false);
			expect(hookModel.calls).toHaveLength(3);
			expect(lastAssistant(live).stopReason).toBe("stop");
		});

		// An event a turn emits is delivered in that turn's object: an extension's `tool_result` or `turn_end`
		// handler that calls a model is part of the turn too.
		it("an event subscriber of a later turn of the same prompt runs in that turn's object", async () => {
			const { openai, start, settle } = lateRefusalTools();
			const { live } = startSession({
				primary: openai,
				chains: {},
				tools: [start, settle],
				answer: (_model, attempt) =>
					attempt === 1 ? callTool("start") : attempt === 2 ? callTool("settle") : { content: ["done"] },
			});
			const toolEndScopes: Array<RefusalScope | undefined> = [];
			live.agent.subscribe(event => {
				if (event.type === "tool_execution_end") toolEndScopes.push(activeRefusalScope());
			});

			await live.prompt("Start, then settle");
			await live.waitForIdle();

			// One event per tool, each delivered in its own turn's object; the late refusal armed only the first.
			expect(toolEndScopes).toHaveLength(2);
			expect(toolEndScopes[1]).not.toBe(toolEndScopes[0]);
			expect(toolEndScopes[1]?.openAiFamilyRefused).toBe(false);
		});
	});
});
