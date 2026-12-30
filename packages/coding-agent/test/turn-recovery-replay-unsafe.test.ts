import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import { AgentBusyError, type AgentMessage, type SyntheticToolResultDetails } from "@oh-my-pi/pi-agent-core";
import {
	type AssistantMessage,
	type Context,
	type FetchImpl,
	streamSimple,
	type ToolResultMessage,
} from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { addModelCallGuard } from "@oh-my-pi/pi-ai/model-call-guard";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { streamOpenAICodexResponses } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { kCursorExecResolved } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { Model, Usage } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { ModelRouter } from "@oh-my-pi/pi-coding-agent/session/model-router";
import { CONTINUE_REMINDER_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/session-context";
import {
	type RecoveryCompactionResult,
	kUsageLimitRequestProvider,
	TurnRecovery,
	type TurnRecoveryHost,
} from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import * as piUtils from "@oh-my-pi/pi-utils";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createProviderErrorMessage } from "../../ai/src/providers/error-message";
import { streamFactoryDroidGemini } from "../../ai/src/providers/factory-droid/gemini";
import { captureFetch, gemini as factoryGemini } from "../../ai/test/helpers/factory-droid";
import { createCodexModel } from "../../ai/test/helpers";

const USAGE: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function makeMessage(content: AssistantMessage["content"], model: Model): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: { ...USAGE },
		stopReason: "error",
		errorMessage: "timeout",
		timestamp: Date.now(),
	};
}

function stampIssuedProvider(message: AssistantMessage, provider: string): void {
	(message as AssistantMessage & { [kUsageLimitRequestProvider]?: string })[kUsageLimitRequestProvider] = provider;
}

function createHost(
	model: Model,
	modelRegistry: ModelRegistry,
	options: {
		fallbackChains?: Record<string, string[]>;
		textOutputCommitted?: boolean;
		messages?: readonly AgentMessage[];
		lastModelChangeRole?: string;
		modelRoles?: Record<string, string>;
		shakeSucceeds?: boolean;
	} = {},
): TurnRecoveryHost {
	const settings = Settings.isolated({
		"retry.baseDelayMs": 1,
		...(options.fallbackChains ? { "retry.fallbackChains": options.fallbackChains } : {}),
		...(options.modelRoles ? { modelRoles: options.modelRoles } : {}),
	});
	if (options.modelRoles) {
		for (const [role, selector] of Object.entries(options.modelRoles)) {
			settings.setModelRole(role, selector);
		}
	}
	const agentState = { messages: options.messages ?? [] };
	// The session's router: the record site asks it which route the next run takes and records the failed one.
	const router = new ModelRouter({ registry: modelRegistry, settings });
	return {
		agent: {
			state: agentState,
			replaceMessages(messages: AgentMessage[]) {
				agentState.messages = messages;
			},
		} as never,
		sessionManager: {
			getLastModelChangeRole: () => options.lastModelChangeRole,
			getBranch: () => [],
			getBranchView: () => [],
			getSessionId: () => "test-session",
		} as never,
		persistedAssistantEntryId: () => undefined,
		settings,
		modelRegistry,
		configWarnings: [],
		model: () => model,
		requestedModel: () => model,
		modelRouter: () => router,
		contextFitsModel: () => true,
		getContextUsage: () => undefined,
		textOutputCommitted: () => options.textOutputCommitted !== false,
		thinkingLevel: () => undefined,
		configuredThinkingLevel: () => undefined,
		setThinkingLevel: () => {},
		thinkingLevelCeiling: () => undefined,
		isDisposed: () => false,
		isStreaming: () => false,
		isCompacting: () => false,
		stopEnded: () => false,
		activeRunGeneration: () => 0,
		streamingEditAbortTriggered: () => false,
		promptGeneration: () => 0,
		promptSequence: () => 0,
		sessionId: () => "test-session",
		emitSessionEvent: async () => {},
		scheduleAgentContinue: () => {},
		waitForSessionMessagePersistence: async () => {},
		appendSessionMessage: () => {},
		sessionMessageAlreadyPersisted: () => false,
		resolveActiveEditMode: () => "hashline",
		syncAfterModelChange: async () => {},
		resetCurrentResponsesProviderSession: () => {},
		maybeAutoRedeemReset: async () => ({ restored: false }),
		runAutoCompaction: async () => ({ continuationScheduled: false }) as RecoveryCompactionResult,
		shakeForRequestBodyReadTimeout: async () => options.shakeSucceeds === true,
		withBashBranchTransition: <T>(operation: () => T): T => operation(),
	};
}

describe("TurnRecovery replay-unsafe output classification", () => {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected bundled model claude-sonnet-4-5");

	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;

	beforeAll(async () => {
		tempDir = TempDir.createSync("@pi-turn-recovery-replay-");
		authStorage = await AuthStorage.create(tempDir.join("testauth.db"));
		// Live-role resolution (#liveRetryRoleHint) filters by provider auth;
		// pin a runtime key so the test does not depend on host env credentials.
		authStorage.keys.setRuntime("anthropic", "test-key");
		const modelRegistrySettings = Settings.isolated();
		modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"), { settings: modelRegistrySettings });
	});

	afterAll(() => {
		authStorage.close();
		tempDir.removeSync();
	});

	it("treats a failed turn with partial non-whitespace text as NOT retriable", () => {
		const recovery = new TurnRecovery(createHost(model, modelRegistry));
		const message = makeMessage([{ type: "text", text: "Here is the first part of my answer" }], model);
		expect(recovery.isRetryableError(message)).toBe(false);
	});

	it("keeps visible partial output when the full-replay timeout recovery is vetoed", async () => {
		const message = {
			...makeMessage([{ type: "text", text: "Visible partial answer" }], model),
			api: "openai-responses" as const,
			errorStatus: 408,
			errorMessage: "Timed out reading request body.",
			requestBodyReadTimeoutFullReplay: true,
		};
		const host = createHost(model, modelRegistry, { messages: [message] });
		const recovery = new TurnRecovery(host);
		expect(await recovery.handleResponsesRequestBodyReadTimeout(message)).toBe("handled-terminal");
		expect(host.agent.state.messages).toContain(message);
	});

	it("keeps tool-call output when the full-replay timeout recovery is vetoed", async () => {
		const message = {
			...makeMessage([{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "pwd" } }], model),
			api: "openai-responses" as const,
			errorStatus: 408,
			errorMessage: "Timed out reading request body.",
			requestBodyReadTimeoutFullReplay: true,
		};
		const host = createHost(model, modelRegistry, { messages: [message] });
		const recovery = new TurnRecovery(host);
		expect(await recovery.handleResponsesRequestBodyReadTimeout(message)).toBe("handled-terminal");
		expect(host.agent.state.messages).toContain(message);
	});

	it("ignores a stale full-replay marker on an aborted turn", async () => {
		const message = {
			...makeMessage([], model),
			api: "openai-responses" as const,
			stopReason: "aborted" as const,
			errorStatus: 408,
			errorMessage: "Timed out reading request body.",
			requestBodyReadTimeoutFullReplay: true,
		};
		const recovery = new TurnRecovery(createHost(model, modelRegistry, { messages: [message] }));
		expect(await recovery.handleResponsesRequestBodyReadTimeout(message)).toBe("not-applicable");
	});

	describe("full-replay timeout one-shot lifecycle", () => {
		const timeoutTurn = (): AssistantMessage => ({
			...makeMessage([], model),
			api: "openai-responses" as const,
			errorStatus: 408,
			errorMessage: "Timed out reading request body.",
			requestBodyReadTimeoutFullReplay: true,
		});
		const settledTurn = (content: AssistantMessage["content"]): AssistantMessage => ({
			...makeMessage(content, model),
			stopReason: "stop" as const,
			errorMessage: undefined,
		});

		it("re-arms the recovery after an intervening turn that produced output", async () => {
			const recovery = new TurnRecovery(createHost(model, modelRegistry, { shakeSucceeds: true }));
			expect(await recovery.handleResponsesRequestBodyReadTimeout(timeoutTurn())).toBe("handled-retry");
			await recovery.onAssistantSettledSuccessfully(
				settledTurn([{ type: "toolCall", id: "call-progress", name: "bash", arguments: { command: "pwd" } }]),
			);
			expect(await recovery.handleResponsesRequestBodyReadTimeout(timeoutTurn())).toBe("handled-retry");
		});

		it("stays bound to one changed retry while the same prompt makes no progress", async () => {
			const recovery = new TurnRecovery(createHost(model, modelRegistry, { shakeSucceeds: true }));
			expect(await recovery.handleResponsesRequestBodyReadTimeout(timeoutTurn())).toBe("handled-retry");
			expect(await recovery.handleResponsesRequestBodyReadTimeout(timeoutTurn())).toBe("handled-terminal");
		});

		it("does not re-arm on a settled turn that produced no output", async () => {
			const recovery = new TurnRecovery(createHost(model, modelRegistry, { shakeSucceeds: true }));
			expect(await recovery.handleResponsesRequestBodyReadTimeout(timeoutTurn())).toBe("handled-retry");
			await recovery.onAssistantSettledSuccessfully(settledTurn([]));
			expect(await recovery.handleResponsesRequestBodyReadTimeout(timeoutTurn())).toBe("handled-terminal");
		});
	});

	it("does not replay a long OpenCode Go usage limit after committed text", () => {
		const openCodeModel = getBundledModel("opencode-go", "deepseek-v4-flash");
		if (!openCodeModel) throw new Error("Expected bundled OpenCode Go model");
		const recovery = new TurnRecovery(
			createHost(openCodeModel, modelRegistry, {
				fallbackChains: {
					[`${openCodeModel.provider}/${openCodeModel.id}`]: ["openai/gpt-4o-mini"],
				},
			}),
		);
		const message = {
			...makeMessage([{ type: "text", text: "Already shown to the user" }], openCodeModel),
			errorMessage: "429 Weekly usage limit reached. type=GoUsageLimitError retry-after-ms=3242000",
		} as AssistantMessage;
		expect(recovery.isRetryableError(message)).toBe(false);
	});

	it("does not block or cool down the healthy provider for a delayed old-provider quota error", async () => {
		const codex = getBundledModel("openai-codex", "gpt-6.1-sol");
		if (!codex) throw new Error("Expected bundled openai-codex model");
		const host = createHost(model, modelRegistry, {
			fallbackChains: { [`${model.provider}/${model.id}`]: ["openai/gpt-4o-mini"] },
		});
		const events: { type: string; delayMs?: number }[] = [];
		host.emitSessionEvent = async event => {
			events.push(
				event.type === "auto_retry_start" ? { type: event.type, delayMs: event.delayMs } : { type: event.type },
			);
		};
		const recovery = new TurnRecovery(host);
		const mark = vi.spyOn(authStorage.limits, "markReached").mockResolvedValue({ switched: false });
		const redeem = vi.spyOn(host, "maybeAutoRedeemReset").mockResolvedValue({ restored: false });
		const cooldown = vi.spyOn(host.modelRouter(), "recordFailure").mockImplementation(() => 0);
		try {
			const failed: AssistantMessage = {
				...makeMessage([], codex),
				errorMessage: "429 usage_limit_reached: You've reached your ChatGPT plan limit. Try again in ~9701 min.",
			};
			stampIssuedProvider(failed, codex.provider);
			await recovery.recordUsageLimitOutcome(failed);
			expect(mark).not.toHaveBeenCalled();
			const retried = await recovery.handleRetryableError(failed);
			expect(retried).toBe(true);
			expect(redeem).not.toHaveBeenCalled();
			expect(cooldown).not.toHaveBeenCalled();
			const retryStart = events.find(event => event.type === "auto_retry_start");
			expect(retryStart).toBeDefined();
			expect(retryStart?.delayMs ?? Infinity).toBeLessThan(60_000);
		} finally {
			mark.mockRestore();
			redeem.mockRestore();
			cooldown.mockRestore();
		}
	});

	it("does not spend a stale quota hint on the fallback even when no block was recorded", async () => {
		const codex = getBundledModel("openai-codex", "gpt-6.1-sol");
		if (!codex) throw new Error("Expected bundled openai-codex model");
		const host = createHost(model, modelRegistry, {
			fallbackChains: { [`${model.provider}/${model.id}`]: ["openai/gpt-4o-mini"] },
		});
		const events: { type: string; delayMs?: number }[] = [];
		host.emitSessionEvent = async event => {
			events.push(
				event.type === "auto_retry_start" ? { type: event.type, delayMs: event.delayMs } : { type: event.type },
			);
		};
		const recovery = new TurnRecovery(host);
		const redeem = vi.spyOn(host, "maybeAutoRedeemReset").mockResolvedValue({ restored: false });
		const cooldown = vi.spyOn(host.modelRouter(), "recordFailure").mockImplementation(() => 0);
		try {
			const failed: AssistantMessage = {
				...makeMessage([], codex),
				errorMessage: "429 usage_limit_reached: You've reached your ChatGPT plan limit. Try again in ~9701 min.",
			};
			stampIssuedProvider(failed, codex.provider);
			const retried = await recovery.handleRetryableError(failed);
			expect(retried).toBe(true);
			expect(redeem).not.toHaveBeenCalled();
			expect(cooldown).not.toHaveBeenCalled();
			expect(events.find(event => event.type === "auto_retry_start")?.delayMs ?? Infinity).toBeLessThan(60_000);
		} finally {
			redeem.mockRestore();
			cooldown.mockRestore();
		}
	});

	it("still attributes a same-provider quota error to the current provider", async () => {
		const recovery = new TurnRecovery(createHost(model, modelRegistry));
		const mark = vi.spyOn(authStorage.limits, "markReached").mockResolvedValue({ switched: true });
		try {
			const failed: AssistantMessage = {
				...makeMessage([], model),
				errorMessage: "429 usage_limit_reached: Weekly limit reached, retry-after-ms=1000",
			};
			expect(await recovery.recordUsageLimitOutcome(failed)).toBe(true);
			expect(mark).toHaveBeenCalledWith("anthropic", "test-session", {
				retryAfterMs: expect.any(Number),
				providerTimed: true,
				baseUrl: model.baseUrl,
				modelId: model.id,
			});
		} finally {
			mark.mockRestore();
		}
	});

	it("does not mark a usage limit for an error that is also a cyber_policy refusal", async () => {
		const recovery = new TurnRecovery(createHost(model, modelRegistry));
		const mark = vi.spyOn(authStorage.limits, "markReached").mockResolvedValue({ switched: true });
		try {
			// The error is classified both cyber_policy (ContentBlocked) and a quota limit. The refusal takes
			// precedence: no credential is marked or rotated.
			const failed: AssistantMessage = {
				...makeMessage([], model),
				errorMessage:
					"cyber_policy: This content was flagged for possible cybersecurity risk. 429 usage_limit_reached: Weekly limit reached, retry-after-ms=1000",
			};
			expect(await recovery.recordUsageLimitOutcome(failed)).toBe(false);
			expect(mark).not.toHaveBeenCalled();
		} finally {
			mark.mockRestore();
		}
	});

	it("ignores old-provider quota policy when the model changes during marking", async () => {
		const codex = getBundledModel("openai-codex", "gpt-6.1-sol");
		if (!codex) throw new Error("Expected bundled openai-codex model");
		const host = createHost(codex, modelRegistry, {
			fallbackChains: { [`${model.provider}/${model.id}`]: ["openai/gpt-4o-mini"] },
		});
		let active = codex;
		const current = vi.spyOn(host, "model").mockImplementation(() => active);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<{ switched: boolean }>();
		const mark = vi.spyOn(authStorage.limits, "markReached").mockImplementation(async () => {
			entered.resolve();
			return release.promise;
		});
		const redeem = vi.spyOn(host, "maybeAutoRedeemReset").mockResolvedValue({ restored: false });
		const recovery = new TurnRecovery(host);
		const cooldown = vi.spyOn(host.modelRouter(), "recordFailure").mockImplementation(() => 0);
		const events: { type: string; delayMs?: number }[] = [];
		host.emitSessionEvent = async event => {
			events.push(
				event.type === "auto_retry_start" ? { type: event.type, delayMs: event.delayMs } : { type: event.type },
			);
		};
		try {
			const failed: AssistantMessage = {
				...makeMessage([], codex),
				errorMessage: "429 usage_limit_reached: You've reached your ChatGPT plan limit. Try again in ~9701 min.",
			};
			stampIssuedProvider(failed, codex.provider);
			const recording = recovery.recordUsageLimitOutcome(failed);
			await entered.promise;
			active = model;
			release.resolve({ switched: false });
			await recording;
			expect(mark).toHaveBeenCalledWith("openai-codex", "test-session", expect.any(Object));
			expect(await recovery.handleRetryableError(failed)).toBe(true);
			expect(redeem).not.toHaveBeenCalled();
			expect(cooldown).not.toHaveBeenCalled();
			expect(events.find(event => event.type === "auto_retry_start")?.delayMs ?? Infinity).toBeLessThan(60_000);
		} finally {
			current.mockRestore();
			mark.mockRestore();
			redeem.mockRestore();
			cooldown.mockRestore();
		}
	});

	it("does not treat an old reset as current credential recovery after an awaited switch", async () => {
		const codex = getBundledModel("openai-codex", "gpt-6.1-sol");
		if (!codex) throw new Error("Expected bundled openai-codex model");
		const host = createHost(codex, modelRegistry, {
			fallbackChains: { [`${model.provider}/${model.id}`]: ["openai/gpt-4o-mini"] },
		});
		let active = codex;
		const current = vi.spyOn(host, "model").mockImplementation(() => active);
		const mark = vi.spyOn(authStorage.limits, "markReached").mockResolvedValue({ switched: false });
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<{ restored: boolean }>();
		const redeem = vi.spyOn(host, "maybeAutoRedeemReset").mockImplementation(async () => {
			entered.resolve();
			return release.promise;
		});
		const recovery = new TurnRecovery(host);
		const cooldown = vi.spyOn(host.modelRouter(), "recordFailure").mockImplementation(() => 0);
		const events: { type: string; delayMs?: number }[] = [];
		host.emitSessionEvent = async event => {
			events.push(
				event.type === "auto_retry_start" ? { type: event.type, delayMs: event.delayMs } : { type: event.type },
			);
		};
		try {
			const failed: AssistantMessage = {
				...makeMessage([], codex),
				errorMessage: "429 usage_limit_reached: You've reached your ChatGPT plan limit. Try again in ~9701 min.",
			};
			stampIssuedProvider(failed, codex.provider);
			await recovery.recordUsageLimitOutcome(failed);
			const retrying = recovery.handleRetryableError(failed);
			await entered.promise;
			active = model;
			release.resolve({ restored: true });
			expect(await retrying).toBe(true);
			expect(cooldown).not.toHaveBeenCalled();
			const delay = events.find(event => event.type === "auto_retry_start")?.delayMs;
			expect(delay).toBeGreaterThan(0);
			expect(delay ?? Infinity).toBeLessThan(60_000);
		} finally {
			current.mockRestore();
			mark.mockRestore();
			redeem.mockRestore();
			cooldown.mockRestore();
		}
	});

	it("does not replay visible output or block the healthy provider for an old quota error", async () => {
		const codex = getBundledModel("openai-codex", "gpt-6.1-sol");
		if (!codex) throw new Error("Expected bundled openai-codex model");
		const recovery = new TurnRecovery(createHost(model, modelRegistry));
		const mark = vi.spyOn(authStorage.limits, "markReached").mockResolvedValue({ switched: false });
		try {
			const failed: AssistantMessage = {
				...makeMessage([{ type: "text", text: "Already shown to the user" }], codex),
				errorMessage: "429 usage_limit_reached: You've reached your ChatGPT plan limit. Try again in ~9701 min.",
			};
			stampIssuedProvider(failed, codex.provider);
			expect(recovery.isRetryableError(failed)).toBe(false);
			await recovery.recordUsageLimitOutcome(failed);
			expect(mark).not.toHaveBeenCalled();
		} finally {
			mark.mockRestore();
		}
	});

	it("allows replay-safe hard fallback and excludes committed text with a configured chain", () => {
		const fallbackChains = {
			[`${model.provider}/${model.id}`]: ["openai/gpt-4o-mini"],
		};
		const recovery = new TurnRecovery(createHost(model, modelRegistry, { fallbackChains }));
		// Thinking-only output is replay-safe: nothing visible reached the user.
		const message = makeMessage([{ type: "thinking", thinking: "safe reasoning before failing" }], model);
		const visible = makeMessage([{ type: "text", text: "Already shown" }], model);
		expect(recovery.isHardErrorFallbackEligible(visible)).toBe(false);
		expect(recovery.isHardErrorFallbackEligible(message)).toBe(true);
	});

	it("retries partial text while its buffered output remains uncommitted", () => {
		const fallbackChains = {
			[`${model.provider}/${model.id}`]: ["openai/gpt-4o-mini"],
		};
		const recovery = new TurnRecovery(
			createHost(model, modelRegistry, { fallbackChains, textOutputCommitted: false }),
		);
		const message = makeMessage([{ type: "text", text: "Buffered partial answer" }], model);
		expect(recovery.isRetryableError(message)).toBe(true);
		expect(recovery.isHardErrorFallbackEligible(message)).toBe(true);
	});

	// A Codex failure whose relayed body is past the reader's decode bound may be OpenAI's refusal: the provider
	// sends it once, and the session neither sends it again nor hands it to a fallback model. Its text tells the
	// user, who decides.
	describe("a Codex failure whose outcome is unknown", () => {
		const codex = createCodexModel("gpt-6-sol", { preferWebsockets: false });
		const fallbackChains = { [`${codex.provider}/${codex.id}`]: ["anthropic/claude-sonnet-4-5"] };
		const NOTE = ` (${AIError.OUTCOME_UNKNOWN_NOTE})`;
		const context: Context = {
			systemPrompt: ["You are a helpful assistant."],
			messages: [{ role: "user", content: "Review this change", timestamp: Date.now() }],
		};

		beforeEach(() => {
			vi.spyOn(piUtils, "getInstallId").mockReturnValue("00000000-0000-4000-8000-00000000000c");
		});
		afterEach(() => {
			vi.restoreAllMocks();
		});

		/** A failed frame whose server error relays OpenAI's refusal as JSON text encoded `times` times. */
		function relayedFrame(times: number) {
			let raw = JSON.stringify({ error: { code: "cyber_policy", message: "Request rejected." } });
			for (let time = 1; time < times; time++) raw = JSON.stringify(raw);
			const error = { code: "server_error", message: "Provider returned error", metadata: { raw } };
			return { type: "response.failed", response: { id: "resp_1", status: "failed", error } };
		}

		/** The Codex turn against an endpoint that answers every request with `answer()`, and the requests it sent. */
		async function codexTurn(answer: () => Response, account: string) {
			let requests = 0;
			const fetch = (async (input: string | URL | Request) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
				if (!url.endsWith("/responses")) return new Response("not found", { status: 404 });
				requests++;
				return answer();
			}) as FetchImpl;
			const auth = { "https://api.openai.com/auth": { chatgpt_account_id: account } };
			const apiKey = `aaa.${Buffer.from(JSON.stringify(auth)).toBase64()}.bbb`;
			const message = await streamOpenAICodexResponses(codex, context, { apiKey, fetch }).result();
			return { requests, message };
		}

		/** The Codex turn against an endpoint that answers every request with `frame`, and the requests it sent. */
		function failedTurn(frame: object, account: string) {
			const headers = { "content-type": "text/event-stream" };
			return codexTurn(() => new Response(`data: ${JSON.stringify(frame)}\n\n`, { status: 200, headers }), account);
		}

		it("sends a refusal relayed past the decode bound once; the session neither retries nor falls back", async () => {
			const recovery = new TurnRecovery(createHost(codex, modelRegistry, { fallbackChains }));
			const { requests, message } = await failedTurn(relayedFrame(5), "acct-unknown-session");
			expect({
				requests,
				noted: message.errorMessage?.includes(NOTE),
				retried: recovery.isRetryableError(message),
				fallback: recovery.isHardErrorFallbackEligible(message),
			}).toEqual({ requests: 1, noted: true, retried: false, fallback: false });
		});

		it("retries the same failure and consults the chain once its note is gone (control)", async () => {
			const recovery = new TurnRecovery(createHost(codex, modelRegistry, { fallbackChains }));
			const { message } = await failedTurn(relayedFrame(5), "acct-unknown-control");
			const { errorId: _errorId, ...rest } = message;
			const unnoted: AssistantMessage = { ...rest, errorMessage: (message.errorMessage ?? "").replace(NOTE, "") };
			expect({
				retried: recovery.isRetryableError(unnoted),
				fallback: recovery.isHardErrorFallbackEligible(unnoted),
			}).toEqual({ retried: true, fallback: true });
		});

		it("sends a refusal relayed within the decode bound once; the session does not retry it (control)", async () => {
			const recovery = new TurnRecovery(createHost(codex, modelRegistry, { fallbackChains }));
			const { requests, message } = await failedTurn(relayedFrame(1), "acct-refusal-session");
			expect({
				requests,
				noted: message.errorMessage?.includes(NOTE),
				retried: recovery.isRetryableError(message),
			}).toEqual({ requests: 1, noted: false, retried: false });
		});

		/** A server error under `wrappers` codeless `error` wrappers. */
		function nested(wrappers: number): object {
			let error: object = { code: "server_error", message: "Upstream unavailable." };
			for (let level = 0; level < wrappers; level++) error = { error };
			return { error };
		}

		interface HttpReading {
			requests: number;
			noted: boolean;
			refusal: boolean;
			retried: boolean;
			fallback: boolean;
		}

		// A Codex HTTP error answer is built from the server's own fields, never a request copy the body repeats, and
		// a body the reader could not read to its end carries the note: the session neither retries nor falls back.
		const SENT_AGAIN: HttpReading = { requests: 6, noted: false, refusal: false, retried: true, fallback: true };
		const httpRows: [string, object, HttpReading][] = [
			[
				"a server error nested past the depth bound",
				nested(32),
				{ requests: 1, noted: true, refusal: false, retried: false, fallback: false },
			],
			["a server error nested within the depth bound (control)", nested(31), SENT_AGAIN],
			[
				"a server error with no message beside a request copy that names the refusal code",
				{ error: { code: "server_error" }, request: { input: "Explain code=cyber_policy" } },
				SENT_AGAIN,
			],
			[
				"a server error with no message beside a request copy (control)",
				{ error: { code: "server_error" }, request: { input: "Explain the code" } },
				SENT_AGAIN,
			],
		];

		it.each(httpRows)("reads a Codex HTTP 503 answer with %s", async (label, body, expected) => {
			const recovery = new TurnRecovery(createHost(codex, modelRegistry, { fallbackChains }));
			const headers = { "content-type": "application/json", "retry-after-ms": "1" };
			const answer = () => new Response(JSON.stringify(body), { status: 503, headers });
			const { requests, message } = await codexTurn(answer, `acct-http-${label}`);
			expect({
				requests,
				noted: message.errorMessage?.includes(NOTE) ?? false,
				refusal: AIError.isCyberPolicyRefusal(message),
				retried: recovery.isRetryableError(message),
				fallback: recovery.isHardErrorFallbackEligible(message),
			}).toEqual(expected);
		});

		// A rate limit after the turn's text rendered is continued on the same model, unless its text says the outcome
		// is unknown: the request may already be OpenAI's refusal.
		const committedRows: [string, string, boolean][] = [
			["a 429 whose text carries the note", `429 {"error":{"error":"[unread]"}}${NOTE}`, false],
			["the same 429 without the note (control)", `429 {"error":{"error":"[unread]"}}`, true],
		];

		it.each(committedRows)("continues %s after committed text", (_label, errorMessage, continued) => {
			const recovery = new TurnRecovery(createHost(codex, modelRegistry));
			const message: AssistantMessage = {
				...makeMessage([{ type: "text", text: "The first part of the answer." }], codex),
				errorMessage,
				errorStatus: 429,
			};
			expect(recovery.isCommittedTextRateLimit(message)).toBe(continued);
		});
	});

	it("excludes a Fireworks Fast failed turn with partial visible text from Fast→base fallback", () => {
		const fastModel = getBundledModel("fireworks", "kimi-k3-fast");
		if (!fastModel) throw new Error("Expected bundled model kimi-k3-fast");
		const recovery = new TurnRecovery(createHost(fastModel, modelRegistry));
		const message = makeMessage([{ type: "text", text: "partial visible output" }], fastModel);
		expect(recovery.isFireworksFastFallbackEligible(message)).toBe(false);
	});

	it("keeps a Fireworks Fast empty/whitespace failed turn eligible for Fast→base fallback", () => {
		const fastModel = getBundledModel("fireworks", "kimi-k3-fast");
		if (!fastModel) throw new Error("Expected bundled model kimi-k3-fast");
		const recovery = new TurnRecovery(createHost(fastModel, modelRegistry));
		expect(recovery.isFireworksFastFallbackEligible(makeMessage([], fastModel))).toBe(true);
		expect(recovery.isFireworksFastFallbackEligible(makeMessage([{ type: "text", text: "   \n" }], fastModel))).toBe(
			true,
		);
	});

	it("bars usage-backed payload-shaped overflows from the hard-error fallback chain", () => {
		const fallbackChains = { [`${model.provider}/${model.id}`]: ["openai/gpt-4o-mini"] };
		const recovery = new TurnRecovery(createHost(model, modelRegistry, { fallbackChains }));
		const message = {
			...makeMessage([], model),
			errorMessage: "request_too_large: image count exceeds the limit of 20",
			usage: { ...USAGE, input: (model.contextWindow ?? 0) + 1_000 },
		} as AssistantMessage;
		message.errorId = AIError.classifyMessage(message);
		expect(AIError.isPayloadRejection(message)).toBe(true);
		expect(AIError.isUsageBackedContextOverflow(message, model.contextWindow ?? 0)).toBe(true);
		expect(recovery.isHardErrorFallbackEligible(message)).toBe(false);
	});

	it("keeps text-ambiguous media-budget 413s eligible for the configured chain", () => {
		const fallbackChains = { [`${model.provider}/${model.id}`]: ["openai/gpt-4o-mini"] };
		const recovery = new TurnRecovery(createHost(model, modelRegistry, { fallbackChains }));
		const message = {
			...makeMessage([], model),
			errorMessage: "request_too_large: image count exceeds the limit of 20",
		} as AssistantMessage;
		message.errorId = AIError.classifyMessage(message);
		expect(AIError.isContextOverflow(message, model.contextWindow ?? 0)).toBe(true);
		expect(recovery.isHardErrorFallbackEligible(message)).toBe(true);
	});

	it("keeps pure token-context overflows barred from the configured chain", () => {
		const fallbackChains = { [`${model.provider}/${model.id}`]: ["openai/gpt-4o-mini"] };
		const recovery = new TurnRecovery(createHost(model, modelRegistry, { fallbackChains }));
		const message = {
			...makeMessage([], model),
			errorMessage: "prompt is too long: 250000 tokens > 200000 maximum",
		} as AssistantMessage;
		message.errorId = AIError.classifyMessage(message);
		expect(AIError.isContextOverflow(message, model.contextWindow ?? 0)).toBe(true);
		expect(AIError.isPayloadRejection(message)).toBe(false);
		expect(recovery.isHardErrorFallbackEligible(message)).toBe(false);
	});

	it("treats a thinking-only partial turn as still retriable", () => {
		const recovery = new TurnRecovery(createHost(model, modelRegistry));
		const message = makeMessage([{ type: "thinking", thinking: "Let me reason about this step by step." }], model);
		expect(recovery.isRetryableError(message)).toBe(true);
	});

	it("treats a whitespace-only text partial as still retriable", () => {
		const recovery = new TurnRecovery(createHost(model, modelRegistry));
		const message = makeMessage([{ type: "text", text: "   \n\n  " }], model);
		expect(recovery.isRetryableError(message)).toBe(true);
	});

	it("keeps the tool-call case replay-unsafe (no regression)", () => {
		const recovery = new TurnRecovery(createHost(model, modelRegistry));
		const message = makeMessage(
			[{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "ls" } }],
			model,
		);
		expect(recovery.isRetryableError(message)).toBe(false);
		expect(recovery.isHardErrorFallbackEligible(message)).toBe(false);
	});

	it("keeps side-effecting output replay-unsafe while text is uncommitted", () => {
		const recovery = new TurnRecovery(createHost(model, modelRegistry, { textOutputCommitted: false }));
		const message = makeMessage(
			[
				{ type: "text", text: "Buffered partial answer" },
				{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "ls" } },
			],
			model,
		);
		expect(recovery.isRetryableError(message)).toBe(false);
		expect(recovery.isHardErrorFallbackEligible(message)).toBe(false);
	});

	it("keeps an empty-content error retriable (baseline)", () => {
		const recovery = new TurnRecovery(createHost(model, modelRegistry));
		const message = makeMessage([], model);
		expect(recovery.isRetryableError(message)).toBe(true);
	});

	it("treats a mix of thinking and text as replay-unsafe (text wins)", () => {
		const recovery = new TurnRecovery(createHost(model, modelRegistry));
		const message = makeMessage(
			[
				{ type: "thinking", thinking: "Reasoning before the visible answer." },
				{ type: "text", text: "The answer is 42." },
			],
			model,
		);
		expect(recovery.isRetryableError(message)).toBe(false);
	});

	it("treats thinking plus whitespace-only text as replay-safe", () => {
		const recovery = new TurnRecovery(createHost(model, modelRegistry));
		const message = makeMessage(
			[
				{ type: "thinking", thinking: "Long reasoning." },
				{ type: "text", text: "  " },
			],
			model,
		);
		expect(recovery.isRetryableError(message)).toBe(true);
	});

	it("does not retry malformed calls after visible text", () => {
		const recovery = new TurnRecovery(createHost(model, modelRegistry));
		const message = makeMessage([{ type: "text", text: "Already shown" }], model);
		message.errorId = AIError.create(AIError.Flag.MalformedFunctionCall);
		expect(recovery.isRetryableError(message)).toBe(false);
	});

	it("retries malformed calls with replay-safe output", () => {
		const recovery = new TurnRecovery(createHost(model, modelRegistry));
		const message = makeMessage([{ type: "thinking", thinking: "Unshown reasoning" }], model);
		message.errorId = AIError.create(AIError.Flag.MalformedFunctionCall);
		expect(recovery.isRetryableError(message)).toBe(true);
	});

	it("treats generated images as replay-unsafe", () => {
		const recovery = new TurnRecovery(createHost(model, modelRegistry));
		const message = makeMessage([{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" }], model);
		expect(recovery.isRetryableError(message)).toBe(false);
	});

	it("treats Anthropic server tools as replay-unsafe", () => {
		const recovery = new TurnRecovery(createHost(model, modelRegistry));
		const message = makeMessage(
			[
				{
					type: "anthropicServerTool",
					block: { type: "server_tool_use", id: "srv-1", name: "web_search", input: { query: "status" } },
				},
			],
			model,
		);
		expect(recovery.isRetryableError(message)).toBe(false);
	});

	it("keeps replay-safe classifier refusals retriable", () => {
		const recovery = new TurnRecovery(createHost(model, modelRegistry));
		const thinking = makeMessage([{ type: "thinking", thinking: "reasoning before refusal" }], model);
		thinking.stopDetails = { type: "refusal" };
		expect(recovery.isRetryableError(thinking)).toBe(true);

		const whitespace = makeMessage([{ type: "text", text: "   \n\n  " }], model);
		whitespace.stopDetails = { type: "refusal" };
		expect(recovery.isRetryableError(whitespace)).toBe(true);

		const empty = makeMessage([], model);
		empty.stopDetails = { type: "refusal" };
		expect(recovery.isRetryableError(empty)).toBe(true);
	});

	it("does not retry a classifier refusal after visible text", () => {
		const recovery = new TurnRecovery(createHost(model, modelRegistry));
		const message = makeMessage([{ type: "text", text: "Visible refusal output" }], model);
		message.stopDetails = { type: "refusal" };
		expect(recovery.isRetryableError(message)).toBe(false);
	});

	it("keeps pre-stream provider diagnostics replay-safe", () => {
		const recovery = new TurnRecovery(createHost(model, modelRegistry));
		const message = createProviderErrorMessage(model, new Error("fetch failed"));
		expect(recovery.isRetryableError(message)).toBe(true);
	});

	// Anthropic's request classifier can refuse AFTER the model streamed a tool
	// call. Production shape (omp.2026-08-07 log): `stopDetails.type === "refusal"`,
	// `errorId: 0` (no AIError flag, so `AIError.retriable` cannot rescue it), and
	// the agent loop appends a synthetic `executed: false` result AFTER the refused
	// assistant message, so state ends with `lastRole: "toolResult"`.
	describe("classifier refusal with emitted tool calls", () => {
		function makeRefusal(content: AssistantMessage["content"]): AssistantMessage {
			const message = makeMessage(content, model);
			message.errorMessage =
				"Refusal (cyber): This request triggered restrictions on violative cyber content and was blocked under Anthropic's Usage Policy.";
			message.stopDetails = { type: "refusal" };
			message.errorId = 0;
			return message;
		}

		function toolCall(id: string): AssistantMessage["content"][number] {
			return { type: "toolCall", id, name: "read", arguments: { path: "https://developer.android.com/reference" } };
		}

		function syntheticResult(toolCallId: string): ToolResultMessage<SyntheticToolResultDetails> {
			return {
				role: "toolResult",
				toolCallId,
				toolName: "read",
				content: [{ type: "text", text: "Tool call was not executed." }],
				isError: true,
				details: { __synthetic: true, source: "assistant_stop_error", executed: false },
				timestamp: Date.now(),
			};
		}

		function realResult(toolCallId: string): ToolResultMessage {
			return {
				role: "toolResult",
				toolCallId,
				toolName: "read",
				content: [{ type: "text", text: "# Android reference" }],
				isError: false,
				timestamp: Date.now(),
			};
		}

		function recoveryFor(message: AssistantMessage, tail: readonly AgentMessage[]): TurnRecovery {
			return new TurnRecovery(createHost(model, modelRegistry, { messages: [message as AgentMessage, ...tail] }));
		}

		it("retries a refusal whose only tool call provably never executed", () => {
			const message = makeRefusal([toolCall("call-1")]);
			expect(message.errorId).toBe(0);
			expect(recoveryFor(message, [syntheticResult("call-1")]).isRetryableError(message)).toBe(true);
		});

		it("does not retry a refusal whose tool call produced a real result", () => {
			const message = makeRefusal([toolCall("call-1")]);
			expect(recoveryFor(message, [realResult("call-1")]).isRetryableError(message)).toBe(false);
		});

		it("does not retry a refusal when only some tool calls went unexecuted", () => {
			const message = makeRefusal([toolCall("call-1"), toolCall("call-2")]);
			const recovery = recoveryFor(message, [realResult("call-1"), syntheticResult("call-2")]);
			expect(recovery.isRetryableError(message)).toBe(false);
		});

		it("does not retry a refusal that also committed visible text", () => {
			const message = makeRefusal([{ type: "text", text: "Let me fetch that page." }, toolCall("call-1")]);
			expect(recoveryFor(message, [syntheticResult("call-1")]).isRetryableError(message)).toBe(false);
		});

		it("does not retry a refusal whose tool call has no result at all", () => {
			const message = makeRefusal([toolCall("call-1")]);
			expect(recoveryFor(message, []).isRetryableError(message)).toBe(false);
		});

		it("does not retry a refusal when one call is synthetic-paired and another has no result", () => {
			// Reachable in practice: the agent loop skips Cursor server-resolved calls
			// when pairing synthetic results, so a turn can carry one accounted-for
			// call beside one it never paired. Accounting for only some of them is
			// not proof that none ran.
			const message = makeRefusal([toolCall("call-1"), toolCall("call-2")]);
			const recovery = recoveryFor(message, [syntheticResult("call-1")]);
			expect(recovery.isRetryableError(message)).toBe(false);
		});

		it("keeps a refusal with no tool calls retriable (baseline)", () => {
			const message = makeRefusal([{ type: "thinking", thinking: "reasoning before refusal" }]);
			expect(recoveryFor(message, []).isRetryableError(message)).toBe(true);
		});

		it("retries a malformed function call whose tool call provably never executed", () => {
			const message = makeMessage([toolCall("call-1")], model);
			message.errorMessage = "Generation failed with finish reason: MALFORMED_FUNCTION_CALL";
			expect(recoveryFor(message, [syntheticResult("call-1")]).isRetryableError(message)).toBe(true);
		});

		it("does not retry a malformed function call whose tool call produced a real result", () => {
			const message = makeMessage([toolCall("call-1")], model);
			message.errorMessage = "Generation failed with finish reason: MALFORMED_FUNCTION_CALL";
			expect(recoveryFor(message, [realResult("call-1")]).isRetryableError(message)).toBe(false);
		});

		it("does not retry a malformed function call that also committed visible text", () => {
			const message = makeMessage([{ type: "text", text: "Let me fetch that page." }, toolCall("call-1")], model);
			message.errorMessage = "Generation failed with finish reason: MALFORMED_FUNCTION_CALL";
			expect(recoveryFor(message, [syntheticResult("call-1")]).isRetryableError(message)).toBe(false);
		});

		it("retries a transport error with a provably unexecuted tool call", () => {
			const message = makeMessage([toolCall("call-1")], model);
			expect(recoveryFor(message, [syntheticResult("call-1")]).isRetryableError(message)).toBe(true);
		});
	});

	// A provider transport error (e.g. `The socket connection was closed
	// unexpectedly` after the model emitted a complete tool call) ends the turn
	// with `stopReason: "error"`; the agent loop pairs every emitted-but-unrun
	// call with a synthetic `executed: false` result. With positive proof that
	// none of them ran, the turn is replay-safe the same way a post-call
	// classifier refusal is, so the configured retry/fallback policy gets its
	// chance instead of surfacing the socket error as terminal.
	describe.each([
		[
			"socket close",
			"The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()",
		],
		[
			"Codex body-read error",
			"Anthropic stream error (api_error): Transport error reading Codex response body: error decoding response body",
		],
	])("%s with emitted tool calls", (_label, errorMessage) => {
		function transportError(content: AssistantMessage["content"]): AssistantMessage {
			const message = makeMessage(content, model);
			message.errorMessage = errorMessage;
			return message;
		}

		function toolCall(id: string): AssistantMessage["content"][number] {
			return { type: "toolCall", id, name: "bash", arguments: { command: "ssh host" } };
		}

		function syntheticResult(toolCallId: string): ToolResultMessage<SyntheticToolResultDetails> {
			return {
				role: "toolResult",
				toolCallId,
				toolName: "bash",
				content: [{ type: "text", text: "Tool call was not executed." }],
				isError: true,
				details: { __synthetic: true, source: "assistant_stop_error", executed: false },
				timestamp: Date.now(),
			};
		}

		function realResult(toolCallId: string): ToolResultMessage {
			return {
				role: "toolResult",
				toolCallId,
				toolName: "bash",
				content: [{ type: "text", text: "ok" }],
				isError: false,
				timestamp: Date.now(),
			};
		}

		function recoveryForTransport(message: AssistantMessage, tail: readonly AgentMessage[]): TurnRecovery {
			return new TurnRecovery(createHost(model, modelRegistry, { messages: [message as AgentMessage, ...tail] }));
		}

		it("retries when the only tool call provably never executed", () => {
			const message = transportError([toolCall("call-1")]);
			expect(recoveryForTransport(message, [syntheticResult("call-1")]).isRetryableError(message)).toBe(true);
		});

		it("does not retry when the tool call produced a real result", () => {
			const message = transportError([toolCall("call-1")]);
			const recovery = recoveryForTransport(message, [realResult("call-1")]);
			expect(recovery.isRetryableError(message)).toBe(false);
			expect(recovery.classifyResolvedInterruptedToolTurn(message)).toBeUndefined();
		});

		it("does not retry when a synthetic result is followed by a real result for the same call", () => {
			const message = transportError([toolCall("call-1")]);
			const recovery = recoveryForTransport(message, [syntheticResult("call-1"), realResult("call-1")]);
			expect(recovery.isRetryableError(message)).toBe(false);
			expect(recovery.classifyResolvedInterruptedToolTurn(message)).toBeUndefined();
		});

		it("does not retry when only some tool calls went unexecuted", () => {
			const message = transportError([toolCall("call-1"), toolCall("call-2")]);
			const recovery = recoveryForTransport(message, [realResult("call-1"), syntheticResult("call-2")]);
			expect(recovery.isRetryableError(message)).toBe(false);
		});

		it("does not retry when the turn also committed visible text", () => {
			const message = transportError([{ type: "text", text: "Connecting..." }, toolCall("call-1")]);
			expect(recoveryForTransport(message, [syntheticResult("call-1")]).isRetryableError(message)).toBe(false);
		});

		it("does not retry when the tool call has no result at all", () => {
			const message = transportError([toolCall("call-1")]);
			expect(recoveryForTransport(message, []).isRetryableError(message)).toBe(false);
		});

		it("does not retry when one call is synthetic-paired and another has no result", () => {
			const message = transportError([toolCall("call-1"), toolCall("call-2")]);
			expect(recoveryForTransport(message, [syntheticResult("call-1")]).isRetryableError(message)).toBe(false);
		});

		it("does not retry generated images beside a provably unexecuted call", () => {
			const message = transportError([
				{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" },
				toolCall("call-1"),
			]);
			expect(recoveryForTransport(message, [syntheticResult("call-1")]).isRetryableError(message)).toBe(false);
		});

		it("does not retry Anthropic server tools beside a provably unexecuted call", () => {
			const message = transportError([
				{
					type: "anthropicServerTool",
					block: { type: "server_tool_use", id: "srv-1", name: "web_search", input: { query: "status" } },
				},
				toolCall("call-1"),
			]);
			expect(recoveryForTransport(message, [syntheticResult("call-1")]).isRetryableError(message)).toBe(false);
		});
	});

	describe("HTTP/2 stream reset after resolved tool calls", () => {
		const nghttp2Internal = "Stream closed with error code NGHTTP2_INTERNAL_ERROR";
		const nghttp2Refused = "Stream closed with error code NGHTTP2_REFUSED_STREAM";
		const stallMessage = "Provider stream stalled while waiting for the next event";

		function cursorMessage(content: AssistantMessage["content"], errorMessage: string): AssistantMessage {
			const message = makeMessage(content, model);
			message.provider = "cursor";
			message.errorMessage = errorMessage;
			return message;
		}

		function execToolCall(id: string, marked = false): AssistantMessage["content"][number] {
			const block: AssistantMessage["content"][number] = {
				type: "toolCall",
				id,
				name: "bash",
				arguments: { command: "pwd" },
			};
			if (marked) (block as { [kCursorExecResolved]?: true })[kCursorExecResolved] = true;
			return block;
		}

		function mcpToolCall(id: string): AssistantMessage["content"][number] {
			return {
				type: "toolCall",
				id,
				name: "mcp__databricks_production_execute_sql",
				arguments: { query: "SELECT 1" },
			};
		}

		function realResult(toolCallId: string, toolName = "bash"): ToolResultMessage {
			return {
				role: "toolResult",
				toolCallId,
				toolName,
				content: [{ type: "text", text: "/workspace" }],
				isError: false,
				timestamp: Date.now(),
			};
		}

		function recoveryForReset(message: AssistantMessage, tail: readonly AgentMessage[]): TurnRecovery {
			return new TurnRecovery(createHost(model, modelRegistry, { messages: [message as AgentMessage, ...tail] }));
		}

		function pythonResetMessage(content: AssistantMessage["content"], errorMessage: string): AssistantMessage {
			return {
				...makeMessage(content, model),
				api: "openai-codex-responses",
				provider: "openai-codex",
				errorId: 0,
				errorMessage,
			};
		}

		describe.each([
			[
				"Python HTTP/2 reset",
				"Codex error event: <StreamReset stream_id:1283, error_code:2, remote_reset:True> (code=api_error)",
			],
			[
				"Python HTTP/1.1 chunked body",
				"Codex error event: peer closed connection without sending complete message body (incomplete chunked read) (code=api_error)",
			],
		])("%s recovery", (_label, errorMessage) => {
			it("preserves the replay veto with committed text", () => {
				const message = pythonResetMessage([{ type: "text", text: "Partial answer." }], errorMessage);
				const recovery = recoveryForReset(message, []);
				expect(recovery.isRetryableError(message)).toBe(false);
				expect(recovery.classifyResolvedInterruptedToolTurn(message)).toBeUndefined();
			});

			it("continues completed tools through preserved-turn recovery", () => {
				const message = pythonResetMessage([execToolCall("call-1")], errorMessage);
				const recovery = recoveryForReset(message, [realResult("call-1")]);
				expect(recovery.isRetryableError(message)).toBe(false);
				expect(recovery.classifyResolvedInterruptedToolTurn(message)).toBe("stream-stall");
			});

			it("keeps an unresolved tool outside recovery", () => {
				const message = pythonResetMessage([execToolCall("call-1")], errorMessage);
				const recovery = recoveryForReset(message, []);
				expect(recovery.isRetryableError(message)).toBe(false);
				expect(recovery.classifyResolvedInterruptedToolTurn(message)).toBeUndefined();
			});
		});

		it("continues a Cursor NGHTTP2_INTERNAL_ERROR after a marked exec result", () => {
			const message = cursorMessage([execToolCall("call-1", true)], nghttp2Internal);
			const recovery = recoveryForReset(message, [realResult("call-1")]);
			expect(recovery.isRetryableError(message)).toBe(false);
			expect(recovery.classifyResolvedInterruptedToolTurn(message)).toBe("stream-stall");
		});

		it("continues a Cursor NGHTTP2_REFUSED_STREAM after a marked exec result", () => {
			const message = cursorMessage([execToolCall("call-1", true)], nghttp2Refused);
			expect(recoveryForReset(message, [realResult("call-1")]).classifyResolvedInterruptedToolTurn(message)).toBe(
				"stream-stall",
			);
		});

		it.each([
			"Request was aborted",
			"Request was aborted.",
			"The operation was aborted",
			"The operation was aborted.",
		])("resumes a generic %s abort after resolved tool calls", errorMessage => {
			const message = cursorMessage([execToolCall("call-1")], errorMessage);
			expect(recoveryForReset(message, [realResult("call-1")]).classifyResolvedInterruptedToolTurn(message)).toBe(
				"reasonless-abort",
			);
		});

		it("continues a Cursor HTTP/2 reset after an unmarked MCP result", () => {
			const message = cursorMessage([mcpToolCall("mcp-1")], nghttp2Internal);
			const recovery = recoveryForReset(message, [realResult("mcp-1", "mcp__databricks_production_execute_sql")]);
			expect(recovery.classifyResolvedInterruptedToolTurn(message)).toBe("stream-stall");
		});

		it("continues a Cursor idle stall after an unmarked MCP call", () => {
			const message = cursorMessage([mcpToolCall("mcp-1")], stallMessage);
			const recovery = recoveryForReset(message, [realResult("mcp-1", "mcp__databricks_production_execute_sql")]);
			expect(recovery.classifyResolvedInterruptedToolTurn(message)).toBe("stream-stall");
		});

		it("does not continue an HTTP/2 reset whose tool call has no result", () => {
			const message = cursorMessage([execToolCall("call-1", true)], nghttp2Internal);
			expect(recoveryForReset(message, []).classifyResolvedInterruptedToolTurn(message)).toBeUndefined();
		});

		it("does not continue an HTTP/2 CANCEL reset", () => {
			const message = cursorMessage([execToolCall("call-1", true)], "Stream closed with error code NGHTTP2_CANCEL");
			expect(
				recoveryForReset(message, [realResult("call-1")]).classifyResolvedInterruptedToolTurn(message),
			).toBeUndefined();
		});

		it("matches a Connect-wrapped NGHTTP2 close", () => {
			const message = cursorMessage(
				[mcpToolCall("mcp-1")],
				"Connect error failed_precondition: Error: Stream closed with error code NGHTTP2_INTERNAL_ERROR",
			);
			expect(
				recoveryForReset(message, [
					realResult("mcp-1", "mcp__databricks_production_execute_sql"),
				]).classifyResolvedInterruptedToolTurn(message),
			).toBe("stream-stall");
		});
	});

	describe("premature stream close after resolved tool calls", () => {
		const completionsClose = "OpenAI completions stream closed before a finish_reason was received";
		const responsesClose = "OpenAI responses stream closed before a terminal response event was received";
		const codexClose = "Codex stream ended before terminal completion event";
		const cursorClose = "Cursor stream ended before turnEnded";

		function gatewayMessage(content: AssistantMessage["content"], errorMessage: string): AssistantMessage {
			const message = makeMessage(content, model);
			message.provider = "opencode-go";
			message.errorMessage = errorMessage;
			// Production persists the Transient flag that ProviderResponseError(kind:
			// "incomplete-stream") attaches; the bare message text classifies as 0.
			message.errorId = AIError.create(AIError.Flag.Transient);
			return message;
		}

		function recoveryForClose(message: AssistantMessage, tail: readonly AgentMessage[]): TurnRecovery {
			return new TurnRecovery(createHost(model, modelRegistry, { messages: [message as AgentMessage, ...tail] }));
		}

		it.each([
			["completions", completionsClose],
			["responses", responsesClose],
			["Codex responses", codexClose],
			["Cursor", cursorClose],
		])("continues a premature %s close after a resolved tool call", (_provider, errorMessage) => {
			const message = gatewayMessage(
				[{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "pwd" } }],
				errorMessage,
			);
			const recovery = recoveryForClose(message, [
				{
					role: "toolResult",
					toolCallId: "call-1",
					toolName: "bash",
					content: [{ type: "text", text: "Tool call was not executed." }],
					isError: true,
					details: { __synthetic: true, source: "assistant_stop_error", executed: false },
					timestamp: Date.now(),
				},
			]);
			expect(recovery.classifyResolvedInterruptedToolTurn(message)).toBe("stream-stall");
		});

		it("does not continue a premature close whose tool call has no result", () => {
			const message = gatewayMessage(
				[{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "pwd" } }],
				completionsClose,
			);
			expect(recoveryForClose(message, []).classifyResolvedInterruptedToolTurn(message)).toBeUndefined();
		});

		it("does not continue an unrelated provider error", () => {
			const message = gatewayMessage(
				[{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "pwd" } }],
				"Provider returned 500 boom",
			);
			const recovery = recoveryForClose(message, [
				{
					role: "toolResult",
					toolCallId: "call-1",
					toolName: "bash",
					content: [{ type: "text", text: "/workspace" }],
					isError: false,
					timestamp: Date.now(),
				},
			]);
			expect(recovery.classifyResolvedInterruptedToolTurn(message)).toBeUndefined();
		});
	});

	it("maps an ephemeral fallback hop to the default chain instead of a shared later-listed role", () => {
		const vision = getBundledModel("openai", "gpt-4o-mini");
		if (!vision) throw new Error("Expected bundled model gpt-4o-mini");
		const selector = `${model.provider}/${model.id}`;
		const recovery = new TurnRecovery(
			createHost(model, modelRegistry, {
				lastModelChangeRole: "fallback",
				modelRoles: {
					default: selector,
					vision: selector,
				},
				fallbackChains: {
					vision: [`${vision.provider}/${vision.id}`],
					default: [`${vision.provider}/${vision.id}`],
				},
			}),
		);
		expect(recovery.resolveRetryFallbackRole(selector, model)).toBe("default");
	});

	it("uses the live vision role when that role shares a model with default", () => {
		const visionFallback = getBundledModel("openai", "gpt-4o-mini");
		if (!visionFallback) throw new Error("Expected bundled model gpt-4o-mini");
		const selector = `${model.provider}/${model.id}`;
		const recovery = new TurnRecovery(
			createHost(model, modelRegistry, {
				lastModelChangeRole: "vision",
				modelRoles: {
					default: selector,
					vision: selector,
				},
				fallbackChains: {
					vision: [`${visionFallback.provider}/${visionFallback.id}`],
					default: [`${visionFallback.provider}/${visionFallback.id}`],
				},
			}),
		);
		expect(recovery.resolveRetryFallbackRole(selector, model)).toBe("vision");
	});

	it("ignores a recorded role whose assignment no longer matches the active model", () => {
		const vision = getBundledModel("openai", "gpt-4o-mini");
		if (!vision) throw new Error("Expected bundled model gpt-4o-mini");
		const selector = `${model.provider}/${model.id}`;
		const recovery = new TurnRecovery(
			createHost(model, modelRegistry, {
				lastModelChangeRole: "vision",
				modelRoles: {
					default: selector,
					vision: `${vision.provider}/${vision.id}`,
				},
				fallbackChains: {
					vision: [`${vision.provider}/${vision.id}`],
					default: [`${vision.provider}/${vision.id}`],
				},
			}),
		);
		expect(recovery.resolveRetryFallbackRole(selector, model)).toBe("default");
	});

	it("attaches the default chain to an ephemeral-hopped model that is not default's primary (#12421)", () => {
		const other = getBundledModel("openai", "gpt-4o-mini");
		if (!other) throw new Error("Expected bundled model gpt-4o-mini");
		const recovery = new TurnRecovery(
			createHost(other, modelRegistry, {
				lastModelChangeRole: "fallback",
				modelRoles: {
					default: `${model.provider}/${model.id}`,
				},
				fallbackChains: {
					default: [`${model.provider}/${model.id}`],
				},
			}),
		);
		// Resolving no chain let a wait past retry.maxDelayMs fail-fast with no
		// walk (#12421), for `/model`-chosen models and ephemeral hops alike. A
		// walk that produced the hop stays reachable first through
		// retryFallbackChainKeys' pinned `#activeRetryFallback.role`, so
		// attaching `default` here cannot displace the owning chain.
		expect(recovery.resolveRetryFallbackRole(`${other.provider}/${other.id}`, other)).toBe("default");
	});

	// Gemini reports MALFORMED_FUNCTION_CALL when the model transcribes the call
	// as text (`call:default_api:read{…}`). The text is committed, so the replay
	// retry refuses the turn; the session must still recover by keeping the turn
	// and continuing with a corrective reminder instead of pinning the error.
	describe("malformed function call without a structured tool call", () => {
		function malformedTextTurn(): AssistantMessage {
			const message = makeMessage(
				[
					{
						type: "text",
						text: "```call:default_api:read{i:Read call_frame.rs,path:src/call_frame.rs:215-320}```",
					},
				],
				model,
			);
			message.errorMessage = "Generation failed with finish reason: MALFORMED_FUNCTION_CALL";
			return message;
		}

		function continuationHost(message: AssistantMessage) {
			const messages: AgentMessage[] = [message];
			const continues: string[] = [];
			const host = createHost(model, modelRegistry, { messages });
			host.agent = {
				state: { messages },
				appendMessage: (appended: AgentMessage) => messages.push(appended),
			} as never;
			host.scheduleAgentContinue = options => continues.push(options.source);
			return { host, messages, continues };
		}

		it("continues with a hidden corrective reminder when replay is refused", () => {
			const message = malformedTextTurn();
			const { host, messages, continues } = continuationHost(message);
			const recovery = new TurnRecovery(host);

			expect(recovery.isRetryableError(message)).toBe(false);
			expect(recovery.handleMalformedFunctionCallStop(message)).toBe(true);

			expect(messages[0]).toBe(message);
			const reminder = messages[1];
			expect(reminder).toMatchObject({ role: "custom", customType: CONTINUE_REMINDER_MESSAGE_TYPE });
			if (reminder?.role !== "custom") throw new Error("expected the continue reminder");
			const text =
				typeof reminder.content === "string"
					? reminder.content
					: reminder.content.map(part => (part.type === "text" ? part.text : "")).join("");
			expect(text).toContain("malformed");
			expect(text).toContain("Attempt #1/3");
			expect(continues).toEqual(["malformed-function-call-retry"]);
		});

		it("stops continuing past the per-prompt cap and resets on a new prompt", () => {
			const message = malformedTextTurn();
			const { host, continues } = continuationHost(message);
			const recovery = new TurnRecovery(host);

			expect(recovery.handleMalformedFunctionCallStop(message)).toBe(true);
			expect(recovery.handleMalformedFunctionCallStop(message)).toBe(true);
			expect(recovery.handleMalformedFunctionCallStop(message)).toBe(true);
			expect(recovery.handleMalformedFunctionCallStop(message)).toBe(false);
			expect(continues).toHaveLength(3);

			recovery.resetForNewPrompt();
			expect(recovery.handleMalformedFunctionCallStop(message)).toBe(true);
		});

		it("ignores errors that are not malformed function calls", () => {
			const message = makeMessage([{ type: "text", text: "partial answer" }], model);
			message.errorMessage = "500 Internal Server Error";
			const { host, messages, continues } = continuationHost(message);
			const recovery = new TurnRecovery(host);

			expect(recovery.handleMalformedFunctionCallStop(message)).toBe(false);
			expect(messages).toHaveLength(1);
			expect(continues).toEqual([]);
		});
	});

	// A stream that dies after text rendered cannot be replayed (duplicated
	// output) and has no tool calls for the preserved-turn continuation, so the
	// session used to stop on "Anthropic stream stalled while waiting for the
	// next event". It must keep the partial turn and continue after it.
	describe("mid-stream transport failure after committed text", () => {
		function stalledTextTurn(
			content: AssistantMessage["content"] = [{ type: "text", text: "Here is the first half of the answ" }],
			errorMessage = "Anthropic stream stalled while waiting for the next event",
		): AssistantMessage {
			const message = makeMessage(content, model);
			message.errorMessage = errorMessage;
			message.errorId = AIError.create(AIError.Flag.Transient);
			return message;
		}

		function continuationHost(message: AssistantMessage, textOutputCommitted = true) {
			const messages: AgentMessage[] = [message];
			const continues: string[] = [];
			const host = createHost(model, modelRegistry, { messages, textOutputCommitted });
			host.agent = {
				state: { messages },
				appendMessage: (appended: AgentMessage) => messages.push(appended),
			} as never;
			host.scheduleAgentContinue = options => continues.push(options.source);
			return { host, messages, continues };
		}

		it("keeps the partial turn and continues with a resume reminder", () => {
			const message = stalledTextTurn();
			const { host, messages, continues } = continuationHost(message);
			const recovery = new TurnRecovery(host);

			expect(recovery.isRetryableError(message)).toBe(false);
			expect(recovery.classifyResolvedInterruptedToolTurn(message)).toBeUndefined();
			expect(recovery.handleCommittedTextStreamStall(message)).toBe(true);

			expect(messages[0]).toBe(message);
			const reminder = messages[1];
			if (reminder?.role !== "custom" || reminder.customType !== CONTINUE_REMINDER_MESSAGE_TYPE) {
				throw new Error("expected the continue reminder");
			}
			const text =
				typeof reminder.content === "string"
					? reminder.content
					: reminder.content.map(part => (part.type === "text" ? part.text : "")).join("");
			expect(text).toContain("Continue exactly where it stopped");
			expect(text).toContain("Attempt #1/3");
			expect(continues).toEqual(["stream-stall-continue"]);
		});

		it("also resumes HTTP/2 resets, premature closes, and sockets closed mid-body", () => {
			for (const errorMessage of [
				"Stream closed with error code NGHTTP2_INTERNAL_ERROR",
				"OpenAI responses stream closed before a terminal response event was received",
				"The socket connection was closed unexpectedly before the response completed",
				// A gateway/proxy that cuts the upstream stream substitutes an in-band
				// `error` frame for the missing terminal event; the provider reports it
				// as the same envelope truncation a dropped connection produces.
				"Anthropic stream envelope error: error frame received before message_stop (type=server_error code=upstream_stream_truncated): [upstream stream truncated (no completion event; 0 text chars)]",
			]) {
				const message = stalledTextTurn(undefined, errorMessage);
				const { host, continues } = continuationHost(message);
				expect(new TurnRecovery(host).handleCommittedTextStreamStall(message)).toBe(true);
				expect(continues).toEqual(["stream-stall-continue"]);
			}
		});

		it("resumes a Factory Droid Gemini text stream that ends without a finish reason", async () => {
			const truncated = JSON.stringify({
				candidates: [{ content: { role: "model", parts: [{ text: "Here is the first half" }] } }],
			});
			const message = await streamFactoryDroidGemini(
				factoryGemini(),
				{ messages: [{ role: "user", content: "hi", timestamp: 1 }] },
				{
					baseUrl: "https://api.factory.ai/api/llm/g/v1",
					headers: { "x-api-provider": "google" },
					fetch: captureFetch([], [truncated]),
				},
			).result();
			const { host, continues } = continuationHost(message);
			expect(new TurnRecovery(host).handleCommittedTextStreamStall(message)).toBe(true);
			expect(continues).toEqual(["stream-stall-continue"]);
		});

		it("stops continuing past the per-prompt cap and resets on a new prompt", () => {
			const message = stalledTextTurn();
			const { host, continues } = continuationHost(message);
			const recovery = new TurnRecovery(host);

			expect(recovery.handleCommittedTextStreamStall(message)).toBe(true);
			expect(recovery.handleCommittedTextStreamStall(message)).toBe(true);
			expect(recovery.handleCommittedTextStreamStall(message)).toBe(true);
			expect(recovery.handleCommittedTextStreamStall(message)).toBe(false);
			expect(continues).toHaveLength(3);

			recovery.resetForNewPrompt();
			expect(recovery.handleCommittedTextStreamStall(message)).toBe(true);
		});

		it.each(["error", "stop"] as const)(
			"continues a Codex steer rejection after committed text whatever stop reason ended the turn (%s)",
			stopReason => {
				// The native lane drops the response over omp's steer mid-stream like a
				// transport failure, and committed text vetoes the replay retry. The
				// rejection is a failure by its own text, not its stop reason: without a
				// continuation the session stops on a pinned "Request failed", or a turn
				// the provider ended as `stop` ends with the rest of its answer missing.
				const codex = getBundledModel("openai-codex", "gpt-6-astra");
				if (!codex) throw new Error("Expected bundled Codex model");
				const message = makeMessage(
					[{ type: "text", text: "RoboOMP's attribution is already in. I'll squash" }],
					codex,
				);
				message.stopReason = stopReason;
				message.errorMessage =
					"Codex error event: The experimental native turn lane cannot accept stateful WebSocket messages while a native turn is running. Start a new independent response.create turn instead. (code=unsupported_native_inflight_message)";
				const messages: AgentMessage[] = [message];
				const continues: string[] = [];
				const host = createHost(codex, modelRegistry, { messages, textOutputCommitted: true });
				host.agent = {
					state: { messages },
					appendMessage: (appended: AgentMessage) => messages.push(appended),
				} as never;
				host.scheduleAgentContinue = options => continues.push(options.source);
				const recovery = new TurnRecovery(host);

				expect(recovery.isRetryableError(message)).toBe(false);
				expect(recovery.handleCommittedTextStreamStall(message)).toBe(true);
				expect(messages[0]).toBe(message);
				expect(continues).toEqual(["stream-stall-continue"]);
			},
		);

		it("leaves uncommitted text, tool turns, other errors, and disabled retry to the error path", () => {
			const cases: Array<[AssistantMessage, boolean]> = [
				[stalledTextTurn(), false],
				[
					stalledTextTurn([
						{ type: "text", text: "Reading it now" },
						{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "a.ts" } },
					]),
					true,
				],
				[stalledTextTurn([{ type: "thinking", thinking: "Unshown reasoning" }]), true],
				[stalledTextTurn(undefined, "500 Internal Server Error"), true],
			];
			for (const [message, committed] of cases) {
				const { host, messages, continues } = continuationHost(message, committed);
				expect(new TurnRecovery(host).handleCommittedTextStreamStall(message)).toBe(false);
				expect(messages).toHaveLength(1);
				expect(continues).toEqual([]);
			}

			const message = stalledTextTurn();
			const { host, continues } = continuationHost(message);
			const recovery = new TurnRecovery(host);
			recovery.setAutoRetryEnabled(false);
			expect(recovery.handleCommittedTextStreamStall(message)).toBe(false);
			expect(continues).toEqual([]);
		});
	});

	describe("reasonless abort carrying only a fallback boundary", () => {
		// A mid-turn server-side fallback persists a `fallback` boundary block
		// before the fallback model emits anything. An abort right there leaves
		// `[fallback]`: bookkeeping, no output, so the turn is as replay-safe to
		// retry as an empty one.
		function abortedTurn(content: AssistantMessage["content"]): AssistantMessage {
			const message = makeMessage(content, model);
			message.stopReason = "aborted";
			message.errorMessage = "Request was aborted";
			return message;
		}

		it("retries a boundary-only abort and still settles one carrying output", () => {
			const boundary = abortedTurn([
				{ type: "fallback", from: { model: "claude-opus-5-5" }, to: { model: "claude-opus-4-8" } },
			]);
			expect(new TurnRecovery(createHost(model, modelRegistry)).isRetryableReasonlessAbort(boundary)).toBe(true);

			const withOutput = abortedTurn([
				{ type: "fallback", from: { model: "claude-opus-5-5" }, to: { model: "claude-opus-4-8" } },
				{ type: "text", text: "Partial answer" },
			]);
			expect(new TurnRecovery(createHost(model, modelRegistry)).isRetryableReasonlessAbort(withOutput)).toBe(false);
		});
	});

	it("claims an admitted prompt's turn after it waits out a busy agent, also when the session is disposed meanwhile", async () => {
		let disposed = false;
		let claims = 0;
		const host: TurnRecoveryHost = {
			...createHost(model, modelRegistry),
			agent: {
				state: { messages: [] },
				prompt: () => {
					claims++;
					return claims === 1 ? Promise.reject(new AgentBusyError()) : Promise.resolve();
				},
				// The run it waits behind ends, and a listener of that end disposes the session.
				waitForIdle: async () => {
					disposed = true;
				},
			} as never,
			isDisposed: () => disposed,
		};
		const recovery = new TurnRecovery(host);
		let claimedLive = 0;

		// A prompt admitted before the dispose still runs to a settled turn; only queued turns never start.
		await recovery.promptAgentWithIdleRetry([], undefined, () => claimedLive++);
		expect(disposed).toBe(true);
		expect({ claims, claimedLive }).toEqual({ claims: 2, claimedLive: 1 });
	});
});

// A call a guard held sent nothing, so its reply is no provider refusal, whatever the guard's reason carries. Turn
// recovery classifies a reply against the active model's API, and when that API differs it classifies a copy of the
// reply's fields and writes the id back: the held reply must not come back as blocked content. Controls: the same
// held reply under an active model of its own API, and a provider's own refusal under a different API.
describe("TurnRecovery classification of a held call's reply", () => {
	const MOCK_API_SOURCE = "test/turn-recovery-held-reply";
	const REASON = "held after an earlier failure (code=cyber_policy)";
	const anthropic = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!anthropic) throw new Error("Expected bundled model claude-sonnet-4-5");

	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	const removals: Array<() => void> = [];

	beforeAll(async () => {
		registerMockApi(MOCK_API_SOURCE);
		tempDir = TempDir.createSync("@pi-turn-recovery-held-");
		authStorage = await AuthStorage.create(tempDir.join("testauth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"), { settings: Settings.isolated() });
	});

	afterAll(() => {
		for (const remove of removals.splice(0)) remove();
		unregisterCustomApis(MOCK_API_SOURCE);
		authStorage.close();
		tempDir.removeSync();
	});

	/** The reply a call to a mock model ends with: held by a guard, or the provider's own failure with `REASON`. */
	async function replyOf(held: boolean): Promise<{ reply: AssistantMessage; mock: Model }> {
		const mock = createMockModel({
			id: `gpt-5.5-${held ? "held" : "refused"}`,
			handler: held ? { content: ["hi"] } : { stopReason: "error", errorMessage: REASON },
		});
		const remove = addModelCallGuard({
			refuse: candidate => (held && candidate.id === mock.id ? REASON : undefined),
		});
		try {
			const reply = await streamSimple(mock, { messages: [{ role: "user", content: "hi", timestamp: 0 }] }).result();
			return { reply, mock: mock as unknown as Model };
		} finally {
			remove();
		}
	}

	it.each([
		{ name: "a held reply under an active model of another API", held: true, sameApi: false, blocked: false },
		{
			name: "a held reply under an active model of its own API (control)",
			held: true,
			sameApi: true,
			blocked: false,
		},
		{ name: "a provider's refusal under another API (control)", held: false, sameApi: false, blocked: true },
	])("$name", async ({ held, sameApi, blocked }) => {
		const { reply, mock } = await replyOf(held);
		expect(reply.errorMessage).toBe(REASON);
		const recovery = new TurnRecovery(createHost(sameApi ? mock : anthropic, modelRegistry));

		expect(recovery.handleMalformedFunctionCallStop(reply)).toBe(false);

		expect({ blocked: AIError.is(reply.errorId, AIError.Flag.ContentBlocked) }).toEqual({ blocked });
	});
});
