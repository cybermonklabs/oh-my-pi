/**
 * The rows of LINUX-2309's `c-member-tests`: one model router chooses each model of a session, by the
 * one rule for every fallback. A model that fails a turn takes a fixed cooldown, the turn goes on on
 * the next model of its chain that is not cooling, and the session returns to its own model at the
 * first turn after that cooldown ends. OpenAI's `cyber_policy` refusal is one case: it cools every
 * OpenAI route for `retry.cyberPolicyCooldownMs`, and no request goes to one meanwhile. A turn waits
 * for a cooling model only while the soonest cooldown ends within `retry.maxDelayMs`.
 *
 * Rows (a) to (g) and (i) run on a chain openai/gpt-6.2-sol -> anthropic/claude-opus-5-5 unless a row
 * names another; rows `round 4, finding N` hold the findings of the fourth review of the member
 * (d7d62f1e). Each request reaches a mock of the route it names; `requests` records them in order.
 * The tests use only interfaces sami's tip has, so each row fails there for its behavior. A row that
 * waits for a cooldown runs on the real clock, since the router waits on real timers: each such
 * cooldown is a few hundred milliseconds, and a short sleep after it shows that nothing more is sent.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import { type AssistantMessage, type Context, Effort, type Model } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import {
	formatModelStringWithRouting,
	parseModelPattern,
	resolveModelOverrideWithAuthFallback,
	resolveSessionModelSelector,
} from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	type CreateAgentSessionOptions,
	createAgentSession,
	type ExtensionFactory,
} from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { modelSupportsEffortCeiling } from "@oh-my-pi/pi-tui/thinking";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

function bundled(provider: string, id: string): Model {
	const model = getBundledModel(provider, id);
	if (!model) throw new Error(`Expected the bundled model ${provider}/${id}`);
	return model;
}

function route(model: Model): string {
	return `${model.provider}/${model.id}`;
}

const SOL_ROUTE = "openai/gpt-6.2-sol";
const OPUS_ROUTE = "anthropic/claude-opus-5-5";
// Resolved once the registry exists (`beforeAll`): an older catalog (sami's tip) has no gpt-6.2-sol, so
// the rows' models.yml declares it there, and a model a row reads but the catalog lacks fails that row only.
let SOL: Model;
let OPUS: Model;
let SONNET: Model;
let OPUS_4_5: Model;
let MINI: Model;

const CYBER_POLICY: MockResponse = {
	stopReason: "error",
	errorMessage:
		"cyber_policy: This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request.",
};
const OVERLOADED: MockResponse = {
	stopReason: "error",
	errorMessage: "503 Service Unavailable: the server is overloaded",
};
const OK: MockResponse = { content: ["ok"] };

// A Claude route whose window cannot hold the history behind an OpenAI remote compaction, but holds a summary of it.
const MODELS_YML = `providers:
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
// GPT-6.2 Sol as models.yml declares it where the catalog has no such model.
const SOL_YML = `  openai:
    baseUrl: http://127.0.0.1:4/v1
    api: openai-responses
    auth: apiKey
    apiKey: openai-test-key
    models:
      - id: gpt-6.2-sol
        name: GPT-6.2 Sol
        reasoning: true
        input: [text, image]
        contextWindow: 922000
        maxTokens: 128000
`;
const REMOTE_TURNS = 160;
const FACT = "COMPACTED-FACT";
const PLACEHOLDER = "Remote compaction preserved provider-native history for this session.";
const NATIVE_STATE = "opaque-native-state";

/** `turns` turns of `gpt`: user requests that each carry a numbered fact, and `gpt`'s replies. Returns the last id. */
function seedTurns(sessionManager: SessionManager, gpt: Model, turns = REMOTE_TURNS): string {
	const filler = "the quick brown fox jumps over the lazy dog. ".repeat(20);
	let lastId = "";
	for (let i = 0; i < turns; i++) {
		sessionManager.appendMessage({ role: "user", content: `${FACT} ${i}: ${filler}`, timestamp: Date.now() });
		lastId = sessionManager.appendMessage(gptReply(gpt, `reply ${i}: ${filler}`, 1_000 + i * 400));
	}
	return lastId;
}

function gptReply(gpt: Model, text: string, input: number): AssistantMessage {
	return {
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
	};
}

/** `turns` turns of `gpt` behind an OpenAI remote compaction, as LINUX-2224's session had, then one kept exchange. */
function seedRemoteCompaction(sessionManager: SessionManager, gpt: Model, turns = REMOTE_TURNS): void {
	const lastId = seedTurns(sessionManager, gpt, turns);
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
	sessionManager.appendMessage(gptReply(gpt, "Post-compaction reply.", 2_000));
}

type Request = { route: string; family: Model["identity"]["class"]; context: Context; at: number };

function lastAssistant(session: AgentSession): AssistantMessage {
	const message = session.messages.findLast(entry => entry.role === "assistant");
	if (message?.role !== "assistant") throw new Error("Expected an assistant message");
	return message;
}

function routesOf(requests: readonly Request[]): string[] {
	return requests.map(request => request.route);
}

/** No request after the first (the refused one) reached a route the `cyber_policy` hold closes. */
function expectNoOpenAIAfterTheRefusal(requests: readonly Request[]): void {
	expect(requests.slice(1).filter(request => request.family === "openai" || request.family === "unknown")).toEqual([]);
}

/** Moves the clock past every cooldown a row sets (ten minutes on). */
function passTheCooldowns(): void {
	const realNow = Date.now.bind(Date);
	vi.spyOn(Date, "now").mockImplementation(() => realNow() + 10 * 60_000);
}

async function turn(session: AgentSession, text: string, options?: { origin: "outside" }): Promise<void> {
	await session.prompt(text, options);
	await session.waitForIdle();
}

describe("c-member-tests rows: one router chooses each model of a session", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession | undefined;

	beforeAll(() => {
		tempDir = TempDir.createSync("@pi-model-router-rows-");
		fs.writeFileSync(
			path.join(tempDir.path(), "models.yml"),
			getBundledModel("openai", "gpt-6.2-sol") ? MODELS_YML : MODELS_YML + SOL_YML,
		);
		authStorage = createInMemoryAuthStorage();
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
		const sol = modelRegistry.find("openai", "gpt-6.2-sol");
		if (!sol) throw new Error("Expected openai/gpt-6.2-sol in the catalog or the rows' models.yml");
		SOL = sol;
		OPUS = bundled("anthropic", "claude-opus-5-5");
		SONNET = bundled("anthropic", "claude-sonnet-4-5");
		OPUS_4_5 = bundled("anthropic", "claude-opus-4-5");
		MINI = bundled("openai", "gpt-4o-mini");
	});

	beforeEach(() => {
		for (const provider of ["openai", "anthropic", "openrouter", "fireworks"]) {
			authStorage.keys.setRuntime(provider, `${provider}-test-key`);
		}
		modelRegistry.clearSuppressedSelectors();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await session?.dispose();
		session = undefined;
		modelRegistry.clearSuppressedSelectors();
	});

	afterAll(() => {
		authStorage.close();
		tempDir.removeSync();
	});

	function smallClaude(): Model {
		const model = modelRegistry.find("gw-small", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected the small Claude route from models.yml");
		expect(model.identity.class).toBe("anthropic");
		return model;
	}

	/** The compaction's summaries, stubbed: each records the model it ran on; `fail` fails each one. */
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

	/** A session whose requests each reach a mock of their route; `answer` gives each route's reply by attempt. */
	function startSession(options: {
		primary: Model;
		chains: Record<string, string[]>;
		answer: (model: Model, attempt: number, context: Context) => MockResponse;
		maxRetries?: number;
		settings?: Record<string, unknown>;
		seed?: (sessionManager: SessionManager) => void;
		tools?: AgentTool[];
		sessionManager?: SessionManager;
		extra?: Partial<ConstructorParameters<typeof AgentSession>[0]>;
	}) {
		const requests: Request[] = [];
		const attempts = new Map<string, number>();
		const mock = createMockModel();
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
			convertToLlm,
			streamFn: (model, context, streamOptions) => {
				const key = route(model);
				const attempt = (attempts.get(key) ?? 0) + 1;
				attempts.set(key, attempt);
				requests.push({ route: key, family: model.identity.class, context, at: Date.now() });
				mock.push(options.answer(model, attempt, context));
				return mock.stream(model, context, streamOptions);
			},
		});
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 1,
			"retry.maxRetries": options.maxRetries ?? 3,
			"retry.modelFallback": true,
			"retry.fallbackChains": options.chains,
			...options.settings,
		});
		settings.setModelRole("default", route(options.primary));
		const live = new AgentSession({ agent, sessionManager, settings, modelRegistry, ...options.extra });
		session = live;
		return { live, requests, sessionManager };
	}

	const SOL_TO_OPUS = { [SOL_ROUTE]: [OPUS_ROUTE] };
	const refusedBySol = (model: Model): MockResponse =>
		model.id === SOL.id ? CYBER_POLICY : { content: ["answered by Claude"] };

	describe("row (a): a context OpenAI compacted remotely, too large for Claude, refused with an empty reply", () => {
		// The row's chain names a Claude route whose window holds a summary but not the history behind
		// OpenAI's remote compaction: openai/gpt-6.2-sol -> gw-small/claude-sonnet-4-5.
		it.each([
			["with automatic compaction on", { "compaction.enabled": true, "compaction.methodOrder": ["soft"] }],
			["with automatic compaction off", { "compaction.enabled": false, "compaction.methodOrder": ["soft"] }],
		] as const)(
			"compacts for Claude with a method Claude reads, sends nothing to OpenAI, and goes on on Claude (%s)",
			async (_label, settings) => {
				const claude = smallClaude();
				const summarizers = stubSummaries();
				const { live, requests } = startSession({
					primary: SOL,
					chains: { [route(SOL)]: [route(claude)] },
					settings,
					seed: manager => seedRemoteCompaction(manager, SOL),
					answer: refusedBySol,
				});

				await turn(live, "Go on with the proof");

				expect(requests[0]?.route).toBe(route(SOL));
				expectNoOpenAIAfterTheRefusal(requests);
				const sent = JSON.stringify(requests.at(-1)?.context.messages);
				expect(requests.at(-1)?.route).toBe(route(claude));
				expect(sent).toContain("Go on with the proof");
				expect(sent).not.toContain(NATIVE_STATE);
				expect(sent).not.toContain(PLACEHOLDER);
				expect(sent.match(new RegExp(`${FACT} \\d+`, "g"))?.length ?? 0).toBeLessThan(REMOTE_TURNS / 2);
				expect(lastAssistant(live).stopReason).toBe("stop");
				expect(summarizers.length).toBeGreaterThan(0);
				expect(summarizers.filter(model => model.identity.class !== "anthropic")).toEqual([]);
			},
		);
	});

	describe("row (b): a cyber_policy refusal while Claude is cooling from another failure", () => {
		it("case 1, the cooldown ends within retry.maxDelayMs: the request goes to Claude when it ends", async () => {
			const { live, requests } = startSession({ primary: SOL, chains: SOL_TO_OPUS, answer: refusedBySol });
			const cooldownEnd = Date.now() + 300;
			modelRegistry.suppressSelector(route(OPUS), cooldownEnd);

			await turn(live, "Review this change");

			expect(routesOf(requests)).toEqual([route(SOL), route(OPUS)]);
			expect(requests[1]!.at).toBeGreaterThanOrEqual(cooldownEnd - 5);
			expect(lastAssistant(live).stopReason).toBe("stop");
		});

		it("case 2, the cooldown ends after retry.maxDelayMs: the turn ends naming the cooldown and its end, with no request", async () => {
			const { live, requests } = startSession({
				primary: SOL,
				chains: SOL_TO_OPUS,
				settings: { "retry.maxDelayMs": 50 },
				answer: refusedBySol,
			});
			const cooldownEnd = Date.now() + 300;
			modelRegistry.suppressSelector(route(OPUS), cooldownEnd);

			await turn(live, "Review this change");
			await Bun.sleep(Math.max(0, cooldownEnd - Date.now()) + 50);

			expect(routesOf(requests)).toEqual([route(SOL)]);
			const ended = lastAssistant(live);
			expect(ended.stopReason).toBe("error");
			expect(ended.errorMessage).toContain(route(OPUS));
			expect(ended.errorMessage).toContain(new Date(cooldownEnd).toISOString());
			expect(live.isRetrying).toBe(false);
		});
	});

	it("row (c): a reply that streams a tool call and is then refused goes on on Opus 5.5, with the reply and its synthetic result off the context and the stored branch", async () => {
		const MARKER = "REFUSED-REPLY-MARKER";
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
		const dir = TempDir.createSync("@pi-model-router-rows-resume-");
		try {
			const sessionManager = SessionManager.create(dir.path(), dir.path());
			const { live, requests } = startSession({
				primary: SOL,
				chains: SOL_TO_OPUS,
				tools: [probe],
				sessionManager,
				answer: model =>
					model.id === SOL.id
						? {
								content: [{ type: "toolCall", name: "probe", arguments: { marker: MARKER } }],
								stopReason: "error",
								errorMessage: CYBER_POLICY.errorMessage,
							}
						: { content: ["answered by Claude"] },
			});

			await turn(live, "Review this change");

			expect(routesOf(requests)).toEqual([route(SOL), route(OPUS)]);
			expect(executed).toEqual([]);
			const sent = JSON.stringify(requests[1]!.context.messages);
			expect(sent).not.toContain(MARKER);
			expect(sent).not.toContain("before the tool could run");
			await sessionManager.flush();
			const file = sessionManager.getSessionFile();
			if (!file) throw new Error("Expected a session file");
			const stored = JSON.stringify((await SessionManager.open(file)).buildSessionContext().messages);
			expect(stored).not.toContain(MARKER);
			expect(stored).not.toContain("before the tool could run");
			expect(stored).toContain("answered by Claude");
		} finally {
			dir.removeSync();
		}
	});

	describe.each([
		["(d)", SOL_ROUTE, OPUS_ROUTE],
		["(e)", OPUS_ROUTE, SOL_ROUTE],
	] as const)("row %s: the primary fails with an error that is not a refusal", (_row, primaryRoute, fallbackRoute) => {
		const pick = (selector: string): Model => (selector === SOL_ROUTE ? SOL : OPUS);
		function failsOnce() {
			const primary = pick(primaryRoute);
			return startSession({
				primary,
				chains: { [primaryRoute]: [fallbackRoute] },
				maxRetries: 0,
				answer: (model, attempt) => (model.id === primary.id && attempt === 1 ? OVERLOADED : OK),
			});
		}

		it(`the turn goes on on ${fallbackRoute}, a prompt inside the cooldown stays there, and the first turn after it is on ${primaryRoute}, though an extension's message starts it`, async () => {
			const { live, requests } = failsOnce();
			await turn(live, "Fail on the primary");
			expect(routesOf(requests)).toEqual([primaryRoute, fallbackRoute]);

			requests.length = 0;
			await turn(live, "Inside the cooldown");
			expect(routesOf(requests)).toEqual([fallbackRoute]);

			passTheCooldowns();
			requests.length = 0;
			await live.sendCustomMessage(
				{ customType: "daemon-task", content: "the next task", display: false },
				{ triggerTurn: true },
			);
			await live.waitForIdle();
			expect(routesOf(requests)).toEqual([primaryRoute]);
		});
	});

	it("row (f): a prompt, a daemon prompt, an extension's message and a compaction during a cyber_policy cooldown keep the fallback model, then the first prompt after it is on Sol", async () => {
		stubSummaries();
		const { live, requests } = startSession({
			primary: SOL,
			chains: SOL_TO_OPUS,
			// A short hold, so the row can wait out its end on the real clock the hold runs on.
			settings: { "retry.cyberPolicyCooldownMs": 3_000, "compaction.methodOrder": ["soft"] },
			// History enough for the compaction to cut.
			seed: manager => seedTurns(manager, SOL),
			answer: (model, attempt) => (model.id === SOL.id && attempt === 1 ? CYBER_POLICY : OK),
		});
		await turn(live, "Refused on Sol");
		expect(routesOf(requests)).toEqual([route(SOL), route(OPUS)]);

		await turn(live, "A prompt");
		await turn(live, "A daemon prompt", { origin: "outside" });
		await live.sendCustomMessage(
			{ customType: "extension-note", content: "a message", display: false },
			{ triggerTurn: true },
		);
		await live.waitForIdle();
		await live.compact();
		await turn(live, "A prompt after the compaction");
		expect(
			routesOf(requests)
				.slice(1)
				.every(selector => selector === route(OPUS)),
		).toBe(true);
		expect(requests.length).toBeGreaterThanOrEqual(6);
		expect(live.cyberPolicyClosure.active).toBe(true);

		// The hold ends by its time alone; then the clock moves past Sol's own cooldown too.
		const closure = live.cyberPolicyClosure;
		const holdEnded = Promise.withResolvers<void>();
		const stop = closure.onChange(() => {
			if (!closure.active) holdEnded.resolve();
		});
		if (!closure.active) holdEnded.resolve();
		await holdEnded.promise;
		stop();
		passTheCooldowns();
		requests.length = 0;
		await turn(live, "After the cooldown");
		expect(routesOf(requests)).toEqual([route(SOL)]);
	});

	describe("row (g): every model of the chain cooling", () => {
		it("the walk after a failure waits for the soonest cooldown and goes on there", async () => {
			const { live, requests } = startSession({
				primary: SOL,
				chains: SOL_TO_OPUS,
				maxRetries: 0,
				answer: model => (model.id === SOL.id ? OVERLOADED : OK),
			});
			const cooldownEnd = Date.now() + 300;
			modelRegistry.suppressSelector(route(OPUS), cooldownEnd);

			await turn(live, "Fail on Sol");

			expect(routesOf(requests)).toEqual([route(SOL), route(OPUS)]);
			expect(requests[1]!.at).toBeGreaterThanOrEqual(cooldownEnd - 5);
			expect(lastAssistant(live).stopReason).toBe("stop");
		});

		it("a turn whose every model is cooling waits for the soonest and starts there", async () => {
			const { live, requests } = startSession({ primary: SOL, chains: SOL_TO_OPUS, answer: () => OK });
			const startedAt = Date.now();
			modelRegistry.suppressSelector(route(SOL), startedAt + 400);
			modelRegistry.suppressSelector(route(OPUS), startedAt + 200);

			await turn(live, "Both are cooling");

			expect(routesOf(requests)).toEqual([route(OPUS)]);
			expect(requests[0]!.at).toBeGreaterThanOrEqual(startedAt + 195);
		});
	});

	it("row (i): an error that starts no walk at sami's tip (a context overflow) ends the turn on its model, with no cooldown and no request to the chain", async () => {
		const { live, requests } = startSession({
			primary: SOL,
			chains: SOL_TO_OPUS,
			answer: () => ({
				stopReason: "error",
				errorMessage: "400 invalid_request_error: prompt is too long: 1250000 tokens > 1000000 maximum",
			}),
		});

		await turn(live, "Too long");

		expect(requests.every(request => request.route === route(SOL))).toBe(true);
		expect(live.model?.id).toBe(SOL.id);
		expect(modelRegistry.isSelectorSuppressed(route(SOL))).toBe(false);
		expect(modelRegistry.isSelectorSuppressed(route(OPUS))).toBe(false);
	});

	it("round 4, finding 7 (a `!command` key read ignores the turn's abort): an abort ends a turn start whose return to the primary waits on its key", async () => {
		const { live, requests } = startSession({
			primary: SOL,
			chains: SOL_TO_OPUS,
			maxRetries: 0,
			answer: (model, attempt) => (model.id === SOL.id && attempt === 1 ? OVERLOADED : OK),
		});
		await turn(live, "Fail on Sol");
		expect(live.model?.id).toBe(OPUS.id);
		passTheCooldowns();
		// Sol's key is a command that has not answered, and does not read the abort signal.
		const pending = Promise.withResolvers<string | undefined>();
		const getApiKey = modelRegistry.getApiKey.bind(modelRegistry);
		const keyRead = Promise.withResolvers<void>();
		vi.spyOn(modelRegistry, "getApiKey").mockImplementation((model, ...rest) => {
			if (model.id !== SOL.id) return getApiKey(model, ...rest);
			keyRead.resolve();
			return pending.promise;
		});
		requests.length = 0;
		try {
			const prompted = live.prompt("After the cooldown").then(
				() => "settled",
				() => "settled",
			);
			await Promise.race([keyRead.promise, Bun.sleep(2_000)]);
			await live.abort();
			expect(await Promise.race([prompted, Bun.sleep(2_000).then(() => "still waiting")])).toBe("settled");
			expect(routesOf(requests)).toEqual([]);
		} finally {
			pending.resolve(undefined);
		}
	});

	/** A session on `current` that startup put there from the explicit list `list` (its first model the session's own). */
	function startOnListFallback(
		list: readonly Model[],
		current: Model,
		extra?: Partial<ConstructorParameters<typeof AgentSession>[0]>,
	) {
		const returnChain = list.map(route);
		return startSession({
			primary: current,
			chains: {},
			answer: () => OK,
			extra: {
				initialRetryFallback: {
					role: "subagent:held",
					originalSelector: returnChain[0]!,
					originalThinkingLevel: undefined,
					returnChain,
				},
				...extra,
			},
		});
	}

	it("round 4, finding 8 (earlier list entries are tried only while the primary's timer runs): a session on the list's third model steps back to the second once its cooldown ended, though the first has no key", async () => {
		const getApiKey = modelRegistry.getApiKey.bind(modelRegistry);
		vi.spyOn(modelRegistry, "getApiKey").mockImplementation((model, ...rest) =>
			model.id === SONNET.id ? Promise.resolve(undefined) : getApiKey(model, ...rest),
		);
		const { live, requests } = startOnListFallback([SONNET, OPUS_4_5, MINI], MINI);

		await turn(live, "The first model has no key; the second is free");

		expect(routesOf(requests)).toEqual([route(OPUS_4_5)]);
	});

	it("round 4, finding 9 (the step back along the list skips the effort cap): a capped session does not step back to a list model with no effort under its cap", async () => {
		const deepseek = bundled("openrouter", "deepseek/deepseek-v4-pro");
		expect(modelSupportsEffortCeiling(deepseek, Effort.Low)).toBe(false);
		modelRegistry.suppressSelector(route(SONNET), Date.now() + 60 * 60_000);
		const { live, requests } = startOnListFallback([SONNET, deepseek, MINI], MINI, {
			thinkingLevel: Effort.Low,
			thinkingLevelCeiling: Effort.Low,
		});

		await turn(live, "The first model cools; the second cannot honor the cap");

		expect(routesOf(requests)).toEqual([route(MINI)]);
	});

	it("round 4, finding 11 (a rolled-back switch knows messages by role, time and custom type): a second note alike in those stays in the context and on the branch", async () => {
		const claude = smallClaude();
		const { live } = startSession({
			primary: SOL,
			chains: { [route(SOL)]: [route(claude)] },
			settings: { "compaction.enabled": true, "compaction.methodOrder": ["soft"] },
			seed: manager => seedRemoteCompaction(manager, SOL),
			answer: refusedBySol,
		});
		const timestamp = Date.now();
		const writeNote = (content: string) => {
			live.agent.appendMessage({ role: "custom", customType: "test-note", content, display: false, timestamp });
			live.sessionManager.appendCustomMessageEntry("test-note", content, false, undefined, undefined, timestamp);
		};
		// Claude cools briefly, so the walk waits, and the first note comes then, before the drop.
		modelRegistry.suppressSelector(route(claude), Date.now() + 100);
		let first = false;
		live.subscribe(event => {
			if (event.type !== "auto_retry_start" || first) return;
			first = true;
			writeNote("the first note");
		});
		// The second note comes while the switch is tried; the compaction for Claude fails, so it rolls back.
		let second = false;
		vi.spyOn(compactionModule, "compact").mockImplementation(async () => {
			if (!second) {
				second = true;
				writeNote("the second note");
			}
			throw new Error("400 invalid_request_error: prompt is too long");
		});

		await turn(live, "Go on with the proof");

		expect(first && second).toBe(true);
		for (const content of ["the first note", "the second note"]) {
			const isNote = (message: { role: string; content?: unknown }) =>
				message.role === "custom" && message.content === content;
			expect(live.messages.filter(isNote)).toHaveLength(1);
			expect(live.sessionManager.buildSessionContext().messages.filter(isNote)).toHaveLength(1);
		}
	});

	describe("round 4, finding 12 (a Fast degrade waits for Standard's first deadline and overrides a person's choice)", () => {
		const fast = () => bundled("fireworks", "kimi-k3-fast");
		const standard = () => `fireworks/${fast().id.replace(/-fast$/, "")}`;
		function startFast() {
			const FAST = fast();
			return startSession({
				primary: FAST,
				chains: {},
				maxRetries: 0,
				answer: model =>
					model.id === FAST.id
						? { stopReason: "error", errorMessage: "rate limit exceeded retry-after-ms=20" }
						: OK,
			});
		}

		it("waits for Standard's deadline as another session moved it on, then goes on there", async () => {
			const { live, requests } = startFast();
			const STANDARD = standard();
			const startedAt = Date.now();
			modelRegistry.suppressSelector(STANDARD, startedAt + 200);
			live.subscribe(event => {
				if (event.type === "auto_retry_start" && event.delayMs > 0)
					modelRegistry.suppressSelector(STANDARD, startedAt + 400);
			});

			await turn(live, "Fail on Fast");

			expect(routesOf(requests)).toEqual([route(fast()), STANDARD]);
			expect(requests[1]!.at).toBeGreaterThanOrEqual(startedAt + 395);
		});

		it("leaves a model a person chose during the wait", async () => {
			const { live, requests } = startFast();
			const STANDARD = standard();
			modelRegistry.suppressSelector(STANDARD, Date.now() + 200);
			let chosen: Promise<unknown> | undefined;
			live.subscribe(event => {
				if (event.type === "auto_retry_start" && event.delayMs > 0 && !chosen) chosen = live.setModel(MINI);
			});

			await turn(live, "Fail on Fast");
			await chosen;
			// Past Standard's cooldown: no switch to it comes after the wait.
			await Bun.sleep(250);

			expect(routesOf(requests)).not.toContain(STANDARD);
			expect(live.model?.id).toBe(MINI.id);
		});
	});

	describe("startup", () => {
		const FIRST = "runtime-provider/runtime-model";
		const SECOND = "runtime-provider/runtime-fallback-model";
		const THIRD = "runtime-provider/runtime-third-model";
		const runtimeModel = (id: string) => ({
			id,
			name: id,
			reasoning: false,
			input: ["text" as const],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 8192,
		});
		const providerExtension: ExtensionFactory = pi => {
			pi.registerProvider("runtime-provider", {
				baseUrl: "https://runtime.example.com/v1",
				apiKey: "RUNTIME_KEY",
				api: "openai-completions",
				models: [
					runtimeModel("runtime-model"),
					runtimeModel("runtime-fallback-model"),
					runtimeModel("runtime-third-model"),
				],
			});
		};
		let dir: TempDir;
		let startupAuth: AuthStorage;
		let registry: ModelRegistry;
		const sessions: AgentSession[] = [];

		beforeEach(() => {
			dir = TempDir.createSync("@pi-model-router-rows-startup-");
			startupAuth = createInMemoryAuthStorage();
			registry = new ModelRegistry(startupAuth, path.join(dir.path(), "models.yml"));
		});

		afterEach(async () => {
			for (const started of sessions.splice(0)) await started.dispose();
			vi.restoreAllMocks();
			startupAuth.close();
			resetSettingsForTest();
			AgentStorage.close();
			dir.removeSync();
		});

		function options(
			overrides: Partial<CreateAgentSessionOptions>,
			settings?: Record<string, unknown>,
		): CreateAgentSessionOptions {
			return {
				cwd: dir.path(),
				agentDir: dir.path(),
				authStorage: startupAuth,
				modelRegistry: registry,
				settings: Settings.isolated({ "compaction.enabled": false, ...settings }),
				sessionManager: SessionManager.inMemory(),
				disableExtensionDiscovery: true,
				extensions: [providerExtension],
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
				rules: [],
				preloadedCustomToolPaths: [],
				toolNames: ["read"],
				hasUI: false,
				...overrides,
			};
		}

		async function start(overrides: Partial<CreateAgentSessionOptions>, settings?: Record<string, unknown>) {
			const created = await createAgentSession(options(overrides, settings));
			sessions.push(created.session);
			return created.session;
		}

		/** Keys work for the runtime provider's models in `keyed` only. */
		function keyedOnly(keyed: Set<string>): void {
			vi.spyOn(registry, "getApiKey").mockImplementation(async requested =>
				requested.provider === "runtime-provider" && keyed.has(requested.id) ? "test-key" : undefined,
			);
		}

		/** Each model request of `started`, every one answered. */
		function recordRequests(started: AgentSession): string[] {
			const requests: string[] = [];
			const mock = createMockModel({ handler: { content: ["ok"] } });
			started.agent.streamFn = (model, context, streamOptions) => {
				requests.push(route(model));
				return mock.stream(model, context, streamOptions);
			};
			return requests;
		}

		test("round 4, finding 1 (task preflight answers a later list entry and hides the failed primary): the preflight reports the primary's failed key", async () => {
			keyedOnly(new Set(["runtime-fallback-model"]));
			await start({ modelPattern: SECOND });
			const resolution = await resolveModelOverrideWithAuthFallback([FIRST, SECOND], THIRD, registry);
			expect(resolution.model?.id).toBe("runtime-fallback-model");
			expect(resolution.primaryAuthFailed).toBe(true);
		});

		test("round 4, finding 1 (task preflight answers a later list entry and hides the failed primary): the child takes the later entry, not the parent's model, cools the primary and returns to it", async () => {
			const keyed = new Set(["runtime-fallback-model", "runtime-third-model"]);
			keyedOnly(keyed);
			const started = await start({
				modelPattern: [FIRST, SECOND],
				modelPatternAuthFallback: THIRD,
				modelPatternFallbackRole: "subagent:task",
				modelPatternDefaultFallbackChain: [],
			});
			expect(route(started.model!)).toBe(SECOND);
			const cooldownEnd = registry.selectorSuppressedUntil(FIRST);
			expect(cooldownEnd).toBeGreaterThan(Date.now());

			const requests = recordRequests(started);
			keyed.add("runtime-model");
			vi.spyOn(Date, "now").mockReturnValue((cooldownEnd ?? 0) + 1);
			await turn(started, "After the first model's cooldown");
			expect(requests).toEqual([FIRST]);
		});

		test("round 4, finding 2 (a provider with no configured key leaves the startup catalog before it is recorded): the list's first model is cooled and returned to", async () => {
			startupAuth.keys.setRuntime("openai", "openai-test-key");
			const started = await start({ modelPattern: `${route(OPUS)},${route(MINI)}` });
			expect(started.model?.id).toBe(MINI.id);
			const cooldownEnd = registry.selectorSuppressedUntil(route(OPUS));
			expect(cooldownEnd).toBeGreaterThan(Date.now());

			const requests = recordRequests(started);
			startupAuth.keys.setRuntime("anthropic", "anthropic-test-key");
			vi.spyOn(Date, "now").mockReturnValue((cooldownEnd ?? 0) + 1);
			await turn(started, "After its cooldown, with its key");
			expect(requests).toEqual([route(OPUS)]);
		});

		test("round 4, finding 2 (the parent's model replaces a failed key without recording it): the requested model is cooled and returned to", async () => {
			const keyed = new Set(["runtime-third-model"]);
			keyedOnly(keyed);
			const started = await start({ modelPattern: FIRST, modelPatternAuthFallback: THIRD });
			expect(route(started.model!)).toBe(THIRD);
			const cooldownEnd = registry.selectorSuppressedUntil(FIRST);
			expect(cooldownEnd).toBeGreaterThan(Date.now());

			const requests = recordRequests(started);
			keyed.add("runtime-model");
			vi.spyOn(Date, "now").mockReturnValue((cooldownEnd ?? 0) + 1);
			await turn(started, "After its cooldown, with its key");
			expect(requests).toEqual([FIRST]);
		});

		test("round 4, finding 3 (a configured chain's startup replacement is saved as the default): the requested model stays the saved default", async () => {
			keyedOnly(new Set(["runtime-fallback-model"]));
			const started = await start(
				{ modelPattern: FIRST, modelPatternChainFallback: true },
				{ "retry.fallbackChains": { [FIRST]: [SECOND] } },
			);
			expect(route(started.model!)).toBe(SECOND);
			expect(started.sessionManager.buildSessionContext().models.default).toBe(FIRST);
		});

		test("round 4, finding 4 (a saved @upstream route is lost): a resume reads the routed model back", async () => {
			startupAuth.keys.setRuntime("openrouter", "openrouter-test-key");
			const glm = bundled("openrouter", "z-ai/glm-4.7");
			const cerebras = parseModelPattern("openrouter/z-ai/glm-4.7@cerebras", [glm]).model;
			if (!cerebras) throw new Error("Expected the routed OpenRouter model to resolve");
			const restored = resolveSessionModelSelector(registry, formatModelStringWithRouting(cerebras));
			expect(restored?.model && formatModelStringWithRouting(restored.model)).toBe(
				formatModelStringWithRouting(cerebras),
			);
		});

		test("round 4, finding 4 (explicit-list startup saves its own model without its @upstream route): the saved default keeps the route", async () => {
			startupAuth.keys.setRuntime("openrouter", "openrouter-test-key");
			const getApiKey = registry.getApiKey.bind(registry);
			vi.spyOn(registry, "getApiKey").mockImplementation(async (requested, ...rest) =>
				requested.provider === "openrouter"
					? undefined
					: requested.provider === "runtime-provider"
						? "test-key"
						: getApiKey(requested, ...rest),
			);
			const routed = "openrouter/z-ai/glm-4.7@cerebras";
			const started = await start({
				modelPattern: [routed, SECOND],
				modelPatternFallbackRole: "subagent:held",
				modelPatternDefaultFallbackChain: [],
				exclusiveRetryFallbackRole: "subagent:held",
			});
			expect(route(started.model!)).toBe(SECOND);
			expect(started.sessionManager.buildSessionContext().models.default).toBe(routed);
		});

		test("round 4, finding 13 (a startup credential skip writes five minutes over a longer cooldown): the longer cooldown stands", async () => {
			keyedOnly(new Set(["runtime-fallback-model"]));
			// Another session's provider cooldown of an hour on the first model.
			const hourLater = Date.now() + 60 * 60_000;
			registry.suppressSelector(FIRST, hourLater);
			const started = await start({
				modelPattern: [FIRST, SECOND],
				modelPatternFallbackRole: "subagent:held",
				modelPatternDefaultFallbackChain: [],
				exclusiveRetryFallbackRole: "subagent:held",
			});
			expect(route(started.model!)).toBe(SECOND);
			expect(registry.selectorSuppressedUntil(FIRST)).toBeGreaterThanOrEqual(hourLater);
		});
	});
});
