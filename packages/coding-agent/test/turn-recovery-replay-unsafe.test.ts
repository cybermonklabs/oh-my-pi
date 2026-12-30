import { afterAll, afterEach, beforeAll, describe, expect, it, mock, spyOn } from "bun:test";
import { Agent, AgentBusyError, type AgentMessage, type SyntheticToolResultDetails } from "@oh-my-pi/pi-agent-core";
import { type AssistantMessage, streamSimple, type ToolResultMessage } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { addModelCallGuard } from "@oh-my-pi/pi-ai/model-call-guard";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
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
	type TextOutputSink,
	TurnRecovery,
	type TurnRecoveryHost,
} from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createProviderErrorMessage } from "../../ai/src/providers/error-message";

type Block = AssistantMessage["content"][number];

function bundled(provider: string, id: string): Model {
	const found = getBundledModel(provider, id);
	if (!found) throw new Error(`Expected bundled model ${provider}/${id}`);
	return found;
}

const model = bundled("anthropic", "claude-sonnet-4-5");
const mini = bundled("openai", "gpt-4o-mini");
const codex = bundled("openai-codex", "gpt-6.1-sol");
const SONNET = `${model.provider}/${model.id}`;
const MINI = `${mini.provider}/${mini.id}`;
const CHAIN = { [SONNET]: [MINI] };

const USAGE: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const TEXT: Block = { type: "text", text: "Visible partial answer" };
const THINK: Block = { type: "thinking", thinking: "Unshown reasoning" };
const BLANK: Block = { type: "text", text: "   \n\n  " };
const IMAGE: Block = { type: "image", data: "aW1hZ2U=", mimeType: "image/png" };
const SERVER_TOOL: Block = {
	type: "anthropicServerTool",
	block: { type: "server_tool_use", id: "srv-1", name: "web_search", input: { query: "status" } },
};
const MCP = "mcp__databricks_production_execute_sql";
const MALFORMED = { errorId: AIError.create(AIError.Flag.MalformedFunctionCall) };
const REFUSAL: Partial<AssistantMessage> = { stopDetails: { type: "refusal" } };
const QUOTA = "429 usage_limit_reached: You've reached your ChatGPT plan limit. Try again in ~9701 min.";

function call(id = "call-1", name = "bash", resolved = false): Block {
	const block: Block = { type: "toolCall", id, name, arguments: { command: "pwd" } };
	if (resolved) (block as { [kCursorExecResolved]?: true })[kCursorExecResolved] = true;
	return block;
}

function synthetic(toolCallId = "call-1"): ToolResultMessage<SyntheticToolResultDetails> {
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

function real(toolCallId = "call-1", toolName = "bash"): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text: "/workspace" }],
		isError: false,
		timestamp: Date.now(),
	};
}

function msg(content: Block[], extra: Partial<AssistantMessage> = {}, from: Model = model): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: from.api,
		provider: from.provider,
		model: from.id,
		usage: { ...USAGE },
		stopReason: "error",
		errorMessage: "timeout",
		timestamp: Date.now(),
		...extra,
	};
}

function codexQuota(content: Block[] = []): AssistantMessage {
	const failed = msg(content, { errorMessage: QUOTA }, codex);
	(failed as AssistantMessage & { [kUsageLimitRequestProvider]?: string })[kUsageLimitRequestProvider] =
		codex.provider;
	return failed;
}

function reminderText(message: AgentMessage | undefined): string {
	if (message?.role !== "custom" || message.customType !== CONTINUE_REMINDER_MESSAGE_TYPE) {
		throw new Error("expected the continue reminder");
	}
	return typeof message.content === "string"
		? message.content
		: message.content.map(part => (part.type === "text" ? part.text : "")).join("");
}

let tempDir: TempDir;
let authStorage: AuthStorage;
let modelRegistry: ModelRegistry;

interface HostOptions {
	fallbackChains?: Record<string, string[]>;
	textOutput?: TextOutputSink;
	messages?: AgentMessage[];
	lastModelChangeRole?: string;
	modelRoles?: Record<string, string>;
	shakeSucceeds?: boolean;
	contextFits?: boolean;
}

function createHost(current: Model = model, options: HostOptions = {}): TurnRecoveryHost {
	const settings = Settings.isolated({
		"retry.baseDelayMs": 1,
		...(options.fallbackChains ? { "retry.fallbackChains": options.fallbackChains } : {}),
		...(options.modelRoles ? { modelRoles: options.modelRoles } : {}),
	});
	for (const [role, selector] of Object.entries(options.modelRoles ?? {})) settings.setModelRole(role, selector);
	const state = { messages: options.messages ?? [] };
	// The session's router: the record site asks it which route the next run takes and records the failed one.
	const router = new ModelRouter({ registry: modelRegistry, settings });
	return {
		agent: {
			state,
			appendMessage: (appended: AgentMessage) => state.messages.push(appended),
			replaceMessages: (next: AgentMessage[]) => void (state.messages = next),
		} as never,
		sessionManager: {
			getLastModelChangeRole: () => options.lastModelChangeRole,
			getLatestCompaction: () => null,
			getBranchView: () => [],
			getSessionId: () => "test-session",
		} as never,
		persistedAssistantEntryId: () => undefined,
		settings,
		modelRegistry,
		configWarnings: [],
		model: () => current,
		requestedModel: () => current,
		modelRouter: () => router,
		contextFitsModel: () => options.contextFits !== false,
<<<<<<< HEAD
		textOutput: () => options.textOutput ?? "committed",
||||||| 571236a1085b
		textOutputCommitted: () => options.textOutputCommitted !== false,
=======
		getContextUsage: () => undefined,
		textOutputCommitted: () => options.textOutputCommitted !== false,
>>>>>>> 899836acd5f0
		thinkingLevel: () => undefined,
		configuredThinkingLevel: () => undefined,
		setThinkingLevel: () => {},
		thinkingLevelCeiling: () => undefined,
		isDisposed: () => false,
		isStreaming: () => false,
		isCompacting: () => false,
		abortInProgress: () => false,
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
		reconcileHead: async () => {},
		forceHeadFold: async () => {},
		resetCurrentResponsesProviderSession: () => {},
		maybeAutoRedeemReset: async () => ({ restored: false }),
		runAutoCompaction: async () => ({ continuationScheduled: false }) as RecoveryCompactionResult,
		shakeForRequestBodyReadTimeout: async () => options.shakeSucceeds === true,
		withBranchTransition: <T>(operation: () => T): T => operation(),
	};
}

const rec = (options: HostOptions = {}, current: Model = model) => new TurnRecovery(createHost(current, options));
const withTail = (message: AssistantMessage, tail: AgentMessage[] = []) => rec({ messages: [message, ...tail] });

/** Host whose continuations are recorded; the message is the only transcript entry. */
function continuationHost(message: AssistantMessage, options: HostOptions = {}, current: Model = model) {
	const messages: AgentMessage[] = [message];
	const continues: string[] = [];
	const host = createHost(current, { ...options, messages });
	host.scheduleAgentContinue = opts => continues.push(opts.source);
	return { recovery: new TurnRecovery(host), messages, continues };
}

describe("TurnRecovery replay-unsafe output classification", () => {
	beforeAll(async () => {
		tempDir = TempDir.createSync("pi-turn-recovery-replay-");
		authStorage = await AuthStorage.create(tempDir.join("testauth.db"));
		// Live-role resolution filters by provider auth; pin a runtime key so host env credentials don't matter.
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"), { settings: Settings.isolated() });
	});

	afterAll(() => {
		authStorage.close();
		tempDir.removeSync();
	});

	afterEach(() => mock.restore());

	it("does not admit a route or send a request when cancelled during its awaited change callback", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const requests: string[] = [];
		const agent = new Agent({
			initialState: { model, messages: [], tools: [], systemPrompt: ["Test"] },
			getApiKey: () => "test-key",
			streamFn: (serving, context, options) => {
				requests.push(`${serving.provider}/${serving.id}`);
				return createMockModel({
					provider: serving.provider,
					id: serving.id,
					handler: { content: ["answered"] },
				}).stream(serving, context, options);
			},
		});
		agent.setRouteHook(
			async () => ({ model: mini }),
			async () => {
				entered.resolve();
				await release.promise;
			},
		);
		const run = agent.prompt("Choose a route");
		await entered.promise;
		const cancelled = agent.abort();
		release.resolve();
		await Promise.all([run, cancelled]);
		expect(requests).toEqual([]);
		expect(agent.state.model).toBe(model);
		expect(agent.state.isStreaming).toBe(false);
	});

	it.each<[string, Block[], Partial<AssistantMessage>, boolean]>([
		["partial visible text", [TEXT], {}, false],
		["thinking only", [THINK], {}, true],
		["whitespace-only text", [BLANK], {}, true],
		["empty content", [], {}, true],
		["thinking then text", [THINK, TEXT], {}, false],
		["thinking plus whitespace text", [THINK, BLANK], {}, true],
		["generated image", [IMAGE], {}, false],
		["Anthropic server tool", [SERVER_TOOL], {}, false],
		["malformed call after text", [TEXT], MALFORMED, false],
		["malformed call after thinking", [THINK], MALFORMED, true],
		["refusal after thinking", [THINK], REFUSAL, true],
		["refusal with whitespace text", [BLANK], REFUSAL, true],
		["empty refusal", [], REFUSAL, true],
		["refusal after text", [TEXT], REFUSAL, false],
	])("isRetryableError: %s → %p", (_label, content, extra, expected) => {
		expect(rec().isRetryableError(msg(content, extra))).toBe(expected);
	});

	it.each<[string, Block[], TextOutputSink, boolean]>([
		["committed text", [TEXT], "committed", false],
		["thinking only", [THINK], "committed", true],
		["tool call", [call()], "committed", false],
		["buffered text", [TEXT], "buffered", true],
		["buffered text beside a tool call", [TEXT, call()], "buffered", false],
		["discardable text", [TEXT], "discardable", true],
	])("retry and hard fallback with a chain: %s → %p", (_label, content, textOutput, expected) => {
		const recovery = rec({ fallbackChains: CHAIN, textOutput });
		const message = msg(content);
		expect(recovery.isRetryableError(message)).toBe(expected);
		expect(recovery.isHardErrorFallbackEligible(message)).toBe(expected);
	});

	it("keeps pre-stream provider diagnostics replay-safe", () => {
		expect(rec().isRetryableError(createProviderErrorMessage(model, new Error("fetch failed")))).toBe(true);
	});

	it("keeps only output-free Fireworks Fast failures eligible for Fast→base fallback", () => {
		const fast = bundled("fireworks", "kimi-k3-fast");
		const recovery = rec({}, fast);
		expect(recovery.isFireworksFastFallbackEligible(msg([TEXT], {}, fast))).toBe(false);
		expect(recovery.isFireworksFastFallbackEligible(msg([], {}, fast))).toBe(true);
		expect(recovery.isFireworksFastFallbackEligible(msg([{ type: "text", text: "   \n" }], {}, fast))).toBe(true);
	});

	const OMLX =
		"oMLX prefill memory guard rejected this prompt: Prefill context too large for available memory (pre-chunk guard at 0 tokens, kv_len=10620): predicted peak would exceed prefill safety cap 105.1GB. Free system memory, or reduce context length.";
	it.each<[string, string, Partial<AssistantMessage>, HostOptions, Model, boolean]>([
		[
			"usage-backed payload overflow",
			"request_too_large: image count exceeds the limit of 20",
			{ usage: { ...USAGE, input: (model.contextWindow ?? 0) + 1_000 } },
			{},
			model,
			false,
		],
		[
			"text-ambiguous media-budget 413",
			"request_too_large: image count exceeds the limit of 20",
			{},
			{},
			model,
			true,
		],
		[
			"token overflow the live context exhibits",
			"prompt is too long: 250000 tokens > 200000 maximum",
			{},
			{ contextFits: false },
			model,
			false,
		],
		["overflow wording contradicting a fitting context", OMLX, {}, {}, model, true],
		["overflow wording with an unknown window", OMLX, {}, {}, { ...model, contextWindow: 0 }, false],
		[
			"provider-flagged overflow without overflow wording",
			"invalid_argument: request rejected",
			{ errorId: AIError.create(AIError.Flag.ContextOverflow) },
			{},
			model,
			false,
		],
	])("hard fallback for %s → %p", (_label, errorMessage, extra, options, current, expected) => {
		const message = msg([], { errorMessage, ...extra }, current);
		message.errorId ??= AIError.classifyMessage(message);
		expect(rec({ fallbackChains: CHAIN, ...options }, current).isHardErrorFallbackEligible(message)).toBe(expected);
	});

	it("does not replay a long OpenCode Go usage limit after committed text", () => {
		const go = bundled("opencode-go", "deepseek-v4-flash");
		const message = msg(
			[TEXT],
			{ errorMessage: "429 Weekly usage limit reached. type=GoUsageLimitError retry-after-ms=3242000" },
			go,
		);
		expect(rec({ fallbackChains: { [`${go.provider}/${go.id}`]: [MINI] } }, go).isRetryableError(message)).toBe(
			false,
		);
	});

	describe("Responses request-body read timeout", () => {
		const timeoutTurn = (content: Block[] = [], extra: Partial<AssistantMessage> = {}) =>
			msg(content, {
				api: "openai-responses",
				errorStatus: 408,
				errorMessage: "Timed out reading request body.",
				requestBodyReadTimeoutFullReplay: true,
				...extra,
			});
		const settled = (content: Block[]) => msg(content, { stopReason: "stop", errorMessage: undefined });

		it.each([
			["visible partial output", [TEXT]],
			["tool-call output", [call()]],
		])("keeps %s when the full-replay recovery is vetoed", async (_label, content) => {
			const message = timeoutTurn(content);
			const host = createHost(model, { messages: [message] });
			expect(await new TurnRecovery(host).handleResponsesRequestBodyReadTimeout(message)).toBe("handled-terminal");
			expect(host.agent.state.messages).toContain(message);
		});

		it("ignores a stale full-replay marker on an aborted turn", async () => {
			const message = timeoutTurn([], { stopReason: "aborted" });
			expect(await withTail(message).handleResponsesRequestBodyReadTimeout(message)).toBe("not-applicable");
		});

		it.each<[string, Block[] | undefined, "handled-retry" | "handled-terminal"]>([
			["re-arms after an intervening turn that produced output", [call("call-progress")], "handled-retry"],
			["stays one-shot while the same prompt makes no progress", undefined, "handled-terminal"],
			["does not re-arm on a settled turn without output", [], "handled-terminal"],
		])("%s", async (_label, between, second) => {
			const recovery = rec({ shakeSucceeds: true });
			expect(await recovery.handleResponsesRequestBodyReadTimeout(timeoutTurn())).toBe("handled-retry");
			if (between) await recovery.onAssistantSettledSuccessfully(settled(between));
			expect(await recovery.handleResponsesRequestBodyReadTimeout(timeoutTurn())).toBe(second);
		});
	});

	describe("usage-limit attribution to the issuing provider", () => {
		function quotaHost(current: Model) {
			const host = createHost(current, { fallbackChains: CHAIN });
			const delays: (number | undefined)[] = [];
			host.emitSessionEvent = async event => {
				if (event.type === "auto_retry_start") delays.push(event.delayMs);
			};
			const recovery = new TurnRecovery(host);
			const redeem = spyOn(host, "maybeAutoRedeemReset").mockResolvedValue({ restored: false });
			const cooldown = spyOn(host.modelRouter(), "recordFailure").mockImplementation(() => 0);
			return { host, recovery, delays, redeem, cooldown };
		}

		it.each([true, false])(
			"retries a delayed old-provider quota error promptly without blocking the healthy provider (recorded: %p)",
			async record => {
				const { recovery, delays, redeem, cooldown } = quotaHost(model);
				const mark = spyOn(authStorage.limits, "markReached").mockResolvedValue({ switched: false });
				const failed = codexQuota();
				if (record) await recovery.recordUsageLimitOutcome(failed);
				expect(mark).not.toHaveBeenCalled();
				expect(await recovery.handleRetryableError(failed)).toBe(true);
				expect(redeem).not.toHaveBeenCalled();
				expect(cooldown).not.toHaveBeenCalled();
				expect(delays[0] ?? Infinity).toBeLessThan(60_000);
			},
		);

		it("still attributes a same-provider quota error to the current provider", async () => {
			const mark = spyOn(authStorage.limits, "markReached").mockResolvedValue({ switched: true });
			const failed = msg([], {
				errorMessage: "429 usage_limit_reached: Weekly limit reached, retry-after-ms=1000",
				errorModelScoped: true,
			});
			expect(await rec().recordUsageLimitOutcome(failed)).toBe(true);
			expect(mark).toHaveBeenCalledWith("anthropic", "test-session", {
				retryAfterMs: expect.any(Number),
				providerTimed: true,
				modelScoped: true,
				baseUrl: model.baseUrl,
				modelId: model.id,
				signal: expect.any(AbortSignal),
			});
		});

		it("does not mark a usage limit for an error that is also a cyber_policy refusal", async () => {
			const mark = spyOn(authStorage.limits, "markReached").mockResolvedValue({ switched: true });
			try {
				// The error is classified both cyber_policy (ContentBlocked) and a quota limit. The refusal takes
				// precedence: no credential is marked or rotated.
				const failed = msg([], {
					errorMessage:
						"cyber_policy: This content was flagged for possible cybersecurity risk. 429 usage_limit_reached: Weekly limit reached, retry-after-ms=1000",
				});
				expect(await rec().recordUsageLimitOutcome(failed)).toBe(false);
				expect(mark).not.toHaveBeenCalled();
			} finally {
				mark.mockRestore();
			}
		});

		it("ignores old-provider quota policy when the model changes during marking", async () => {
			const { host, recovery, delays, redeem, cooldown } = quotaHost(codex);
			let active = codex;
			host.model = () => active;
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<{ switched: boolean }>();
			const mark = spyOn(authStorage.limits, "markReached").mockImplementation(async () => {
				entered.resolve();
				return release.promise;
			});
			const failed = codexQuota();
			const recording = recovery.recordUsageLimitOutcome(failed);
			await entered.promise;
			active = model;
			release.resolve({ switched: false });
			await recording;
			expect(mark).toHaveBeenCalledWith("openai-codex", "test-session", expect.any(Object));
			expect(await recovery.handleRetryableError(failed)).toBe(true);
			expect(redeem).not.toHaveBeenCalled();
			expect(cooldown).not.toHaveBeenCalled();
			expect(delays[0] ?? Infinity).toBeLessThan(60_000);
		});

		it("does not treat an old reset as current credential recovery after an awaited switch", async () => {
			const { host, recovery, delays, redeem, cooldown } = quotaHost(codex);
			let active = codex;
			host.model = () => active;
			spyOn(authStorage.limits, "markReached").mockResolvedValue({ switched: false });
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<{ restored: boolean }>();
			redeem.mockImplementation(async () => {
				entered.resolve();
				return release.promise;
			});
			const failed = codexQuota();
			await recovery.recordUsageLimitOutcome(failed);
			const retrying = recovery.handleRetryableError(failed);
			await entered.promise;
			active = model;
			release.resolve({ restored: true });
			expect(await retrying).toBe(true);
			expect(cooldown).not.toHaveBeenCalled();
			expect(delays[0]).toBeGreaterThan(0);
			expect(delays[0] ?? Infinity).toBeLessThan(60_000);
		});

		it("does not replay visible output or block the healthy provider for an old quota error", async () => {
			const recovery = rec();
			const mark = spyOn(authStorage.limits, "markReached").mockResolvedValue({ switched: false });
			const failed = codexQuota([TEXT]);
			expect(recovery.isRetryableError(failed)).toBe(false);
			await recovery.recordUsageLimitOutcome(failed);
			expect(mark).not.toHaveBeenCalled();
		});
	});

	// A post-call classifier refusal (errorId 0, so AIError.retriable can't rescue it), a Gemini malformed call, or a
	// transport error after a complete tool call: the agent loop pairs each unrun call with a synthetic
	// `executed: false` result. Only positive proof that no call ran makes the turn replay-safe.
	const TRANSPORT = {
		"socket close":
			"The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()",
		"Codex body-read error":
			"Anthropic stream error (api_error): Transport error reading Codex response body: error decoding response body",
	};
	describe.each<[string, Partial<AssistantMessage>]>([
		[
			"classifier refusal",
			{
				...REFUSAL,
				errorId: 0,
				errorMessage:
					"Refusal (cyber): This request triggered restrictions on violative cyber content and was blocked under Anthropic's Usage Policy.",
			},
		],
		["malformed function call", { errorMessage: "Generation failed with finish reason: MALFORMED_FUNCTION_CALL" }],
		["timeout", {}],
		...Object.entries(TRANSPORT).map(([label, errorMessage]): [string, Partial<AssistantMessage>] => [
			label,
			{ errorMessage },
		]),
	])("%s with emitted tool calls", (_kind, extra) => {
		it.each<[string, Block[], AgentMessage[], boolean]>([
			["the only call provably never executed", [call()], [synthetic()], true],
			["the call produced a real result", [call()], [real()], false],
			["a synthetic result is followed by a real one", [call()], [synthetic(), real()], false],
			["only some calls went unexecuted", [call("c1"), call("c2")], [real("c1"), synthetic("c2")], false],
			["the turn also committed visible text", [TEXT, call()], [synthetic()], false],
			["the call has no result", [call()], [], false],
			["one call is synthetic-paired and another unpaired", [call("c1"), call("c2")], [synthetic("c1")], false],
			["a generated image sits beside the call", [IMAGE, call()], [synthetic()], false],
			["a server tool sits beside the call", [SERVER_TOOL, call()], [synthetic()], false],
		])("when %s → retry %p", (_label, content, tail, expected) => {
			const message = msg(content, extra);
			expect(withTail(message, tail).isRetryableError(message)).toBe(expected);
		});
	});

	it.each(Object.values(TRANSPORT))("does not resume an executed tool after %s", errorMessage => {
		for (const tail of [[real()], [synthetic(), real()]]) {
			const message = msg([call()], { errorMessage });
			expect(withTail(message, tail).classifyResolvedInterruptedToolTurn(message)).toBeUndefined();
		}
	});

	describe("resolved interrupted tool turns", () => {
		const cursor = (errorMessage: string): Partial<AssistantMessage> => ({ provider: "cursor", errorMessage });
		// Production persists the Transient flag that ProviderResponseError(kind: "incomplete-stream") attaches.
		const gateway = (errorMessage: string): Partial<AssistantMessage> => ({
			provider: "opencode-go",
			errorMessage,
			errorId: AIError.create(AIError.Flag.Transient),
		});
		const PYTHON = [
			"Codex error event: <StreamReset stream_id:1283, error_code:2, remote_reset:True> (code=api_error)",
			"Codex error event: peer closed connection without sending complete message body (incomplete chunked read) (code=api_error)",
		];
		const python = (errorMessage: string): Partial<AssistantMessage> => ({
			api: "openai-codex-responses",
			provider: "openai-codex",
			errorId: 0,
			errorMessage,
		});
		const INTERNAL = "Stream closed with error code NGHTTP2_INTERNAL_ERROR";
		type Row = [
			string,
			Partial<AssistantMessage>,
			Block[],
			AgentMessage[],
			"reasonless-abort" | "stream-stall" | undefined,
		];

		it.each<Row>([
			...PYTHON.flatMap((e): Row[] => [
				[`committed text: ${e}`, python(e), [TEXT], [], undefined],
				[`completed tool: ${e}`, python(e), [call()], [real()], "stream-stall"],
				[`unresolved tool: ${e}`, python(e), [call()], [], undefined],
			]),
			[
				"Cursor NGHTTP2_INTERNAL_ERROR after a marked exec",
				cursor(INTERNAL),
				[call("call-1", "bash", true)],
				[real()],
				"stream-stall",
			],
			[
				"Cursor NGHTTP2_REFUSED_STREAM after a marked exec",
				cursor("Stream closed with error code NGHTTP2_REFUSED_STREAM"),
				[call("call-1", "bash", true)],
				[real()],
				"stream-stall",
			],
			...[
				"Request was aborted",
				"Request was aborted.",
				"The operation was aborted",
				"The operation was aborted.",
			].map((e): Row => [`generic abort: ${e}`, cursor(e), [call()], [real()], "reasonless-abort"]),
			[
				"Cursor HTTP/2 reset after an unmarked MCP result",
				cursor(INTERNAL),
				[call("m", MCP)],
				[real("m", MCP)],
				"stream-stall",
			],
			[
				"Cursor idle stall after an unmarked MCP call",
				cursor("Provider stream stalled while waiting for the next event"),
				[call("m", MCP)],
				[real("m", MCP)],
				"stream-stall",
			],
			[
				"Connect-wrapped NGHTTP2 close",
				cursor(`Connect error failed_precondition: Error: ${INTERNAL}`),
				[call("m", MCP)],
				[real("m", MCP)],
				"stream-stall",
			],
			["HTTP/2 reset without a result", cursor(INTERNAL), [call("call-1", "bash", true)], [], undefined],
			[
				"HTTP/2 CANCEL reset",
				cursor("Stream closed with error code NGHTTP2_CANCEL"),
				[call("call-1", "bash", true)],
				[real()],
				undefined,
			],
			...[
				"OpenAI completions stream closed before a finish_reason was received",
				"OpenAI responses stream closed before a terminal response event was received",
				"Codex stream ended before terminal completion event",
				"Cursor stream ended before turnEnded",
			].map((e): Row => [`premature close: ${e}`, gateway(e), [call()], [synthetic()], "stream-stall"]),
			[
				"premature close without a result",
				gateway("OpenAI completions stream closed before a finish_reason was received"),
				[call()],
				[],
				undefined,
			],
			["unrelated provider error", gateway("Provider returned 500 boom"), [call()], [real()], undefined],
		])("%s → %p", (_label, extra, content, tail, expected) => {
			const message = msg(content, extra);
			expect(withTail(message, tail).classifyResolvedInterruptedToolTurn(message)).toBe(expected);
		});

		it.each([...PYTHON, INTERNAL])("never replays %s", errorMessage => {
			const extra = errorMessage === INTERNAL ? cursor(INTERNAL) : python(errorMessage);
			for (const [content, tail] of [
				[[TEXT], []],
				[[call("call-1", "bash", true)], [real()]],
				[[call()], []],
			] as [Block[], AgentMessage[]][]) {
				const message = msg(content, extra);
				expect(withTail(message, tail).isRetryableError(message)).toBe(false);
			}
		});
	});

	it.each<[string, Model, string, Record<string, string>, Record<string, string[]>, string]>([
		[
			"maps an ephemeral fallback hop to default instead of a shared later-listed role",
			model,
			"fallback",
			{ default: SONNET, vision: SONNET },
			{ vision: [MINI], default: [MINI] },
			"default",
		],
		[
			"uses the live vision role when it shares a model with default",
			model,
			"vision",
			{ default: SONNET, vision: SONNET },
			{ vision: [MINI], default: [MINI] },
			"vision",
		],
		[
			"ignores a recorded role whose assignment no longer matches",
			model,
			"vision",
			{ default: SONNET, vision: MINI },
			{ vision: [MINI], default: [MINI] },
			"default",
		],
		// #12421: resolving no chain let a wait past retry.maxDelayMs fail fast; the walk that produced the hop stays
		// reachable first through the pinned active fallback role, so attaching `default` cannot displace it.
		[
			"attaches the default chain to an ephemeral hop that is not default's primary (#12421)",
			mini,
			"fallback",
			{ default: SONNET },
			{ default: [SONNET] },
			"default",
		],
	])("%s", (_label, current, lastModelChangeRole, modelRoles, fallbackChains, expected) => {
		const recovery = rec({ lastModelChangeRole, modelRoles, fallbackChains }, current);
		expect(recovery.resolveRetryFallbackRole(`${current.provider}/${current.id}`, current)).toBe(expected);
	});

	it("does not inherit a pinned fallback role for an explicitly unpinned owner (#15101)", () => {
		const recovery = new TurnRecovery(
			createHost(model, {
				fallbackChains: { default: ["openai/gpt-4o"], advisor: [MINI] },
				modelRoles: { advisor: SONNET },
			}),
		);
		expect(recovery.retryFallbackChainKeys(SONNET, model, { pinnedRole: undefined, roleHint: "advisor" })).toEqual([
			"advisor",
		]);
		expect(recovery.retryFallbackChainKeys(SONNET, model, { pinnedRole: "default", roleHint: "advisor" })).toEqual([
			"default",
			"advisor",
		]);
	});

	// Gemini reports MALFORMED_FUNCTION_CALL when the model transcribes the call as text; a stream dying after text
	// rendered cannot be replayed either. Both keep the committed turn and continue with a corrective reminder.
	const malformedTextTurn = () =>
		msg(
			[{ type: "text", text: "```call:default_api:read{i:Read call_frame.rs,path:src/call_frame.rs:215-320}```" }],
			{
				errorMessage: "Generation failed with finish reason: MALFORMED_FUNCTION_CALL",
			},
		);
	const stalledTextTurn = (
		content: Block[] = [{ type: "text", text: "Here is the first half of the answ" }],
		errorMessage = "Anthropic stream stalled while waiting for the next event",
	) => msg(content, { errorMessage, errorId: AIError.create(AIError.Flag.Transient) });

	it.each<[string, () => AssistantMessage, (r: TurnRecovery, m: AssistantMessage) => boolean, string, string]>([
		[
			"malformed function call",
			malformedTextTurn,
			(r, m) => r.handleMalformedFunctionCallStop(m),
			"malformed",
			"malformed-function-call-retry",
		],
		[
			"schema enforcement failure after text",
			() =>
				msg([TEXT], {
					errorMessage: "The model's output did not match a strict tool schema (schema_enforcement_failed)",
					errorId: AIError.create(AIError.Flag.ProviderFinishError),
					stopDetails: { type: "schema_enforcement_failed" },
				}),
			(r, m) => r.handleMalformedFunctionCallStop(m),
			"did not match that tool's input schema",
			"malformed-function-call-retry",
		],
		[
			"committed-text stream stall",
			stalledTextTurn,
			(r, m) => r.handleCommittedTextStreamStall(m),
			"Continue exactly where it stopped",
			"stream-stall-continue",
		],
	])("continues a %s once replay is refused, capped per prompt", (_label, turn, handle, phrase, source) => {
		const message = turn();
		const { recovery, messages, continues } = continuationHost(message);
		expect(recovery.isRetryableError(message)).toBe(false);
		expect(recovery.classifyResolvedInterruptedToolTurn(message)).toBeUndefined();
		expect(handle(recovery, message)).toBe(true);
		expect(messages[0]).toBe(message);
		const text = reminderText(messages[1]);
		expect(text).toContain(phrase);
		expect(text).toContain("Attempt #1/3");
		expect(continues).toEqual([source]);

		expect(handle(recovery, message)).toBe(true);
		expect(handle(recovery, message)).toBe(true);
		expect(handle(recovery, message)).toBe(false);
		expect(continues).toHaveLength(3);
		recovery.resetForNewPrompt();
		expect(handle(recovery, message)).toBe(true);
	});

	it("ignores errors that are not malformed function calls", () => {
		const message = msg([TEXT], { errorMessage: "500 Internal Server Error" });
		const { recovery, messages, continues } = continuationHost(message);
		expect(recovery.handleMalformedFunctionCallStop(message)).toBe(false);
		expect(messages).toHaveLength(1);
		expect(continues).toEqual([]);
	});

	it.each([
		"Stream closed with error code NGHTTP2_INTERNAL_ERROR",
		"OpenAI responses stream closed before a terminal response event was received",
		"The socket connection was closed unexpectedly before the response completed",
		// A proxy that cuts the upstream stream substitutes an in-band error frame for the missing terminal event.
		"Anthropic stream envelope error: error frame received before message_stop (type=server_error code=upstream_stream_truncated): [upstream stream truncated (no completion event; 0 text chars)]",
	])("resumes committed text after %s", errorMessage => {
		const message = stalledTextTurn(undefined, errorMessage);
		const { recovery, continues } = continuationHost(message);
		expect(recovery.handleCommittedTextStreamStall(message)).toBe(true);
		expect(continues).toEqual(["stream-stall-continue"]);
	});

<<<<<<< HEAD
	it("continues a Codex turn the native lane dropped over omp's steer after committed text", () => {
		const astra = bundled("openai-codex", "gpt-6-astra");
		const message = msg(
			[{ type: "text", text: "RoboOMP's attribution is already in. I'll squash" }],
			{
				errorMessage:
					"Codex error event: The experimental native turn lane cannot accept stateful WebSocket messages while a native turn is running. Start a new independent response.create turn instead. (code=unsupported_native_inflight_message)",
			},
			astra,
		);
		const { recovery, messages, continues } = continuationHost(message, {}, astra);
		expect(recovery.isRetryableError(message)).toBe(false);
		expect(recovery.handleCommittedTextStreamStall(message)).toBe(true);
		expect(messages[0]).toBe(message);
		expect(continues).toEqual(["stream-stall-continue"]);
	});
||||||| 571236a1085b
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
		const { recovery, continues } = continuationHost(message);
		expect(recovery.handleCommittedTextStreamStall(message)).toBe(true);
		expect(continues).toEqual(["stream-stall-continue"]);
	});

	it("continues a Codex turn the native lane dropped over omp's steer after committed text", () => {
		const astra = bundled("openai-codex", "gpt-6-astra");
		const message = msg(
			[{ type: "text", text: "RoboOMP's attribution is already in. I'll squash" }],
			{
				errorMessage:
					"Codex error event: The experimental native turn lane cannot accept stateful WebSocket messages while a native turn is running. Start a new independent response.create turn instead. (code=unsupported_native_inflight_message)",
			},
			astra,
		);
		const { recovery, messages, continues } = continuationHost(message, {}, astra);
		expect(recovery.isRetryableError(message)).toBe(false);
		expect(recovery.handleCommittedTextStreamStall(message)).toBe(true);
		expect(messages[0]).toBe(message);
		expect(continues).toEqual(["stream-stall-continue"]);
	});
=======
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
		const { recovery, continues } = continuationHost(message);
		expect(recovery.handleCommittedTextStreamStall(message)).toBe(true);
		expect(continues).toEqual(["stream-stall-continue"]);
	});

	it.each(["error", "stop"] as const)(
		"continues a Codex steer rejection after committed text whatever stop reason ended the turn (%s)",
		stopReason => {
			// The native lane drops the response over omp's steer mid-stream like a
			// transport failure, and committed text vetoes the replay retry. The
			// rejection is a failure by its own text, not its stop reason: without a
			// continuation the session stops on a pinned "Request failed", or a turn
			// the provider ended as `stop` ends with the rest of its answer missing.
			const astra = bundled("openai-codex", "gpt-6-astra");
			const message = msg(
				[{ type: "text", text: "RoboOMP's attribution is already in. I'll squash" }],
				{
					stopReason,
					errorMessage:
						"Codex error event: The experimental native turn lane cannot accept stateful WebSocket messages while a native turn is running. Start a new independent response.create turn instead. (code=unsupported_native_inflight_message)",
				},
				astra,
			);
			const { recovery, messages, continues } = continuationHost(message, {}, astra);
			expect(recovery.isRetryableError(message)).toBe(false);
			expect(recovery.handleCommittedTextStreamStall(message)).toBe(true);
			expect(messages[0]).toBe(message);
			expect(continues).toEqual(["stream-stall-continue"]);
		},
	);
>>>>>>> 899836acd5f0

	it("leaves uncommitted text, tool turns, other errors, and disabled retry to the error path", () => {
		const cases: Array<[AssistantMessage, TextOutputSink]> = [
			[stalledTextTurn(), "buffered"],
			[stalledTextTurn([{ type: "text", text: "Reading it now" }, call()]), "committed"],
			[stalledTextTurn([THINK]), "committed"],
			[stalledTextTurn(undefined, "500 Internal Server Error"), "committed"],
		];
		for (const [message, textOutput] of cases) {
			const { recovery, messages, continues } = continuationHost(message, { textOutput });
			expect(recovery.handleCommittedTextStreamStall(message)).toBe(false);
			expect(messages).toHaveLength(1);
			expect(continues).toEqual([]);
		}
		const message = stalledTextTurn();
		const { recovery, continues } = continuationHost(message);
		recovery.setAutoRetryEnabled(false);
		expect(recovery.handleCommittedTextStreamStall(message)).toBe(false);
		expect(continues).toEqual([]);
	});

	// A mid-turn server-side fallback persists a `fallback` boundary before the fallback model emits anything; an
	// abort right there is as replay-safe as an empty turn.
	it("retries a boundary-only reasonless abort and still settles one carrying output", () => {
		const boundary: Block = {
			type: "fallback",
			from: { model: "claude-opus-5-5" },
			to: { model: "claude-opus-4-8" },
		};
		const aborted = (content: Block[]) =>
			msg(content, { stopReason: "aborted", errorMessage: "Request was aborted" });
		expect(rec().isRetryableReasonlessAbort(aborted([boundary]))).toBe(true);
		expect(rec().isRetryableReasonlessAbort(aborted([boundary, { type: "text", text: "Partial answer" }]))).toBe(
			false,
		);
	});

	it("claims an admitted prompt's turn after it waits out a busy agent, also when the session is disposed meanwhile", async () => {
		let disposed = false;
		let claims = 0;
		const host: TurnRecoveryHost = {
			...createHost(),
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
		await recovery.promptAgentWithIdleRetry(
			[],
			undefined,
			() => claimedLive++,
			undefined,
			() => false,
		);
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

	beforeAll(async () => {
		registerMockApi(MOCK_API_SOURCE);
		tempDir = TempDir.createSync("@pi-turn-recovery-held-");
		authStorage = await AuthStorage.create(tempDir.join("testauth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"), { settings: Settings.isolated() });
	});

	afterAll(() => {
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
		const recovery = new TurnRecovery(createHost(sameApi ? mock : model));

		expect(recovery.handleMalformedFunctionCallStop(reply)).toBe(false);

		expect({ blocked: AIError.is(reply.errorId, AIError.Flag.ContentBlocked) }).toEqual({ blocked });
	});
});
