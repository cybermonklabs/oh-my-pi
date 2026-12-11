import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { type AssistantMessage, type Model, streamSimple } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { createMockModel, type MockModel, type MockResponse, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { sendSessionUserInput } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/send-user-input-handler";
import { submitInteractiveInput } from "@oh-my-pi/pi-coding-agent/main";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { CyberPolicyClosureApi } from "@oh-my-pi/pi-coding-agent/session/cyber-policy-closure";
import { ModelCooldownError } from "@oh-my-pi/pi-coding-agent/session/model-router";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import * as imageVision from "@oh-my-pi/pi-coding-agent/utils/image-vision-fallback";
import * as titleGenerator from "@oh-my-pi/pi-coding-agent/utils/title-generator";

/** A 1x1 PNG, for a prompt that carries an image. */
const PIXEL_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

/**
 * OpenAI refuses a request whose content it flags for cybersecurity risk with the error code
 * `cyber_policy`. Every copy of that request sent again, on any route that reaches OpenAI, adds a
 * refusal to the organization's record, and repeated refusals can revoke its access. So the refusal
 * ends the model call, and for `retry.cyberPolicyCooldownMs` (1 h) no model call of the session tree
 * reaches an OpenAI route (or a route the catalog cannot classify); a model of another family may
 * still take the work. Only the cooldown's time ends the hold: no input does.
 *
 * Every request here goes through pi-ai's real `streamSimple`, so the process's model-call checkpoint
 * sees it; a mock-API model with the route's provider and id answers it, and `requested` records only
 * the requests that got past the checkpoint. The error responses are synthetic: only the refusal's
 * code and OpenAI's wording.
 */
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

/** Whether a user message of the session's context holds `text`. */
function hasUserText(session: AgentSession, text: string): boolean {
	return session.messages.some(
		message =>
			message.role === "user" &&
			(typeof message.content === "string"
				? message.content
				: message.content.map(part => (part.type === "text" ? part.text : "")).join("")
			).includes(text),
	);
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
		/** The parent's closure, as a subagent session receives it. */
		cyberPolicyClosure?: CyberPolicyClosureApi;
		/** Keeps an earlier session alive beside this one. */
		keepOthers?: boolean;
		/** A file-backed journal when the row compares a reopened session. */
		sessionManager?: SessionManager;
		/** Describe queued images at the receiving request's provider-context transform. */
		imageDescriptions?: imageVision.ImageDescriptions;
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
			transformProviderContext: options.imageDescriptions?.transform,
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
			cyberPolicyClosure: options.cyberPolicyClosure,
			// Side turns (`runEphemeralTurn`, the idle recap) go to the same mock-API models as the agent's turns.
			sideStreamFn: (model, context, streamOptions) => streamSimple(mockFor(model), context, streamOptions),
			imageDescriptions: options.imageDescriptions,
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

	it("dropping a refused turn keeps a copied refresh's usage and cache outcome without billing it twice", async () => {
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
					return { ...CYBER_POLICY, content: ["Refused request."] };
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
		await live.prompt("The refused task");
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

	it("sends the refused request to no other OpenAI route and lets another family take the turn", async () => {
		const { gateway, gatewayAlias, codex, openai, sonnet } = models();
		const { live, requested, fallbacks } = startSession({
			primary: gateway,
			chains: { [selector(gateway)]: [selector(gatewayAlias), selector(codex), selector(openai), selector(sonnet)] },
			answer: model => (model.identity.class === "openai" ? CYBER_POLICY : { content: ["answered by Claude"] }),
		});

		await live.prompt("Review this change");
		await live.waitForIdle();

		expect(requested).toEqual([selector(gateway), selector(sonnet)]);
		expect(fallbacks).toEqual([selector(sonnet)]);
		expect(lastAssistant(live).stopReason).toBe("stop");
	});

	// Every route of the chain is OpenAI's, so the hold cools each for its hour, past `retry.maxDelayMs`: the turn
	// ends with the retryable stop that names the route and the end of its cooldown, and sends nothing more.
	it("ends the turn with the retryable model_cooldown stop when every fallback is an OpenAI route", async () => {
		const { gateway, gatewayAlias, codex } = models();
		const { live, requested, fallbacks } = startSession({
			primary: gateway,
			chains: { [selector(gateway)]: [selector(gatewayAlias), selector(codex)] },
			answer: () => CYBER_POLICY,
		});

		await live.prompt("Review this change");
		await live.waitForIdle();

		expect(requested).toEqual([selector(gateway)]);
		expect(fallbacks).toEqual([]);
		expect(live.lastRouteStop).toMatchObject({
			code: "model_cooldown",
			retryable: true,
			route: selector(gateway),
			retryAtMs: live.cyberPolicyClosure.endsAt,
		});
		expect(live.lastRouteStop?.reason).toContain("cyber_policy");
		expect(live.isRetrying).toBe(false);
	});

	it("keeps every OpenAI route out of the walk while the hold runs, a person's next prompt included", async () => {
		const { codex, openai, sonnet, opus } = models();
		const executed: string[] = [];
		const noop: AgentTool = {
			name: "noop",
			label: "No-op",
			description: "Does nothing",
			parameters: type({}),
			execute: async id => {
				executed.push(id);
				return { content: [{ type: "text", text: "done" }] };
			},
		};
		const { live, requested, fallbacks } = startSession({
			primary: codex,
			// A later failure on the Claude fallback consults these chains, whose next entry is OpenAI.
			chains: {
				[selector(codex)]: [selector(sonnet), selector(openai), selector(opus)],
				[selector(sonnet)]: [selector(openai), selector(opus)],
			},
			maxRetries: 0,
			tools: [noop],
			answer: (model, attempt) => {
				if (model.identity.class === "openai") return CYBER_POLICY;
				if (model.id === sonnet.id) {
					return attempt === 1 ? { content: [{ type: "toolCall", name: "noop", arguments: {} }] } : OVERLOADED;
				}
				return { content: [`answered by ${model.id}`] };
			},
		});

		await live.prompt("Review this change");
		await live.waitForIdle();

		expect(executed).toHaveLength(1);
		expect(requested).toEqual([selector(codex), selector(sonnet), selector(sonnet), selector(opus)]);
		expect(fallbacks).toEqual([selector(sonnet), selector(opus)]);
		expect(lastAssistant(live).stopReason).toBe("stop");

		// A person's next prompt does not end the hold: its walk passes over OpenAI again.
		modelRegistry.clearSuppressedSelectors();
		await live.setModel(sonnet);
		requested.length = 0;
		await live.prompt("A new request", OUTSIDE);
		await live.waitForIdle();
		expect(requested).toEqual([selector(sonnet), selector(opus)]);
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

	it("closes OpenAI routes the catalog cannot classify: Daybreak and a gateway alias", async () => {
		const { codex, daybreak, aliasB, sonnet } = models();
		const { live, requested } = startSession({
			primary: codex,
			chains: { [selector(codex)]: [selector(aliasB), selector(daybreak), selector(sonnet)] },
			answer: model => (model.provider === sonnet.provider ? { content: ["answered by Claude"] } : CYBER_POLICY),
		});

		await live.prompt("Review this change");
		await live.waitForIdle();

		expect(requested).toEqual([selector(codex), selector(sonnet)]);
		expect(lastAssistant(live).stopReason).toBe("stop");
	});

	it("closes an unclassified route's aliases but not a known other family on the same gateway", async () => {
		const { aliasA, aliasB, gatewayClaude } = models();
		const { live, requested } = startSession({
			primary: aliasA,
			chains: { [selector(aliasA)]: [selector(aliasB), selector(gatewayClaude)] },
			answer: model => (model.id === gatewayClaude.id ? { content: ["answered by Claude"] } : CYBER_POLICY),
		});

		await live.prompt("Review this change");
		await live.waitForIdle();

		expect(requested).toEqual([selector(aliasA), selector(gatewayClaude)]);
		expect(lastAssistant(live).stopReason).toBe("stop");
	});

	it("sends nothing for any turn while every route left is closed, a person's prompt included, and keeps its input", async () => {
		const { gateway, gatewayAlias, codex } = models();
		const { live, requested } = startSession({
			primary: gateway,
			chains: { [selector(gateway)]: [selector(gatewayAlias), selector(codex)] },
			answer: () => CYBER_POLICY,
		});
		await live.prompt("Review this change");
		await live.waitForIdle();
		expect(requested).toEqual([selector(gateway)]);

		// A background job result arrives: the session starts a turn of its own, which the stop ends at once.
		await expect(
			live.sendCustomMessage(
				{ customType: "test-job-result", content: "job finished", display: true },
				{ triggerTurn: true },
			),
		).rejects.toThrow(ModelCooldownError);
		await live.waitForIdle();

		expect(requested).toEqual([selector(gateway)]);
		expect(live.lastRouteStop?.code).toBe("model_cooldown");
		expect(live.messages.some(message => message.role === "custom" && message.customType === "test-job-result")).toBe(
			true,
		);

		// A person's next prompt does not end the hold: its turn ends at the same stop, and the prompt stays.
		await live.prompt("Try another way", OUTSIDE);
		await live.waitForIdle();
		expect(requested).toEqual([selector(gateway)]);
		expect(live.lastRouteStop).toMatchObject({
			code: "model_cooldown",
			retryable: true,
			route: selector(gateway),
		});
		expect(hasUserText(live, "Try another way")).toBe(true);
	});

	it("keeps the hold through every prompt, a person's included", async () => {
		const { codex, sonnet } = models();
		const { live, requested, nextRequest } = startSession({
			primary: codex,
			chains: { [selector(codex)]: [selector(sonnet)] },
			answer: model => (model.provider === codex.provider ? CYBER_POLICY : { content: ["answered by Claude"] }),
		});
		await live.prompt("Review this change");
		await live.waitForIdle();
		expect(requested).toEqual([selector(codex), selector(sonnet)]);

		// The refusing route's own cooldown runs out, then a hook continues the turn on its own.
		modelRegistry.clearSuppressedSelectors();
		const continued = nextRequest();
		live.queueDeferredMessage({
			role: "custom",
			customType: "test-hook-continuation",
			content: "Continue.",
			display: false,
			attribution: "agent",
			timestamp: Date.now(),
		});
		await continued;
		await live.waitForIdle();
		expect(requested).toEqual([selector(codex), selector(sonnet), selector(sonnet)]);

		// A prompt with no origin (an SDK or test caller) keeps it too.
		await live.prompt("Another request");
		await live.waitForIdle();
		expect(requested.at(-1)).toBe(selector(sonnet));

		// So does a person's prompt: the turn stays on Claude.
		const before = requested.length;
		await live.prompt("Next request", OUTSIDE);
		await live.waitForIdle();
		expect(requested.slice(before)).toEqual([selector(sonnet)]);
	});

	// A cooldown ends at its deadline and at no other time. Each input below, from a person or relayed for one, leaves
	// the hold and its end as they were, and sends nothing to the closed route.
	it("no input ends the hold: a person's relayed message, Send, typed submission or compact leaves it", async () => {
		const { gateway } = models();
		const { live, requested } = startSession({ primary: gateway, chains: {}, answer: () => CYBER_POLICY });
		await live.prompt("Review this change");
		await live.waitForIdle();
		const endsAt = live.cyberPolicyClosure.endsAt;
		expect(endsAt).toBeGreaterThan(Date.now());
		const mode = {
			markPendingSubmissionStarted: () => true,
			finishPendingSubmission: () => {},
			showError: () => {},
			checkShutdownRequested: async () => {},
			skillCommands: new Map(),
			renderOptimisticSkillMessage: () => {},
			clearOptimisticSkillMessage: () => {},
			optimisticSkillMessagePending: false,
			restoreDroppedPrompt: () => {},
		} as never;

		await live.sendUserMessage("A person's reply", OUTSIDE);
		await live.waitForIdle();
		await expect(
			live.sendCustomMessage(
				{ customType: "relay-message", content: "a person's comment", display: true },
				{ triggerTurn: true, origin: "outside" },
			),
		).rejects.toThrow(ModelCooldownError);
		await live.waitForIdle();
		await sendSessionUserInput(live, "A person's Send", OUTSIDE);
		await live.waitForIdle();
		await submitInteractiveInput(mode, live, {
			text: "Try this",
			cancelled: false,
			started: true,
			origin: "outside",
		});
		await live.waitForIdle();
		// The compaction itself may fail on this fixture; only the hold is read.
		await live.compact(undefined, OUTSIDE).catch(() => {});

		expect(requested).toEqual([selector(gateway)]);
		expect(live.cyberPolicyClosure.active).toBe(true);
		expect(live.cyberPolicyClosure.endsAt).toBe(endsAt);
	});

	// A follow-up the session queues and a client's steer, each sent while the hold blocks every route: the hold stays,
	// nothing reaches the route, and the session settles. `runs` stops a session that would start runs without end.
	it("a queued follow-up and a client's steer leave the hold, send nothing and let the session settle", async () => {
		const { gateway } = models();
		const { live, requested } = startSession({ primary: gateway, chains: {}, answer: () => CYBER_POLICY });
		await live.prompt("Review this change");
		await live.waitForIdle();
		let runs = 0;
		live.subscribe(event => {
			if (event.type === "agent_end" && ++runs > 20) void live.abort();
		});

		await live.followUp("queued by the session", undefined, { synthetic: true });
		await live.steer("a client's steer", undefined, OUTSIDE).catch(() => {});
		await withTimeout(live.waitForIdle(), 2_000, "The session did not settle");

		expect(runs).toBeLessThanOrEqual(20);
		expect(requested).toEqual([selector(gateway)]);
		expect(live.cyberPolicyClosure.active).toBe(true);
	});

	// Once the hold's cooldown ends (the clock moves past it), the next run's route is the requested OpenAI model again.
	it("ends the hold by its time alone, and the next turn returns to the requested OpenAI model", async () => {
		const { codex, sonnet } = models();
		const realNow = Date.now.bind(Date);
		let offsetMs = 0;
		// Before the session: its closure reads this clock.
		vi.spyOn(Date, "now").mockImplementation(() => realNow() + offsetMs);
		const { live, requested } = startSession({
			primary: codex,
			chains: { [selector(codex)]: [selector(sonnet)] },
			answer: (model, attempt) =>
				model.provider === codex.provider && attempt === 1
					? CYBER_POLICY
					: { content: [`answered by ${model.id}`] },
		});
		await live.prompt("Review this change");
		await live.waitForIdle();
		expect(requested).toEqual([selector(codex), selector(sonnet)]);
		const endsAt = live.cyberPolicyClosure.endsAt;
		if (endsAt === undefined) throw new Error("Expected the hold to run");

		// Within the cooldown, a person's prompt is served by Claude.
		await live.prompt("Within the hold", OUTSIDE);
		await live.waitForIdle();
		expect(requested.at(-1)).toBe(selector(sonnet));
		expect(live.cyberPolicyClosure.active).toBe(true);

		offsetMs += endsAt - Date.now() + 1;
		expect(live.cyberPolicyClosure.active).toBe(false);
		await live.prompt("After the hold");
		await live.waitForIdle();
		expect(requested.at(-1)).toBe(selector(codex));
		expect(lastAssistant(live).content).toContainEqual({ type: "text", text: `answered by ${codex.id}` });
	});

	it("sends no side-channel turn over the conversation to a closed route", async () => {
		const { gateway, gatewayAlias, sonnet } = models();
		const { live, requested } = startSession({
			primary: gateway,
			chains: { [selector(gateway)]: [selector(gatewayAlias)] },
			answer: () => CYBER_POLICY,
		});
		await live.prompt("Review this change");
		await live.waitForIdle();

		// The side turn's request uses pi-ai's own streamSimple: the checkpoint holds it.
		await expect(live.runEphemeralTurn({ promptText: "Recap where things stand." })).rejects.toThrow("cyber_policy");
		expect(requested).toEqual([selector(gateway)]);
		expect(live.cyberPolicyClosure.isClosed(sonnet)).toBe(false);
	});

	it("holds a run already in flight when its subagent's refusal closes the routes", async () => {
		const { openai, codex } = models();
		let child: { live: AgentSession; requested: string[] } | undefined;
		const delegate: AgentTool = {
			name: "delegate",
			label: "Delegate",
			description: "Runs a subagent",
			parameters: type({}),
			execute: async () => {
				child = startSession({
					primary: codex,
					chains: {},
					answer: () => CYBER_POLICY,
					cyberPolicyClosure: parent.live.cyberPolicyClosure,
					keepOthers: true,
				});
				await child.live.prompt("The delegated work");
				await child.live.waitForIdle();
				return { content: [{ type: "text", text: "the subagent stopped" }] };
			},
		};
		const parent = startSession({
			primary: openai,
			chains: {},
			maxRetries: 0,
			tools: [delegate],
			answer: (_model, attempt) =>
				attempt === 1
					? { content: [{ type: "toolCall", name: "delegate", arguments: {} }] }
					: { content: ["done"] },
		});

		await parent.live.prompt("Review this change", OUTSIDE);
		await parent.live.waitForIdle();

		expect(child?.requested).toEqual([selector(codex)]);
		// The parent's run was in flight when the closure opened: its next call is held, and with no route open its
		// turn ends with the retryable cooldown stop.
		expect(parent.requested).toEqual([selector(openai)]);
		expect(parent.live.lastRouteStop).toMatchObject({ code: "model_cooldown", retryable: true });
		expect(parent.live.lastRouteStop?.reason).toContain("cyber_policy");
	});

	it("a subagent shares its root's closure, and input to the subagent does not end it", async () => {
		const { codex, openai, sonnet } = models();
		const parent = startSession({
			primary: codex,
			chains: { [selector(codex)]: [selector(sonnet)] },
			answer: model => (model.provider === codex.provider ? CYBER_POLICY : { content: ["answered by Claude"] }),
		});
		await parent.live.prompt("Review this change");
		await parent.live.waitForIdle();
		const child = startSession({
			primary: openai,
			chains: {},
			answer: () => ({ content: ["child answer"] }),
			cyberPolicyClosure: parent.live.cyberPolicyClosure,
			keepOthers: true,
		});

		await child.live.prompt("Subagent task", OUTSIDE);
		await child.live.waitForIdle();

		expect(child.requested).toEqual([]);
		expect(child.live.lastRouteStop).toMatchObject({ code: "model_cooldown", retryable: true });
		expect(child.live.lastRouteStop?.reason).toContain("cyber_policy");
		expect(parent.live.cyberPolicyClosure.isClosed(codex)).toBe(true);
	});

	it("a subagent's refusal closes its root's routes, and only OpenAI's", async () => {
		const { codex, openai, sonnet } = models();
		const root = startSession({ primary: sonnet, chains: {}, answer: () => ({ content: ["ok"] }) });
		const child = startSession({
			primary: openai,
			chains: {},
			answer: () => CYBER_POLICY,
			cyberPolicyClosure: root.live.cyberPolicyClosure,
			keepOthers: true,
		});

		await child.live.prompt("Subagent task");
		await child.live.waitForIdle();

		expect(child.requested).toEqual([selector(openai)]);
		expect(root.live.cyberPolicyClosure.isClosed(codex)).toBe(true);
		expect(root.live.cyberPolicyClosure.isClosed(sonnet)).toBe(false);
	});

	// Two session trees in one process (an SDK host, an ACP agent, a server): one tree's refusal holds
	// its own tree, not the other, and a tree left undisposed never takes on the other's refusal.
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
		expect(refusing.live.cyberPolicyClosure.active).toBe(true);

		await other.live.prompt("Unrelated work");
		await other.live.waitForIdle();

		expect(other.live.cyberPolicyClosure.active).toBe(false);
		expect(other.requested).toEqual([selector(openai)]);
		expect(lastAssistant(other.live).stopReason).toBe("stop");
	});

	// A host can start a run on the session's agent itself (`session.agent.prompt`, public in the SDK),
	// past every session entry point: the agent's run still carries its tree's scope, so another tree's
	// refusal does not hold it as a call made outside every session.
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
		expect(refusing.live.cyberPolicyClosure.active).toBe(true);

		await other.live.agent.prompt("Unrelated work");

		expect(other.requested).toEqual([selector(openai)]);
		expect(lastAssistant(other.live).stopReason).toBe("stop");
	});

	// `runEphemeralTurn` (`/btw`, `/omfg`, an extension's context) is public and called directly: its model
	// call runs in its own tree's scope, so another tree's hold does not take it for a call made outside
	// every session.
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
		expect(refusing.live.cyberPolicyClosure.active).toBe(true);

		await other.live.runEphemeralTurn({ promptText: "A side question", tools: false });

		expect(other.requested).toEqual([selector(openai)]);
	});

	// The session's other own model calls that hosts reach directly run in its tree's scope too: `navigateTree`'s
	// branch summary (ACP, RPC, an extension's context), `generateTitle` (the TUI's first-message title) and the
	// description of an image sent to a text-only model. Another tree's hold does not take them for calls made
	// outside every session.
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
			expect(refusing.live.cyberPolicyClosure.active).toBe(true);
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
				streamSimple(mock, { messages: [{ role: "user", content: "x", timestamp: Date.now() }] }).result();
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

		// A host queues an image outside an entry scope; its per-request vision call still runs in this tree's scope.
		it("its image description", async () => {
			const { gateway, openai } = models();
			const sent: string[] = [];
			const call = openAICall(openai, sent);
			const descriptions = new imageVision.ImageDescriptions(() => ({
				modelRegistry,
				settings: Settings.isolated({ modelRoles: { vision: selector(openai) } }),
				localProtocolOptions: { getArtifactsDir: () => tempDir.path(), getSessionId: () => "image-scope" },
				completeImpl: call,
			}));
			const refusing = startSession({ primary: gateway, chains: {}, answer: () => CYBER_POLICY });
			const other = startSession({
				primary: openai,
				chains: {},
				answer: () => ({ content: ["answered"] }),
				keepOthers: true,
				imageDescriptions: descriptions,
			});
			vi.spyOn(imageVision, "shouldDescribeImagesForTextModel").mockReturnValue(true);
			await refuse(refusing);

			await other.live.followUp("Look at this", [{ type: "image", data: PIXEL_PNG, mimeType: "image/png" }]);
			await other.live.waitForIdle();

			expect(sent).toEqual([selector(openai)]);
		});
	});

	// A turn the hold held ends with the hold's own error, which names `cyber_policy` so nothing retries it.
	// Turn recovery must not record that error as a refusal: no request was sent and OpenAI refused nothing.
	it("turn recovery does not record a held turn's error as a refusal", async () => {
		const { gateway } = models();
		const { live, requested } = startSession({ primary: gateway, chains: {}, answer: () => CYBER_POLICY });
		await live.prompt("Review this change");
		await live.waitForIdle();
		expect(live.cyberPolicyClosure.active).toBe(true);
		const record = vi.spyOn(live.cyberPolicyClosure, "record");

		// The session's own prompt keeps the hold: its turn is held and sends nothing.
		await live.prompt("Carry on");
		await live.waitForIdle();

		expect(requested).toEqual([selector(gateway)]);
		expect(record).not.toHaveBeenCalled();
	});
});
