import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import { type AssistantMessage, type Context, type Model, streamSimple } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { createMockModel, type MockModel, type MockResponse, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { formatModelStringWithRouting, parseModelPattern } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { sendSessionUserInput } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/send-user-input-handler";
import type { Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionModelQuery } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { submitInteractiveInput } from "@oh-my-pi/pi-coding-agent/main";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	type CyberPolicyClosureApi,
	closedByCyberPolicy,
} from "@oh-my-pi/pi-coding-agent/session/cyber-policy-closure";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import * as imageVision from "@oh-my-pi/pi-coding-agent/utils/image-vision-fallback";
import * as titleGenerator from "@oh-my-pi/pi-coding-agent/utils/title-generator";

/** A 1x1 PNG, for a prompt that carries an image. */
const PIXEL_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

/**
 * OpenAI refuses a request whose content it flags for cybersecurity risk with the error code
 * `cyber_policy`. Every copy of that request sent again, on any route that reaches OpenAI, adds a
 * refusal to the organization's record, and repeated refusals can revoke its access. So the refusal
 * ends the model call, and until input from outside the root session arrives no model call of the
 * process reaches an OpenAI route (or a route the catalog cannot classify); a model of another
 * family may still take the work.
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
  gw-small:
    api: openai-responses
    baseUrl: http://127.0.0.1:3/v1
    auth: none
    models:
      - id: claude-sonnet-4-5
        name: claude-sonnet-4-5
        contextWindow: 64000
        maxTokens: 8000
`;

/**
 * A Claude model whose window cannot hold the history behind an OpenAI remote compaction of
 * `REMOTE_TURNS` turns ({@link seedRemoteCompaction}), which it cannot read, but can hold a summary of it.
 */
const SMALL_CLAUDE = { provider: "gw-small", id: "claude-sonnet-4-5" } as const;
const REMOTE_TURNS = 160;
const FACT = "COMPACTED-FACT";
const PLACEHOLDER = "Remote compaction preserved provider-native history for this session.";
const NATIVE_STATE = "opaque-native-state";

/**
 * `turns` turns of `gpt` behind an OpenAI remote compaction, as LINUX-2224's session had (786,124
 * tokens before it, 63,776 after), then one kept exchange. The last usage report is the small
 * request after the compaction, so `gpt` fits the context and a model that cannot read the
 * compaction is counted the whole history behind it.
 */
function seedRemoteCompaction(sessionManager: SessionManager, gpt: Model, turns = REMOTE_TURNS): void {
	const filler = "the quick brown fox jumps over the lazy dog. ".repeat(20);
	const reply = (text: string, input: number): AssistantMessage => ({
		role: "assistant",
		content: [{ type: "text", text }],
		api: gpt.api,
		provider: gpt.provider,
		model: gpt.id,
		stopReason: "stop",
		usage: {
			input,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: input,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
	});
	let lastId = "";
	for (let i = 0; i < turns; i++) {
		sessionManager.appendMessage({ role: "user", content: `${FACT} ${i}: ${filler}`, timestamp: Date.now() });
		lastId = sessionManager.appendMessage(reply(`reply ${i}: ${filler}`, 1_000 + i * 400));
	}
	const compactionItem = { type: "compaction", encrypted_content: NATIVE_STATE };
	sessionManager.appendCompaction(PLACEHOLDER, "Remote compaction", lastId, turns * 400, {
		method: "remote",
		preserveData: {
			openaiRemoteCompaction: {
				provider: gpt.provider,
				replacementHistory: [
					{ type: "message", role: "user", content: [{ type: "input_text", text: "retained request" }] },
					compactionItem,
				],
				compactionItem,
			},
		},
	});
	sessionManager.appendMessage({ role: "user", content: "After compaction.", timestamp: Date.now() });
	sessionManager.appendMessage(reply("Post-compaction reply.", 2_000));
}

function requestText(context: Context): string {
	return JSON.stringify(context.messages);
}

function countFacts(text: string): number {
	return text.match(new RegExp(`${FACT} \\d+`, "g"))?.length ?? 0;
}

/** A request that got past the model-call checkpoint: its route, the family of its model, its context and time. */
type Request = { route: string; family: Model["identity"]["class"]; context: Context; at: number };

const OUTSIDE = { origin: "outside" } as const;

function selector(model: Model): string {
	return `${model.provider}/${model.id}`;
}

function lastAssistant(session: AgentSession): AssistantMessage {
	const message = session.messages.findLast(entry => entry.role === "assistant");
	if (message?.role !== "assistant") throw new Error("Expected an assistant message");
	return message;
}

/** Resolves once the session tree's cyber_policy hold has ended: its cooldown runs on the session's own clock. */
function holdEnded(live: AgentSession): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	if (!live.cyberPolicyClosure.active) resolve();
	const stop = live.cyberPolicyClosure.onChange(() => {
		if (live.cyberPolicyClosure.active) return;
		stop();
		resolve();
	});
	return promise;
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
	 * `answer`; `requested` records each request that got past the model-call checkpoint, and
	 * `requests` the same with its context and time.
	 */
	function startSession(options: {
		primary: Model;
		chains: Record<string, string[]>;
		maxRetries?: number;
		answer: (model: Model, routeAttempt: number, context: Context) => MockResponse;
		tools?: AgentTool[];
		/** The parent's closure, as a subagent session receives it. */
		cyberPolicyClosure?: CyberPolicyClosureApi;
		/** Keeps an earlier session alive beside this one. */
		keepOthers?: boolean;
		/** Skills the session runs as `/skill:<name>` commands. */
		skills?: Skill[];
		/** The session's manager and extensions, when a test registers extension commands. */
		sessionManager?: SessionManager;
		extensionRunner?: ExtensionRunner;
		/** Settings over the harness's own. */
		settings?: Record<string, unknown>;
		/** Writes the history the session starts from, which the agent then reads. */
		seed?: (sessionManager: SessionManager) => void;
	}): {
		live: AgentSession;
		requested: string[];
		requests: Request[];
		fallbacks: string[];
		nextRequest: () => Promise<void>;
	} {
		const requested: string[] = [];
		const requests: Request[] = [];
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
					handler: context => {
						requested.push(route);
						requests.push({ route, family: model.identity.class, context, at: Date.now() });
						const attempt = (attempts.get(route) ?? 0) + 1;
						attempts.set(route, attempt);
						waiter?.resolve();
						return options.answer(model, attempt, context);
					},
				});
				// The checkpoint reads the family of the model it is given: the mock's must be the route's.
				expect(mock.identity.class).toBe(model.identity.class);
				mocks.set(route, mock);
			}
			return mock;
		};
		const sessionManager = options.sessionManager ?? SessionManager.inMemory();
		options.seed?.(sessionManager);
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: {
				model: options.primary,
				systemPrompt: ["Test"],
				tools: options.tools ?? [],
				messages: options.seed ? sessionManager.buildSessionContext().messages : [],
			},
			...(options.seed && { convertToLlm }),
			streamFn: (model, context, streamOptions) => streamSimple(mockFor(model), context, streamOptions),
		});
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 1,
			"retry.maxRetries": options.maxRetries ?? 3,
			"retry.modelFallback": true,
			"retry.fallbackChains": options.chains,
			...options.settings,
		});
		settings.setModelRole("default", selector(options.primary));
		const live = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry,
			cyberPolicyClosure: options.cyberPolicyClosure,
			...(options.skills && { skills: options.skills, skillsSettings: { enableSkillCommands: true } }),
			// Side turns (`runEphemeralTurn`, the idle recap) go to the same mock-API models as the agent's turns.
			sideStreamFn: (model, context, streamOptions) => streamSimple(mockFor(model), context, streamOptions),
			extensionRunner: options.extensionRunner,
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
		return { live, requested, requests, fallbacks, nextRequest };
	}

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

	// Real time: the hold's cooldown runs on the session's own clock (a few hundred ms here).
	it("waits for the hold's cooldown when every fallback is an OpenAI route, then goes on on the next one", async () => {
		const { gateway, gatewayAlias, codex } = models();
		const { live, requests, fallbacks } = startSession({
			primary: gateway,
			chains: { [selector(gateway)]: [selector(gatewayAlias), selector(codex)] },
			settings: { "retry.cyberPolicyCooldownMs": 300 },
			answer: model =>
				model.provider === gateway.provider ? CYBER_POLICY : { content: ["answered after the cooldown"] },
		});

		await live.prompt("Review this change");
		await live.waitForIdle();

		expect(requests.map(request => request.route)).toEqual([selector(gateway), selector(gatewayAlias)]);
		// The next route took the turn only once the hold's cooldown had ended.
		expect(requests[1]!.at - requests[0]!.at).toBeGreaterThanOrEqual(290);
		expect(fallbacks).toEqual([selector(gatewayAlias)]);
		expect(lastAssistant(live).stopReason).toBe("stop");
	});

	it("keeps every OpenAI route out of the walk until the hold's cooldown ends", async () => {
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
			settings: { "retry.cyberPolicyCooldownMs": 2_000 },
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

		// A prompt from outside does not end the hold; its cooldown does, and then the walk may reach OpenAI again.
		modelRegistry.clearSuppressedSelectors();
		await live.setModel(sonnet);
		requested.length = 0;
		await live.prompt("A prompt while the hold stands", OUTSIDE);
		await live.waitForIdle();
		expect(requested).toEqual([selector(sonnet), selector(opus)]);
		await holdEnded(live);
		modelRegistry.clearSuppressedSelectors();
		await live.setModel(sonnet);
		requested.length = 0;
		await live.prompt("A new request");
		await live.waitForIdle();
		expect(requested).toEqual([selector(sonnet), selector(openai), selector(opus)]);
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

	// These rows wait out a real cooldown of a few hundred ms: the closure's clock is the session's own.
	it("sends nothing for an automatic turn while the hold stands, and keeps its input", async () => {
		const { gateway } = models();
		const { live, requested } = startSession({
			primary: gateway,
			chains: {},
			settings: { "retry.cyberPolicyCooldownMs": 1_000 },
			answer: () => CYBER_POLICY,
		});
		await live.prompt("Review this change");
		await live.waitForIdle();
		expect(requested).toEqual([selector(gateway)]);

		// A background job result arrives: the session starts a turn of its own.
		await live.sendCustomMessage(
			{ customType: "test-job-result", content: "job finished", display: true },
			{ triggerTurn: true },
		);
		await live.waitForIdle();

		expect(requested).toEqual([selector(gateway)]);
		expect(lastAssistant(live).errorMessage).toContain("cyber_policy");
		expect(live.messages.some(message => message.role === "custom" && message.customType === "test-job-result")).toBe(
			true,
		);

		// The hold's cooldown ends: the next turn reaches the route again.
		await holdEnded(live);
		await live.prompt("Try another way");
		await live.waitForIdle();
		expect(requested).toEqual([selector(gateway), selector(gateway)]);
	});

	// One rule for every fallback: the failed model's cooldown ends by its time and by nothing else. No
	// input ends the hold, whoever sends it: a person, the harness, an RPC client or the daemon's prompt.
	it.each<[string, (live: AgentSession) => Promise<unknown>]>([
		["a prompt from outside", live => live.prompt("Next request", OUTSIDE)],
		["a steer from outside", live => live.steer("a client's steer", undefined, OUTSIDE).catch(() => {})],
		["a follow-up from outside", live => live.followUp("a client's follow-up", undefined, OUTSIDE).catch(() => {})],
		["a relayed user message", live => live.sendUserMessage("A person's reply", OUTSIDE)],
		[
			"a relayed custom message",
			live =>
				live.sendCustomMessage(
					{ customType: "relay-message", content: "a person's turn", display: true },
					{ triggerTurn: true, origin: "outside" },
				),
		],
		["sendUserInput from outside", live => sendSessionUserInput(live, "A person's Send", OUTSIDE)],
		["a compact from outside", live => live.compact(undefined, OUTSIDE).catch(() => {})],
		[
			"a typed submission",
			live =>
				submitInteractiveInput(
					{
						markPendingSubmissionStarted: () => true,
						finishPendingSubmission: () => {},
						showError: () => {},
						checkShutdownRequested: async () => {},
						skillCommands: new Map(),
						renderOptimisticSkillMessage: () => {},
						clearOptimisticSkillMessage: () => {},
						optimisticSkillMessagePending: false,
						restoreDroppedPrompt: () => {},
					} as never,
					live,
					{ text: "Try this", cancelled: false, started: true, origin: "outside" },
				),
		],
	])("%s does not end the hold before its cooldown", async (_label, send) => {
		const { gateway } = models();
		const { live, requested } = startSession({ primary: gateway, chains: {}, answer: () => CYBER_POLICY });
		await live.prompt("Review this change");
		await live.waitForIdle();
		expect(live.cyberPolicyClosure.active).toBe(true);

		await send(live);
		await live.waitForIdle();

		expect(live.cyberPolicyClosure.active).toBe(true);
		expect(requested).toEqual([selector(gateway)]);
	});

	it("the hold ends when its cooldown has passed, and tells its listeners", async () => {
		const { gateway } = models();
		const { live } = startSession({
			primary: gateway,
			chains: {},
			settings: { "retry.cyberPolicyCooldownMs": 200 },
			answer: () => CYBER_POLICY,
		});
		const changes: boolean[] = [];
		live.cyberPolicyClosure.onChange(() => changes.push(live.cyberPolicyClosure.active));
		await live.prompt("Review this change");
		await live.waitForIdle();
		expect(changes).toEqual([true]);

		await holdEnded(live);
		expect(live.cyberPolicyClosure.active).toBe(false);
		expect(changes).toEqual([true, false]);
	});

	it("sends no side-channel turn over the conversation to a closed route", async () => {
		const { gateway, sonnet } = models();
		const { live, requested } = startSession({
			primary: gateway,
			chains: {},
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
		// The parent's run was in flight when the closure opened: its next call is held.
		expect(parent.requested).toEqual([selector(openai)]);
		expect(lastAssistant(parent.live).errorMessage).toContain("cyber_policy");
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
		expect(lastAssistant(child.live).errorMessage).toContain("cyber_policy");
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

	// One rule for every fallback: the turn goes on in the same session on the next model of the chain.
	// A model in cooldown is passed over for the next one; when every one left is in cooldown, the turn
	// waits for the soonest to end, however long; a model whose window cannot hold the context is
	// compacted for. Each row's chain is LINUX's: an OpenAI model, then Claude.
	describe("the walk to the next model of the chain", () => {
		const COMPACTING = { "compaction.enabled": true, "compaction.methodOrder": ["soft"] };
		const REFUSED_MARKER = "REFUSED-REPLY-MARKER";

		function smallClaude(): Model {
			const model = modelRegistry.find(SMALL_CLAUDE.provider, SMALL_CLAUDE.id);
			if (!model) throw new Error("Expected the small Claude route from models.yml");
			expect(model.identity.class).toBe("anthropic");
			return model;
		}

		/** Every request after the first (the refused one) went to a route the hold leaves open. */
		function expectNoOpenAIAfterTheRefusal(requests: Request[]): void {
			expect(
				requests.slice(1).filter(request => request.family === "openai" || request.family === "unknown"),
			).toEqual([]);
		}

		function retryWaits(live: AgentSession): number[] {
			const waits: number[] = [];
			live.subscribe(event => {
				if (event.type === "auto_retry_start" && event.delayMs > 0) waits.push(event.delayMs);
			});
			return waits;
		}

		/**
		 * The compaction's summaries, which call the provider directly: each records the model it ran on.
		 * `fail` fails each one as a too-long prompt does, which no retry or other model cures.
		 */
		function stubSummaries(fail = false): Model[] {
			const summarizers: Model[] = [];
			vi.spyOn(compactionModule, "compact").mockImplementation(async (preparation, model) => {
				summarizers.push(model);
				if (fail) throw new Error("400 invalid_request_error: prompt is too long");
				return {
					summary: `SUMMARY by ${model.provider}`,
					firstKeptEntryId: preparation.firstKeptEntryId,
					tokensBefore: preparation.tokensBefore,
				};
			});
			return summarizers;
		}

		/** The summaries ran on a model the hold leaves open: none on OpenAI. */
		function expectSummariesOffOpenAI(summarizers: Model[]): void {
			expect(summarizers.length).toBeGreaterThan(0);
			expect(summarizers.filter(model => model.identity.class !== "anthropic")).toEqual([]);
		}

		it("an empty refusal in a session OpenAI compacted remotely compacts for Claude and goes on there", async () => {
			const { openai } = models();
			const claude = smallClaude();
			const summarizers = stubSummaries();
			const { live, requests, fallbacks } = startSession({
				primary: openai,
				chains: { [selector(openai)]: [selector(claude)] },
				settings: COMPACTING,
				seed: manager => seedRemoteCompaction(manager, openai),
				answer: model => (model.identity.class === "openai" ? CYBER_POLICY : { content: ["answered by Claude"] }),
			});

			await live.prompt("Go on with the proof");
			await live.waitForIdle();

			expect(requests[0]?.route).toBe(selector(openai));
			expectNoOpenAIAfterTheRefusal(requests);
			expect(fallbacks).toEqual([selector(claude)]);
			const turn = requests.at(-1);
			expect(turn?.route).toBe(selector(claude));
			const sent = requestText(turn!.context);
			expect(sent).toContain("Go on with the proof");
			expect(sent).not.toContain(NATIVE_STATE);
			expect(sent).not.toContain(PLACEHOLDER);
			expect(countFacts(sent)).toBeLessThan(REMOTE_TURNS / 2);
			expect(lastAssistant(live).stopReason).toBe("stop");
			const compaction = live.sessionManager.getBranch().findLast(entry => entry.type === "compaction");
			expect(compaction?.type === "compaction" && compaction.method).toBe("soft");
			expect(compaction?.type === "compaction" && compaction.preserveData?.openaiRemoteCompaction).toBeFalsy();
			expectSummariesOffOpenAI(summarizers);
		});

		it("a held call after a subagent's refusal compacts for Claude and goes on there", async () => {
			const { openai, codex } = models();
			const claude = smallClaude();
			const summarizers = stubSummaries();
			let child: { requested: string[] } | undefined;
			const delegate: AgentTool = {
				name: "delegate",
				label: "Delegate",
				description: "Runs a subagent",
				parameters: type({}),
				execute: async () => {
					const subagent = startSession({
						primary: codex,
						chains: {},
						answer: () => CYBER_POLICY,
						cyberPolicyClosure: parent.live.cyberPolicyClosure,
						keepOthers: true,
					});
					child = subagent;
					await subagent.live.prompt("The delegated work");
					await subagent.live.waitForIdle();
					return { content: [{ type: "text", text: "the subagent stopped" }] };
				},
			};
			const parent = startSession({
				primary: openai,
				chains: { [selector(openai)]: [selector(claude)] },
				settings: COMPACTING,
				tools: [delegate],
				seed: manager => seedRemoteCompaction(manager, openai),
				answer: (model, attempt) =>
					model.identity.class === "openai"
						? attempt === 1
							? { content: [{ type: "toolCall", name: "delegate", arguments: {} }] }
							: { content: ["answered by GPT"] }
						: { content: ["answered by Claude"] },
			});

			await parent.live.prompt("Review this change", OUTSIDE);
			await parent.live.waitForIdle();

			expect(child?.requested).toEqual([selector(codex)]);
			expect(parent.requested[0]).toBe(selector(openai));
			expectNoOpenAIAfterTheRefusal(parent.requests);
			expect(parent.requested.at(-1)).toBe(selector(claude));
			expect(lastAssistant(parent.live).stopReason).toBe("stop");
			expectSummariesOffOpenAI(summarizers);
		});

		it("a compaction that cannot bring the context under Claude's window leaves the session on GPT and ends the turn on the refusal", async () => {
			const { openai } = models();
			const claude = smallClaude();
			stubSummaries(true);
			const { live, requests, fallbacks } = startSession({
				primary: openai,
				chains: { [selector(openai)]: [selector(claude)] },
				settings: COMPACTING,
				seed: manager => seedRemoteCompaction(manager, openai),
				// Every summary call fails: no method can make the context fit.
				answer: model =>
					model.identity.class === "openai"
						? CYBER_POLICY
						: { stopReason: "error", errorMessage: "400 invalid_request_error: prompt is too long" },
			});

			await live.prompt("Go on with the proof");
			await live.waitForIdle();

			expectNoOpenAIAfterTheRefusal(requests);
			expect(fallbacks).toEqual([]);
			expect(live.model?.provider).toBe(openai.provider);
			expect(lastAssistant(live).errorMessage).toContain("cyber_policy");
			expect(live.isRetrying).toBe(false);
		});

		it("a message written while a switch is tried and rolled back stays, after the restored refusal", async () => {
			const { openai } = models();
			const claude = smallClaude();
			const note = "a note written while the switch was tried";
			const { live } = startSession({
				primary: openai,
				chains: { [selector(openai)]: [selector(claude)] },
				settings: COMPACTING,
				seed: manager => seedRemoteCompaction(manager, openai),
				answer: model => (model.identity.class === "openai" ? CYBER_POLICY : { content: ["answered by Claude"] }),
			});
			// The compaction for Claude fails, so the switch rolls back and the turn ends on the refusal; an
			// extension writes a note while it runs.
			let written = false;
			vi.spyOn(compactionModule, "compact").mockImplementation(async () => {
				if (!written) {
					written = true;
					const timestamp = Date.now();
					live.agent.appendMessage({
						role: "custom",
						customType: "test-note",
						content: note,
						display: false,
						timestamp,
					});
					live.sessionManager.appendCustomMessageEntry("test-note", note, false, undefined, undefined, timestamp);
				}
				throw new Error("400 invalid_request_error: prompt is too long");
			});

			await live.prompt("Go on with the proof");
			await live.waitForIdle();

			expect(written).toBe(true);
			const isNote = (message: { role: string; content?: unknown }) =>
				message.role === "custom" && message.content === note;
			expect(live.messages.filter(isNote)).toHaveLength(1);
			expect(live.sessionManager.buildSessionContext().messages.filter(isNote)).toHaveLength(1);
			expect(lastAssistant(live).errorMessage).toContain("cyber_policy");
		});

		it("round 3, finding 9 (rollback restores a note twice): a rolled-back switch restores a message written before it once, not twice", async () => {
			const { openai } = models();
			const claude = smallClaude();
			const note = "a note written while the walk waited";
			const { live } = startSession({
				primary: openai,
				chains: { [selector(openai)]: [selector(claude)] },
				settings: COMPACTING,
				seed: manager => seedRemoteCompaction(manager, openai),
				answer: model => (model.identity.class === "openai" ? CYBER_POLICY : { content: ["answered by Claude"] }),
			});
			// Claude cools briefly, so the walk waits, and an extension writes its note then, before the drop.
			modelRegistry.suppressSelector(selector(claude), Date.now() + 100);
			let written = false;
			live.subscribe(event => {
				if (event.type !== "auto_retry_start" || written) return;
				written = true;
				const timestamp = Date.now();
				live.agent.appendMessage({
					role: "custom",
					customType: "test-note",
					content: note,
					display: false,
					timestamp,
				});
				live.sessionManager.appendCustomMessageEntry("test-note", note, false, undefined, undefined, timestamp);
			});
			// The compaction for Claude fails, so the switch, which rebuilds the context for Claude, rolls back.
			vi.spyOn(compactionModule, "compact").mockImplementation(async () => {
				throw new Error("400 invalid_request_error: prompt is too long");
			});

			await live.prompt("Go on with the proof");
			await live.waitForIdle();

			expect(written).toBe(true);
			const isNote = (message: { role: string; content?: unknown }) =>
				message.role === "custom" && message.content === note;
			expect(live.messages.filter(isNote)).toHaveLength(1);
			expect(live.sessionManager.buildSessionContext().messages.filter(isNote)).toHaveLength(1);
			expect(lastAssistant(live).errorMessage).toContain("cyber_policy");
		});

		it("with compaction off, the fit still compacts for Claude and goes on there", async () => {
			const { openai } = models();
			const claude = smallClaude();
			const summarizers = stubSummaries();
			const { live, requests, fallbacks } = startSession({
				primary: openai,
				chains: { [selector(openai)]: [selector(claude)] },
				settings: { "compaction.enabled": false, "compaction.methodOrder": ["soft"] },
				seed: manager => seedRemoteCompaction(manager, openai),
				answer: model => (model.identity.class === "openai" ? CYBER_POLICY : { content: ["answered by Claude"] }),
			});

			await live.prompt("Go on with the proof");
			await live.waitForIdle();

			expectNoOpenAIAfterTheRefusal(requests);
			expect(fallbacks).toEqual([selector(claude)]);
			expect(countFacts(requestText(requests.at(-1)!.context))).toBeLessThan(REMOTE_TURNS / 2);
			expect(lastAssistant(live).stopReason).toBe("stop");
			expectSummariesOffOpenAI(summarizers);
		});

		it("a refusal while Claude is in cooldown waits for the cooldown to end and then goes on on Claude", async () => {
			const { openai, sonnet } = models();
			const { live, requests, fallbacks } = startSession({
				primary: openai,
				chains: { [selector(openai)]: [selector(sonnet)] },
				answer: model => (model.identity.class === "openai" ? CYBER_POLICY : { content: ["answered by Claude"] }),
			});
			const waits = retryWaits(live);
			// Another failure (a subagent's timed-out Claude call) put Claude in cooldown: shortened here.
			const cooldownEnd = Date.now() + 300;
			modelRegistry.suppressSelector(selector(sonnet), cooldownEnd);

			await live.prompt("Review this change");
			await live.waitForIdle();

			expect(requests.map(request => request.route)).toEqual([selector(openai), selector(sonnet)]);
			expect(requests[1]!.at).toBeGreaterThanOrEqual(cooldownEnd - 5);
			expect(waits.some(delay => delay <= 300)).toBe(true);
			expect(fallbacks).toEqual([selector(sonnet)]);
			expect(lastAssistant(live).stopReason).toBe("stop");
		});

		it("a model in cooldown is passed over for the next model of the chain, with no wait", async () => {
			const { openai, sonnet, opus } = models();
			const { live, requests, fallbacks } = startSession({
				primary: openai,
				chains: { [selector(openai)]: [selector(sonnet), selector(opus)] },
				answer: model =>
					model.identity.class === "openai" ? CYBER_POLICY : { content: [`answered by ${model.id}`] },
			});
			const waits = retryWaits(live);
			modelRegistry.suppressSelector(selector(sonnet), Date.now() + 6 * 60 * 60 * 1000);

			await live.prompt("Review this change");
			await live.waitForIdle();

			expect(requests.map(request => request.route)).toEqual([selector(openai), selector(opus)]);
			expect(waits).toEqual([]);
			expect(fallbacks).toEqual([selector(opus)]);
		});

		it("does not wait for a cooldown that ends after retry.maxDelayMs: the turn ends naming it, with no request", async () => {
			const { openai, sonnet } = models();
			const { live, requests } = startSession({
				primary: openai,
				chains: { [selector(openai)]: [selector(sonnet)] },
				settings: { "retry.maxDelayMs": 50 },
				answer: model => (model.identity.class === "openai" ? CYBER_POLICY : { content: ["answered by Claude"] }),
			});
			const cooldownEnd = Date.now() + 300;
			modelRegistry.suppressSelector(selector(sonnet), cooldownEnd);

			await live.prompt("Review this change");
			await live.waitForIdle();

			expect(requests.map(request => request.route)).toEqual([selector(openai)]);
			const ended = lastAssistant(live);
			expect(ended.stopReason).toBe("error");
			expect(ended.errorMessage).toContain(selector(sonnet));
			expect(ended.errorMessage).toContain(new Date(cooldownEnd).toISOString());
			expect(live.isRetrying).toBe(false);
		});

		it("a 503 whose only fallback is in cooldown waits for it too", async () => {
			const { gateway, sonnet } = models();
			const { live, requests } = startSession({
				primary: gateway,
				chains: { [selector(gateway)]: [selector(sonnet)] },
				maxRetries: 0,
				answer: model => (model.provider === gateway.provider ? OVERLOADED : { content: ["answered by Claude"] }),
			});
			const cooldownEnd = Date.now() + 300;
			modelRegistry.suppressSelector(selector(sonnet), cooldownEnd);

			await live.prompt("Review this change");
			await live.waitForIdle();

			expect(requests.map(request => request.route)).toEqual([selector(gateway), selector(sonnet)]);
			expect(requests[1]!.at).toBeGreaterThanOrEqual(cooldownEnd - 5);
			expect(lastAssistant(live).stopReason).toBe("stop");
		});

		it("an abort during the wait ends the turn and sends nothing", async () => {
			const { openai, sonnet } = models();
			const { live, requests } = startSession({
				primary: openai,
				chains: { [selector(openai)]: [selector(sonnet)] },
				answer: model => (model.identity.class === "openai" ? CYBER_POLICY : { content: ["answered by Claude"] }),
			});
			live.subscribe(event => {
				if (event.type === "auto_retry_start" && event.delayMs > 0) live.abortRetry();
			});
			const cooldownEnd = Date.now() + 500;
			modelRegistry.suppressSelector(selector(sonnet), cooldownEnd);

			await live.prompt("Review this change");
			await live.waitForIdle();
			// Real time: nothing is sent once the cooldown has ended either.
			await Bun.sleep(Math.max(0, cooldownEnd - Date.now()) + 50);

			expect(requests.map(request => request.route)).toEqual([selector(openai)]);
			expect(live.isRetrying).toBe(false);
		});

		it("a candidate that is in cooldown and does not fit is waited for and then compacted for", async () => {
			const { openai } = models();
			const claude = smallClaude();
			const summarizers = stubSummaries();
			const { live, requests, fallbacks } = startSession({
				primary: openai,
				chains: { [selector(openai)]: [selector(claude)] },
				settings: COMPACTING,
				seed: manager => seedRemoteCompaction(manager, openai),
				answer: model => (model.identity.class === "openai" ? CYBER_POLICY : { content: ["answered by Claude"] }),
			});
			const cooldownEnd = Date.now() + 300;
			modelRegistry.suppressSelector(selector(claude), cooldownEnd);

			await live.prompt("Go on with the proof");
			await live.waitForIdle();

			expectNoOpenAIAfterTheRefusal(requests);
			expect(requests[1]!.at).toBeGreaterThanOrEqual(cooldownEnd - 5);
			expect(fallbacks).toEqual([selector(claude)]);
			expectSummariesOffOpenAI(summarizers);
			expect(countFacts(requestText(requests.at(-1)!.context))).toBeLessThan(REMOTE_TURNS / 2);
			expect(lastAssistant(live).stopReason).toBe("stop");
		});

		it.each([
			["streams a tool call", [{ type: "toolCall", name: "probe", arguments: { marker: REFUSED_MARKER } }]],
			["shows text", [`${REFUSED_MARKER} partial answer`]],
		] as const)(
			"a refused reply that %s goes on on Claude with the reply dropped, also after a resume",
			async (_label, content) => {
				const { openai, sonnet } = models();
				const executed: string[] = [];
				const probe: AgentTool = {
					name: "probe",
					label: "Probe",
					description: "Records a call",
					parameters: type({ "marker?": "string" }),
					execute: async id => {
						executed.push(id);
						return { content: [{ type: "text", text: "probed" }] };
					},
				};
				const dir = TempDir.createSync("@pi-cyber-policy-resume-");
				try {
					const sessionManager = SessionManager.create(dir.path(), dir.path());
					const { live, requests, fallbacks } = startSession({
						primary: openai,
						chains: { [selector(openai)]: [selector(sonnet)] },
						tools: [probe],
						sessionManager,
						answer: model =>
							model.identity.class === "openai"
								? { content: [...content], stopReason: "error", errorMessage: CYBER_POLICY.errorMessage }
								: { content: ["answered by Claude"] },
					});

					await live.prompt("Review this change");
					await live.waitForIdle();

					expect(requests.map(request => request.route)).toEqual([selector(openai), selector(sonnet)]);
					expect(fallbacks).toEqual([selector(sonnet)]);
					expect(executed).toEqual([]);
					const sent = requestText(requests[1]!.context);
					expect(sent).not.toContain(REFUSED_MARKER);
					expect(sent).not.toContain("before the tool could run");
					expect(lastAssistant(live).stopReason).toBe("stop");

					await sessionManager.flush();
					const file = sessionManager.getSessionFile();
					if (!file) throw new Error("Expected a session file");
					const resumed = JSON.stringify((await SessionManager.open(file)).buildSessionContext().messages);
					expect(resumed).not.toContain(REFUSED_MARKER);
					expect(resumed).not.toContain("before the tool could run");
					expect(resumed).toContain("answered by Claude");
				} finally {
					dir.removeSync();
				}
			},
		);

		it("an extension reads the hold: true for GPT until its cooldown ends, false for Claude throughout", async () => {
			const { openai, sonnet } = models();
			const seen: { gpt: boolean; claude: boolean }[] = [];
			const sessionManager = SessionManager.inMemory();
			const runtime = new ExtensionRuntime();
			const extension = await loadExtensionFromFactory(
				pi => {
					pi.registerCommand("probe", {
						handler: async (_args, ctx) => {
							seen.push({
								gpt: ctx.models.heldByCyberPolicy(openai),
								claude: ctx.models.heldByCyberPolicy(sonnet),
							});
						},
					});
				},
				process.cwd(),
				new EventBus(),
				runtime,
				"hold-probe",
			);
			const extensionRunner = new ExtensionRunner(
				[extension],
				runtime,
				process.cwd(),
				sessionManager,
				modelRegistry,
			);
			const { live } = startSession({
				primary: openai,
				chains: { [selector(openai)]: [selector(sonnet)] },
				settings: { "retry.cyberPolicyCooldownMs": 1_000 },
				answer: model => (model.identity.class === "openai" ? CYBER_POLICY : { content: ["answered by Claude"] }),
				sessionManager,
				extensionRunner,
			});
			extensionRunner.initialize(
				{} as Parameters<ExtensionRunner["initialize"]>[0],
				{ getModel: () => live.model } as Parameters<ExtensionRunner["initialize"]>[1],
			);

			await live.prompt("/probe");
			await live.prompt("Review this change");
			await live.waitForIdle();
			// Input from outside does not end the hold.
			await live.prompt("/probe", OUTSIDE);
			await holdEnded(live);
			await live.prompt("/probe");

			expect(seen).toEqual([
				{ gpt: false, claude: false },
				{ gpt: true, claude: false },
				{ gpt: false, claude: false },
			]);
		});
	});

	describe("one rule for every fallback: a cooldown, then the return", () => {
		/** Moves the clock past every cooldown a test sets (ten minutes on). */
		function passTheCooldowns(): void {
			const realNow = Date.now.bind(Date);
			vi.spyOn(Date, "now").mockImplementation(() => realNow() + 10 * 60_000);
		}

		it("chains that name each other end the turn once each model failed in it", async () => {
			const { sonnet, opus } = models();
			const { live, requested, fallbacks } = startSession({
				primary: sonnet,
				chains: { [selector(sonnet)]: [selector(opus)], [selector(opus)]: [selector(sonnet)] },
				maxRetries: 0,
				answer: () => OVERLOADED,
			});

			await live.prompt("Review this change");
			await live.waitForIdle();

			// Sonnet failed, so Opus took the turn; Opus failed, and the walk from Opus does not go back to
			// Sonnet in the same turn, cooldown or not: the turn ends.
			expect(requested).toEqual([selector(sonnet), selector(opus)]);
			expect(fallbacks).toEqual([selector(opus)]);
			expect(lastAssistant(live).stopReason).toBe("error");
		});

		it("a classifier refusal's fallback returns to the primary at the first prompt after its cooldown", async () => {
			const { sonnet, opus } = models();
			let refuse = true;
			const { live, requested, fallbacks } = startSession({
				primary: sonnet,
				chains: { [selector(sonnet)]: [selector(opus)] },
				answer: model =>
					refuse && model.id === sonnet.id
						? {
								stopReason: "error",
								stopDetails: { type: "refusal", category: "cyber", explanation: "Declined." },
								errorMessage: "Refusal (cyber): Declined.",
							}
						: { content: [`answered by ${selector(model)}`] },
			});

			await live.prompt("Review this change");
			await live.waitForIdle();
			expect(fallbacks).toEqual([selector(opus)]);
			expect(live.model?.id).toBe(opus.id);
			refuse = false;

			// Inside the refused model's cooldown the session stays on the fallback.
			requested.length = 0;
			await live.prompt("A second request");
			await live.waitForIdle();
			expect(requested).toEqual([selector(opus)]);

			// Once it ends, the next prompt returns there by itself.
			passTheCooldowns();
			requested.length = 0;
			await live.prompt("A third request");
			await live.waitForIdle();
			expect(requested).toEqual([selector(sonnet)]);
			expect(live.model?.id).toBe(sonnet.id);
		});

		it("an overloaded primary's fallback returns to it at the first prompt after its cooldown, and not before", async () => {
			const { sonnet, opus } = models();
			let overloaded = true;
			const { live, requested } = startSession({
				primary: sonnet,
				chains: { [selector(sonnet)]: [selector(opus)] },
				maxRetries: 0,
				answer: model =>
					overloaded && model.id === sonnet.id ? OVERLOADED : { content: [`answered by ${selector(model)}`] },
			});

			await live.prompt("Review this change");
			await live.waitForIdle();
			overloaded = false;
			requested.length = 0;
			await live.prompt("A prompt inside the cooldown", OUTSIDE);
			await live.waitForIdle();
			expect(requested).toEqual([selector(opus)]);

			passTheCooldowns();
			requested.length = 0;
			await live.prompt("A prompt after it");
			await live.waitForIdle();
			expect(requested).toEqual([selector(sonnet)]);
		});

		it("a message written while the walk waits for a cooldown stays in the turn and on the branch", async () => {
			const { openai, sonnet } = models();
			const { live, requested } = startSession({
				primary: openai,
				chains: { [selector(openai)]: [selector(sonnet)] },
				answer: model => (model.identity.class === "openai" ? CYBER_POLICY : { content: ["answered by Claude"] }),
			});
			modelRegistry.suppressSelector(selector(sonnet), Date.now() + 200);
			const note = "a note an extension wrote during the wait";
			let written = false;
			live.subscribe(event => {
				// The first retry notice is the walk's wait for Claude's cooldown.
				if (event.type !== "auto_retry_start" || written) return;
				written = true;
				const timestamp = Date.now();
				live.agent.appendMessage({
					role: "custom",
					customType: "test-note",
					content: note,
					display: false,
					timestamp,
				});
				live.sessionManager.appendCustomMessageEntry("test-note", note, false, undefined, undefined, timestamp);
			});

			await live.prompt("Review this change");
			await live.waitForIdle();

			expect(requested).toEqual([selector(openai), selector(sonnet)]);
			expect(lastAssistant(live).stopReason).toBe("stop");
			const isNote = (message: { role: string; content?: unknown }) =>
				message.role === "custom" && message.content === note;
			// The refused reply left the turn; the note did not, in the live context or on the branch.
			expect(live.messages.filter(isNote)).toHaveLength(1);
			const stored = live.sessionManager.buildSessionContext().messages;
			expect(stored.filter(isNote)).toHaveLength(1);
			expect(stored.filter(message => message.role === "assistant" && message.stopReason === "error")).toEqual([]);
		});

		it("an extension reads each model's cooldown end from the session: the hold's and the registry's, whichever is later", async () => {
			const { openai, sonnet } = models();
			const seen: { gpt: number | undefined; claude: number | undefined }[] = [];
			const sessionManager = SessionManager.inMemory();
			const runtime = new ExtensionRuntime();
			const extension = await loadExtensionFromFactory(
				pi => {
					pi.registerCommand("probe", {
						handler: async (_args, ctx) => {
							seen.push({ gpt: ctx.models.cooldownUntil(openai), claude: ctx.models.cooldownUntil(sonnet) });
						},
					});
				},
				process.cwd(),
				new EventBus(),
				runtime,
				"cooldown-probe",
			);
			const extensionRunner = new ExtensionRunner(
				[extension],
				runtime,
				process.cwd(),
				sessionManager,
				modelRegistry,
			);
			const { live } = startSession({
				primary: openai,
				chains: { [selector(openai)]: [selector(sonnet)] },
				settings: { "retry.cyberPolicyCooldownMs": 60 * 60 * 1000 },
				answer: model => (model.identity.class === "openai" ? CYBER_POLICY : { content: ["answered by Claude"] }),
				sessionManager,
				extensionRunner,
			});
			extensionRunner.initialize(
				{} as Parameters<ExtensionRunner["initialize"]>[0],
				{ getModel: () => live.model } as Parameters<ExtensionRunner["initialize"]>[1],
			);

			await live.prompt("/probe");
			await live.prompt("Review this change");
			await live.waitForIdle();
			await live.prompt("/probe");

			const holdEnd = live.cyberPolicyClosure.endsAt;
			const registryEnd = modelRegistry.selectorSuppressedUntil(selector(openai));
			expect(holdEnd).toBeGreaterThan(Date.now());
			expect(registryEnd).toBeGreaterThan(Date.now());
			expect(seen).toEqual([
				{ gpt: undefined, claude: undefined },
				{ gpt: Math.max(holdEnd!, registryEnd!), claude: undefined },
			]);
		});

		it("a turn whose model is in its cooldown starts at once on the first model of its chain that is not", async () => {
			const { sonnet, opus, openai } = models();
			const { live, requests } = startSession({
				primary: sonnet,
				chains: { [selector(sonnet)]: [selector(opus), selector(openai)] },
				answer: model => ({ content: [`answered by ${selector(model)}`] }),
			});
			// Cooldowns a failure of each left, as the walk records them.
			modelRegistry.suppressSelector(selector(sonnet), Date.now() + 60 * 60 * 1000);
			modelRegistry.suppressSelector(selector(opus), Date.now() + 60 * 60 * 1000);
			const startedAt = Date.now();

			await live.prompt("Review this change");
			await live.waitForIdle();

			expect(requests.map(request => request.route)).toEqual([selector(openai)]);
			expect(requests[0]!.at - startedAt).toBeLessThan(1_000);
			expect(lastAssistant(live).stopReason).toBe("stop");
		});

		it("a turn whose every model is in its cooldown waits for the soonest to end and starts there", async () => {
			const { sonnet, opus } = models();
			const { live, requests } = startSession({
				primary: sonnet,
				chains: { [selector(sonnet)]: [selector(opus)] },
				answer: model => ({ content: [`answered by ${selector(model)}`] }),
			});
			const opusEnd = Date.now() + 200;
			const sonnetEnd = Date.now() + 60 * 60 * 1000;
			modelRegistry.suppressSelector(selector(sonnet), sonnetEnd);
			modelRegistry.suppressSelector(selector(opus), opusEnd);

			await live.prompt("Review this change");
			await live.waitForIdle();

			// Nothing went out before Opus's cooldown ended, and nothing went to Sonnet, still in its own.
			expect(requests.map(request => request.route)).toEqual([selector(opus)]);
			expect(requests[0]!.at).toBeGreaterThanOrEqual(opusEnd - 5);
			expect(lastAssistant(live).stopReason).toBe("stop");
		});

		/** A session on C of the chain A (Sonnet) → B (Opus) → C (GPT-5.5), reached by A's 503 while B cooled. */
		async function onTheLastModel() {
			const { sonnet, opus, openai } = models();
			const run = startSession({
				primary: sonnet,
				chains: { [selector(sonnet)]: [selector(opus), selector(openai)] },
				maxRetries: 0,
				answer: model => (model.id === sonnet.id ? OVERLOADED : { content: [`answered by ${selector(model)}`] }),
			});
			modelRegistry.suppressSelector(selector(opus), Date.now() + 100);
			await run.live.prompt("Reach the last model of the chain");
			await run.live.waitForIdle();
			expect(run.requests.map(request => request.route)).toEqual([selector(sonnet), selector(openai)]);
			await Bun.sleep(150);
			run.requests.length = 0;
			return { ...run, sonnet, opus, openai };
		}

		it("a turn on the last model of its chain, cooling, starts at once on the first free model from the chain's start", async () => {
			const { live, requests, opus, openai } = await onTheLastModel();
			// A (Sonnet) is in the cooldown its 503 left, C (GPT-5.5) in one of its own; B (Opus) is free.
			modelRegistry.suppressSelector(selector(openai), Date.now() + 60 * 60 * 1000);
			const startedAt = Date.now();

			await live.prompt("A later request");
			await live.waitForIdle();

			expect(requests.map(request => request.route)).toEqual([selector(opus)]);
			expect(requests[0]!.at - startedAt).toBeLessThan(1_000);
		});

		it("a turn on the last model of its chain waits for the soonest cooldown of the whole chain when every model is cooling", async () => {
			const { live, requests, opus, openai } = await onTheLastModel();
			const opusEnd = Date.now() + 200;
			modelRegistry.suppressSelector(selector(opus), opusEnd);
			modelRegistry.suppressSelector(selector(openai), Date.now() + 60 * 60 * 1000);

			await live.prompt("A later request");
			await live.waitForIdle();

			expect(requests.map(request => request.route)).toEqual([selector(opus)]);
			expect(requests[0]!.at).toBeGreaterThanOrEqual(opusEnd - 5);
		});

		it("a turn start whose soonest cooldown has ended while the hold still reads as held waits on a timer, not in a loop", async () => {
			const { openai, codex } = models();
			// A subagent's mirror of the hold: its end is past, but the notice of it comes a moment later.
			let held = true;
			let reads = 0;
			const endedAt = Date.now() - 1;
			const listeners = new Set<() => void>();
			const closure: CyberPolicyClosureApi = {
				get active() {
					reads++;
					// Ends a spin that never yields, so the test reports it instead of hanging.
					if (reads > 20_000) held = false;
					return held;
				},
				get endsAt() {
					return held ? endedAt : undefined;
				},
				isClosed(model) {
					return this.active && model !== undefined && closedByCyberPolicy(model);
				},
				record() {},
				onChange(listener) {
					listeners.add(listener);
					return () => {
						listeners.delete(listener);
					};
				},
			};
			setTimeout(() => {
				held = false;
				for (const listener of listeners) listener();
			}, 60);
			const { live, requests } = startSession({
				primary: openai,
				chains: { [selector(openai)]: [selector(codex)] },
				cyberPolicyClosure: closure,
				answer: model => ({ content: [`answered by ${selector(model)}`] }),
			});

			await live.prompt("Review this change");
			await live.waitForIdle();

			expect(reads).toBeLessThan(2_000);
			expect(requests.length).toBe(1);
			expect(lastAssistant(live).stopReason).toBe("stop");
		});

		it("an extension's fallback is cooled and returned from by the session: recordFallback", async () => {
			const { sonnet, opus } = models();
			const sessionManager = SessionManager.inMemory();
			const runtime = new ExtensionRuntime();
			const extension = await loadExtensionFromFactory(
				pi => {
					pi.registerCommand("leave-sonnet", {
						handler: async (_args, ctx) => {
							ctx.models.recordFallback(sonnet, { reason: "Refusal (cyber): Declined after text." });
						},
					});
				},
				process.cwd(),
				new EventBus(),
				runtime,
				"fallback-recorder",
			);
			const extensionRunner = new ExtensionRunner(
				[extension],
				runtime,
				process.cwd(),
				sessionManager,
				modelRegistry,
			);
			const { live, requested } = startSession({
				primary: sonnet,
				chains: { [selector(sonnet)]: [selector(opus)] },
				answer: model => ({ content: [`answered by ${selector(model)}`] }),
				sessionManager,
				extensionRunner,
			});
			extensionRunner.initialize(
				{} as Parameters<ExtensionRunner["initialize"]>[0],
				{ getModel: () => live.model } as Parameters<ExtensionRunner["initialize"]>[1],
			);

			// The extension moves the session off Sonnet, as pi-legion does after a refusal that came after text.
			await live.setModel(opus);
			await live.prompt("/leave-sonnet");
			expect(modelRegistry.selectorSuppressedUntil(selector(sonnet))).toBeGreaterThan(Date.now());

			await live.prompt("A request inside Sonnet's cooldown");
			await live.waitForIdle();
			expect(requested).toEqual([selector(opus)]);

			passTheCooldowns();
			requested.length = 0;
			await live.prompt("A request after it");
			await live.waitForIdle();
			expect(requested).toEqual([selector(sonnet)]);
			expect(live.model?.id).toBe(sonnet.id);
		});

		/** An extension whose `/record` command runs `record` with its `ctx.models`; `bind` wires it to the session. */
		async function recorder(record: (models: ExtensionModelQuery) => void) {
			const sessionManager = SessionManager.inMemory();
			const runtime = new ExtensionRuntime();
			const extension = await loadExtensionFromFactory(
				pi => {
					pi.registerCommand("record", {
						handler: async (_args, ctx) => {
							record(ctx.models);
						},
					});
				},
				process.cwd(),
				new EventBus(),
				runtime,
				"fallback-recorder",
			);
			const extensionRunner = new ExtensionRunner(
				[extension],
				runtime,
				process.cwd(),
				sessionManager,
				modelRegistry,
			);
			const bind = (live: AgentSession) =>
				extensionRunner.initialize(
					{} as Parameters<ExtensionRunner["initialize"]>[0],
					{ getModel: () => live.model } as Parameters<ExtensionRunner["initialize"]>[1],
				);
			return { sessionManager, extensionRunner, bind };
		}

		it("round 3, finding 1 (an extension's setModel loses the return target and saves the fallback as the default): an extension's switch after a host fallback keeps the return to the session's own primary, and never saves the fallback as its default", async () => {
			const { sonnet, opus, openai } = models();
			// A (Sonnet) fails, the host moves the session to B (Opus); then the extension moves it to C
			// (GPT-5.5) after B fails, and records that.
			const ext = await recorder(models => models.recordFallback(opus, { reason: "503 overloaded" }));
			const { live, requested } = startSession({
				primary: sonnet,
				chains: { [selector(sonnet)]: [selector(opus)] },
				maxRetries: 0,
				answer: (model, attempt) => (model.id === sonnet.id && attempt === 1 ? OVERLOADED : { content: ["ok"] }),
				sessionManager: ext.sessionManager,
				extensionRunner: ext.extensionRunner,
			});
			ext.bind(live);
			await live.prompt("Fail on Sonnet");
			await live.waitForIdle();
			expect(requested).toEqual([selector(sonnet), selector(opus)]);

			await live.setModel(openai);
			await live.prompt("/record");
			// A resume reads the stored default: the session's own model, not the fallback.
			expect(live.sessionManager.buildSessionContext().models.default).toBe(selector(sonnet));

			passTheCooldowns();
			requested.length = 0;
			await live.prompt("A request after the cooldowns");
			await live.waitForIdle();
			expect(requested).toEqual([selector(sonnet)]);
		});

		it("round 3, finding 2 (recordFallback compares no route): an extension's move between two upstream routes of one model records the return to the route it left", async () => {
			authStorage.keys.setRuntime("openrouter", "openrouter-test-key");
			const glm = getBundledModel("openrouter", "z-ai/glm-4.7");
			if (!glm) throw new Error("Expected the bundled OpenRouter model to exist");
			const cerebras = parseModelPattern("openrouter/z-ai/glm-4.7@cerebras", [glm]).model;
			const chutes = parseModelPattern("openrouter/z-ai/glm-4.7@chutes", [glm]).model;
			if (!cerebras || !chutes) throw new Error("Expected the routed OpenRouter models to resolve");
			const ext = await recorder(models => models.recordFallback(cerebras, { reason: "500 upstream is unwell" }));
			const { live } = startSession({
				primary: cerebras,
				chains: {},
				answer: () => ({ content: ["ok"] }),
				sessionManager: ext.sessionManager,
				extensionRunner: ext.extensionRunner,
			});
			ext.bind(live);

			await live.setModel(chutes);
			await live.prompt("/record");
			expect(modelRegistry.selectorSuppressedUntil(formatModelStringWithRouting(cerebras))).toBeGreaterThan(
				Date.now(),
			);

			passTheCooldowns();
			await live.prompt("A request after the cooldown");
			await live.waitForIdle();
			expect(live.model && formatModelStringWithRouting(live.model)).toBe(formatModelStringWithRouting(cerebras));
		});

		it("round 3, finding 11 (a recorded fallback shortens a longer cooldown): recording an extension's fallback never shortens a cooldown the model already has", async () => {
			const { sonnet, opus } = models();
			const ext = await recorder(models => models.recordFallback(opus, { reason: "503 overloaded" }));
			const { live } = startSession({
				primary: sonnet,
				chains: {},
				answer: () => ({ content: ["ok"] }),
				sessionManager: ext.sessionManager,
				extensionRunner: ext.extensionRunner,
			});
			ext.bind(live);
			// The provider's own cooldown on Opus, an hour long.
			const providerEnd = Date.now() + 60 * 60 * 1000;
			modelRegistry.suppressSelector(selector(opus), providerEnd);

			await live.prompt("/record");

			expect(modelRegistry.selectorSuppressedUntil(selector(opus))).toBe(providerEnd);
		});

		it("round 3, finding 6 (the return ignores the abort and overrides a person's choice): the return to the primary does not override a model chosen while its key was being read", async () => {
			const { sonnet, opus, openai } = models();
			const { live, requested } = startSession({
				primary: sonnet,
				chains: { [selector(sonnet)]: [selector(opus)] },
				maxRetries: 0,
				answer: (model, attempt) => (model.id === sonnet.id && attempt === 1 ? OVERLOADED : { content: ["ok"] }),
			});
			await live.prompt("Fail on Sonnet");
			await live.waitForIdle();
			expect(live.model?.id).toBe(opus.id);

			passTheCooldowns();
			// The key read of the return to Sonnet waits; the user picks GPT-5.5 meanwhile.
			const keyRead = Promise.withResolvers<string>();
			const readStarted = Promise.withResolvers<void>();
			const getApiKey = modelRegistry.getApiKey.bind(modelRegistry);
			vi.spyOn(modelRegistry, "getApiKey").mockImplementation((model, ...rest) => {
				if (model.id !== sonnet.id) return getApiKey(model, ...rest);
				readStarted.resolve();
				return keyRead.promise;
			});
			requested.length = 0;
			const prompt = live.prompt("A request after the cooldown");
			await readStarted.promise;
			await live.setModel(openai);
			keyRead.resolve("anthropic-test-key");
			await prompt;
			await live.waitForIdle();

			expect(live.model?.id).toBe(openai.id);
			expect(requested).toEqual([selector(openai)]);
		});
	});
});
