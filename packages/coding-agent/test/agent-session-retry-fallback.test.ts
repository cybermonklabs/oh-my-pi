import * as path from "node:path";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { heldModelCall } from "@oh-my-pi/pi-ai/model-call-guard";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import {
	Effort,
	type ModelUsageHealth,
	type Api,
	type Context,
	type Model,
	type AssistantMessage,
	type ToolCall,
	type AnthropicFallbackCreditHandle,
	type ProviderSessionState,
	type FetchImpl,
	type Message,
} from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import * as aiStream from "@oh-my-pi/pi-ai/stream";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { formatModelString } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { sendSessionUserInput } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/send-user-input-handler";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { EPHEMERAL_MODEL_CHANGE_ROLE, type SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { gatewaySessionOptions } from "./helpers/anthropic-gateway";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import {
	convertToLlm,
	MODEL_FALLBACK_NOTICE_TYPE,
	USER_INTERRUPT_LABEL,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { CONTINUE_REMINDER_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { setPatchedFields } from "@oh-my-pi/pi-coding-agent/session/entry-patches";
import {
	cfgPersonality,
	cfgRetryEnabled,
	cfgRetryUsageReservePolicy,
} from "@oh-my-pi/pi-coding-agent/session/settings";
import { computerTurnInFlight, registerComputerController } from "@oh-my-pi/pi-coding-agent/tools/computer/supervisor";
import { editVariantForModel } from "@oh-my-pi/pi-coding-agent/utils/edit-mode";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import {
	account,
	applied,
	bundled,
	emptyUsage,
	errorStream,
	type FallbackRun,
	type FallbackSetup,
	GPT4O,
	HAIKU,
	lastAssistant,
	MINI,
	type Responder,
	type RetryFallbackHarness,
	retriesExhaustedErrorStream,
	retrySettings,
	SONNET,
	sel,
	textStream,
	turn,
	useRetryFallbackHarness,
	advisorNativeSummary,
	FLASH,
	finalizeCodexCapacityError,
	finalizedErrorStream,
	scriptedAgent,
	type Reply,
	transportErrorAfterToolCallStream,
	recordEvents,
	thinkingLoopErrorStream,
} from "./helpers/retry-fallback-harness";
import { fixedAdvisorTools } from "./helpers/agent-session-setup";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type AgentTool } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import { buildParams } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { createCodexProviderStreamError } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { type MockModel, type MockResponse, createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { parseModelPattern, formatModelStringWithRouting } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import {
	type ServingModel,
	validateRetryFallbackChains,
} from "@oh-my-pi/pi-coding-agent/session/retry-fallback-chains";
import type { ConfiguredThinkingLevel } from "@oh-my-pi/pi-coding-agent/utils/render-utils";
import { scheduler } from "node:timers/promises";
import { writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import type { ModelRefreshStrategy } from "@oh-my-pi/pi-catalog/model-manager";
import { resolveModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
<<<<<<< HEAD
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
||||||| 571236a1085b
import { TempDir, withTimeout, setAgentDir } from "@oh-my-pi/pi-utils";
=======
import { TempDir, withTimeout, setAgentDir } from "@oh-my-pi/pi-utils";
import * as logger from "@oh-my-pi/pi-utils/logger";
>>>>>>> 899836acd5f0
import { restoreEnvValue } from "./helpers/settings-test-state";

const OVERLOADED_503 = "overloaded_error: provider returned error 503";
const KIMI_FAST = "fireworks/kimi-k3-fast";
const KIMI = "fireworks/kimi-k3";
const RETRIES_OFF = { "retry.enabled": false };
const USAGE_AWARE = { "retry.usageAwareFallback": true };
const RESERVE_CONFIRM = { ...USAGE_AWARE, "retry.usageReservePolicy": "confirm" };
const RESERVE_AUTO = { ...USAGE_AWARE, "retry.usageReservePolicy": "auto" };
const RESERVED_SELECTED = account(1, "reserve", { selected: true, remainingFraction: 0.05 });
const POOL_WITH_HEALTHY_SIBLING: ModelUsageHealth = {
	state: "healthy",
	accounts: [RESERVED_SELECTED, account(2, "healthy", { remainingFraction: 0.8 })],
};

/** Usage health with one unselected account inside reserve. */
function reserveUsage(): ModelUsageHealth {
	return { state: "reserve", accounts: [account(1, "reserve", { remainingFraction: 0.05 })] };
}

function emptyUsage(): AssistantMessage["usage"] {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

/** Stubs pooled usage health: anthropic reports `anthropic()`; every other provider is healthy with no accounts. */
function stubAnthropicUsage(registry: ModelRegistry, anthropic: () => ModelUsageHealth) {
	return vi
		.spyOn(registry.authStorage.health, "model")
		.mockImplementation(async provider =>
			provider === "anthropic" ? anthropic() : { state: "healthy", accounts: [] },
		);
}

/** Responder whose first reply streams `firstReply` once it resolves, resolving `started` when that stream opens. */
function gatedFirstReply(started: PromiseWithResolvers<void>, firstReply: Promise<string>): Responder {
	let calls = 0;
	return model => {
		if (calls++ > 0) return { content: [`ok:${sel(model)}`] };
		started.resolve();
		const stream = new AssistantMessageEventStream();
		void firstReply.then(async text => {
			for await (const event of textStream(model, text)) stream.push(event);
		});
		return stream;
	};
}

/** SONNET→MINI fallback whose rebuilt system prompt is `render(run)`, counting rebuilds after the initial render. */
async function promptRenderingFallback(
	h: RetryFallbackHarness,
	render: (run: FallbackRun) => string,
	setup: FallbackSetup = {},
) {
	const stats = { rebuilds: 0 };
	const run: FallbackRun = h.fallback({
		chains: [MINI],
		respond: { [SONNET]: { throw: OVERLOADED_503 } },
		...setup,
		session: {
			toolRegistry: new Map(),
			rebuildSystemPrompt: async () => {
				stats.rebuilds++;
				return { systemPrompt: [render(run)] };
			},
		},
	});
	await run.session.proposeHeadRefresh();
	stats.rebuilds = 0;
	return { ...run, stats };
}

const modelPrompt = (run: FallbackRun): string => `model:${sel(run.session.model!)}`;

const ADVISOR_HIGH = `${SONNET}:high`;
const FAIL_CLOSED = { "retry.usageAwareFallback": true, "retry.usageReservePolicy": "fail-closed" };

function usageHealthReport(reserve: boolean): ModelUsageHealth {
	const state = reserve ? "reserve" : "healthy";
	return { state, accounts: [account(1, state, { remainingFraction: reserve ? 0.05 : 0.8 })] };
}

/** Usage health that reports reserve only for `reserveModelId`, recording each checked model id. */
function spyReserveForModel(
	h: RetryFallbackHarness,
	reserveModelId: string,
	beforeReply?: (modelId: string) => Promise<void>,
) {
	const checks: string[] = [];
	const health = vi.spyOn(h.authStorage.health, "model").mockImplementation(async (_provider, options) => {
		const modelId = options.modelId ?? "";
		checks.push(modelId);
		await beforeReply?.(modelId);
		return usageHealthReport(modelId === reserveModelId);
	});
	return { health, checks };
}

/** A text stream that starts emitting only once `gate` resolves. */
function gatedTextStream(model: Model<Api>, gate: Promise<void>, text: string): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	void gate.then(async () => {
		for await (const event of textStream(model, text)) stream.push(event);
	});
	return stream;
}

function untilEvent(session: AgentSession, match: (event: AgentSessionEvent) => boolean): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	session.subscribe(event => {
		if (match(event)) resolve();
	});
	return promise;
}

const isAdvisorUnavailable = (event: AgentSessionEvent) =>
	event.type === "notice" && event.source === "advisor" && event.message.includes("unavailable");
const isFallbackSucceeded = (event: AgentSessionEvent) => event.type === "retry_fallback_succeeded";

type AdvisorSetup = Pick<FallbackSetup, "model" | "chains" | "settings" | "roles" | "respond" | "session">;

/** A session (main agent on MINI by default) with the advisor enabled and answering through `respond`. */
function advisorRun(h: RetryFallbackHarness, setup: AdvisorSetup) {
	const advisor = scriptedAgent(bundled(MINI), setup.respond);
	const run = h.fallback({
		model: setup.model ?? MINI,
		chains: setup.chains,
		settings: { "advisor.syncBacklog": "1", ...setup.settings },
		roles: setup.roles,
		session: { advisorStreamFn: advisor.agent.streamFn, ...setup.session },
	});
	run.session.setAdvisorEnabled(true);
	return { ...run, advisor };
}

/** A quota failure whose reset hint cools the advisor's primary for about a second. */
const ADVISOR_QUOTA_1S =
	"Devin stream error failed_precondition: Your daily usage quota has been exhausted. Your quota will reset after 1s.";

/**
 * An advisor on sonnet that falls back to flash on {@link ADVISOR_QUOTA_1S}, answering through `flash`;
 * its `read` tool moves a frozen clock by its `ms` argument.
 */
function readLoopAdvisorRun(h: RetryFallbackHarness, flash: Reply[]) {
	vi.spyOn(h.authStorage.limits, "markReached").mockResolvedValue({ switched: false });
	const { tool, moves } = clockTool(frozenClock(), "read");
	const run = advisorRun(h, {
		chains: { advisor: [FLASH] },
		roles: { advisor: ADVISOR_HIGH },
		respond: { [SONNET]: [{ throw: ADVISOR_QUOTA_1S }], [FLASH]: flash },
		session: { advisorTools: fixedAdvisorTools(tool) },
	});
	return { ...run, moves };
}

/** Advisor whose fallback chain is checked against native-compaction replay compatibility. */
function nativeReplayAdvisorRun(
	h: RetryFallbackHarness,
	policy: string,
	primary: Model<Api>,
	chain: Model<Api>[],
	respond: AdvisorSetup["respond"],
) {
	vi.spyOn(h.registry, "getAvailable").mockReturnValue([primary, ...chain]);
	vi.spyOn(h.authStorage.limits, "markReached").mockResolvedValue({ switched: false });
	return advisorRun(h, {
		model: primary,
		chains: { advisor: chain.map(sel) },
		settings: { "compaction.methodOrder": policy === "remote-disabled" ? ["soft"] : ["remote", "soft"] },
		roles: { advisor: sel(primary) },
		respond,
	});
}

function remoteCompactionDisabled(model: Model<Api>): Model<Api> {
	return { ...model, remoteCompaction: { ...model.remoteCompaction, enabled: false } };
}

/** The advisor's replayed native history appears exactly once on the Responses wire. */
function expectSingleNativeReplay(advisor: Agent, context: Context) {
	const params = buildParams(advisor.state.model as Model<"openai-responses">, context, undefined, undefined);
	const wire = JSON.stringify(params.params.input);
	expect(wire.match(/retained-advisor-transition-decision/g)).toHaveLength(1);
	expect(wire.match(/native-advisor-transition-state/g)).toHaveLength(1);
}

const OPUS = "anthropic/claude-opus-4-5";
const CODEX_SOL = "openai-codex/gpt-5.6-sol";
const RATE_LIMITED_ONCE: MockResponse[] = [{ throw: "rate limit exceeded retry-after-ms=60000" }];
const OVERLOADED_THROW: MockResponse = { throw: "503 overloaded_error: provider returned error" };
const HARD_ERROR: MockResponse = { throw: "unrecoverable model quirk" };
const UNAVAILABLE = "503 Service Unavailable";
const USAGE_LIMIT = "429 usage_limit_reached";
const SIGNED_SEED: MockResponse = {
	content: [
		{ type: "thinking", thinking: "Signed Sonnet reasoning.", thinkingSignature: "sonnet-signature" },
		"Seeded turn",
	],
};
const ANTHROPIC_TPM_429: MockResponse = {
	throw: '429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your organization\'s rate limit of 10,000,000 input tokens per minute (org: test-org, model: claude-sonnet-4-5). Reduce the prompt length or the maximum tokens requested, or try again later."}} retry-after-ms=1',
};

/** Runs a turn answered with Sonnet-signed thinking (attributed to Sonnet), then a second turn. */
async function turnAfterSignedSeed({ session, agent }: FallbackRun): Promise<void> {
	await turn(session, "Seed signed thinking");
	const seeded = agent.state.messages.findLast((message): message is AssistantMessage => message.role === "assistant");
	if (!seeded) throw new Error("Expected seeded assistant message");
	const signer = bundled(SONNET);
	seeded.api = signer.api;
	seeded.provider = signer.provider;
	seeded.model = signer.id;
	await turn(session);
}

/** A finalized Anthropic 429 whose body is `message`. */
function finalizeAnthropic429(message: string): () => Promise<AIError.FinalizeResult> {
	return () =>
		AIError.finalize(Object.assign(new Error(message), { status: 429 }), {
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
		});
}

/** Finalize an Anthropic-wire 503 whose gateway vetoed retries with `x-should-retry: false` (#22735). */
function finalizeVetoed503(message: string): () => Promise<AIError.FinalizeResult> {
	return () =>
		AIError.finalize(
			new AIError.AnthropicApiError(
				503,
				`503 {"type":"error","error":{"type":"api_error","message":"${message}"}}`,
				new Headers({ "x-should-retry": "false" }),
			),
			{ api: "anthropic-messages", provider: "anthropic", model: "claude-sonnet-4-5" },
		);
}

/** A `cyber` classifier refusal declining with `explanation`. */
function cyberRefusal(explanation = "Declined.", fields: Partial<MockResponse> = {}): MockResponse {
	return {
		stopReason: "error",
		stopDetails: { type: "refusal", category: "cyber", explanation },
		errorMessage: `Refusal (cyber): ${explanation}`,
		...fields,
	};
}

/** Give the latest assistant turn `model`'s identity, as its real provider would have stamped it (the mock stamps its own). */
function restampLastAssistant(agent: Agent, model: Model<Api>): void {
	const message = agent.state.messages.findLast((entry): entry is AssistantMessage => entry.role === "assistant");
	if (!message) throw new Error("Expected an assistant message");
	message.api = model.api;
	message.provider = model.provider;
	message.model = model.id;
}

const RATE_LIMITED = { throw: "rate limit exceeded retry-after-ms=200" };
const COMPACTING = {
	"compaction.enabled": true,
	"compaction.methodOrder": ["soft"],
	"compaction.thresholdPercent": 80,
	"compaction.thresholdTokens": -1,
	"contextPromotion.enabled": true,
};
/** ~15k estimated tokens: over a 4000 window (80% => 3200), far under a 1M one. */
const BIG_TEXT = "lorem ipsum ".repeat(5000);
const CODEX = "openai-codex/gpt-5.6-sol";
const GLM = "openrouter/z-ai/glm-4.7";

/** Freeze `Date.now`; the result advances the frozen clock. */
function frozenClock(): (ms: number) => void {
	let now = Date.now();
	vi.spyOn(Date, "now").mockImplementation(() => now);
	return ms => {
		now += ms;
	};
}

/**
 * The session's tool registry for `tools` handed to the scripted agent: a model switch re-resolves the
 * active tools against the registry, so tools living only on the agent would drop off at the first hop.
 */
function registryOf(tools: AgentTool<any, any>[]): Map<string, AgentTool> {
	return new Map(tools.map(tool => [tool.name, tool as AgentTool]));
}

/** A tool named `name` that moves the clock `advance` controls by its `ms` argument; `moves` records each call. */
function clockTool(advance: (ms: number) => void, name = "wait") {
	const toolSchema = type({ ms: type("number") });
	const moves: number[] = [];
	const tool: AgentTool<typeof toolSchema, { ms: number }> = {
		name,
		label: "Wait",
		description: "Let time pass",
		parameters: toolSchema,
		async execute(_toolCallId, params) {
			advance(params.ms);
			moves.push(params.ms);
			return { content: [{ type: "text", text: `waited ${params.ms}ms` }], details: params };
		},
	};
	return { tool, moves };
}

/** A tool call of the {@link clockTool} named `name`. */
function waitCall(ms: number, name = "wait"): ToolCall {
	return { type: "toolCall", id: `${name}-${ms}`, name, arguments: { ms } };
}

/** A stream that reports a finished reply from `model` with `fields`, with no deltas before it. */
function finishedReply(model: Model<Api>, fields: Partial<AssistantMessage>): AssistantMessageEventStream {
	const message: AssistantMessage = {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: emptyUsage(),
		stopReason: "stop",
		timestamp: Date.now(),
		...fields,
	};
	const stream = new AssistantMessageEventStream();
	stream.push({ type: "start", partial: message });
	stream.push({ type: "done", reason: message.stopReason === "length" ? "length" : "stop", message });
	stream.end();
	return stream;
}

/**
 * A session whose first prompt fell back from sonnet to `fallback` (default haiku) on a 200ms cooldown.
 * In the next prompt the fallback's first reply is `reply`, which may move the frozen clock with `advance`;
 * every other reply is a plain answer.
 */
async function primedFallback(
	h: RetryFallbackHarness,
	reply: (run: FallbackRun, model: Model<Api>, advance: (ms: number) => void) => Reply,
	setup: { fallback?: string; settings?: Readonly<Record<string, unknown>>; tools?: AgentTool[] } = {},
): Promise<FallbackRun> {
	const advance = frozenClock();
	const fallback = setup.fallback ?? HAIKU;
	const run: FallbackRun = h.fallback({
		chains: [fallback],
		settings: { ...COOLDOWN_REVERT, "retry.maxRetries": 1, ...setup.settings },
		agent: { state: { tools: setup.tools ?? [] } },
		session: { toolRegistry: registryOf(setup.tools ?? []) },
		respond: (model, { attempt }) => {
			if (sel(model) === SONNET) return attempt === 0 ? RATE_LIMITED : { content: ["answer"] };
			return attempt === 1 ? reply(run, model, advance) : { content: ["answer"] };
		},
	});
	await turn(run.session, "Fall back inside the primary's cooldown");
	expect(run.requested).toEqual([SONNET, fallback]);
	expect(sel(run.session.model!)).toBe(fallback);
	return run;
}

let windowedRegistry: ModelRegistry | undefined;
/**
 * Point the harness at a registry where sonnet and gpt-4o hold 1M tokens and gpt-4o-mini holds 4000
 * (promoting to gpt-4o); returns a lookup for those overridden models.
 */
async function useWindowedRegistry(h: RetryFallbackHarness): Promise<(selector: string) => Model<Api>> {
	if (!windowedRegistry) {
		const configPath = path.join(h.tempDir.path(), "windowed-models.json");
		const providers = {
			anthropic: { modelOverrides: { "claude-sonnet-4-5": { contextWindow: 1_000_000 } } },
			openai: {
				modelOverrides: {
					"gpt-4o-mini": { contextWindow: 4000, contextPromotionTarget: GPT4O },
					"gpt-4o": { contextWindow: 1_000_000 },
				},
			},
		};
		await Bun.write(configPath, JSON.stringify({ providers }));
		windowedRegistry = new ModelRegistry(h.authStorage, configPath);
	}
	const registry = windowedRegistry;
	registry.clearSuppressedSelectors();
	h.registry = registry;
	return selector => {
		const slash = selector.indexOf("/");
		const model = registry.find(selector.slice(0, slash), selector.slice(slash + 1));
		if (!model) throw new Error(`Expected override model ${selector}`);
		return model;
	};
}

/** Report `depletedId` as depleted and every other model healthy; returns the model ids checked. */
function depleteUsageOf(h: RetryFallbackHarness, depletedId: string): string[] {
	const checks: string[] = [];
	vi.spyOn(h.registry.authStorage.health, "model").mockImplementation(async (_provider, options) => {
		checks.push(options.modelId ?? "");
		return options.modelId === depletedId
			? { state: "depleted", accounts: [account(1, "depleted")] }
			: { state: "healthy", accounts: [] };
	});
	return checks;
}

/** `provider/id`, plus `@route` for an OpenRouter-routed model. */
function routedSelector(model: Model<Api>): string {
	const only =
		model.compat && "openRouterRouting" in model.compat ? model.compat.openRouterRouting?.only?.[0] : undefined;
	return only ? `${sel(model)}@${only}` : sel(model);
}

/** A session on a routed OpenRouter primary that rate-limits once, falling back to MINI; records routed selectors. */
function routedFallback(h: RetryFallbackHarness, model: Model<Api>, role: string, settings = {}) {
	const routed: string[] = [];
	const { session } = h.fallback({
		model,
		chains: [MINI],
		roles: { default: role },
		settings,
		respond: (target, { attempt }) => {
			routed.push(routedSelector(target));
			return target.provider === "openrouter" && attempt === 0 ? RATE_LIMITED : { content: ["ok"] };
		},
	});
	return { session, routed };
}

const LITELLM_CHAINS = { "litellm/Qwen3.8-27B": ["litellm/Qwen3.8-27B-hetzner"] };
const chainWarning = (selector: string) => `Fallback chain for role 'default' references unknown model: ${selector}`;

/** Session on `registry` whose only relevant config is its fallback chains; its agent never runs. */
function chainSession(
	h: RetryFallbackHarness,
	registry: ModelRegistry,
	chains: readonly string[] | Readonly<Record<string, readonly string[]>>,
	deferRetryFallbackValidation = false,
): AgentSession {
	return h.fallback({ model: MINI, chains, session: { modelRegistry: registry, deferRetryFallbackValidation } })
		.session;
}

/** The CLI order: deferred-validation session, background refresh started, then validation. */
function cliChainSession(
	h: RetryFallbackHarness,
	registry: ModelRegistry,
	chain: readonly string[],
	strategy: ModelRefreshStrategy = "offline",
): AgentSession {
	const session = chainSession(h, registry, chain, true);
	registry.refreshInBackground(strategy);
	session.validateRetryFallbackChains();
	return session;
}

/** Resolves on the session's next `type` event; rejects after 5s. */
function nextSessionEvent(session: AgentSession, type: AgentSessionEvent["type"]): Promise<void> {
	return withTimeout(
		untilEvent(session, event => event.type === type),
		5_000,
		`${type} was not emitted after discovery settled`,
	);
}

/** Runs `run` against a throwaway dir and auth DB, isolated from the shared fixture's keys and caches. */
async function withScratchAuth(run: (dir: TempDir, auth: AuthStorage) => Promise<void>): Promise<void> {
	using dir = TempDir.createSync("omp-fallback-scratch-");
	const auth = await AuthStorage.create(path.join(dir.path(), "auth.db"));
	try {
		await run(dir, auth);
	} finally {
		auth.close();
	}
}

async function writeLitellmConfig(dir: TempDir, name: string, provider: Record<string, unknown>): Promise<string> {
	const file = path.join(dir.path(), name);
	const litellm = { baseUrl: "https://litellm.example.net/v1", api: "openai-completions", ...provider };
	await Bun.write(file, JSON.stringify({ providers: { litellm } }));
	return file;
}

type CatalogModelDefaults = "name" | "reasoning" | "input" | "cost" | "maxTokens";
/** A discovery-style catalog model: free, text-only, reasoning, 32K output unless overridden. */
function catalogModel<TApi extends Api>(
	spec: Omit<ModelSpec<TApi>, CatalogModelDefaults> & Partial<Pick<ModelSpec<TApi>, CatalogModelDefaults>>,
): Model<TApi> {
	const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	return buildModel<TApi>({ name: spec.id, reasoning: true, input: ["text"], cost, maxTokens: 32_000, ...spec });
}
const OLLAMA_CLOUD = { api: "ollama-chat", provider: "ollama-cloud", baseUrl: "https://ollama.com" } as const;

/** Fetch serving a ChatGPT Codex `/models` listing with one discovery-only model. */
function codexDiscoveryFetch(slug: string): FetchImpl {
	return async input => {
		const url = String(input);
		if (!url.startsWith("https://chatgpt.com/backend-api") || !url.includes("/models")) {
			throw new Error(`Unexpected URL: ${url}`);
		}
		const model = { slug, context_window: 500_000, supported_in_api: true, input_modalities: ["text"] };
		return Response.json({ models: [model] });
	};
}

/** A Copilot base model plus its synthesized `-1m` variant, which only discovery supplies. */
function copilotLongContextPair(baseId: string): [Model<Api>, Model<Api>] {
	const base = bundled(`github-copilot/${baseId}`);
	return [base, { ...base, id: `${baseId}-1m`, requestModelId: base.id, contextWindow: 1_050_000 }];
}

/**
 * Startup shape behind spurious Copilot `-1m` warnings: credential-scoped hydration replays a `cached` row lacking
 * an id the online refresh supplies; `publishVariant` stands in for that refresh writing the row.
 */
async function hydrateCopilotCacheWithoutVariant(dir: TempDir, auth: AuthStorage) {
	const cachedPair = copilotLongContextPair("claude-opus-5.5");
	const laterPair = copilotLongContextPair("gpt-5.3-codex");
	auth.keys.setRuntime("github-copilot", "ghp_startup_validation_token");
	const cacheDbPath = path.join(dir.path(), "models.db");
	const cacheProviderId = resolveModelCacheProviderId("github-copilot", { apiKey: "ghp_startup_validation_token" });
	writeModelCache(cacheProviderId, Date.now(), cachedPair, true, "", cacheDbPath, [cachedPair[0]]);
	const registry = new ModelRegistry(auth, path.join(dir.path(), "models.yml"));
	await registry.hydrateCredentialScopedModelCaches();
	const allModels = [...cachedPair, ...laterPair];
	return {
		registry,
		variantSelector: `github-copilot/${laterPair[1].id}`,
		publishVariant: () =>
			writeModelCache(cacheProviderId, Date.now(), allModels, true, "", cacheDbPath, [cachedPair[0], laterPair[0]]),
	};
}

const GEMINI_1_5 = "google/gemini-1.5-flash";
const MALFORMED_FUNCTION_CALL = "Generation failed with finish reason: MALFORMED_FUNCTION_CALL";

/** Text of a developer message, asserting the role. */
function developerText(message: Message | undefined): string {
	if (message?.role !== "developer") throw new Error(`Expected developer message, got ${message?.role}`);
	if (typeof message.content === "string") return message.content;
	return message.content.map(part => (part.type === "text" ? part.text : "")).join("");
}

/** The `servingModel` a session reports for a bundled selector with no thinking suffix. */
function servedBy(selector: string, isFallback: boolean): ServingModel {
	return {
		selector,
		modelIdentity: selector,
		thinkingLevel: undefined,
		isFallback,
		contextWindow: bundled(selector).contextWindow,
	};
}

interface SagaWriteFailure {
	name: string;
	responses: MockResponse[];
	settings: Record<string, unknown>;
	chains?: Record<string, string[]>;
	// "record": the appended entry_patch record annotating retried attempts. "error-turn": the append
	// of an empty error turn. "error-turn-after-first-retry": that append, failing only once the saga
	// announced its first retry, so the attempt before it still records.
	failingWrite: "record" | "error-turn" | "error-turn-after-first-retry" | "error-turn-after-third-retry";
	end: { success: boolean; attempt: number; finalError?: unknown };
}

const REFUSAL = "Refusal (cyber): Classifier declined this retried turn.";
const NO_FALLBACK_RETRY = { "retry.maxRetries": 1, "retry.modelFallback": false };
const SAGA_WRITE_FAILURES: SagaWriteFailure[] = [
	{
		name: "closes a saga that exhausted its retry budget",
		responses: [{ throw: OVERLOADED_503 }, { throw: OVERLOADED_503 }],
		settings: NO_FALLBACK_RETRY,
		failingWrite: "record",
		end: { success: false, attempt: 1, finalError: OVERLOADED_503 },
	},
	{
		name: "closes a saga whose retry succeeded",
		responses: [{ throw: OVERLOADED_503 }, { content: ["Recovered after one retry."] }],
		settings: NO_FALLBACK_RETRY,
		failingWrite: "record",
		end: { success: true, attempt: 1 },
	},
	{
		name: "closes a saga that ended on a classifier refusal",
		responses: [
			{ throw: OVERLOADED_503 },
			{
				stopReason: "error",
				stopDetails: { type: "refusal", category: "cyber", explanation: "Classifier declined." },
				errorMessage: REFUSAL,
			},
			{
				stopReason: "error",
				stopDetails: { type: "refusal", category: "cyber", explanation: "Classifier declined." },
				errorMessage: REFUSAL,
			},
			{
				stopReason: "error",
				stopDetails: { type: "refusal", category: "cyber", explanation: "Classifier declined." },
				errorMessage: REFUSAL,
			},
		],
		settings: { "retry.maxRetries": 4 },
		failingWrite: "error-turn-after-third-retry",
		end: { success: false, attempt: 3, finalError: REFUSAL },
	},
	{
		name: "closes a saga whose hard error found no fallback to switch to",
		responses: [{ throw: OVERLOADED_503 }, { throw: "unrecoverable model quirk" }],
		settings: { "retry.maxRetries": 3 },
		chains: { "anthropic/*": [MINI] },
		failingWrite: "error-turn-after-first-retry",
		end: { success: false, attempt: 1, finalError: "unrecoverable model quirk" },
	},
	{
		name: "closes a saga whose provider asked to wait past retry.maxDelayMs",
		responses: [
			{
				throw: '429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later."}} retry-after=11180.0005',
			},
		],
		settings: { "retry.maxDelayMs": 100 },
		failingWrite: "error-turn",
		end: {
			success: false,
			attempt: 1,
			finalError: expect.stringMatching(/^Provider requested \d+ms wait, exceeds retry\.maxDelayMs \(100ms\)/),
		},
	},
	{
		name: "closes a saga that could not record the attempt it was about to retry",
		responses: [{ throw: OVERLOADED_503 }],
		settings: NO_FALLBACK_RETRY,
		failingWrite: "error-turn",
		end: { success: false, attempt: 1, finalError: OVERLOADED_503 },
	},
];

describe("AgentSession retry fallback", () => {
	const h = useRetryFallbackHarness();
	let session: AgentSession | undefined;
	let modelRegistry: ModelRegistry;
	let authStorage: AuthStorage;
	let tempDir: TempDir;
	beforeEach(() => {
		modelRegistry = h.registry;
		authStorage = h.authStorage;
		tempDir = h.tempDir;
	});
	afterEach(async () => {
		await session?.dispose();
		session = undefined;
	});

	function createFallbackAgent(primaryModel: Model, requestedModels: string[]): Agent {
		return scriptedAgent(primaryModel, (model, { attempt }) => {
			requestedModels.push(formatModelString(model));
			return model.provider === primaryModel.provider && model.id === primaryModel.id && attempt === 0
				? { throw: "rate limit exceeded retry-after-ms=60000" }
				: { content: [`ok:${model.provider}/${model.id}`] };
		}).agent;
	}

	function recordRequests(
		requestContexts: string[],
		answer: (model: Model) => MockResponse,
		primaryModel: Model,
		settings: Settings,
		tools: AgentTool<any, any>[] = [],
	): AgentSession {
		const { agent } = scriptedAgent(
			primaryModel,
			(model, call) => {
				requestContexts.push(JSON.stringify(call.context.messages));
				return answer(model);
			},
			{ convertToLlm, state: { tools } },
		);
		session = new AgentSession({ agent, sessionManager: SessionManager.inMemory(), settings, modelRegistry });
		return session;
	}
	it.each(["steer", "followUp", "aside"] as const)(
		"keeps the fallback notice pending when its sole %s is withdrawn before the request (retry.fallbackNotice)",
		async kind => {
			const primaryModel = getBundledModel("anthropic", "claude-sonnet-4-5");
			const fallbackModel = getBundledModel("openai", "gpt-4o-mini");
			if (!primaryModel || !fallbackModel) throw new Error("Expected bundled test models to exist");
			const primarySelector = `${primaryModel.provider}/${primaryModel.id}`;
			const fallbackSelector = `${fallbackModel.provider}/${fallbackModel.id}`;
			const notice = `Fallback: ${primarySelector} → ${fallbackSelector}`;
			const requestContexts: string[] = [];
			const settings = Settings.isolated({
				"compaction.enabled": false,
				"retry.baseDelayMs": 5,
				"retry.fallbackNotice": true,
				"retry.fallbackChains": { default: [fallbackSelector] },
			});
			settings.setModelRole("default", primarySelector);
			const current = recordRequests(
				requestContexts,
				model =>
					model.provider === primaryModel.provider
						? { throw: "overloaded_error: provider returned error 503" }
						: { content: ["served by the fallback"] },
				primaryModel,
				settings,
			);
			const fallbackReady = Promise.withResolvers<void>();
			const releaseFallback = Promise.withResolvers<void>();
			const carrierReady = Promise.withResolvers<string>();
			const releaseCarrier = Promise.withResolvers<void>();
			const tag = "bridge-msg-1";
			const carrierText = "question withdrawn before the request";
			let holdFallback = true;
			const removeGate = current.agent.addBeforeModelCall(async context => {
				const request = JSON.stringify(context.messages);
				if (request.includes(carrierText)) {
					carrierReady.resolve(request);
					await releaseCarrier.promise;
				} else if (holdFallback && current.model?.id === fallbackModel.id) {
					holdFallback = false;
					fallbackReady.resolve();
					await releaseFallback.promise;
				}
			});
			const notices = () =>
				current.sessionManager
					.getBranch()
					.filter(entry => entry.type === "custom_message" && entry.customType === MODEL_FALLBACK_NOTICE_TYPE);
			const running = current.prompt("Work on the first task");
			try {
				await withTimeout(fallbackReady.promise, 2_000, "fallback request did not reach the gate");
				expect(await sendSessionUserInput(current, carrierText, { deliverAs: kind, tag })).toEqual({
					handled: "prompt",
				});
				releaseFallback.resolve();
				const prepared = await withTimeout(carrierReady.promise, 2_000, "queued input did not reach the request");
				expect(fallbackNotices(prepared)).toEqual([notice]);
				expect(requestContexts).toHaveLength(2);
				expect(requestContexts.every(request => fallbackNotices(request).length === 0)).toBe(true);
				expect(notices()).toEqual([]);
				const before = current.sessionManager
					.getBranch()
					.filter(entry => entry.type === "message" && entry.message.role === "assistant");
				const result = current.withdrawQueued([tag], { forInterrupt: true });
				const aborting = current.abort({ reason: USER_INTERRUPT_LABEL });
				releaseCarrier.resolve();
				await aborting;
				await running;
				await current.waitForIdle();
				expect(result).toEqual({
					withdrawn: [
						expect.objectContaining({
							tag,
							queue: kind === "steer" ? "steering" : kind,
							state: kind === "aside" ? "drained" : "dequeued",
						}),
					],
					taken: [],
				});
				expect(requestContexts).toHaveLength(2);
				expect(
					current.sessionManager
						.getBranch()
						.filter(entry => entry.type === "message" && entry.message.role === "assistant"),
				).toEqual(before);
				expect(notices()).toEqual([]);
				expect(JSON.stringify(current.sessionManager.getBranch())).not.toContain(carrierText);

				await current.prompt("Work on an independent task");
				await current.waitForIdle();
				expect(requestContexts).toHaveLength(3);
				expect(requestContexts[2]).toContain("Work on an independent task");
				expect(requestContexts[2]).not.toContain(carrierText);
				expect(fallbackNotices(requestContexts[2])).toEqual([notice]);
				expect(notices()).toHaveLength(1);
				await current.prompt("Continue the independent task");
				await current.waitForIdle();
				expect(requestContexts).toHaveLength(4);
				expect(fallbackNotices(requestContexts[3])).toEqual([notice]);
				expect(notices()).toHaveLength(1);
			} finally {
				releaseFallback.resolve();
				releaseCarrier.resolve();
				removeGate();
				if (current.isStreaming) await current.abort({ reason: USER_INTERRUPT_LABEL });
				await running;
			}
		},
	);

	it.each([
		{ label: "uses the configured fallback", hold: "recoverability" },
		{ label: "reports a pool refusal", hold: "refusal" },
	])("tagged opening credential preflight $label", async ({ hold }) => {
		const primaryModel = getBundledModel("anthropic", "claude-sonnet-4-5");
		const fallbackModel = getBundledModel("openai", "gpt-4o-mini");
		if (!primaryModel || !fallbackModel) throw new Error("Expected bundled test models to exist");
		const fallbackSelector = `${fallbackModel.provider}/${fallbackModel.id}`;
		const refusal =
			hold === "refusal" ? new AIError.AccountPoolUnavailableError(primaryModel.provider, undefined) : undefined;
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.modelFallback": refusal === undefined,
			"retry.usageAwareFallback": false,
			"retry.fallbackChains": { "anthropic/*": [fallbackSelector] },
		});
		settings.setModelRole("default", `${primaryModel.provider}/${primaryModel.id}`);
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const getApiKey = modelRegistry.getApiKey.bind(modelRegistry);
		vi.spyOn(modelRegistry, "getApiKey").mockImplementation(async (model, sessionId, options) => {
			if (model.provider !== primaryModel.provider) return getApiKey(model, sessionId, options);
			if (hold !== "recoverability") {
				started.resolve();
				await release.promise;
			}
			if (refusal) throw refusal;
			return undefined;
		});
		vi.spyOn(modelRegistry, "missingKeyMayRecover").mockImplementation(async () => {
			if (hold === "recoverability") {
				started.resolve();
				await release.promise;
			}
			return false;
		});
		const health = vi.spyOn(authStorage.health, "model").mockResolvedValue({ state: "healthy", accounts: [] });
		const requestedModels: string[] = [];
		const current = new AgentSession({
			agent: createFallbackAgent(primaryModel, requestedModels),
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
		});
		session = current;
		const manager = current.sessionManager;
		// A selection is an unflagged model_change; U flags the record of a fallback install (decision PA-12-1).
		const unflagged = (entry: SessionEntry) =>
			entry.type === "model_change" && entry.resolvedModelIsFallback !== true && entry.fallbackReturn !== true;
		const entries = manager.getEntries().filter(unflagged);
		const tag = "bridge-msg-1";
		const sending = sendSessionUserInput(current, "Work while the primary is logged out", { tag });
		try {
			await withTimeout(started.promise, 2_000, "the tagged input did not reach the credential check");
			expect(current.withdrawQueued([tag], { forInterrupt: true })).toEqual({ withdrawn: [], taken: [tag] });
			release.resolve();
			if (refusal) {
				await expect(sending).rejects.toBe(refusal);
			} else {
				expect(await sending).toEqual({ handled: "prompt" });
			}

			const fallbackProbes = health.mock.calls.filter(([, options]) => options.modelId === fallbackModel.id);
			const finalEntries = manager.getEntries().filter(unflagged);
			if (refusal) {
				expect(fallbackProbes).toEqual([]);
				expect(requestedModels).toEqual([]);
				expect(current.model?.id).toBe(primaryModel.id);
				expect(finalEntries).toEqual(entries);
			} else {
				// The router serves the run on the configured fallback (R3). It reads no usage, since usage-aware fallback
				// is off; the session still requests the keyless primary, and a route is no model_change.
				expect({
					probes: fallbackProbes.length,
					requested: requestedModels,
					model: current.model?.id,
					requestedModel: current.requestedModel?.id,
					entries: finalEntries.length,
				}).toEqual({
					probes: 0,
					requested: [fallbackSelector],
					model: fallbackModel.id,
					requestedModel: primaryModel.id,
					entries: entries.length,
				});
			}
		} finally {
			release.resolve();
			await sending.catch(() => {});
		}
	});

	it("advances through a role-keyed fallback chain across retries", async () => {
		const { session, requested, contexts, events } = h.fallback({
			chains: [MINI, GPT4O],
			respond: {
				[SONNET]: { throw: "overloaded_error: provider returned error 503" },
				[MINI]: { throw: "service unavailable: 503 overloaded" },
			},
		});

		await turn(session, "Recover from rate limits");

		expect(requested).toEqual([SONNET, MINI, GPT4O]);
		expect(new Set(contexts.map(context => JSON.stringify(context))).size).toBe(1);
		expect(sel(session.model!)).toBe(GPT4O);
		expect(events("auto_retry_start").map(event => event.delayMs)).toEqual([0, 0]);
		expect(events("retry_fallback_applied")).toEqual([
			applied(SONNET, MINI, "default", "overloaded_error: provider returned error 503"),
			applied(MINI, GPT4O, "default", "service unavailable: 503 overloaded"),
		]);
		expect(events("auto_retry_end")).toMatchObject([{ success: true, attempt: 2 }]);
		expect(events("retry_fallback_succeeded")).toEqual([
			{ type: "retry_fallback_succeeded", model: GPT4O, role: "default" },
		]);
	});

	it("retries a Codex quota failure on a background result without waiting for speculative handoff", async () => {
		const codex = bundled("openai-codex/gpt-6.2-sol");
		const opus = "anthropic/claude-opus-5-5";
		const failure = await AIError.finalize(
			createCodexProviderStreamError({
				type: "error",
				error: { code: "usage_limit_reached", message: "The usage limit has been reached" },
			}),
			{ api: codex.api, provider: codex.provider, model: codex.id },
		);
		const handoff = Promise.withResolvers<string>();
		vi.spyOn(compactionModule, "generateHandoffFromContext").mockImplementation(() => handoff.promise);
		const jobs = new AsyncJobManager({});
		const { session, requested, contexts, events } = h.fallback({
			model: codex,
			chains: [opus],
			settings: {
				"compaction.enabled": true,
				"compaction.thresholdTokens": 268_000,
				"compaction.keepRecentTokens": 1,
				"compaction.methodOrder": ["handoff"],
			},
			agent: { convertToLlm },
			session: { agentId: "Main", asyncJobManager: jobs },
			respond: {
				[sel(codex)]: [
					{ content: ["Initial answer"], usage: { input: 256_500, output: 100 } },
					finalizedErrorStream(codex, failure),
				],
			},
		});
		try {
			await turn(session, "Start the lead session");
			expect(session.compactionSpeculation).toBe("running");

			jobs.register("task", "Background analysis", async () => "Background analysis finished", { ownerId: "Main" });
			await jobs.waitForOwnerJobs("Main");
			await jobs.drainDeliveries({ filter: { ownerId: "Main" } });
			await session.waitForIdle();

			expect(requested).toEqual([sel(codex), sel(codex), opus]);
			expect(JSON.stringify(contexts.at(-1)?.messages)).toContain("Background analysis finished");
			expect(events("auto_retry_end")).toMatchObject([{ success: true }]);
		} finally {
			handoff.resolve("## Goal\nHandle the background result");
		}
	});

	const SOFT_TOOL_ABORT =
		"Soft tool requirement 'bash' was not satisfied after 3 retries; aborting to avoid an unbounded retry loop.";
	it.each([
		{
			cause: "a failed request",
			model: SONNET,
			to: MINI,
			failure: { errorMessage: "overloaded_error: provider returned error 503" },
			trigger: "request-error",
			notice: "Request failed: overloaded_error: provider returned error 503",
		},
		{
			cause: "a turn the agent loop stopped",
			model: SONNET,
			to: MINI,
			failure: { errorMessage: SOFT_TOOL_ABORT, errorFromAgentLoop: true },
			trigger: "agent-loop",
			notice: `Turn stopped: ${SOFT_TOOL_ABORT}`,
		},
		{
			cause: "the Fast tier rejecting a request (Fireworks Fast → Standard)",
			model: "fireworks/kimi-k3-fast",
			to: "fireworks/kimi-k3",
			failure: { errorMessage: "upstream connect error or disconnect/reset before headers" },
			trigger: "request-error",
			notice: "Request rejected by the Fast tier. Retrying on the Standard tier.",
		},
		{
			cause: "the agent loop stopping a Fireworks Fast turn",
			model: "fireworks/kimi-k3-fast",
			to: "fireworks/kimi-k3",
			failure: { errorMessage: SOFT_TOOL_ABORT, errorFromAgentLoop: true },
			trigger: "agent-loop",
			notice: `Turn stopped: ${SOFT_TOOL_ABORT} Retrying on the Standard tier.`,
		},
	])(
		"records why $cause moved the session to a fallback on its model_change entry",
		async ({ model, to, failure, trigger, notice }) => {
			const { session, sessionManager, events } = h.fallback({
				model,
				chains: model === SONNET ? [MINI] : undefined,
				respond: { [model]: errorStream(bundled(model), failure) },
			});

			await turn(session, "Recover on the fallback");

			expect(sel(session.model!)).toBe(to);
			expect(events("retry_fallback_applied").map(event => event.reason)).toEqual([notice]);
			const fallbackChange = sessionManager
				.getEntries()
				.find(entry => entry.type === "model_change" && entry.resolvedModelIsFallback === true);
			expect(fallbackChange).toMatchObject({
				model: to,
				fallback: { from: model, trigger, reason: failure.errorMessage },
			});
		},
	);

	it("walks the fallback chain when the primary provider has no credential, then restores it once one returns", async () => {
		let primaryCredential = false;
		const getApiKey = h.registry.getApiKey.bind(h.registry);
		vi.spyOn(h.registry, "getApiKey").mockImplementation((model, ...rest) =>
			model.provider === "anthropic" && !primaryCredential ? Promise.resolve(undefined) : getApiKey(model, ...rest),
		);
		const { session, requested, events } = h.fallback({ chains: { "anthropic/*": [GPT4O] } });

		await turn(session, "Work while the primary is logged out");
		expect(requested).toEqual([GPT4O]);
		expect(events("retry_fallback_applied")).toEqual([
			{ ...applied(SONNET, GPT4O, "anthropic/*", ""), reason: "no credential for anthropic" },
		]);

		primaryCredential = true;
		await turn(session, "Work after the primary logs back in");
		expect(requested).toEqual([GPT4O, SONNET]);
		expect(session.model?.provider).toBe("anthropic");
	});

	/** A fallback run that keeps each request's messages as sent; the coding-agent converter keeps hidden notices. */
	function noticeRun(setup: FallbackSetup & { respond: Responder }) {
		const sent: string[] = [];
		const run = h.fallback({
			...setup,
			// The default conversion drops hidden custom messages, so a notice would never reach the request.
			agent: { ...setup.agent, convertToLlm },
			respond: (model, call) => {
				sent.push(JSON.stringify(call.context.messages));
				return setup.respond(model, call);
			},
		});
		return { ...run, sent };
	}
	/** The `Fallback:` notices one sent request carries. */
	const fallbackNotices = (request: string): string[] => request.match(/Fallback: [^"\\]*/g) ?? [];
	const primaryFails: Responder = model =>
		sel(model) === SONNET ? { throw: OVERLOADED_503 } : { content: [`ok:${sel(model)}`] };

	it("tells the session which model serves it once a fallback turn is served (retry.fallbackNotice)", async () => {
		const { session, sent } = noticeRun({
			chains: [MINI],
			settings: { "retry.fallbackNotice": true },
			respond: primaryFails,
		});

		await turn(session, "First turn: the primary refuses");
		// The refused attempt and the retry on the fallback ran before any turn was served on it.
		expect(sent.map(request => fallbackNotices(request).length)).toEqual([0, 0]);

		await turn(session, "Second turn: which model are you?");
		expect(sent).toHaveLength(3);
		expect(fallbackNotices(sent[2])).toEqual([`Fallback: ${SONNET} → ${MINI}`]);
		expect(sent[2]).toContain(OVERLOADED_503);
	});

	it("adds no notice for a refused attempt that moves on before a turn is served on it", async () => {
		const { session, sent } = noticeRun({
			chains: [MINI, GPT4O],
			settings: { "retry.fallbackNotice": true },
			respond: model => {
				if (sel(model) === SONNET) return { throw: OVERLOADED_503 };
				if (sel(model) === MINI) return { throw: "service unavailable: 503 overloaded" };
				return { content: [`ok:${sel(model)}`] };
			},
		});

		await turn(session, "First turn: two models refuse");
		await turn(session, "Second turn: which model are you?");

		// Primary, refusing model and serving model each took one request, then the second turn.
		expect(sent).toHaveLength(4);
		expect(sent.slice(0, 3).map(request => fallbackNotices(request).length)).toEqual([0, 0, 0]);
		expect(fallbackNotices(sent[3])).toEqual([`Fallback: ${SONNET} → ${GPT4O}`]);
		expect(sent[3]).not.toContain(MINI);
	});

	it("adds no notice for a fallback move no turn was served on once the model is switched by hand (retry.fallbackNotice)", async () => {
		const { session, sent, requested } = noticeRun({
			chains: [MINI],
			settings: {
				"retry.fallbackNotice": true,
				"retry.maxRetries": 1,
				// The primary still cools (45 to 75 s) when its fallback fails: past this bound the turn ends rather than wait.
				"retry.maxDelayMs": 1_000,
			},
			respond: model => (sel(model) === FLASH ? { content: [`ok:${sel(model)}`] } : { throw: OVERLOADED_503 }),
		});

		// The primary and its fallback both refuse, so no turn is served on the fallback.
		await turn(session, "First turn: every model of the chain refuses");
		await session.setModel(bundled(FLASH));
		await turn(session, "Second turn on the model picked by hand");
		await turn(session, "Third turn: which model are you?");

		expect(requested.slice(-2)).toEqual([FLASH, FLASH]);
		expect(sent.slice(-2).flatMap(fallbackNotices)).toEqual([]);
	});

	it("sends one notice on the return to the primary (retry.fallbackNotice)", async () => {
		let primaryCredential = false;
		const getApiKey = h.registry.getApiKey.bind(h.registry);
		vi.spyOn(h.registry, "getApiKey").mockImplementation((model, ...rest) =>
			model.provider === "anthropic" && !primaryCredential ? Promise.resolve(undefined) : getApiKey(model, ...rest),
		);
		const { session, sent } = noticeRun({
			chains: { "anthropic/*": [GPT4O] },
			settings: { "retry.fallbackNotice": true },
			respond: model => ({ content: [`ok:${sel(model)}`] }),
		});

		await turn(session, "Work while the primary is logged out");
		primaryCredential = true;
		await turn(session, "Work after the primary logs back in");
		await turn(session, "Third turn: which model are you?");

		expect(sent).toHaveLength(3);
		expect(fallbackNotices(sent[1])).toEqual([`Fallback: ${SONNET} → ${GPT4O}`]);
		expect(fallbackNotices(sent[2])).toEqual([`Fallback: ${SONNET} → ${GPT4O}`, `Fallback: ${GPT4O} → ${SONNET}`]);
		expect(sent[2]).toContain("The primary model is available again.");
	});

	it("names no serving model in the context by default", async () => {
		const { session, sent } = noticeRun({ chains: [MINI], respond: primaryFails });

		await turn(session, "First turn: the primary refuses");
		await turn(session, "Second turn: which model are you?");

		expect(sent).toHaveLength(3);
		expect(sent.map(request => fallbackNotices(request).length)).toEqual([0, 0, 0]);
	});

	it("reaches the next model request of the same run, without waking an idle session (retry.fallbackNotice)", async () => {
		const toolSchema = type({ value: type("string") });
		// The tool call keeps the run going: the turn after its result is the next model request of the same run.
		const probe: AgentTool<typeof toolSchema, { value: string }> = {
			name: "probe",
			label: "Probe",
			description: "Return its argument",
			parameters: toolSchema,
			async execute(_toolCallId, params) {
				return { content: [{ type: "text", text: params.value }], details: params };
			},
		};
		let toolCalled = false;
		const { session, sent } = noticeRun({
			chains: [MINI],
			settings: { "retry.fallbackNotice": true },
			agent: { state: { tools: [probe] } },
			respond: model => {
				if (sel(model) === SONNET) return { throw: OVERLOADED_503 };
				if (toolCalled) return { content: ["done"] };
				toolCalled = true;
				return { content: [{ type: "toolCall", id: "tool-1", name: "probe", arguments: { value: "x" } }] };
			},
		});

		await turn(session, "One run: the primary refuses, then work continues");

		// Primary refusal, the fallback's tool-call turn, then the turn after the tool result, all in this run.
		expect(sent).toHaveLength(3);
		expect(fallbackNotices(sent[1])).toEqual([]);
		expect(fallbackNotices(sent[2])).toEqual([`Fallback: ${SONNET} → ${MINI}`]);
		expect(sent[2]).toContain(OVERLOADED_503);
	});

	it("adds no notice in a new session for a fallback move made in the previous one (retry.fallbackNotice)", async () => {
		let refuse = true;
		const { session, sent } = noticeRun({
			chains: [MINI],
			settings: {
				"retry.fallbackNotice": true,
				"retry.maxRetries": 1,
				// The primary still cools (45 to 75 s) when its fallback fails: past this bound the turn ends rather than wait.
				"retry.maxDelayMs": 1_000,
			},
			respond: model => (refuse ? { throw: OVERLOADED_503 } : { content: [`ok:${sel(model)}`] }),
		});

		// The move to the fallback is made, but no turn is served on it before the transcript changes.
		await turn(session, "First turn: every model of the chain refuses");
		await session.newSession();
		// Both models' cooldowns end before the new session's first turn.
		h.registry.clearSuppressedSelectors();
		refuse = false;
		await turn(session, "First turn of the new session");
		await turn(session, "Second turn: which model are you?");

		expect(sel(session.model!)).toBe(SONNET);
		expect(sent.slice(-2).flatMap(fallbackNotices)).toEqual([]);
	});

	it("re-syncs the edit-mode system prompt after a retry-fallback model swap (#11983)", async () => {
		const { session } = await promptRenderingFallback(
			h,
			run => `edit:${editVariantForModel(run.settings, sel(run.session.model!)) ?? "hashline"}`,
			{ settings: { "edit.modelVariants": { "gpt-4o-mini": "replace" } } },
		);
		expect(session.agent.state.systemPrompt).toEqual(["edit:hashline"]);

		await turn(session, "Force a fallback onto the pinned-variant model");

		expect(sel(session.model!)).toBe(MINI);
		expect(session.agent.state.systemPrompt).toEqual(["edit:replace"]);
	});

	// Each model keeps its own head: the fallback's cache is separate from the primary's, so its first
	// request renders the fallback's policy once, and staying on it never re-renders.
	it("renders the fallback's own head once on a retry-fallback hop that leaves the edit mode alone", async () => {
		const { session, contexts, stats } = await promptRenderingFallback(h, modelPrompt);

		await turn(session, "Force a fallback that keeps the edit mode");

		expect(sel(session.model!)).toBe(MINI);
<<<<<<< HEAD
		expect(stats.rebuilds).toBe(1);
		expect(contexts.map(context => context.systemPrompt)).toEqual([[`model:${SONNET}`], [`model:${MINI}`]]);
		// A deliberate switch onto the model the head was already folded for keeps that head.
||||||| 571236a1085b
		expect(stats.rebuilds).toBe(0);
		expect(contexts.map(context => context.systemPrompt)).toEqual([[`model:${SONNET}`], [`model:${SONNET}`]]);
		// A deliberate switch after the hop compares against the model the prompt describes, so it
		// still renders the fallback's policy.
=======
		expect(stats.rebuilds).toBe(0);
		expect(contexts.map(context => context.systemPrompt)).toEqual([[`model:${SONNET}`], [`model:${SONNET}`]]);
		// Selecting the serving fallback keeps the prompt; moving requests to another model renders its policy.
>>>>>>> 899836acd5f0
		await session.setModel(bundled(MINI));
		expect(stats.rebuilds).toBe(0);
		expect(session.agent.state.systemPrompt).toEqual([`model:${SONNET}`]);
		await session.setModel(bundled(GPT4O));
		expect(stats.rebuilds).toBe(1);
		expect(session.agent.state.systemPrompt).toEqual([`model:${GPT4O}`]);
	});

	// The hop kept the primary's prompt, but a rebuild while on the fallback (memory recall, a tool
	// change) renders the fallback's policy; the restored primary must not keep it.
	it("re-renders the primary's prompt on restore when a rebuild on the fallback rendered the fallback's", async () => {
		let primaryDown = true;
		const { session } = await promptRenderingFallback(h, modelPrompt, {
			settings: {},
			respond: model =>
				sel(model) === SONNET && primaryDown
					? { throw: "rate limit exceeded retry-after-ms=200" }
					: { content: [`served by ${model.id}`] },
		});
		let now = Date.now();
		vi.spyOn(Date, "now").mockImplementation(() => now);

		await turn(session, "Fail over to the fallback");
		expect(sel(session.model!)).toBe(MINI);
		await session.proposeHeadRefresh();
		expect(session.agent.state.systemPrompt).toEqual([`model:${MINI}`]);

		primaryDown = false;
		now += 240;
		await turn(session, "Cooldown expired: revert to the primary");

		expect(sel(session.model!)).toBe(SONNET);
		expect(session.agent.state.systemPrompt).toEqual([`model:${SONNET}`]);
	});

	it("hops to the chain owned by a fallback that is the last entry of the chain it came from", async () => {
		// The role chain ends at MINI, itself a chain key: reaching GPT4O re-resolves the chain for the active model.
		const { session, requested, events } = h.fallback({
			chains: { default: [MINI], [MINI]: [GPT4O] },
			respond: {
				[SONNET]: { throw: OVERLOADED_503 },
				[MINI]: { throw: "503 Hosted inference is temporarily unavailable" },
			},
		});

		await turn(session, "Recover across two chains");

		expect(requested).toEqual([SONNET, MINI, GPT4O]);
		expect(sel(session.model!)).toBe(GPT4O);
		expect(events("retry_fallback_applied")).toEqual([
			applied(SONNET, MINI, "default", OVERLOADED_503),
			applied(MINI, GPT4O, MINI, "503 Hosted inference is temporarily unavailable"),
		]);
	});

	it("walks the default chain when the live model matches no role primary (#12421)", async () => {
		// A live model no role names resolved no chain, so a wait past `retry.maxDelayMs` aborted at once.
		const RETRY_AFTER_3H = "429 rate_limit_error retry-after-ms=11180001";
		const { session, requested, events } = h.fallback({
			chains: [MINI],
			roles: { default: GPT4O },
			settings: { "retry.maxDelayMs": 100 },
			respond: { [SONNET]: [{ throw: RETRY_AFTER_3H }] },
		});

		await turn(session, "Recover from a long provider wait on an off-role model");

		expect(events("retry_fallback_applied")).toEqual([applied(SONNET, GPT4O, "default", RETRY_AFTER_3H)]);
		expect(requested).toEqual([SONNET, GPT4O]);
		expect(sel(session.model!)).toBe(GPT4O);
		expect(events("auto_retry_end")).toMatchObject([{ success: true }]);
	});

	// A candidate that availability-filtered resolution missed was looked up in the full catalog,
	// so a chain naming a disabled provider's model sent the retry there anyway.
	it.each([
		{
			title: "keeps non-Gemini empty-body errors on the model-fallback path",
			disabledProviders: [],
			expected: [SONNET, MINI],
			stopReason: "stop",
		},
		{
			title: "never falls back to a model of a provider that settings disable",
			disabledProviders: ["openai"],
			expected: [SONNET],
			stopReason: "error",
		},
	])("$title", async ({ disabledProviders, expected, stopReason }) => {
		const settings = retrySettings(
			{ disabledProviders, "retry.fallbackChains": { default: [MINI] } },
			{ default: SONNET },
		);
		const modelRegistry = new ModelRegistry(h.authStorage, path.join(h.tempDir.path(), "models-disabled.yml"), {
			settings,
		});
		const emptyBody = new AIError.ProviderResponseError("Devin API error: empty response body", {
			provider: "devin",
			kind: "empty-body",
		});
		const { session, requested } = h.fallback({
			respond: { [SONNET]: [{ throw: emptyBody }] },
			session: { settings, modelRegistry },
		});

		await turn(session, "Recover the empty provider body");

		expect(requested).toEqual([...expected]);
		expect(lastAssistant(session).stopReason).toBe(stopReason);
		expect(requested.at(-1)).toBe(sel(session.model!));
	});

	describe("a 503 the transport already retried to its budget", () => {
		const exhaustedPrimary: Responder = model =>
			sel(model) === SONNET ? retriesExhaustedErrorStream(model) : { content: [`ok:${sel(model)}`] };

		it("walks the fallback chain at once, without another request to the primary", async () => {
			const { session, requested } = h.fallback({ chains: [MINI], respond: exhaustedPrimary });

			await turn(session, "Recover the overloaded provider");

			expect(requested).toEqual([SONNET, MINI]);
			expect(sel(session.model!)).toBe(MINI);
		});

		it("ends the turn with the provider's message when no fallback is configured", async () => {
			const { session, requested } = h.fallback({ respond: exhaustedPrimary });

			await turn(session, "Fail on the overloaded provider");

			expect(requested).toEqual([SONNET]);
			expect(lastAssistant(session)).toMatchObject({
				stopReason: "error",
				errorMessage: "Gemini API error (503): The model is overloaded.",
			});
		});
	});

	it("forwards retry fallback events to extension handlers", async () => {
		const sessionManager = SessionManager.inMemory();
		const runtime = new ExtensionRuntime();
		const seen: object[] = [];
		const extension = await loadExtensionFromFactory(
			pi => {
				pi.on("retry_fallback_applied", ({ type, from, to, role }) => {
					seen.push({ type, from, to, role });
				});
				pi.on("retry_fallback_succeeded", ({ type, model, role }) => {
					seen.push({ type, model, role });
				});
			},
			h.tempDir.path(),
			new EventBus(),
			runtime,
			"retry-fallback-observer",
		);
		const extensionRunner = new ExtensionRunner([extension], runtime, h.tempDir.path(), sessionManager, h.registry);
		const { session, events } = h.fallback({
			chains: [MINI],
			respond: { [SONNET]: [{ throw: OVERLOADED_503 }] },
			session: { sessionManager, extensionRunner },
		});

		await turn(session, "Recover onto the fallback model");

		expect(seen).toEqual([
			{ type: "retry_fallback_applied", from: SONNET, to: MINI, role: "default" },
			{ type: "retry_fallback_succeeded", model: MINI, role: "default" },
		]);
		expect([...events("retry_fallback_applied"), ...events("retry_fallback_succeeded")]).toMatchObject(seen);
	});

	it("confirms before crossing models when every pooled account is inside reserve, letting the computer display sleep meanwhile", async () => {
		stubAnthropicUsage(h.registry, () => ({
			state: "reserve",
			accounts: [
				account(1, "reserve", { remainingFraction: 0.08 }),
				account(2, "reserve", { selected: true, remainingFraction: 0.02 }),
			],
		}));
		const { session, requested } = h.fallback({
			chains: [MINI],
			settings: { ...RESERVE_CONFIRM, "retry.usageReservePct": 10 },
		});
		const owner = session.getEvalKernelOwnerId();
		const releases: number[] = [];
		const unregister = registerComputerController(owner, {
			async run() {
				throw new Error("not used");
			},
			async capabilities() {
				return undefined;
			},
			releaseDisplay(computerTurn) {
				releases.push(computerTurn);
			},
			async reset() {},
			async close() {},
		});
		let asked: { turn: number | undefined; releases: number[] } | undefined;
		const confirmFallback = vi.fn(async () => {
			asked = { turn: computerTurnInFlight(owner), releases: [...releases] };
			return true;
		});
		session.setUsageFallbackConfirmer(confirmFallback);
		try {
			await turn(session, "Keep working on the same task");
		} finally {
			unregister();
		}

		expect(confirmFallback).toHaveBeenCalledWith(
			{ from: SONNET, to: MINI, remainingPercent: 2 },
			expect.any(AbortSignal),
		);
		expect(requested).toEqual([MINI]);
		expect(asked).toEqual({ turn: undefined, releases: [1] });
		expect(releases).toEqual([1, 2]);
	});

	it("keeps a declined reserve fallback until the selected account recovers", async () => {
		let health: ModelUsageHealth["state"] = "reserve";
		let selectedHealth: ModelUsageHealth["state"] | undefined = "reserve";
		stubAnthropicUsage(h.registry, () => ({
			state: health,
			accounts: [
				account(1, selectedHealth ?? "reserve", selectedHealth ? { selected: true } : {}),
				account(2, health),
			],
		}));
		const { session } = h.fallback({
			chains: [MINI],
			settings: RESERVE_CONFIRM,
			session: { providerSessionId: "shared-provider-session" },
		});
		const confirmFallback = vi.fn(async () => false);
		session.setUsageFallbackConfirmer(confirmFallback);
		session.setThinkingLevel(Effort.Medium);
		await turn(session, "Stay on the primary");
		session.setThinkingLevel(Effort.High);
		await turn(session, "Continue with more thinking");
		expect(confirmFallback).toHaveBeenCalledTimes(1);

		// [pool health, selected account health, confirmations so far]
		const steps: [ModelUsageHealth["state"], ModelUsageHealth["state"] | undefined, number][] = [
			["unknown", "reserve", 1], // no quota data
			["reserve", "reserve", 1], // quota data returns
			["healthy", "reserve", 1], // only another account is healthy
			["reserve", "reserve", 1], // the other account reaches reserve
			["healthy", undefined, 1], // account selection temporarily unavailable
			["reserve", "reserve", 1], // the same reserved account is selected again
			["healthy", "healthy", 1], // quota recovery
			["reserve", "reserve", 2], // a new reserve episode asks again
		];
		for (const [pool, selected, confirmations] of steps) {
			health = pool;
			selectedHealth = selected;
			await turn(session);
			expect(confirmFallback).toHaveBeenCalledTimes(confirmations);
		}
		expect(sel(session.model!)).toBe(SONNET);

		session.freshSession();
		await turn(session, "Keep the decision after resetting the provider connection");
		expect(confirmFallback).toHaveBeenCalledTimes(2);
		await session.setModel(bundled(HAIKU));
		await turn(session, "Ask before spending another model's reserve");
		expect(confirmFallback).toHaveBeenCalledTimes(3);
		await session.newSession();
		await session.setModel(bundled(HAIKU));
		await turn(session, "Ask in a different transcript with the same provider session override");
		expect(confirmFallback).toHaveBeenCalledTimes(4);
	});

	it("honors a live fail-closed policy after reserve spending was approved", async () => {
		const usageHealth = stubAnthropicUsage(h.registry, reserveUsage);
		const { session, settings } = h.fallback({ chains: [MINI], settings: RESERVE_CONFIRM });
		const confirmFallback = vi.fn(async () => false);
		session.setUsageFallbackConfirmer(confirmFallback);

		await turn(session, "Stay on the primary");
		cfgRetryUsageReservePolicy.override(settings, "fail-closed");

		// The run's route hook ends the run with the usage check's refusal, before it reads the usage again.
		await session.prompt("Do not spend reserve");
		await session.waitForIdle();
		expect(session.lastRouteStop).toMatchObject({
			code: "no_route",
			retryable: false,
			route: SONNET,
		});
		expect(session.lastRouteStop?.reason).toContain("reserve policy is fail-closed");
		expect(confirmFallback).toHaveBeenCalledTimes(1);
		// The first prompt's run's route hook reads the usage once more before the pre-call checks.
		expect(usageHealth).toHaveBeenCalledTimes(4);
	});

	it("reselects a healthy same-provider account before considering a model fallback", async () => {
		vi.spyOn(h.registry.authStorage.health, "model").mockResolvedValue(POOL_WITH_HEALTHY_SIBLING);
		const release = vi.spyOn(h.registry.authStorage.sessions, "release").mockReturnValue(true);
		const { session, requested } = h.fallback({ chains: [MINI], settings: USAGE_AWARE });
		const confirmFallback = vi.fn(async () => true);
		session.setUsageFallbackConfirmer(confirmFallback);

		await turn(session, "Stay on this provider");

		expect(release).toHaveBeenCalledWith("anthropic", session.sessionId);
		expect(confirmFallback).not.toHaveBeenCalled();
		expect(requested).toEqual([SONNET]);
	});

	it("reselects a healthy sibling before applying a same-provider model fallback", async () => {
		vi.spyOn(h.registry.authStorage.health, "model").mockImplementation(async (_provider, options) =>
			options.modelId === bundled(SONNET).id
				? { state: "reserve", accounts: [RESERVED_SELECTED] }
				: POOL_WITH_HEALTHY_SIBLING,
		);
		const release = vi.spyOn(h.registry.authStorage.sessions, "release").mockReturnValue(true);
		const { session, requested } = h.fallback({ chains: [HAIKU], settings: RESERVE_AUTO });

		await turn(session, "Use the healthy sibling for the fallback model");

		expect(release).toHaveBeenCalledWith("anthropic", session.sessionId);
		expect(requested).toEqual([HAIKU]);
	});

	it("does not dispatch a prompt after its usage preflight is cancelled", async () => {
		const probeStarted = Promise.withResolvers<void>();
		vi.spyOn(h.registry.authStorage.health, "model").mockImplementation((_provider, options) => {
			probeStarted.resolve();
			const aborted = Promise.withResolvers<ModelUsageHealth>();
			options.signal?.addEventListener("abort", () => aborted.reject(options.signal?.reason), { once: true });
			return aborted.promise;
		});
		const { session, requested } = h.fallback({ settings: USAGE_AWARE });

		const prompt = session.prompt("Do not send this after cancellation");
		await probeStarted.promise;
		await session.abort();
		await prompt;

		expect(requested).toEqual([]);
	});

	it.each([
		{ cancel: "the prompt is aborted", deliver: "prompt" },
		{ cancel: "post-prompt work for a queued turn is disposed", deliver: "steer" },
	] as const)("cancels a pending reserve confirmation without dispatching when $cancel", async ({ deliver }) => {
		stubAnthropicUsage(h.registry, reserveUsage);
		const { session, requested } = h.fallback({ chains: [MINI], settings: USAGE_AWARE });
		const confirmationStarted = Promise.withResolvers<void>();
		const confirmationAborted = Promise.withResolvers<void>();
		session.setUsageFallbackConfirmer((_confirmation, signal) => {
			confirmationStarted.resolve();
			signal.addEventListener("abort", () => confirmationAborted.resolve(), { once: true });
			return Promise.withResolvers<boolean>().promise;
		});

		if (deliver === "steer") {
			await session.sendUserMessage("Queue this turn", { deliverAs: "steer" });
			await confirmationStarted.promise;
			await session.dispose();
		} else {
			const prompt = session.prompt("Do not send after confirmation cancellation");
			await confirmationStarted.promise;
			await session.abort();
			await confirmationAborted.promise;
			await prompt;
		}

		expect(requested).toEqual([]);
	});

	it("keeps the reserve-bound model after an unanswered deadline, then falls back on depletion without asking", async () => {
		let health: ModelUsageHealth = reserveUsage();
		stubAnthropicUsage(h.registry, () => health);
		const { session, requested } = h.fallback({
			chains: [MINI],
			settings: { ...RESERVE_CONFIRM, "retry.usageReserveConfirmTimeout": 1 },
		});
		const notices: string[] = [];
		session.subscribe(event => {
			if (event.type === "notice") notices.push(event.message);
		});
		let confirmationSignal: AbortSignal | undefined;
		const confirm = vi.fn((_confirmation: unknown, signal: AbortSignal) => {
			confirmationSignal = signal;
			return Promise.withResolvers<boolean>().promise;
		});
		session.setUsageFallbackConfirmer(confirm);

		// Exercise the native unreferenced sleepLong deadline together with a signal-deaf
		// confirmer. The disabled and month-long deadline cases below use deterministic time.
		await turn(session, "Keep working on the primary if nobody answers");
		expect(confirmationSignal?.aborted).toBe(true);
		expect(requested).toEqual([SONNET]);
		expect(sel(session.model!)).toBe(SONNET);
		expect(notices.some(message => message.includes("Nobody answered the reserve prompt"))).toBe(true);

		await turn(session, "Use the already-approved reserve");
		expect(confirm).toHaveBeenCalledTimes(1);
		health = { state: "depleted", accounts: [account(1, "depleted", { selected: true, remainingFraction: 0 })] };
		await turn(session, "Fall back once the plan is depleted");
		expect(requested).toEqual([SONNET, SONNET, MINI]);
		expect(confirm).toHaveBeenCalledTimes(1);
	});

	it.each([
		{ name: "by default", timeout: undefined },
		{ name: "when explicitly disabled", timeout: 0 },
		{ name: "with a month-long deadline", timeout: 2_592_000 },
	])("keeps waiting for the reserve answer $name", async ({ timeout }) => {
		stubAnthropicUsage(h.registry, reserveUsage);
		const { session, requested } = h.fallback({
			chains: [MINI],
			settings: {
				...RESERVE_CONFIRM,
				...(timeout === undefined ? {} : { "retry.usageReserveConfirmTimeout": timeout }),
			},
		});
		const answer = Promise.withResolvers<boolean>();
		const opened = Promise.withResolvers<void>();
		let confirmationSignal: AbortSignal | undefined;
		session.setUsageFallbackConfirmer((_confirmation, signal) => {
			confirmationSignal = signal;
			opened.resolve();
			return answer.promise;
		});
		const notices: string[] = [];
		session.subscribe(event => {
			if (event.type === "notice") notices.push(event.message);
		});

		vi.useFakeTimers();
		const pending = session.prompt("Wait for a person to choose the fallback");
		try {
			await opened.promise;
			if (timeout === undefined || timeout === 0) expect(vi.getTimerCount()).toBe(0);
			// An overflowing month-long timer would have expired long before this.
			vi.advanceTimersByTime(5 * 60_000);
			for (let i = 0; i < 50; i++) await Promise.resolve();
			expect(confirmationSignal?.aborted).toBe(false);
			expect(requested).toEqual([]);
			expect(notices.filter(message => message.includes("Nobody answered the reserve prompt"))).toEqual([]);
		} finally {
			vi.useRealTimers();
			answer.resolve(true);
			await pending;
			await session.waitForRunEnd();
		}
		expect(requested).toEqual([MINI]);
	});

	it("keeps a steer queued during an active stream on the running run's route, though the primary turned to its reserve", async () => {
		const streamStarted = Promise.withResolvers<void>();
		const firstReply = Promise.withResolvers<string>();
		let useReserve = false;
		const usageHealth = stubAnthropicUsage(h.registry, () =>
			useReserve
				? reserveUsage()
				: { state: "healthy", accounts: [account(1, "healthy", { remainingFraction: 0.8 })] },
		);
		const { session, requested } = h.fallback({
			chains: [MINI],
			settings: RESERVE_AUTO,
			respond: gatedFirstReply(streamStarted, firstReply.promise),
		});

		const firstPrompt = session.prompt("Keep the primary stream active");
		await streamStarted.promise;
		useReserve = true;
		await session.sendUserMessage("Queue this steer", { deliverAs: "steer" });

		// The run's route hook reads the usage once more before the pre-call check.
		expect(usageHealth).toHaveBeenCalledTimes(2);
		expect(sel(session.model!)).toBe(SONNET);

		firstReply.resolve("primary stream completed");
		await firstPrompt;
		await session.waitForIdle();

		// The route is fixed for the run: the steer goes on in that run, on the primary.
		expect(requested).toEqual([SONNET, SONNET]);
	});

	it.each([
		"steer",
		"followUp",
		"idle drain",
		"coalesced independent continuation",
		"surviving steer",
		"newer selection",
		"later dequeue hook",
		"claimed preparation",
		"held settings",
		"accepted held settings",
	] as const)(
		"withdraws a queued input whose usage preflight found the primary spent, with no switch to roll back (%s)",
		async scenario => {
			const heldSettings = scenario === "held settings" || scenario === "accepted held settings";
			const primary = getBundledModel("anthropic", heldSettings ? "claude-opus-5-5" : "claude-sonnet-4-5");
			const fallback = getBundledModel("anthropic", "claude-sonnet-4-6");
			if (!primary || !fallback) throw new Error("Expected bundled test models");
			const fallbackSelector = formatModelString(fallback);
			const primarySelector = formatModelString(primary);
			const independent = scenario === "coalesced independent continuation";
			const independentText = "Answer the independent request";
			const tag = "bridge-msg-withdrawn";
			const text = "Withdraw me before the queue claim";
			const settings = Settings.isolated({
				"compaction.enabled": false,
				includeModelInPrompt: false,
				inlineToolDescriptors: "off",
				"providers.cacheRetention": "long",
				"retry.usageAwareFallback": true,
				"retry.usageReservePolicy": "auto",
				"retry.fallbackChains": { default: [`${fallbackSelector}:low`] },
				"edit.modelVariants": { [fallback.id]: "replace" },
			});
			settings.setModelRole("default", primarySelector);
			let depleted = false;
			// The queued input's usage preflight reads the spent primary first; that read waits until released.
			const spentRead = Promise.withResolvers<void>();
			const releaseSpentRead = Promise.withResolvers<void>();
			vi.spyOn(modelRegistry.authStorage.health, "model").mockImplementation(async (_provider, options) => {
				if (!depleted || options.modelId !== primary.id) return { state: "healthy", accounts: [] };
				if (agent.hasQueuedMessages()) {
					spentRead.resolve();
					await releaseSpentRead.promise;
				}
				return { state: "depleted", accounts: [] };
			});
			const streamStarted = Promise.withResolvers<void>();
			const firstResponse = Promise.withResolvers<MockResponse>();
			const requestedModels: string[] = [];
			const mock = createMockModel({
				responses: [
					() => {
						streamStarted.resolve();
						return firstResponse.promise;
					},
					{ content: ["surviving input answered"] },
				],
			});
			const edit: AgentTool = {
				name: "edit",
				label: "Edit",
				description: "Edit a file",
				parameters: type({}),
				execute: async () => {
					throw new Error("Unexpected tool call");
				},
			};
			const agent = new Agent({
				getApiKey: model => `${model.provider}-test-key`,
				initialState: { model: primary, systemPrompt: ["Test"], tools: [edit], messages: [] },
				streamFn: (model, context, options) => {
					// As in `streamSimple`, the process's model-call guards hold a request to a cooling route.
					const held = heldModelCall(model);
					if (held) return held;
					requestedModels.push(formatModelString(model));
					return mock.stream(model, context, options);
				},
			});
			const rebuilding = Promise.withResolvers<void>();
			const releaseRebuild = Promise.withResolvers<void>();
			const laterHookStarted = Promise.withResolvers<void>();
			const releaseLaterHook = Promise.withResolvers<void>();
			const fallbackEvents: AgentSessionEvent[] = [];
			let fallbackRenders = 0;
			const current: AgentSession = new AgentSession({
				agent,
				sessionManager: SessionManager.inMemory(),
				settings,
				modelRegistry,
				operatorPromptDigest: heldSettings ? "test-operator" : undefined,
				toolRegistry: new Map([[edit.name, edit]]),
				thinkingLevel: Effort.High,
				rebuildSystemPrompt: async () => {
					const active = current.model;
					const variant = active && editVariantForModel(settings, formatModelString(active));
					const personality = cfgPersonality.get(current.toolCallSettings ?? settings);
					const extra = heldSettings ? [`personality:${personality}`] : [];
					const settingsRead = new Map([[cfgPersonality, personality]]);
					if (variant === "replace") {
						const render = ++fallbackRenders;
						rebuilding.resolve();
						await releaseRebuild.promise;
						return { systemPrompt: [`edit:replace:${render}`, ...extra], settingsRead };
					}
					return { systemPrompt: [`edit:${variant ?? "hashline"}`, ...extra], settingsRead };
				},
			});
			session = current;
			current.subscribe(event => {
				if (event.type === "retry_fallback_applied") fallbackEvents.push(event);
			});
			await current.refreshBaseSystemPrompt();
			if (scenario === "later dequeue hook" || heldSettings) {
				agent.addBeforeQueuedMessageDequeueHook(async () => {
					laterHookStarted.resolve();
					await releaseLaterHook.promise;
				});
			} else if (scenario === "claimed preparation") {
				const prepare = agent.prepareQueuedMessages!;
				agent.prepareQueuedMessages = async (messages, signal, queue) => {
					const preparation = await prepare(messages, signal, queue);
					laterHookStarted.resolve();
					await releaseLaterHook.promise;
					return preparation;
				};
			}
			const setSystemPrompt = vi.spyOn(agent, "setSystemPrompt");
			const selectionEntries = () =>
				current.sessionManager
					.getEntries()
					.filter(entry => entry.type === "model_change" || entry.type === "thinking_level_change");
			const before = selectionEntries();
			const running = current.prompt("Start on the primary");
			let selecting: Promise<{ switched: boolean }> | undefined;
			try {
				await withTimeout(streamStarted.promise, 2_000, "primary stream did not start");
				if (heldSettings) {
					const previous = cfgPersonality.get(settings);
					cfgPersonality.set(settings, "friendly");
					await current.holdToolDeclarationChange([{ setting: cfgPersonality, previous }]);
					expect(current.sessionManager.getEntries()).toContainEqual(
						expect.objectContaining({ type: "custom", customType: "system-prompt-hold" }),
					);
					expect(current.withheldPromptBuild).toContain("personality:friendly");
					// The original model's cache remains warm. An accepted switch to a
					// different model still makes its held settings due.
					const touchedAt = Date.now();
					vi.spyOn(current, "observedPromptCacheEntry").mockImplementation(() =>
						current.model?.id === primary.id
							? {
									model: primary,
									tier: "long",
									touchedAt,
									promptTokens: 1_000,
									refreshMissed: false,
									inferred: true,
								}
							: undefined,
					);
					expect(agent.state.systemPrompt).toEqual(["edit:hashline", `personality:${previous}`]);
				}
				depleted = true;
				if (scenario === "idle drain" || independent) {
					firstResponse.resolve({ content: ["primary done"] });
					await running;
					await current.waitForIdle();
					await current.withQueueDrainPaused(async () => {
						agent.steer({ role: "user", content: [{ type: "text", text }], timestamp: Date.now(), tag });
					});
				} else {
					expect(
						await sendSessionUserInput(current, text, {
							deliverAs: scenario === "followUp" ? "followUp" : "steer",
							tag,
						}),
					).toEqual({ handled: "prompt" });
					if (scenario === "surviving steer") await current.steer("Keep this queued input");
					firstResponse.resolve({ content: ["primary done"], usage: { input: 1_000, cacheWrite: 1_000 } });
				}
				await withTimeout(
					spentRead.promise,
					2_000,
					"the queued input's usage preflight did not read the spent primary",
				);
				// R3: the preflight switches nothing. The session requests and serves the primary, on the primary's prompt.
				expect(current.model?.id).toBe(primary.id);
				expect(current.requestedModel?.id).toBe(primary.id);
				expect(agent.state.systemPrompt).toEqual(
					heldSettings ? ["edit:hashline", "personality:default"] : ["edit:hashline"],
				);
				if (scenario === "newer selection") {
					// Deliberately choose the same candidate. A selection during a run writes the requested model; the run
					// keeps its route, and the withdrawn input owns nothing of the selection.
					selecting = current.setModel(fallback);
					await withTimeout(selecting, 2_000, "the newer selection did not settle");
					expect(current.requestedModel?.id).toBe(fallback.id);
					expect(current.model?.id).toBe(primary.id);
				}
				if (scenario === "surviving steer") current.setThinkingLevel(Effort.Medium);
				const laterGate = scenario === "later dequeue hook" || scenario === "claimed preparation" || heldSettings;
				if (laterGate) {
					// The usage preflight ends before the later gate: it cooled the spent primary and switched nothing.
					releaseSpentRead.resolve();
					await withTimeout(laterHookStarted.promise, 2_000, "the queue preparation gate did not start");
					expect(agent.state.systemPrompt).toEqual(
						heldSettings ? ["edit:hashline", "personality:default"] : ["edit:hashline"],
					);
					expect(modelRegistry.selectorSuppression(primarySelector)).toBeDefined();
					if (scenario === "later dequeue hook") expect(selectionEntries()).toEqual(before);
				}
				if (scenario === "accepted held settings") {
					// The input is delivered. Its request to the cooling primary is held, and the turn goes on in a new run
					// whose route hook serves the fallback; the session still requests the primary.
					releaseRebuild.resolve();
					releaseLaterHook.resolve();
					await running;
					await current.waitForIdle();
					expect(requestedModels).toEqual([primarySelector, fallbackSelector]);
					expect(current.requestedModel?.id).toBe(primary.id);
					// The route's switch renders the fallback's prompt more than once (its install, then the held settings due).
					expect(mock.calls[1]?.context.systemPrompt?.[0]).toMatch(/^edit:replace:\d+$/);
					expect(agent.state.systemPrompt).toContain("personality:friendly");
					expect(fallbackEvents).toHaveLength(1);
					return;
				}
				if (independent) {
					agent.replaceMessages([
						...agent.state.messages,
						{ role: "user", content: independentText, timestamp: Date.now() },
					]);
					current.resumeAfterAskReanswer();
				}

				const result = current.withdrawQueued([tag]);
				expect(result.withdrawn).toEqual([
					expect.objectContaining({
						tag,
						state: "queued",
						queue: scenario === "followUp" ? "followUp" : "steering",
					}),
				]);
				expect(result.taken).toEqual([]);
				releaseSpentRead.resolve();
				releaseRebuild.resolve();
				releaseLaterHook.resolve();
				await selecting;
				await running;
				await withTimeout(current.waitForIdle(), 2_000, "session did not settle after withdrawal");

				const kept = scenario === "surviving steer" || independent;
				const explicit = scenario === "newer selection";
				// Nothing to roll back: the requested model is the one a person chose, and the route is the router's. The
				// surviving input goes on in a new run on the fallback while the primary cools; otherwise no run follows,
				// and the session serves the primary until the next run's route hook chooses.
				expect(current.requestedModel?.id).toBe(explicit ? fallback.id : primary.id);
				expect(current.model?.id).toBe(kept ? fallback.id : primary.id);
				expect(agent.state.systemPrompt).toEqual([
					kept ? "edit:replace:1" : "edit:hashline",
					...(heldSettings ? ["personality:default"] : []),
				]);
				expect(requestedModels).toEqual(kept ? [primarySelector, fallbackSelector] : [primarySelector]);
				expect(JSON.stringify(mock.calls.map(call => call.context.messages))).not.toContain(text);
				expect(JSON.stringify(current.sessionManager.getBranch())).not.toContain(text);
				if (kept) {
					// The route runs at its chain entry's effort; the session keeps its own level.
					expect(current.thinkingLevel).toBe(independent ? Effort.High : Effort.Medium);
					expect(mock.calls[1]?.options?.reasoning).toBe(Effort.Low);
					expect(JSON.stringify(mock.calls[1].context.messages)).toContain(
						independent ? independentText : "Keep this queued input",
					);
					// The route is no selection: no model_change entry, and the move is announced once.
					// U records the install flagged (decision PA-12-1); the invariant holds over unflagged entries.
					const isFlagged = (entry: (typeof before)[number]) =>
						entry.type === "model_change" &&
						(entry.resolvedModelIsFallback === true || entry.fallbackReturn === true);
					expect(selectionEntries().filter(entry => entry.type === "model_change" && !isFlagged(entry))).toEqual(
						before.filter(entry => entry.type === "model_change" && !isFlagged(entry)),
					);
					expect(selectionEntries().filter(isFlagged)).toEqual([
						expect.objectContaining({
							role: EPHEMERAL_MODEL_CHANGE_ROLE,
							model: fallbackSelector,
							resolvedModelIsFallback: true,
							fallback: expect.objectContaining({ trigger: "usage-preflight" }),
						}),
					]);
					expect(fallbackEvents).toHaveLength(1);
				} else {
					expect(fallbackRenders).toBe(0);
					expect(setSystemPrompt.mock.calls).not.toContainEqual([["edit:replace:1"]]);
					const fallbackEntries = selectionEntries().filter(
						entry => entry.type === "model_change" && entry.role === EPHEMERAL_MODEL_CHANGE_ROLE,
					);
					expect(fallbackEntries).toEqual([]);
					expect(fallbackEvents).toEqual([]);
					if (!explicit) {
						expect(current.thinkingLevel).toBe(Effort.High);
						expect(selectionEntries()).toEqual(before);
					}
					// A withdrawal during the usage read cancels the preflight, which records nothing; past that read the
					// spent primary cools, and no input ends the cooldown.
					expect(modelRegistry.selectorSuppression(primarySelector) !== undefined).toBe(laterGate);
				}
				if (heldSettings) {
					// The first run after the primary's cooldown ends goes back to it, on its held prompt.
					modelRegistry.clearSuppressedSelectors();
					depleted = false;
					await current.prompt("Check the actual prompt on the restored model");
					expect(requestedModels).toEqual([primarySelector, primarySelector]);
					expect(mock.calls[1]?.context.systemPrompt).toContain("personality:default");
					expect(mock.calls[1]?.context.systemPrompt).not.toContain("personality:friendly");
					expect(mock.calls[1]?.context.systemPrompt).toContain("edit:hashline");
				}
			} finally {
				firstResponse.resolve({ content: ["primary done"] });
				releaseSpentRead.resolve();
				releaseRebuild.resolve();
				releaseLaterHook.resolve();
				await selecting?.catch(() => {});
				await running.catch(() => {});
			}
		},
	);

	it.each(["withdrawn", "delivered", "newer effort", "native abort", "superseded"] as const)(
		"a queued input's usage preflight cools the spent primary and the next run serves the fallback; a withdrawal leaves nothing to roll back (%s)",
		async scenario => {
			const primary = getBundledModel("anthropic", "claude-sonnet-4-5");
			const fallback = getBundledModel("anthropic", "claude-sonnet-5-5");
			if (!primary || !fallback) throw new Error("Expected bundled test models");
			const primarySelector = formatModelString(primary);
			const fallbackSelector = formatModelString(fallback);
			const settings = Settings.isolated({
				"compaction.enabled": false,
				"retry.usageAwareFallback": true,
				"retry.usageReservePolicy": "auto",
				"retry.fallbackChains": { default: [`${fallbackSelector}:high`] },
			});
			settings.setModelRole("default", primarySelector);
			let depleted = false;
			// For "withdrawn": the queued input's usage preflight reads the spent primary first; that read waits.
			const spentRead = Promise.withResolvers<void>();
			const releaseSpentRead = Promise.withResolvers<void>();
			vi.spyOn(modelRegistry.authStorage.health, "model").mockImplementation(async (_provider, options) => {
				if (!depleted || options.modelId !== primary.id) return { state: "healthy", accounts: [] };
				if (scenario === "withdrawn" && agent.hasQueuedMessages()) {
					spentRead.resolve();
					await releaseSpentRead.promise;
				}
				return { state: "depleted", accounts: [] };
			});
			const firstStarted = Promise.withResolvers<void>();
			const releaseFirst = Promise.withResolvers<void>();
			const resolvingCredential = Promise.withResolvers<AbortSignal | undefined>();
			const releaseCredential = Promise.withResolvers<string>();
			const mock = createMockModel({
				responses: [
					async () => {
						firstStarted.resolve();
						await releaseFirst.promise;
						return { content: ["primary answered"] };
					},
					{ content: ["fallback answered"] },
				],
			});
			const agent = new Agent({
				initialState: { model: primary, systemPrompt: ["Test"], tools: [], messages: [] },
				getApiKey: model =>
					model.id === fallback.id
						? ({ signal }) => {
								resolvingCredential.resolve(signal);
								return releaseCredential.promise;
							}
						: "test-key",
				// As in `streamSimple`, the process's model-call guards hold a request to a cooling route.
				streamFn: (model, context, options) => heldModelCall(model) ?? mock.stream(model, context, options),
			});
			const current = new AgentSession({
				agent,
				settings,
				modelRegistry,
				sessionManager: SessionManager.inMemory(),
				thinkingLevel: Effort.Low,
			});
			session = current;
			const fallbackEvents: AgentSessionEvent[] = [];
			current.subscribe(event => {
				if (event.type === "retry_fallback_applied") fallbackEvents.push(event);
			});
			// Unflagged entries only: U flags the record of a fallback install (decision PA-12-1).
			const fallbackEntries = () =>
				current.sessionManager
					.getEntries()
					.filter(
						entry =>
							entry.type === "model_change" &&
							entry.role === EPHEMERAL_MODEL_CHANGE_ROLE &&
							entry.resolvedModelIsFallback !== true &&
							entry.fallbackReturn !== true,
					);
			const flaggedFallbackEntries = () =>
				current.sessionManager
					.getEntries()
					.filter(entry => entry.type === "model_change" && entry.resolvedModelIsFallback === true);
			const tag = "bridge-msg-credential";
			const text = "chillax before answering the queued question";
			const firstQueueClaim = Promise.withResolvers<void>();
			const releaseFirstClaim = Promise.withResolvers<void>();
			const detachments: (() => void)[] = [];
			if (scenario === "superseded") {
				const onQueueChange = agent.onQueueChange.bind(agent);
				vi.spyOn(agent, "onQueueChange").mockImplementation(listener => {
					const detach = vi.fn(onQueueChange(listener));
					detachments.push(detach);
					return detach;
				});
				agent.addBeforeQueuedMessageDequeueHook(async () => {
					firstQueueClaim.resolve();
					await releaseFirstClaim.promise;
				});
			}
			const running = current.prompt("Start on the primary");
			try {
				await withTimeout(firstStarted.promise, 2_000, "the primary request did not start");
				depleted = true;
				if (scenario !== "superseded") {
					expect(await sendSessionUserInput(current, text, { tag, deliverAs: "followUp" })).toEqual({
						handled: "prompt",
					});
				}
				releaseFirst.resolve();
				if (scenario === "withdrawn") {
					// Withdrawn while its preflight reads the spent primary: the cancelled preflight cools nothing and
					// switches nothing, so no fallback is served and there is nothing to roll back.
					await withTimeout(
						spentRead.promise,
						2_000,
						"the queued input's usage preflight did not read the primary",
					);
					expect(current.withdrawQueued([tag]).withdrawn).toEqual([
						expect.objectContaining({ tag, state: "queued", queue: "followUp" }),
					]);
					releaseSpentRead.resolve();
					await running;
					await current.waitForIdle();
					expect({
						model: current.model?.id,
						requested: current.requestedModel?.id,
						events: fallbackEvents.length,
						entries: current.sessionManager
							.getEntries()
							.filter(entry => entry.type === "model_change" && entry.role === EPHEMERAL_MODEL_CHANGE_ROLE)
							.length,
						calls: mock.calls.length,
						cooling: modelRegistry.selectorSuppression(primarySelector) !== undefined,
					}).toEqual({
						model: primary.id,
						requested: primary.id,
						events: 0,
						entries: 0,
						calls: 1,
						cooling: false,
					});
					expect(JSON.stringify(current.sessionManager.getBranch())).not.toContain(tag);
					return;
				}
				if (scenario === "superseded") {
					await running;
					await current.waitForIdle();
					await current.withQueueDrainPaused(async () => {
						agent.followUp({ role: "user", content: text, timestamp: Date.now(), tag });
					});
					await withTimeout(firstQueueClaim.promise, 2_000, "the drained input did not reach dequeue");
					// The drain's usage preflight ended before the claim: it cooled the primary, switched nothing, and
					// its queue listener ended with it.
					expect(detachments).toHaveLength(1);
					expect(detachments[0]).toHaveBeenCalledTimes(1);
					await current.setModel(primary);
					expect(
						await sendSessionUserInput(current, "Steering after the explicit model selection", {
							tag: "bridge-msg-after-selection",
							deliverAs: "steer",
						}),
					).toEqual({ handled: "prompt" });
					releaseFirstClaim.resolve();
				}
				const credentialSignal = await withTimeout(
					resolvingCredential.promise,
					2_000,
					"the fallback request did not reach credentials",
				);
				// The request to the cooling primary is held, and the turn goes on in a new run whose route hook installs
				// the fallback and announces it before the request. The session still requests the primary.
				expect({
					model: current.model?.id,
					requested: current.requestedModel?.id,
					events: fallbackEvents.length,
					entries: fallbackEntries().length,
					calls: mock.calls.length,
				}).toEqual({ model: fallback.id, requested: primary.id, events: 1, entries: 0, calls: 1 });
				if (scenario === "newer effort") current.setThinkingLevel(Effort.Medium);

				if (scenario === "native abort") {
					const aborting = current.abort({ reason: USER_INTERRUPT_LABEL });
					depleted = false;
					releaseCredential.resolve("test-key");
					await aborting;
					expect(credentialSignal?.aborted).toBe(true);
				} else {
					releaseCredential.resolve("test-key");
				}
				await running;
				await current.waitForIdle();

				const delivered = scenario !== "native abort";
				// Nothing to roll back: the route the router installed serves until the next run chooses, and the session
				// still requests the primary. A route is no selection, so no model_change entry is written.
				expect({
					model: current.model?.id,
					requested: current.requestedModel?.id,
					events: fallbackEvents.length,
					entries: fallbackEntries().length,
					calls: mock.calls.length,
					sent: JSON.stringify(mock.calls[1]?.context.messages ?? []).includes(text),
				}).toEqual({
					model: fallback.id,
					requested: primary.id,
					events: 1,
					entries: 0,
					calls: delivered ? 2 : 1,
					sent: delivered,
				});
				// The install U records, flagged, for the spent primary. In "superseded" the explicit selection drops the
				// preflight's cause, so the record carries the router's pass-over of the cooling primary.
				expect(flaggedFallbackEntries()).toEqual([
					expect.objectContaining({
						role: EPHEMERAL_MODEL_CHANGE_ROLE,
						model: fallbackSelector,
						fallback:
							scenario === "superseded"
								? expect.objectContaining({
										trigger: "request-error",
										reason: expect.stringContaining(`${primarySelector} cools (usage:`),
									})
								: expect.objectContaining({ trigger: "usage-preflight" }),
					}),
				]);
				if (scenario === "delivered" || scenario === "newer effort") {
					// The fallback route runs at its chain entry's effort; the session's own level is the requested model's.
					expect({
						reasoning: mock.calls[1]?.options?.reasoning,
						thinkingLevel: current.thinkingLevel,
					}).toEqual({
						reasoning: Effort.High,
						thinkingLevel: scenario === "newer effort" ? Effort.Medium : Effort.Low,
					});
				}
				// Each queued preflight's queue listener ends with it, once.
				for (const detach of detachments) expect(detach).toHaveBeenCalledTimes(1);
			} finally {
				releaseFirst.resolve();
				releaseFirstClaim.resolve();
				releaseSpentRead.resolve();
				releaseCredential.resolve("test-key");
				if (current.isStreaming) await current.abort({ reason: USER_INTERRUPT_LABEL });
				await running;
			}
		},
	);

	it("leaves the requested model and its view alone when a queued input is withdrawn during its usage preflight, then serves the SDK-fitted fallback", async () => {
		const catalogSettings = Settings.isolated({ extendedContext: false });
		modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"), { settings: catalogSettings });
		const primary = modelRegistry.find("openai", "gpt-4o-mini");
		const fallback = modelRegistry.find("openai", "gpt-5.6-terra");
		if (!primary || !fallback) throw new Error("Expected bundled test models");
		expect(fallback.contextWindow).toBe(272_000);
		const settings = Settings.isolated({
			extendedContext: true,
			"compaction.enabled": false,
			"retry.usageAwareFallback": true,
			"retry.usageReservePolicy": "auto",
			"retry.fallbackChains": { default: [`${formatModelString(fallback)}:high`] },
		});
		settings.setModelRole("default", formatModelString(primary));
		let depleted = false;
		// The queued input's usage preflight reads the spent primary first; that read waits until released.
		const spentRead = Promise.withResolvers<void>();
		const releaseSpentRead = Promise.withResolvers<void>();
		vi.spyOn(authStorage.health, "model").mockImplementation(async (_provider, options) => {
			if (!depleted || options.modelId !== primary.id) return { state: "healthy", accounts: [] };
			if (current.agent.hasQueuedMessages()) {
				spentRead.resolve();
				await releaseSpentRead.promise;
			}
			return { state: "depleted", accounts: [] };
		});
		const firstStarted = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<MockResponse>();
		const resolvingCredential = Promise.withResolvers<AbortSignal | undefined>();
		const releaseCredential = Promise.withResolvers<string>();
		const mock = createMockModel({
			responses: [
				() => {
					firstStarted.resolve();
					return releaseFirst.promise;
				},
				{ content: ["next question answered"] },
			],
		});
		const { session: current } = await createAgentSession({
			...gatewaySessionOptions(tempDir),
			modelRegistry,
			settings,
			model: primary,
			sessionManager: SessionManager.inMemory(tempDir.path()),
			contextFiles: [],
			skills: [],
			toolNames: ["read"],
			getApiKey: model =>
				model.id === fallback.id
					? ({ signal }) => {
							resolvingCredential.resolve(signal);
							return releaseCredential.promise;
						}
					: "test-key",
		});
		session = current;
		const priorModel = current.model;
		if (!priorModel) throw new Error("Expected an initial model");
		const requests: Model[] = [];
		current.agent.streamFn = (model, context, options) => {
			// As in `streamSimple`, the process's model-call guards hold a request to a cooling route.
			const held = heldModelCall(model);
			if (held) return held;
			requests.push(model);
			return mock.stream(model, context, options);
		};
		const fallbackEvents: AgentSessionEvent[] = [];
		current.subscribe(event => {
			if (event.type === "retry_fallback_applied") fallbackEvents.push(event);
		});
		const selectionEntries = () =>
			current.sessionManager
				.getEntries()
				.filter(entry => entry.type === "model_change" || entry.type === "thinking_level_change");
		const before = selectionEntries();
		const tag = "bridge-msg-fitted-fallback";
		const text = "Answer the queued question";
		const running = current.prompt("Start on the primary");
		try {
			await withTimeout(firstStarted.promise, 2_000, "the primary request did not start");
			depleted = true;
			expect(await sendSessionUserInput(current, text, { tag, deliverAs: "followUp" })).toEqual({
				handled: "prompt",
			});
			releaseFirst.resolve({ content: ["primary answered"] });
			await withTimeout(spentRead.promise, 2_000, "the queued input's usage preflight did not read the primary");
			expect(current.withdrawQueued([tag]).withdrawn).toEqual([
				expect.objectContaining({ tag, state: "queued", queue: "followUp" }),
			]);
			releaseSpentRead.resolve();
			await running;
			await current.waitForIdle();

			// R3: the cancelled preflight switched nothing, so nothing is left to roll back: the very model object stays.
			expect(current.model).toBe(priorModel);
			expect(current.requestedModel?.id).toBe(primary.id);
			expect(selectionEntries()).toEqual(before);
			expect(fallbackEvents).toEqual([]);
			expect(JSON.stringify(current.sessionManager.getBranch())).not.toContain(tag);
			expect(requests).toEqual([priorModel]);

			// The next run's route hook passes over the spent primary and serves the SDK-fitted fallback, whose
			// request waits for its credential; the session still requests the primary and records no selection.
			const next = current.prompt("Answer a new question on the fallback");
			await withTimeout(resolvingCredential.promise, 2_000, "the fitted fallback request did not reach credentials");
			expect(current.model).toMatchObject({ id: fallback.id, contextWindow: 1_050_000 });
			expect(current.requestedModel?.id).toBe(primary.id);
			// U records the install flagged (decision PA-12-1), and the router repeats the session's thinking level
			// right after it (PA-14-4); the selections stay as they were.
			const isFlagged = (entry: (typeof before)[number]) =>
				entry.type === "model_change" && (entry.resolvedModelIsFallback === true || entry.fallbackReturn === true);
			const flaggedIds = new Set(
				selectionEntries()
					.filter(isFlagged)
					.map(entry => entry.id),
			);
			expect(
				selectionEntries().filter(
					entry =>
						!isFlagged(entry) &&
						!(
							entry.type === "thinking_level_change" &&
							entry.parentId !== null &&
							flaggedIds.has(entry.parentId)
						),
				),
			).toEqual(before);
			expect(selectionEntries().filter(isFlagged)).toEqual([
				expect.objectContaining({
					model: formatModelString(fallback),
					resolvedModelIsFallback: true,
					fallback: expect.objectContaining({ trigger: "usage-preflight" }),
				}),
			]);
			expect(fallbackEvents).toHaveLength(1);
			releaseCredential.resolve("test-key");
			await next;
			expect(requests).toHaveLength(2);
			expect(requests[1]).toMatchObject({ id: fallback.id, contextWindow: 1_050_000 });
			expect(JSON.stringify(mock.calls[1]?.context.messages)).not.toContain(text);
		} finally {
			releaseFirst.resolve({ content: ["primary answered"] });
			releaseSpentRead.resolve();
			releaseCredential.resolve("test-key");
			if (current.isStreaming) await current.abort({ reason: USER_INTERRUPT_LABEL });
			await running;
		}
	});

	it.each(["compaction-queued-message", "auto-continue-queued-message", "frame-rescue-queued-message"] as const)(
		"withdraws the only input of a %s continuation during its usage preflight, which switches nothing",
		async source => {
			const primary = getBundledModel("anthropic", "claude-sonnet-4-5");
			const fallback = getBundledModel("anthropic", "claude-sonnet-4-6");
			if (!primary || !fallback) throw new Error("Expected bundled test models");
			const settings = Settings.isolated({
				"compaction.enabled": true,
				"compaction.autoContinue": true,
				"compaction.methodOrder": ["soft"],
				"compaction.keepRecentTokens": 1,
				"compaction.thresholdTokens": 150_000,
				"retry.usageAwareFallback": true,
				"retry.usageReservePolicy": "auto",
				"retry.fallbackChains": { default: [`${formatModelString(fallback)}:low`] },
				"edit.modelVariants": { [fallback.id]: "replace" },
			});
			settings.setModelRole("default", formatModelString(primary));
			// The continuation's usage preflight reads the spent primary; that read waits until released.
			const spentRead = Promise.withResolvers<void>();
			const releaseSpentRead = Promise.withResolvers<void>();
			vi.spyOn(modelRegistry.authStorage.health, "model").mockImplementation(async (_provider, options) => {
				if (options.modelId !== primary.id) return { state: "healthy", accounts: [] };
				if (agent.hasQueuedMessages()) {
					spentRead.resolve();
					await releaseSpentRead.promise;
				}
				return { state: "depleted", accounts: [] };
			});
			const manager = SessionManager.inMemory(tempDir.path());
			const reply: AssistantMessage = {
				role: "assistant",
				content: [{ type: "text", text: "A completed answer" }],
				provider: primary.provider,
				api: primary.api,
				model: primary.id,
				stopReason: "stop",
				usage: { ...emptyUsage(), input: 190_000, output: 200, totalTokens: 190_200 },
				timestamp: Date.now(),
			};
			const earlier: Message[] = [
				{ role: "user", content: "Initial request", timestamp: reply.timestamp - 4 },
				{ ...reply, usage: emptyUsage(), timestamp: reply.timestamp - 3 },
				{ role: "user", content: "Please summarize this work", timestamp: reply.timestamp - 2 },
			];
			for (const message of earlier) manager.appendMessage(message);
			const mock = createMockModel({ responses: [{ content: ["Unexpected continuation"] }] });
			const edit: AgentTool = {
				name: "edit",
				label: "Edit",
				description: "Edit a file",
				parameters: type({}),
				execute: async () => {
					throw new Error("Unexpected tool call");
				},
			};
			const agent = new Agent({
				initialState: {
					model: primary,
					systemPrompt: ["edit:hashline"],
					tools: [edit],
					messages: [...earlier, reply],
				},
				getApiKey: () => "test-key",
				streamFn: mock.stream,
			});
			const runtime = new ExtensionRuntime();
			const extension = await loadExtensionFromFactory(
				pi => {
					pi.on("session_before_compact", async ({ preparation }) => ({
						compaction: {
							summary: "Compacted earlier messages",
							firstKeptEntryId: preparation.firstKeptEntryId,
							tokensBefore: preparation.tokensBefore,
							details: {},
						},
					}));
				},
				tempDir.path(),
				new EventBus(),
				runtime,
				"compaction-short-circuit",
			);
			const rebuilding = Promise.withResolvers<void>();
			const releaseRebuild = Promise.withResolvers<void>();
			const current: AgentSession = new AgentSession({
				agent,
				settings,
				modelRegistry,
				sessionManager: manager,
				extensionRunner: new ExtensionRunner([extension], runtime, tempDir.path(), manager, modelRegistry),
				toolRegistry: new Map([[edit.name, edit]]),
				rebuildSystemPrompt: async () => {
					if (current.model?.id !== fallback.id) return { systemPrompt: ["edit:hashline"] };
					rebuilding.resolve();
					await releaseRebuild.promise;
					return { systemPrompt: ["edit:replace"] };
				},
			});
			session = current;
			await current.refreshBaseSystemPrompt();
			vi.spyOn(current, "getContextUsage").mockReturnValue({ tokens: 1_000, contextWindow: 200_000, percent: 0.5 });
			if (source === "frame-rescue-queued-message")
				vi.spyOn(compactionModule, "prepareCompaction").mockReturnValue(undefined);
			if (source === "auto-continue-queued-message") {
				current.setGoalModeState({
					enabled: true,
					mode: "active",
					goal: {
						id: "finish-compaction",
						objective: "Continue the work after compaction",
						status: "active",
						tokensUsed: 0,
						timeUsedSeconds: 0,
						createdAt: reply.timestamp,
						updatedAt: reply.timestamp,
					},
				});
			}
			const tag = "bridge-msg-compaction";
			const text = "Withdraw the input that would start the next turn";
			const fallbackEvents: AgentSessionEvent[] = [];
			const queueInput = () => agent.steer({ role: "user", content: text, tag, timestamp: Date.now() });
			const detach = current.subscribe(event => {
				if (event.type === "retry_fallback_applied") fallbackEvents.push(event);
				if (event.type !== "auto_compaction_end" || event.aborted) return;
				if (source === "auto-continue-queued-message") {
					// The compaction tail sees an empty queue. The scheduled auto-continue
					// then sees the input on its own next-microtask poll.
					const peek = agent.peekFollowUpQueue.bind(agent);
					vi.spyOn(agent, "peekFollowUpQueue").mockImplementationOnce(() => {
						queueMicrotask(queueInput);
						return peek();
					});
				} else queueInput();
			});
			try {
				const didSchedule = Promise.withResolvers<void>();
				vi.spyOn(logger, "debug").mockImplementation((message, fields) => {
					if (message === "agent.continue scheduled" && fields?.source === source) didSchedule.resolve();
				});
				agent.emitExternalEvent({ type: "message_end", message: reply });
				agent.emitExternalEvent({ type: "agent_end", messages: [reply] });
				await withTimeout(didSchedule.promise, 2_000, `${source} was not scheduled after compaction`);
				await withTimeout(spentRead.promise, 2_000, `${source} did not read the spent primary before its run`);
				// R3: the preflight switches nothing, so withdrawing its only input leaves no fallback to cancel.
				expect(current.model?.id).toBe(primary.id);
				expect(current.withdrawQueued([tag]).withdrawn).toEqual([
					expect.objectContaining({ tag, state: "queued" }),
				]);
				releaseSpentRead.resolve();
				releaseRebuild.resolve();
				await current.waitForIdle();
				expect(current.model?.id).toBe(primary.id);
				expect(current.requestedModel?.id).toBe(primary.id);
				expect(fallbackEvents).toEqual([]);
				expect(manager.getEntries()).not.toContainEqual(
					expect.objectContaining({ type: "model_change", role: EPHEMERAL_MODEL_CHANGE_ROLE }),
				);
				expect(JSON.stringify(manager.getBranch())).not.toContain(text);
				expect(mock.calls).toEqual([]);
				// The cancelled preflight recorded nothing: the primary does not cool.
				expect(modelRegistry.selectorSuppression(formatModelString(primary))).toBeUndefined();
			} finally {
				releaseSpentRead.resolve();
				releaseRebuild.resolve();
				detach();
			}
		},
	);

	it("answers queued steering after its usage preflight is interrupted", async () => {
		const streamStarted = Promise.withResolvers<void>();
		const firstReply = Promise.withResolvers<string>();
		const probeStarted = Promise.withResolvers<void>();
		const releaseProbe = Promise.withResolvers<void>();
		let blockNextProbe = false;
		vi.spyOn(h.registry.authStorage.health, "model").mockImplementation(async () => {
			if (blockNextProbe) {
				blockNextProbe = false;
				probeStarted.resolve();
				await releaseProbe.promise;
			}
			return { state: "healthy", accounts: [] };
		});
		const { session, contexts } = h.fallback({
			settings: USAGE_AWARE,
			respond: gatedFirstReply(streamStarted, firstReply.promise),
		});

		const run = session.prompt("start");
		await streamStarted.promise;
		blockNextProbe = true;
		await session.steer("change direction");
		firstReply.resolve("first response");
		await probeStarted.promise;
		const interrupt = session.abort({ reason: USER_INTERRUPT_LABEL, deliverQueuedMessages: true });
		releaseProbe.resolve();
		await interrupt;
		await session.waitForIdle();
		await run;

		expect(contexts).toHaveLength(2);
		expect(JSON.stringify(contexts[1].messages)).toContain("change direction");
		expect(lastAssistant(session).stopReason).toBe("stop");
	});

	it("does not reschedule a queued drain after a dequeue hook rejects", async () => {
		const { session, agent, requested } = h.fallback();
		const hookRan = Promise.withResolvers<void>();
		let attempts = 0;
		const failingHook = vi.fn(() => {
			hookRan.resolve();
			if (++attempts === 1) throw new Error("blocked before dequeue");
		});
		agent.addBeforeQueuedMessageDequeueHook(failingHook);

		await session.sendUserMessage("Keep this queued", { deliverAs: "steer" });
		await hookRan.promise;
		await session.waitForIdle();

		expect(failingHook).toHaveBeenCalledTimes(1);
		expect(agent.hasQueuedMessages()).toBe(true);
		expect(requested).toEqual([]);
	});

	it("enforces fail-closed usage health when model fallback is disabled", async () => {
		vi.spyOn(h.authStorage.health, "model").mockResolvedValue(usageHealthReport(true));
		const { session } = h.fallback({ settings: { ...FAIL_CLOSED, "retry.modelFallback": false } });

		await session.prompt("Do not spend reserve");
		await session.waitForIdle();
		expect(session.lastRouteStop).toMatchObject({
			code: "no_route",
			retryable: false,
			route: SONNET,
		});
		expect(session.lastRouteStop?.reason).toContain("reserve policy is fail-closed");
	});

	it("does not degrade Fireworks Fast or retry a chain after queued fail-closed preflight", async () => {
		const fast = "fireworks/kimi-k3-fast";
		let useReserve = false;
		const health = vi
			.spyOn(h.authStorage.health, "model")
			.mockImplementation(async () => usageHealthReport(useReserve));
		const streamStarted = Promise.withResolvers<void>();
		const finishFirst = Promise.withResolvers<void>();
		const { session, agent, requested } = h.fallback({
			model: fast,
			chains: [MINI],
			settings: FAIL_CLOSED,
			respond: model => {
				streamStarted.resolve();
				return gatedTextStream(model, finishFirst.promise, "primary stream completed");
			},
		});

		const firstPrompt = session.prompt("Keep the primary stream active");
		await streamStarted.promise;
		useReserve = true;
		await session.sendUserMessage("Queue blocked work", { deliverAs: "steer" });
		finishFirst.resolve();
		await firstPrompt;
		await session.waitForIdle();

		// The run's route hook reads the usage once more before the pre-call checks.
		expect(health).toHaveBeenCalledTimes(3);
		expect(requested).toEqual([fast]);
		expect(sel(session.model!)).toBe(fast);
		expect(agent.hasQueuedMessages()).toBe(true);
	});

	it.each([
		{ continuation: "an internally scheduled continuation", viaTool: false },
		{ continuation: "a same-turn tool continuation", viaTool: true },
	])("rechecks fail-closed usage health before $continuation", async ({ viaTool }) => {
		let useReserve = false;
		const health = vi
			.spyOn(h.authStorage.health, "model")
			.mockImplementation(async () => usageHealthReport(useReserve));
		const toolSchema = type({ value: type("string") });
		const consume: AgentTool<typeof toolSchema, { value: string }> = {
			name: "consume",
			label: "Consume",
			description: "Consume plan quota",
			parameters: toolSchema,
			async execute(_toolCallId, params) {
				useReserve = true;
				return { content: [{ type: "text", text: params.value }], details: params };
			},
		};
		const { session, requested } = h.fallback({
			settings: FAIL_CLOSED,
			agent: { state: { tools: [consume] } },
			session: { toolRegistry: registryOf([consume]) },
			respond: () => {
				if (viaTool) {
					return { content: [{ type: "toolCall", id: "tool-1", name: "consume", arguments: { value: "done" } }] };
				}
				// An empty response schedules a continuation once it lands.
				useReserve = true;
				return { content: [], stopReason: "stop" };
			},
		});

		await turn(session, "Use the tool or retry the empty response");

		// The run's route hook reads the usage once more before the pre-call checks.
		expect(health).toHaveBeenCalledTimes(3);
		expect(requested).toEqual([SONNET]);
	});

	it("checks fail-closed usage health on the model prompt setup switches to", async () => {
		const setupTarget = bundled("anthropic/claude-sonnet-4-6");
		const { health, checks } = spyReserveForModel(h, setupTarget.id);
		const created = Promise.withResolvers<AgentSession>();
		const extensionRunner = {
			emit: vi.fn().mockResolvedValue(undefined),
			hasHandlers: vi.fn().mockReturnValue(false),
			hasHandlersThatMaySwitchModel: () => true,
			emitBeforeAgentStart: vi.fn(async () => {
				const target = await created.promise;
				await target.setModelTemporary(setupTarget, undefined, { ephemeral: true });
				return undefined;
			}),
		} as unknown as ExtensionRunner;
		const { session, requested } = h.fallback({ settings: FAIL_CLOSED, session: { extensionRunner } });
		created.resolve(session);

		await session.prompt("Change models during setup");

		// The route hook checks the prepared model and refuses before any pre-call check or request.
		expect(health).toHaveBeenCalledTimes(1);
		expect(checks).toEqual([setupTarget.id]);
		expect(session.lastRouteStop?.code).toBe("no_route");
		expect(requested).toEqual([]);
	});

	it("restarts usage preflight when the model changes during a health request", async () => {
		const selected = bundled("anthropic/claude-sonnet-4-6");
		const healthStarted = Promise.withResolvers<void>();
		const releaseHealth = Promise.withResolvers<void>();
		const { health, checks } = spyReserveForModel(h, selected.id, async modelId => {
			if (modelId !== "claude-sonnet-4-5") return;
			healthStarted.resolve();
			await releaseHealth.promise;
		});
		const { session, requested } = h.fallback({ settings: FAIL_CLOSED });

		const prompting = session.prompt("Change models during preflight");
		await healthStarted.promise;
		await session.setModelTemporary(selected, undefined, { ephemeral: true });
		releaseHealth.resolve();
		await prompting;
		await session.waitForIdle();
		expect(session.lastRouteStop?.code).toBe("no_route");
		expect(session.lastRouteStop?.reason).toContain(`reserve reached for ${sel(selected)}`);

		expect(health).toHaveBeenCalledTimes(2);
		expect(checks).toEqual(["claude-sonnet-4-5", selected.id]);
		expect(session.model?.id).toBe(selected.id);
		expect(requested).toEqual([]);
	});

	it("finishes usage preflight when no model is selected", async () => {
		const agent = new Agent({ initialState: { model: undefined, systemPrompt: ["Test"], tools: [], messages: [] } });
		const session = h.session({ agent, settings: retrySettings({ "retry.usageAwareFallback": true }) });
		const dropped: string[] = [];
		session.setPromptDropped(prompt => dropped.push(prompt.text));

		await expect(session.prompt("No model configured")).rejects.toThrow("No model selected");
		expect(dropped).toEqual(["No model configured"]);
		expect(agent.state.isStreaming).toBe(false);
	});

	it("keeps advisor fallback recovery on its role chain when another role shares its model", async () => {
		vi.spyOn(h.authStorage.limits, "markReached").mockResolvedValue({ switched: false });
		const quota =
			"Devin stream error failed_precondition: Your daily usage quota has been exhausted. Your quota will reset after 1s.";
		const { session, advisor, events } = advisorRun(h, {
			chains: { commit: [GPT4O], advisor: [FLASH] },
			roles: { commit: `${SONNET}:medium`, advisor: ADVISOR_HIGH },
			respond: { [SONNET]: [{ throw: quota }] },
		});
		const recovered = untilEvent(session, isFallbackSucceeded);

		await turn(session, "Complete one primary turn");
		// The catch-up gate releases immediately while the advisor is mid-failure
		// (a failing advisor must never park the primary), so waitForIdle can
		// return before the fallback retry lands — await the success event.
		await recovered;

		expect(advisor.requested).toEqual([SONNET, FLASH]);
		expect(sel(session.getAdvisorAgent()!.requireModel())).toBe(FLASH);
		expect(events("retry_fallback_applied")).toEqual([
			applied(ADVISOR_HIGH, FLASH, "advisor", "daily usage quota has been exhausted"),
		]);
		expect(events("retry_fallback_succeeded")).toEqual([
			{ type: "retry_fallback_succeeded", model: `${FLASH}:high`, role: "advisor" },
		]);
		expect(events("notice").filter(isAdvisorUnavailable)).toEqual([]);

		const getApiKey = vi.spyOn(h.registry, "getApiKey");
		vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2_000);
		await turn(session, "Complete another primary turn after the advisor cooldown");

		expect(getApiKey).toHaveBeenCalledWith(
			expect.objectContaining({ provider: "anthropic", id: "claude-sonnet-4-5" }),
			expect.any(String),
			{ signal: expect.any(AbortSignal) },
		);
		expect(advisor.requested).toEqual([SONNET, FLASH, SONNET]);
		expect(sel(session.getAdvisorAgent()!.requireModel())).toBe(SONNET);
	});

	it("returns an advisor to its primary at the next turn of a review once the cooldown ends", async () => {
		// The first review recovers on the fallback. The second starts there, inside the cooldown,
		// and its two reads end inside it and past it.
		const { session, advisor, moves } = readLoopAdvisorRun(h, [
			{ content: ["first review"] },
			{ content: [waitCall(200, "read")] },
			{ content: [waitCall(1_800, "read")] },
		]);
		const recovered = untilEvent(session, isFallbackSucceeded);

		await turn(session, "Complete one primary turn");
		await recovered;
		await turn(session, "Complete another primary turn inside the advisor cooldown");
		expect(await session.waitForAdvisorCatchup(5_000)).toBe(true);

		expect(advisor.requested).toEqual([SONNET, FLASH, FLASH, FLASH, SONNET]);
		expect(moves).toEqual([200, 1_800]);
	});

	it("finishes the advisor review that recovered on the fallback there, past the cooldown", async () => {
		const { session, advisor, events } = readLoopAdvisorRun(h, [
			{ content: [waitCall(2_000, "read")] },
			{ content: ["first review"] },
		]);

		await turn(session, "Complete one primary turn");
		expect(await session.waitForAdvisorCatchup(5_000, { waitThroughRecovery: true })).toBe(true);

		// The recovering review stays on the fallback until it succeeds, so that success is reported.
		expect(advisor.requested).toEqual([SONNET, FLASH, FLASH]);
		expect(events("retry_fallback_succeeded")).toEqual([
			{ type: "retry_fallback_succeeded", model: `${FLASH}:high`, role: "advisor" },
		]);
	});

	it("keeps an advisor's pause_turn re-sample on its fallback in a later review", async () => {
		const advance = frozenClock();
		vi.spyOn(h.authStorage.limits, "markReached").mockResolvedValue({ switched: false });
		const { session, advisor, events } = advisorRun(h, {
			chains: { advisor: [HAIKU] },
			roles: { advisor: SONNET },
			respond: (model, { attempt }) => {
				if (sel(model) === SONNET && attempt === 0) return { throw: ADVISOR_QUOTA_1S };
				if (sel(model) === HAIKU && attempt === 1) {
					advance(2_000);
					return { content: ["Still reviewing"], stopDetails: { type: "pause_turn" } };
				}
				return { content: ["Review done"] };
			},
		});

		await turn(session, "First review recovers on the fallback");
		expect(await session.waitForAdvisorCatchup(5_000, { waitThroughRecovery: true })).toBe(true);
		expect(advisor.requested).toEqual([SONNET, HAIKU]);
		expect(events("retry_fallback_succeeded")).toHaveLength(1);
		await turn(session, "Second review starts inside the cooldown and pauses past it");
		expect(await session.waitForAdvisorCatchup(5_000, { waitThroughRecovery: true })).toBe(true);

		expect(advisor.requested).toEqual([SONNET, HAIKU, HAIKU, HAIKU]);
	});

	it.each(["enabled", "remote-disabled", "model-disabled"])(
		"skips incompatible advisor retries and replays compatible history with %s compaction",
		async policy => {
			const primary = bundled("openai/gpt-5");
			const compatibleBase = bundled("openai/gpt-5-mini");
			const compatible = policy === "model-disabled" ? remoteCompactionDisabled(compatibleBase) : compatibleBase;
			const wrongApi: Model = { ...bundled(GPT4O), api: "openai-completions" };
			const wrongAnthropicApi: Model = {
				...bundled(MINI),
				api: "anthropic-messages",
				remoteCompaction: { enabled: true, api: "openai-responses" },
			};
			const chain = [bundled(SONNET), wrongApi, wrongAnthropicApi, compatible];
			const { session, advisor } = nativeReplayAdvisorRun(h, policy, primary, chain, {
				[sel(primary)]: { throw: "rate limit exceeded retry-after-ms=60000" },
			});
			const recovered = untilEvent(session, isFallbackSucceeded);
			const advisorAgent = session.getAdvisorAgent()!;
			advisorAgent.replaceMessages([advisorNativeSummary(primary.provider)]);

			await session.prompt("review with native history through a provider outage");
			await recovered;

			expect(advisor.requested).toEqual([sel(primary), sel(compatible)]);
			expect(advisorAgent.requireModel().api).toBe(compatible.api);
			expectSingleNativeReplay(advisorAgent, advisor.contexts.at(-1)!);
		},
	);

	it.each(["foreign", "enabled", "remote-disabled", "model-disabled"])(
		"restores an advisor primary without losing native replay with %s compaction",
		async policy => {
			const compatible = policy !== "foreign";
			const primaryBase = bundled(compatible ? "openai/gpt-5-mini" : SONNET);
			const primary = policy === "model-disabled" ? remoteCompactionDisabled(primaryBase) : primaryBase;
			const fallback = bundled("openai/gpt-5");
			const { session, advisor } = nativeReplayAdvisorRun(h, policy, primary, [fallback], {
				[sel(primary)]: [{ throw: "rate limit exceeded retry-after-ms=1000" }],
			});
			const recovered = untilEvent(session, isFallbackSucceeded);

			await session.prompt("cross providers while history is still portable");
			await recovered;
			expect(advisor.requested).toEqual([sel(primary), sel(fallback)]);
			const advisorAgent = session.getAdvisorAgent()!;
			advisorAgent.replaceMessages([advisorNativeSummary(fallback.provider)]);
			vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2_000);
			await turn(session, "review after primary cooldown expires");

<<<<<<< HEAD
			const restored = compatible ? primary : fallback;
			expect(advisor.requested).toEqual([sel(primary), sel(fallback), sel(restored)]);
			expect(advisorAgent.requireModel().id).toBe(restored.id);
||||||| 571236a1085b
			const restored = compatible ? primary : fallback;
			expect(advisor.requested).toEqual([sel(primary), sel(fallback), sel(restored)]);
			expect(advisorAgent.state.model.id).toBe(restored.id);
=======
			// The first batch after the requested model's cooldown goes back to it, a foreign one too: it gets a
			// context it reads, without the native history it cannot replay; a compatible one replays that history.
			expect(advisor.requested).toEqual([sel(primary), sel(fallback), sel(primary)]);
			expect(advisorAgent.state.model.id).toBe(primary.id);
			if (!compatible) {
				const sent = JSON.stringify(advisor.contexts.at(-1)!.messages);
				expect(sent).not.toContain("native-advisor-transition-state");
				expect(sent).toContain("review after primary cooldown expires");
				return;
			}
>>>>>>> 899836acd5f0
			expectSingleNativeReplay(advisorAgent, advisor.contexts.at(-1)!);
		},
	);

	it.each([
		{ outcome: "switches an advisor off a dual-classified media-budget 413 with no token excess", input: 5_000 },
		{
			outcome: "keeps a usage-backed media-budget overflow from switching the advisor",
			input: (bundled(SONNET).contextWindow ?? 200_000) + 100_000,
		},
	])("$outcome", async ({ input }) => {
		const switches = input === 5_000;
		const { session, advisor, events } = advisorRun(h, {
			chains: { advisor: [FLASH] },
			roles: { commit: MINI, advisor: ADVISOR_HIGH },
			respond: {
				[SONNET]: {
					stopReason: "error",
					errorMessage: "request_too_large: image count exceeds the limit of 20",
					usage: { input },
				},
			},
		});
		const settled = untilEvent(session, switches ? isFallbackSucceeded : isAdvisorUnavailable);

		await turn(session, "Complete one primary turn");
		await settled;

		expect(advisor.requested).toEqual(switches ? [SONNET, FLASH] : [SONNET]);
		expect(sel(session.getAdvisorAgent()!.requireModel())).toBe(switches ? FLASH : SONNET);
		if (switches) expect(events("notice").filter(isAdvisorUnavailable)).toEqual([]);
	});

	it("retries an advisor's transient error on its own model under retry.fallbackOn usage-limit", async () => {
		const secondRequest = Promise.withResolvers<void>();
		let requests = 0;
		const { session, advisor } = advisorRun(h, {
			chains: { advisor: [FLASH] },
			settings: { "retry.fallbackOn": "usage-limit" },
			roles: { commit: MINI, advisor: ADVISOR_HIGH },
			respond: () => {
				if (++requests === 1) return { stopReason: "error", errorMessage: "503 Service Unavailable" };
				secondRequest.resolve();
				return { content: ["Advisor recovered"] };
			},
		});

		await turn(session, "Complete one primary turn");
		await secondRequest.promise;

		expect(advisor.requested).toEqual([SONNET, SONNET]);
		expect(sel(session.getAdvisorAgent()!.requireModel())).toBe(SONNET);
	});

	it("pauses an advisor on a usage limit instead of switching under retry.fallbackOn except-usage-limit", async () => {
		vi.spyOn(h.authStorage.limits, "markReached").mockResolvedValue({ switched: false });
		const { session, advisor } = advisorRun(h, {
			chains: { advisor: [FLASH] },
			settings: { "retry.fallbackOn": "except-usage-limit" },
			roles: { commit: MINI, advisor: ADVISOR_HIGH },
			respond: { [SONNET]: { stopReason: "error", errorMessage: "429 usage_limit_reached" } },
		});
		const yielded = untilEvent(session, event => event.type === "advisor_yielded");

		await turn(session, "Complete one primary turn");
		await yielded;

		expect(advisor.requested).not.toContain(FLASH);
		expect(advisor.requested[0]).toBe(SONNET);
		expect(sel(session.getAdvisorAgent()!.requireModel())).toBe(SONNET);
		expect(session.getAdvisorStatusOverview().advisors[0]).toMatchObject({
			status: "quota_exhausted",
			yielded: true,
		});
	});

	it("pauses an advisor whose credential switches keep landing on the capped account", async () => {
		// A three-account pool whose sibling check claims a free account on every
		// mark, yet each retry fails on the same capped credential (issue #17472).
		vi.spyOn(h.authStorage.credentials, "list").mockReturnValue(
			[1, 2, 3].map(id => ({
				id,
				provider: "anthropic",
				credential: { type: "api_key", key: `anthropic-key-${id}` },
				disabledCause: null,
			})),
		);
		const markReached = vi
			.spyOn(h.authStorage.limits, "markReached")
			.mockResolvedValue({ switched: true, blockedUntilMs: Date.now() + 9_516 * 60_000 });
		const settled = Promise.withResolvers<void>();
		let requests = 0;
		const { session } = advisorRun(h, {
			settings: { "retry.baseDelayMs": 0, "retry.modelFallback": false },
			roles: { advisor: SONNET },
			respond: () => {
				// Runaway cap so a regression fails on the count instead of hanging.
				if (++requests >= 50) settled.resolve();
				return { stopReason: "error", errorMessage: "429 usage_limit_reached" };
			},
		});
		session.subscribe(event => {
			if (event.type === "advisor_yielded") settled.resolve();
		});

		await turn(session, "Complete one primary turn");
		await settled.promise;

		// One request plus one switch per sibling account, then the quota pause.
		expect(requests).toBe(3);
		expect(markReached).toHaveBeenCalledTimes(3);
		expect(session.getAdvisorStatusOverview().advisors[0]).toMatchObject({
			status: "quota_exhausted",
			yielded: true,
		});
	});

	describe("advisor on a timed Codex capacity 429", () => {
		async function runAdvisorAgainstCapacityErrors(failures: number, maxRetries: number) {
			const markReached = vi.spyOn(h.authStorage.limits, "markReached");
			// 10ms Retry-After keeps each provider-timed wait short.
			const failure = await finalizeCodexCapacityError("0.01");
			let advisorRequests = 0;
			const { session } = advisorRun(h, {
				settings: {
					"retry.enabled": true,
					"retry.baseDelayMs": 0,
					"retry.maxDelayMs": 1_000,
					"retry.maxRetries": maxRetries,
					"retry.modelFallback": false,
				},
				roles: { advisor: "openai-codex/gpt-5.6-sol" },
				respond: model =>
					++advisorRequests <= failures
						? finalizedErrorStream(model, failure)
						: textStream(model, "Advisor recovered"),
			});
			// Settles on a completed review (yield) or a dropped batch (advisor failure notice).
			const settled = untilEvent(
				session,
				event => event.type === "advisor_yielded" || (event.type === "notice" && event.source === "advisor"),
			);

			await turn(session, "Complete one primary turn");
			await settled;
			return { advisorRequests, markReached, status: session.getAdvisorStatusOverview().advisors[0]?.status };
		}

		it("waits out the Retry-After and completes the review", async () => {
			// Three failures used to exhaust the runtime's 1s retries and drop the batch.
			const result = await runAdvisorAgainstCapacityErrors(3, 5);

			expect(result.advisorRequests).toBe(4);
			expect(result.status).toBe("running");
			expect(result.markReached).not.toHaveBeenCalled();
		});

		it("drops the batch once retry.maxRetries waits are spent", async () => {
			// maxRetries provider-timed waits, then the runtime's three strikes.
			const result = await runAdvisorAgainstCapacityErrors(Number.POSITIVE_INFINITY, 2);

			expect(result.advisorRequests).toBe(2 + 3);
			expect(result.status).toBe("error");
			expect(result.markReached).not.toHaveBeenCalled();
		}, 15_000);
	});

	it("hops an advisor to the chain owned by the fallback it landed on", async () => {
		vi.spyOn(h.authStorage.limits, "markReached").mockResolvedValue({ switched: false });
		// The advisor role chain ends at the first fallback, which owns a chain of
		// its own. Reaching the second requires re-resolving from the live model.
		const { session, advisor, events } = advisorRun(h, {
			chains: { advisor: [FLASH], [FLASH]: [GPT4O] },
			roles: { advisor: ADVISOR_HIGH },
			respond: { [SONNET]: { throw: OVERLOADED_503 }, [FLASH]: { throw: OVERLOADED_503 } },
		});
		const recovered = untilEvent(session, isFallbackSucceeded);

		await turn(session, "Complete one primary turn");
		await recovered;

		expect(advisor.requested).toEqual([SONNET, FLASH, GPT4O]);
		expect(sel(session.getAdvisorAgent()!.requireModel())).toBe(GPT4O);
		expect(events("retry_fallback_applied")).toEqual([
			applied(ADVISOR_HIGH, FLASH, "advisor", OVERLOADED_503),
			applied(`${FLASH}:high`, GPT4O, FLASH, OVERLOADED_503),
		]);
	});

	it("ignores late advisor fallback credentials after a session transition", async () => {
		const { session } = advisorRun(h, {
			chains: { [SONNET]: [GPT4O] },
			roles: { advisor: SONNET },
			respond: { [SONNET]: [{ throw: "service unavailable: 503 overloaded" }] },
		});
		// The fallback credential is resolved twice: first by the pre-request
		// look-ahead (the retryRateLimits decision), then by recovery when the
		// primary's turn fails. The late lookup this test is named for is
		// recovery's, so let the look-ahead resolve at once and block only the
		// second lookup. getApiKey honors its abort signal in production, so a
		// session transition aborts that in-flight recovery lookup; this mock
		// models the abort instead of ignoring it.
		let fallbackLookups = 0;
		const credentialStarted = Promise.withResolvers<void>();
		let credentialSignal: AbortSignal | undefined;
		let credentialAborted = false;
		vi.spyOn(h.registry, "getApiKey").mockImplementation(async (model, _sessionId, options) => {
			if (sel(model) === GPT4O) {
				fallbackLookups += 1;
				if (fallbackLookups >= 2) {
					credentialSignal = options?.signal;
					credentialStarted.resolve();
					const { promise: untilAbort, reject } = Promise.withResolvers<void>();
					const signal = options?.signal;
					const onAbort = () => {
						credentialAborted = true;
						reject(new DOMException("Aborted", "AbortError"));
					};
					if (signal?.aborted) onAbort();
					else signal?.addEventListener("abort", onAbort, { once: true });
					await untilAbort;
				}
			}
			return `${model.provider}-test-key`;
		});

		// The advisor's pre-request lookup can keep the prompt in its catch-up
		// phase. Start the transition while the lookup is blocked, rather than
		// waiting for the prompt that the transition itself must unblock.
		const prompt = session.prompt("Trigger advisor fallback");
		await credentialStarted.promise;
		await session.newSession();
		await prompt;
		await Bun.sleep(0);

		// The contract: the credential lookup in flight at the session transition
		// is aborted, and the aborted fallback is never applied — the advisor is
		// back on its configured primary. Remove the abort propagation and this
		// fails: `credentialAborted`/`credentialSignal.aborted` stay false and the
		// advisor lands on the fallback.
		expect(credentialAborted).toBe(true);
		expect(credentialSignal?.aborted).toBe(true);
		expect(sel(session.getAdvisorAgent()!.requireModel())).toBe(SONNET);
	});

	it.each<{
		name: string;
		model: string;
		chains: Record<string, string[]>;
		roles?: Record<string, string>;
		to: string;
		role: string;
	}>([
		{
			name: "a model-keyed chain without any role",
			model: SONNET,
			chains: { [SONNET]: [MINI] },
			to: MINI,
			role: SONNET,
		},
		{
			name: "a model-keyed chain over the matching role chain",
			model: SONNET,
			chains: { default: [GPT4O], [SONNET]: [MINI] },
			roles: { default: SONNET },
			to: MINI,
			role: SONNET,
		},
		{
			name: "a provider wildcard",
			model: OPUS,
			chains: { "anthropic/*": [MINI] },
			to: MINI,
			role: "anthropic/*",
		},
		{
			name: "a provider wildcard entry adopting the failing id",
			model: "google/gemini-3.5-flash",
			chains: { "google/*": ["google-vertex/*"] },
			to: "google-vertex/gemini-3.5-flash",
			role: "google/*",
		},
		{
			name: "an id-prefixed wildcard entry re-prefixing the bare id",
			model: "google/gemini-3.5-flash",
			chains: { "google/*": ["openrouter/google/*"] },
			to: "openrouter/google/gemini-3.5-flash",
			role: "google/*",
		},
		{
			name: "an id-prefixed wildcard key with the vendor prefix stripped for a direct provider",
			model: "openrouter/google/gemini-3.5-flash",
			chains: { "openrouter/google/*": ["google-vertex/*"] },
			to: "google-vertex/gemini-3.5-flash",
			role: "openrouter/google/*",
		},
		{
			name: "the default chain for the active initial model when other role chains exist",
			model: SONNET,
			chains: { default: [MINI], smol: [GPT4O] },
			to: MINI,
			role: "default",
		},
	])("resolves the fallback through $name", async ({ model, chains, roles = {}, to, role }) => {
		const { session, requested, events } = h.fallback({
			model,
			chains,
			roles,
			settings: { "retry.maxRetries": 1 },
			respond: { [model]: RATE_LIMITED_ONCE },
		});

		await turn(session);

		expect(requested).toEqual([model, to]);
		expect(sel(session.model!)).toBe(to);
		expect(events("retry_fallback_applied")).toEqual([applied(model, to, role, "")]);
	});

	// Rotation always claims a sibling credential is available; `servedBy`
	// names the stored credential row that served the n-th failed request.
	it.each([
		{
			// Rotation spends the whole budget, then the exhausted attempt consults
			// the chain instead of giving up, and the fallback model gets a fresh
			// retry budget (attempt resets to 1).
			switches: "every switch reaches a new account",
			servedBy: (request: number) => request,
			primaryRequests: 3,
			expectedAttempts: [1, 2, 1],
		},
		{
			// As when selection refuses the sibling the rotation check called free:
			// the repeat goes to the chain instead of spending the rest of the
			// budget on that account.
			switches: "the switch lands on the capped account again",
			servedBy: () => 1,
			primaryRequests: 2,
			expectedAttempts: [1, 2],
		},
	])(
		"spends the retry budget only on credential switches that reach a new account: $switches",
		async ({ servedBy, primaryRequests: expectedPrimaryRequests, expectedAttempts }) => {
			vi.spyOn(h.registry.authStorage.limits, "markReached").mockResolvedValue({ switched: true });
			const { session, requested, events } = h.fallback({
				chains: { [SONNET]: [MINI] },
				roles: {},
				settings: { "retry.maxRetries": 2 },
				respond: (model, { attempt }) =>
					sel(model) === SONNET
						? errorStream(model, { errorMessage: USAGE_LIMIT, credentialId: servedBy(attempt + 1) })
						: { content: [`ok:${sel(model)}`] },
			});

			await turn(session, "Exhaust rotation, then fail over");

			expect(requested).toEqual([...Array<string>(expectedPrimaryRequests).fill(SONNET), MINI]);
			expect(sel(session.model!)).toBe(MINI);
			expect(events("auto_retry_start").map(event => event.attempt)).toEqual([...expectedAttempts]);
			expect(events("auto_retry_end")).toMatchObject([{ success: true }]);
		},
	);

	// A retry turn that ends aborted leaves the saga's attempt counter running,
	// so the next turn's first failure would otherwise count as a repeat of the
	// aborted saga's account and skip a genuine switch. After a user abort
	// followed by an agent-initiated turn only the `abortRetry()` clear runs;
	// after an aborted settle the user never cancelled, only the
	// `resetForNewPrompt()` clear runs.
	it.each([
		{
			ending: "the user aborts the retried request, then prompts again",
			retriedResponse: { content: ["never finishes"], delayMs: 60_000 } satisfies MockResponse,
			userAborts: true,
			nextTurn: (next: AgentSession): Promise<unknown> => next.prompt("Hit the limit again"),
		},
		{
			ending: "the user aborts the retried request, then an agent-initiated turn runs",
			retriedResponse: { content: ["never finishes"], delayMs: 60_000 } satisfies MockResponse,
			userAborts: true,
			nextTurn: (next: AgentSession): Promise<unknown> =>
				next.sendCustomMessage(
					{ customType: "background-result", content: "background result", display: false },
					{ triggerTurn: true },
				),
		},
		{
			ending: "the retried request settles aborted with partial content, then the user prompts again",
			retriedResponse: { content: ["partial"], stopReason: "aborted" } satisfies MockResponse,
			userAborts: false,
			nextTurn: (next: AgentSession): Promise<unknown> => next.prompt("Hit the limit again"),
		},
	])(
		"trusts a credential switch in the next turn after $ending",
		async ({ retriedResponse, userAborts, nextTurn }) => {
			vi.spyOn(h.registry.authStorage.limits, "markReached").mockResolvedValue({ switched: true });
			const retryStreamStarted = Promise.withResolvers<void>();
			const { session, requested } = h.fallback({
				chains: { [SONNET]: [MINI] },
				roles: {},
				respond: (model, { attempt }) => {
					if (sel(model) !== SONNET || attempt === 3) return { content: [`ok:${sel(model)}`] };
					if (attempt === 1) {
						retryStreamStarted.resolve();
						return retriedResponse;
					}
					return errorStream(model, { errorMessage: USAGE_LIMIT, credentialId: 1 });
				},
			});

			const firstPrompt = session.prompt("Hit the limit, then end the retry aborted");
			if (userAborts) {
				await retryStreamStarted.promise;
				await session.abort();
			}
			await firstPrompt;
			await session.waitForIdle();
			await nextTurn(session);
			await session.waitForIdle();

			// The next turn's failure on row 1 starts a new saga: its claimed switch
			// is trusted and the retry stays on the primary.
			expect(requested).toEqual([SONNET, SONNET, SONNET, SONNET]);
			expect(sel(session.model!)).toBe(SONNET);
		},
	);

	it("trusts a credential switch on a same-provider fallback the usage preflight applies mid-saga", async () => {
		vi.spyOn(h.registry.authStorage.limits, "markReached").mockResolvedValue({ switched: true });
		let primaryDepleted = false;
		// After the primary's first failure the preflight reports it depleted and
		// moves to the fallback, which serves from the same credential rows.
		vi.spyOn(h.registry.authStorage.health, "model").mockImplementation(async (_provider, options) =>
			options.modelId === bundled(SONNET).id && primaryDepleted
				? { state: "depleted", accounts: [account(1, "depleted", { selected: true })] }
				: { state: "healthy", accounts: [] },
		);
		const { session, requested, events } = h.fallback({
			chains: { [SONNET]: [HAIKU] },
			roles: {},
			settings: { "retry.usageAwareFallback": true },
			respond: (model, { attempt }) => {
				if (sel(model) === SONNET) {
					primaryDepleted = true;
					return errorStream(model, { errorMessage: USAGE_LIMIT, credentialId: 1 });
				}
				if (attempt > 0) return { content: [`ok:${sel(model)}`] };
				return errorStream(model, { errorMessage: USAGE_LIMIT, credentialId: 1 });
			},
		});

		await turn(session, "Fail over mid-saga");

		// Row 1's failure on the fallback is that model's first: the claimed
		// switch is trusted instead of failing fast on the primary's record.
		expect(requested).toEqual([SONNET, HAIKU, HAIKU]);
		expect(events("auto_retry_end")).toMatchObject([{ success: true }]);
	});

	// An automatic retry never restores the primary; the cooldown-expiry revert
	// runs on the next turn. A retry turn that settles aborted ends its saga
	// (`Retry cancelled`), and a queued follow-up drains without a prompt reset
	// into a new saga; the restore's own clear also keeps the fallback's record
	// off the restored primary.
	it("trusts a credential switch on the primary a queued follow-up restores after its cooldown", async () => {
		// The primary's first failure finds no free sibling and falls back; every
		// later failure claims a switch to a free sibling.
		vi.spyOn(h.registry.authStorage.limits, "markReached")
			.mockResolvedValueOnce({ switched: false })
			.mockResolvedValue({ switched: true });
		const { session, requested, events } = h.fallback({
			chains: { [SONNET]: [HAIKU] },
			roles: {},
			respond: (model, { attempt }) => {
				if (attempt >= 2) return { content: [`ok:${sel(model)}`] };
				if (sel(model) === HAIKU && attempt === 1) return { content: ["partial"], stopReason: "aborted" };
				return errorStream(model, { errorMessage: USAGE_LIMIT, credentialId: 1 });
			},
		});

		await turn(session, "Fall back, then end the retry aborted");
		expect(requested).toEqual([SONNET, HAIKU, HAIKU]);

		// The primary's cooldown runs out, so the follow-up's turn restores it.
		h.registry.clearSuppressedSelectors();
		await session.followUp("Continue on the restored primary");
		await session.waitForIdle();

		// Row 1's failure on the restored primary is new for that model: the
		// claimed switch is trusted and the retry stays on the primary.
		expect(requested).toEqual([SONNET, HAIKU, HAIKU, SONNET, SONNET]);
		expect(sel(session.model!)).toBe(SONNET);
		// The fallback's retry that settled aborted closed its saga (`resolveAbortedRetry`, 501eb636df) after
		// Sonnet's walk and Haiku's credential switch; the restored primary's failure opens a saga of its own.
		expect(events("auto_retry_end")).toMatchObject([
			{ success: false, attempt: 2, finalError: "Retry cancelled" },
			{ success: true, attempt: 1 },
		]);
	});

	// The mock reduces a thrown error to its message text, so the 402 lives in the message.
	it.each(["HTTP 402 Payment is required", "HTTP 402"])(
		"rotates sibling credentials on %p without invoking model fallback",
		async message => {
			let currentKey = "key-A";
			const keys: string[] = [];
			const markReached = vi.spyOn(h.registry.authStorage.limits, "markReached").mockImplementation(async () => {
				currentKey = "key-B";
				return { switched: true };
			});
			const getApiKey = () => {
				keys.push(currentKey);
				return currentKey;
			};
			const { session, requested } = h.fallback({
				model: GPT4O,
				chains: { [GPT4O]: [FLASH] },
				settings: { "retry.maxRetries": 2, "retry.modelFallback": true },
				respond: { [GPT4O]: [{ throw: message }] },
				agent: { getApiKey },
			});

			await turn(session);

			expect(markReached).toHaveBeenCalledTimes(1);
			expect(requested).toEqual([GPT4O, GPT4O]);
			expect(keys).toEqual(["key-A", "key-B"]);
			expect(sel(session.model!)).toBe(GPT4O);
		},
	);

	it.each([
		{
			name: "a 402 Payment Required once every sibling is exhausted",
			message: "Payment Required",
			fallbackOn: "any",
			fallsBack: true,
		},
		{
			name: "a muse 402 billing verification failure",
			message:
				"402 Billing verification failed. Billing Issue. To use this API key, your team needs to resolve a billing issue first. To resolve this issue, go here: https://dev.meta.ai/billing/?team_id=1 (type=billing_error param=billing_not_configured)",
			fallsBack: true,
		},
		{
			name: "an OpenRouter 402 'requires more credits'",
			message: "402 This request requires more credits, or fewer max_tokens. You can only afford 5519.",
			fallsBack: true,
		},
		{
			name: "the same billing body on a 400 bad request",
			message:
				"400 Billing verification failed. Billing Issue. To use this API key, your team needs to resolve a billing issue first. (type=billing_error param=billing_not_configured)",
			fallsBack: false,
		},
		{
			name: "an informative 402 subscription requirement with billing prose",
			message: "402 A subscription is required for this endpoint; see the billing page",
			fallsBack: false,
		},
	])("model fallback on $name: $fallsBack", async ({ message, fallbackOn = "usage-limit", fallsBack }) => {
		vi.spyOn(h.registry.authStorage.limits, "markReached").mockResolvedValue({ switched: false });
		const { session, requested } = h.fallback({
			model: GPT4O,
			chains: { [GPT4O]: [FLASH] },
			settings: { "retry.maxRetries": 1, "retry.modelFallback": true, "retry.fallbackOn": fallbackOn },
			respond: { [GPT4O]: { throw: message } },
		});

		await turn(session);

		expect(requested).toEqual(fallsBack ? [GPT4O, FLASH] : [GPT4O]);
		expect(sel(session.model!)).toBe(fallsBack ? FLASH : GPT4O);
	});

	it("consults the fallback chain on a non-retryable hard error instead of failing the turn", async () => {
		const { session, requested, events } = h.fallback({
			chains: { "anthropic/*": [MINI] },
			roles: {},
			respond: { [SONNET]: HARD_ERROR },
		});

		await turn(session);

		// A hard error switches models at once; it never backoff-retries the same model.
		expect(requested).toEqual([SONNET, MINI]);
		expect(events("retry_fallback_applied")).toEqual([
			applied(SONNET, MINI, "anthropic/*", "unrecoverable model quirk"),
		]);
		expect(lastAssistant(session).stopReason).toBe("stop");
	});

	it("surfaces a non-retryable error without same-model retries when no fallback candidate has a credential", async () => {
		const getApiKey = h.registry.getApiKey.bind(h.registry);
		vi.spyOn(h.registry, "getApiKey").mockImplementation((model, ...rest) =>
			model.provider === "openai" ? Promise.resolve(undefined) : getApiKey(model, ...rest),
		);
		const { session, requested, events } = h.fallback({
			chains: { "anthropic/*": [MINI] },
			roles: {},
			respond: { [SONNET]: HARD_ERROR },
		});

		await turn(session);

		expect(requested).toEqual([SONNET]);
		expect(events("retry_fallback_applied")).toEqual([]);
		expect(lastAssistant(session).stopReason).toBe("error");
	});

	it.each([
		{ fallbackOn: "usage-limit", error: UNAVAILABLE, failures: 1, requests: [SONNET, SONNET], stop: "stop" },
		{ fallbackOn: "usage-limit", error: UNAVAILABLE, failures: 9, requests: [SONNET, SONNET, SONNET], stop: "error" },
		{ fallbackOn: "usage-limit", error: HARD_ERROR.throw, failures: 9, requests: [SONNET], stop: "error" },
		{ fallbackOn: "usage-limit", error: USAGE_LIMIT, failures: 9, requests: [SONNET, MINI], stop: "stop" },
		{ fallbackOn: "except-usage-limit", error: USAGE_LIMIT, failures: 9, requests: [SONNET], stop: "error" },
		{ fallbackOn: "except-usage-limit", error: UNAVAILABLE, failures: 9, requests: [SONNET, MINI], stop: "stop" },
	])(
		"retry.fallbackOn $fallbackOn: $error failing $failures time(s) requests $requests",
		async ({ fallbackOn, error, failures, requests, stop }) => {
			mockSchedulerWaitWithClock();
			vi.spyOn(h.registry.authStorage.limits, "markReached").mockResolvedValue({ switched: false });
			const { session, requested } = h.fallback({
				chains: { [SONNET]: [MINI] },
				roles: {},
				settings: { "retry.maxRetries": 2, "retry.fallbackOn": fallbackOn },
				respond: (model, { attempt }) =>
					sel(model) === SONNET && attempt < failures ? { throw: error } : { content: ["ok"] },
			});

			await turn(session);

			expect(requested).toEqual([...requests]);
			expect(sel(session.model!)).toBe(requests.at(-1)!);
			expect(lastAssistant(session).stopReason).toBe(stop);
		},
	);

	// Signed content Anthropic rejects as modified fails identically on retry, fallback or compaction (#15377).
	it.each([
		"400 invalid_request_error: messages.1.content.5: `thinking` or `redacted_thinking` blocks in the latest assistant message cannot be modified",
		"400 invalid_request_error: compaction_content_mismatch: signed compaction content was modified",
		"400 invalid_request_error: compaction_content_mismatch: prompt is too long",
		"400 invalid_request_error: compaction_content_mismatch: signed compaction content was modified; quota exceeded",
	])("surfaces a signed-content rejection without retry, fallback or compaction: %s", async immutableThinkingError => {
		const run = h.fallback({
			chains: { "anthropic/*": [OPUS] },
			roles: {},
			settings: { "retry.baseDelayMs": 1, "compaction.enabled": true },
			respond: (_model, { attempt }) => (attempt === 0 ? SIGNED_SEED : { throw: immutableThinkingError }),
		});

		await turnAfterSignedSeed(run);

		expect(run.requested).toEqual([SONNET, SONNET]);
		expect(run.events("retry_fallback_applied")).toEqual([]);
		expect(run.events("auto_retry_start")).toEqual([]);
		expect(sel(run.session.model!)).toBe(SONNET);
		expect(lastAssistant(run.session)).toMatchObject({ stopReason: "error", errorMessage: immutableThinkingError });
	});

	it("keeps signed Anthropic thinking on its source model during transient retry", async () => {
		const run = h.fallback({
			chains: { "anthropic/*": [OPUS] },
			roles: {},
			settings: { "retry.baseDelayMs": 1, "retry.maxRetries": 1 },
			respond: { [SONNET]: [SIGNED_SEED, OVERLOADED_THROW] },
		});

		await turnAfterSignedSeed(run);

		expect(run.requested).toEqual([SONNET, SONNET, SONNET]);
		expect(run.events("retry_fallback_applied")).toEqual([]);
		expect(run.events("auto_retry_start")).toHaveLength(1);
		expect(run.events("auto_retry_end")).toMatchObject([{ success: true }]);
		expect(sel(run.session.model!)).toBe(SONNET);
		expect(lastAssistant(run.session).stopReason).toBe("stop");
	});

	it.each<{
		name: string;
		model?: string;
		failure: Reply | (() => Promise<AIError.FinalizeResult>);
		settings?: Record<string, unknown>;
		attempts: number;
	}>([
		{
			name: "a transient error on a model that did not sign the replayed thinking",
			model: MINI,
			failure: OVERLOADED_THROW,
			settings: { "retry.maxRetries": 1 },
			attempts: 1,
		},
		{
			name: "a transient error once same-model retries are spent",
			failure: OVERLOADED_THROW,
			settings: { "retry.maxRetries": 1 },
			attempts: 2,
		},
		// The gateway already ruled out a replay; its verdict spends the same-model budget at once.
		{
			name: "a 503 its gateway marked x-should-retry: false",
			failure: finalizeVetoed503("upstream unavailable"),
			attempts: 1,
		},
		// The model itself is throttled: with retry.rateLimitWalksChain on, the chain is walked at once.
		{
			name: "a per-minute rate limit with retry.rateLimitWalksChain on",
			failure: ANTHROPIC_TPM_429,
			settings: { "retry.rateLimitWalksChain": true },
			attempts: 1,
		},
		{
			name: "a 429 concurrency cap with retry.rateLimitWalksChain on",
			failure: finalizeAnthropic429("concurrent connections limit (retry-after-ms=1)"),
			settings: { "retry.rateLimitWalksChain": true },
			attempts: 1,
		},
		// "Too many tokens" on a 429 is a throttle, not overflow.
		{
			name: "a Bedrock 429 token-cap body with retry.rateLimitWalksChain on",
			failure: finalizeAnthropic429(
				"429 Too many tokens, please wait before trying again. (type=rate_limit_error param=rate_limit_exceeded) retry-after-ms=1",
			),
			settings: { "retry.rateLimitWalksChain": true },
			attempts: 1,
		},
		// By default the throttled signing model keeps its whole retry budget before the chain.
		{ name: "a per-minute rate limit under the default settings", failure: ANTHROPIC_TPM_429, attempts: 4 },
		{
			name: "a rate-limit wait past retry.maxDelayMs",
			failure: {
				throw: '429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later."}} retry-after=11180',
			},
			settings: { "retry.maxDelayMs": 100 },
			attempts: 1,
		},
		{
			name: "a classifier refusal",
			failure: {
				stopReason: "error",
				stopDetails: { type: "refusal", category: "cyber", explanation: "Classifier declined." },
				errorMessage: "Refusal (cyber): Classifier declined this turn.",
			},
			attempts: 3,
		},
		{
			name: "an account-policy denial and no sibling credential to rotate to",
			failure: {
				stopReason: "error",
				errorMessage:
					'403 {"type":"error","error":{"type":"permission_error","message":"OAuth authentication is currently not allowed for this organization."}}',
			},
			attempts: 1,
		},
		{ name: "a non-retryable error", failure: HARD_ERROR, attempts: 1 },
	])(
		"reaches the Anthropic fallback after $attempts attempt(s) when the model replaying signed thinking fails with $name",
		async ({ model = SONNET, failure, settings, attempts }) => {
			const finalized = typeof failure === "function" ? await failure() : undefined;
			const run = h.fallback({
				model,
				chains: { [model]: [OPUS] },
				roles: {},
				settings: { "retry.baseDelayMs": 1, "retry.maxRetries": 3, ...settings },
				respond: (target, { attempt }) => {
					if (sel(target) !== model) return { content: ["Recovered on Opus"] };
					if (attempt === 0) return SIGNED_SEED;
					return finalized ? finalizedErrorStream(target, finalized) : (failure as Reply);
				},
			});

			await turnAfterSignedSeed(run);

			expect(run.requested).toEqual([model, ...Array<string>(attempts).fill(model), OPUS]);
			expect(run.events("retry_fallback_applied")).toEqual([expect.objectContaining({ to: OPUS })]);
			expect(sel(run.session.model!)).toBe(OPUS);
			expect(lastAssistant(run.session).stopReason).toBe("stop");
		},
	);

	it("keeps signed thinking in a preserved transport-error turn on its source Anthropic model", async () => {
		const toolCall: ToolCall = {
			type: "toolCall",
			id: "signed-transport-call",
			name: "bash",
			arguments: { command: "ssh host" },
		};
		const { session, requested, events } = h.fallback({
			chains: { "anthropic/*": [OPUS] },
			roles: {},
			settings: { "retry.baseDelayMs": 1, "retry.maxRetries": 1 },
			respond: (model, { attempt }) =>
				attempt === 0
					? transportErrorAfterToolCallStream(model, toolCall, "sonnet-signature")
					: { content: ["Recovered on Sonnet"] },
		});

		await turn(session, "Run a signed tool turn");

		expect(requested).toEqual([SONNET, SONNET]);
		expect(events("retry_fallback_applied")).toEqual([]);
		expect(sel(session.model!)).toBe(SONNET);
		expect(lastAssistant(session).stopReason).toBe("stop");
	});

	describe("when a fallback candidate's provider is outside the session's account pool", () => {
		// A temporarily unavailable scoped OAuth pool is a MissingApiKeyError subtype.
		// Fallback skips it just as it skips other missing credentials.
		function poolBlockedFallback(chain: string[], settings: Record<string, unknown> = {}): FallbackRun {
			const getApiKey = h.registry.getApiKey.bind(h.registry);
			vi.spyOn(h.registry, "getApiKey").mockImplementation((model, sessionId, options) =>
				model.provider === "openai-codex"
					? Promise.reject(new AIError.AccountPoolUnavailableError(model.provider, sessionId))
					: getApiKey(model, sessionId, options),
			);
			return h.fallback({ chains: chain, settings, respond: { [SONNET]: OVERLOADED_THROW } });
		}

		it("skips the blocked candidate and switches to the next one in the chain", async () => {
			const { session, requested, events } = poolBlockedFallback([CODEX_SOL, MINI]);

			await turn(session);

			expect(requested).toEqual([SONNET, MINI]);
			expect(events("auto_retry_end")).toMatchObject([{ success: true }]);
			expect(lastAssistant(session).stopReason).toBe("stop");
		});

		it("ends the retry as a failure when the blocked candidate is the only one left", async () => {
			const { session, requested, events } = poolBlockedFallback([CODEX_SOL], { "retry.maxRetries": 1 });

			await turn(session);

			expect(requested).toEqual([SONNET, SONNET]);
			expect(events("auto_retry_end")).toMatchObject([{ success: false, attempt: 1 }]);
			const last = lastAssistant(session);
			expect(last.stopReason).toBe("error");
			expect(last.errorMessage).toStartWith("Retry budget exhausted after 1 retry:");
		});
	});

	it("falls back on structured classifier refusals, and returns to the primary once the refusal's cooldown ends", async () => {
		const { session, requested, events } = h.fallback({
			chains: [MINI],
			settings: { "retry.maxRetries": 1 },
			respond: {
				[SONNET]: cyberRefusal("Classifier declined this turn.", {
					content: [{ type: "thinking", thinking: "Classifier evaluation before refusal." }],
				}),
			},
		});
		let now = Date.now();
		vi.spyOn(Date, "now").mockImplementation(() => now);

		await turn(session, "Recover from classifier refusal");

		expect(requested).toEqual([SONNET, SONNET, MINI]);
		expect(events("retry_fallback_applied")).toEqual([
			applied(SONNET, MINI, "default", "Classifier declined this turn."),
		]);
		expect(events("retry_fallback_succeeded")).toEqual([
			{ type: "retry_fallback_succeeded", model: MINI, role: "default" },
		]);
		expect(sel(session.model!)).toBe(MINI);
		expect(session.model?.provider).toBe(bundled(MINI).provider);
		expect(session.model?.id).toBe(bundled(MINI).id);

		now += 10 * 60 * 1000;
		await turn(session, "Next turn returns to the primary");
		expect(requested).toEqual([SONNET, SONNET, MINI, SONNET, SONNET, MINI]);
	});

	describe("reasoning_extraction refusal of other models' reasoning", () => {
		const reasoningRefusal = (demotedReasoningBlocks: number | undefined): MockResponse => ({
			content: [{ type: "thinking", thinking: "Classifier evaluation before refusal." }],
			stopReason: "error",
			stopDetails: { type: "refusal", category: "reasoning_extraction", explanation: null },
			errorMessage: "Refusal (reasoning_extraction)",
			demotedReasoningBlocks,
		});

		it("recovers a repeatedly refused thinking-only turn with one lower-effort call, preserving results and restoring effort", async () => {
			const model = bundled("anthropic/claude-opus-5-5");
			const schema = type({});
			const executed: string[] = [];
			const tool: AgentTool<typeof schema> = {
				name: "measure",
				label: "Measure",
				description: "Measure the current state",
				parameters: schema,
				async execute(id) {
					executed.push(id);
					return { content: [{ type: "text", text: `measured ${id}` }], details: {} };
				},
			};
			const run = h.fallback({
				model,
				chains: [],
				settings: { "retry.maxRetries": 3 },
				session: { thinkingLevel: Effort.Medium, toolRegistry: registryOf([tool]) },
				agent: { state: { tools: [tool], thinkingLevel: Effort.Medium } },
				respond: (_, { attempt }) => {
					if (attempt === 1 || attempt === 2) return reasoningRefusal(undefined);
					if (attempt === 0 || attempt === 3)
						return { content: [{ type: "toolCall", id: `m${attempt}`, name: "measure", arguments: {} }] };
					return { content: ["Finished"] };
				},
			});
			const send = run.agent.streamFn;
			const efforts: (Effort | undefined)[] = [];
			run.agent.streamFn = (target, context, opts) => {
				efforts.push(opts?.reasoning);
				return send(target, context, opts);
			};
			await turn(run.session, "Measure the state");
			expect(efforts).toEqual([
				Effort.Medium,
				Effort.Medium,
				Effort.Medium,
				model.thinking!.efforts[0],
				Effort.Medium,
			]);
			expect(executed).toEqual(["m0", "m3"]);
			expect(run.contexts[3].messages.find(m => m.role === "toolResult")).toMatchObject({
				toolCallId: "m0",
				content: [{ type: "text", text: "measured m0" }],
			});
			expect(lastAssistant(run.session).content).toEqual([{ type: "text", text: "Finished" }]);
		});

		it.each([
			{ effort: Effort.Medium, attempts: 3 },
			{ effort: Effort.Low, attempts: 2 },
		])(
			"stops a repeated refusal at $effort without looping or retrying an equivalent wire effort",
			async ({ effort, attempts }) => {
				const run = h.fallback({
					model: "anthropic/claude-opus-5-5",
					chains: [],
					settings: { "retry.maxRetries": 5 },
					session: { thinkingLevel: effort },
					agent: { state: { thinkingLevel: effort } },
					respond: () => reasoningRefusal(undefined),
				});
				await turn(run.session);
				expect(run.requested).toHaveLength(attempts);
				expect(run.events("auto_retry_end").at(-1)?.success).toBe(false);
			},
		);

		it.each([
			{
				name: "retries once on the same model without the reasoning, before the fallback chain, and keeps it out",
				refusals: [2],
				prompts: 2,
				requests: [`${SONNET} omit=false`, `${SONNET} omit=true`, `${SONNET} omit=true`],
				answer: "Claude answer",
			},
			{
				name: "resamples a mid-stream refusal that carried no reasoning once, then walks the fallback chain",
				refusals: [undefined, undefined],
				prompts: 1,
				requests: [`${SONNET} omit=false`, `${SONNET} omit=false`, `${MINI} omit=false`],
				answer: "GPT answer",
			},
			{
				name: "walks the fallback chain when the refusal outlives the strip",
				refusals: [2, 2],
				prompts: 1,
				requests: [`${SONNET} omit=false`, `${SONNET} omit=true`, `${MINI} omit=false`],
				answer: "GPT answer",
			},
		])("$name", async ({ refusals, prompts, requests, answer }) => {
			const omits: string[] = [];
			const run: FallbackRun = h.fallback({
				chains: [MINI],
				settings: { "retry.maxRetries": 1 },
				respond: (model, { attempt }) => {
					omits.push(`${sel(model)} omit=${run.session.omitsDemotedReasoning(model)}`);
					if (sel(model) === MINI) return { content: ["GPT answer"] };
					return attempt < refusals.length ? reasoningRefusal(refusals[attempt]) : { content: ["Claude answer"] };
				},
			});

			for (let index = 0; index < prompts; index++) await turn(run.session, `Prompt ${index}`);

			expect(omits).toEqual([...requests]);
			expect(lastAssistant(run.session).content).toEqual([{ type: "text", text: answer }]);
		});

		it.each([
			{
				maxRetries: 1,
				requests: [`${SONNET} omit=false`, `${SONNET} omit=true`, `${MINI} omit=false`],
			},
			{
				maxRetries: 4,
				requests: [
					`${SONNET} omit=false`,
					`${SONNET} omit=true`,
					`${SONNET} omit=true`,
					`${SONNET} omit=true`,
					`${MINI} omit=false`,
				],
			},
		])(
			"repairs demoted reasoning before spending the shared unchanged-resend allowance (maxRetries=$maxRetries)",
			async ({ maxRetries, requests }) => {
				const omits: string[] = [];
				const run: FallbackRun = h.fallback({
					chains: [MINI],
					settings: { "retry.maxRetries": maxRetries },
					respond: (model, { attempt }) => {
						omits.push(`${sel(model)} omit=${run.session.omitsDemotedReasoning(model)}`);
						if (sel(model) === MINI) return { content: ["GPT answer"] };
						return reasoningRefusal(attempt === 0 ? 2 : 0);
					},
				});

				await turn(run.session, "Recover from repeated reasoning extraction refusals");

				expect(omits).toEqual([...requests]);
				expect(run.events("auto_retry_start").map(event => event.delayMs)).toEqual(
					Array<number>(requests.length - 1).fill(0),
				);
				expect(run.events("retry_fallback_applied")).toEqual([
					applied(SONNET, MINI, "default", "Refusal (reasoning_extraction)"),
				]);
				expect(lastAssistant(run.session).content).toEqual([{ type: "text", text: "GPT answer" }]);
			},
		);

		it.each([
			{ name: "demoted-reasoning repair", demotedReasoningBlocks: 2 },
			{ name: "mid-stream resample", demotedReasoningBlocks: 0 },
		])("does not let a $name bypass an account-policy denial", async ({ demotedReasoningBlocks }) => {
			const denial = "OAuth authentication is currently not allowed for this organization.";
			const rotate = vi.spyOn(h.authStorage.limits, "rotate").mockResolvedValue({ switched: false });
			const refusal = { ...reasoningRefusal(demotedReasoningBlocks), errorMessage: denial };
			const { session, requested, events } = h.fallback({
				settings: { "retry.maxRetries": 4, "retry.modelFallback": false },
				respond: { [SONNET]: refusal },
			});

			await turn(session, "Stop on a policy denial that also carries refusal metadata");

			expect(rotate).toHaveBeenCalledTimes(1);
			expect(requested).toEqual([SONNET]);
			expect(events("auto_retry_start")).toEqual([]);
			expect(events("retry_fallback_applied")).toEqual([]);
			expect(session.getLastAssistantMessage()).toMatchObject({
				stopReason: "error",
				errorMessage: denial,
				stopDetails: refusal.stopDetails,
			});
		});

		it("recovers a gateway Claude id the catalog does not recognize, and only for that model (#21172)", async () => {
			// A gateway alias for Claude the taxonomy cannot place: no catalog identity, same classifier.
			const gatewayClaude = buildModel({
				id: "corp-frontier-large",
				name: "Claude Opus 5.5",
				api: "anthropic-messages",
				provider: "corp-gateway",
				baseUrl: "http://localhost:4000",
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				maxTokens: 8192,
				contextWindow: 200_000,
				reasoning: true,
			});
			vi.spyOn(h.registry, "getApiKey").mockResolvedValue("sk-test");
			const omits: string[] = [];
			const run: FallbackRun = h.fallback({
				model: gatewayClaude,
				respond: (model, { attempt }) => {
					omits.push(`${sel(model)} omit=${run.session.omitsDemotedReasoning(model)}`);
					return attempt === 0 ? reasoningRefusal(1) : { content: ["Claude answer"] };
				},
			});
			const gateway = sel(gatewayClaude);

			await turn(run.session, "Prompt");
			await turn(run.session, "Next prompt");

			expect(omits).toEqual([`${gateway} omit=false`, `${gateway} omit=true`, `${gateway} omit=true`]);
			expect(lastAssistant(run.session).content).toEqual([{ type: "text", text: "Claude answer" }]);
			// A model that neither refused nor runs the classifier keeps getting the reasoning.
			expect(run.session.omitsDemotedReasoning(bundled(MINI))).toBe(false);
		});

		it("keeps the reasoning out after a restart of a session that recorded the refusal", async () => {
			const dir = path.join(h.tempDir.path(), "omit-restart");
			const omits: string[] = [];
			const first: FallbackRun = h.fallback({
				chains: [MINI],
				settings: { "retry.maxRetries": 1 },
				respond: (model, { attempt }) => {
					omits.push(`${sel(model)} omit=${first.session.omitsDemotedReasoning(model)}`);
					return attempt === 0 ? reasoningRefusal(2) : { content: ["Claude answer"] };
				},
				session: { sessionManager: SessionManager.create(dir, dir) },
			});
			await turn(first.session, "Prompt before restart");
			await first.sessionManager.flush();

			// A new process: fresh recovery state over the same transcript.
			const resumed = await SessionManager.open(first.sessionManager.getSessionFile()!, dir);
			const second: FallbackRun = h.fallback({
				chains: [MINI],
				respond: model => {
					omits.push(`${sel(model)} omit=${second.session.omitsDemotedReasoning(model)}`);
					return { content: ["Claude answer"] };
				},
				session: { sessionManager: resumed },
			});
			await turn(second.session, "Prompt after restart");

			expect(omits).toEqual([`${SONNET} omit=false`, `${SONNET} omit=true`, `${SONNET} omit=true`]);
		});
	});

	describe("compaction while a retry fallback stands in for the primary", () => {
		// An OpenAI remote compaction is an encrypted payload only OpenAI replays; a Claude primary the
		// session returns to would skip it and re-read everything behind it.
		const CODEX_PRIMARY = "openai-codex/gpt-6-astra";
		const fallbackRun = (primary: string, settings: Record<string, unknown>) => {
			vi.spyOn(h.registry, "getAvailable").mockReturnValue([
				bundled(SONNET),
				bundled(CODEX_PRIMARY),
				bundled(CODEX_SOL),
			]);
			const compact = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
				summary: "summary",
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
			}));
			const run = h.fallback({
				model: primary,
				chains: [CODEX_SOL],
				settings: { "compaction.keepRecentTokens": 1, ...settings },
				respond: { [primary]: [OVERLOADED_THROW] },
			});
			return { ...run, compact };
		};
		const compactionMethods = (run: FallbackRun) =>
			run.sessionManager.getBranch().flatMap(entry => (entry.type === "compaction" ? [entry.method] : []));

		it.each([
			{
				name: "skips OpenAI remote compaction for a Claude primary",
				primary: SONNET,
				mode: undefined,
				method: "soft",
			},
			{
				name: "keeps it for a primary on the same provider",
				primary: CODEX_PRIMARY,
				mode: undefined,
				method: "remote",
			},
			{ name: "keeps an explicit /compact remote", primary: SONNET, mode: "remote" as const, method: "remote" },
		])("$name", async ({ primary, mode, method }) => {
			const run = fallbackRun(primary, { "compaction.methodOrder": ["remote", "soft"] });
			await turn(run.session, "First prompt");
			await turn(run.session, "Second prompt");
			expect(sel(run.session.model!)).toBe(CODEX_SOL);

			await run.session.compact(undefined, mode ? { mode } : undefined);

			expect(run.compact).toHaveBeenCalledTimes(1);
			expect(compactionMethods(run)).toEqual([method]);
		});

		it.each([
			{ name: "summarizes in place when remote is the only method", order: ["remote"], methods: ["soft"] },
			{ name: "keeps automatic compaction off when no method is configured", order: [], methods: [] },
		])("at the threshold, $name", async ({ order, methods }) => {
			const run = fallbackRun(SONNET, {
				"compaction.enabled": true,
				"compaction.methodOrder": order,
				"compaction.thresholdPercent": -1,
				"compaction.thresholdTokens": 50,
				"compaction.asyncEnabled": false,
				"compaction.autoContinue": false,
			});
			await turn(run.session, `First prompt ${BIG_TEXT}`);
			await turn(run.session, "Second prompt");
			expect(sel(run.session.model!)).toBe(CODEX_SOL);

			expect([...new Set(compactionMethods(run))]).toEqual([...methods]);
		});
	});

	it.each([
		// Fable → Opus 4.8 and Opus 5.5 → Opus 5 are catalog-permitted fallback-credit target pairs.
		{ primaryId: "claude-fable-5", fallbackId: "claude-opus-4-8", swapRebuildsPrompt: false, nonTargetFirst: false },
		{ primaryId: "claude-fable-5", fallbackId: "claude-opus-4-8", swapRebuildsPrompt: true, nonTargetFirst: false },
		{ primaryId: "claude-opus-5-5", fallbackId: "claude-opus-5", swapRebuildsPrompt: false, nonTargetFirst: false },
		// A refusal may move to another Claude model, but a chain entry the credit cannot
		// target (Opus 5.5 for Fable) must not take the hop ahead of one it can and forfeit the credit.
		{ primaryId: "claude-fable-5", fallbackId: "claude-opus-4-8", swapRebuildsPrompt: false, nonTargetFirst: true },
	])(
		"redeems Anthropic fallback credit across a same-provider refusal fallback with signed thinking unless the swap rebuilt the prompt (%o)",
		async ({ primaryId, fallbackId, swapRebuildsPrompt, nonTargetFirst }) => {
			const primary = `anthropic/${primaryId}`;
			const fallback = `anthropic/${fallbackId}`;
			const anthropicMock = createMockModel({ provider: "anthropic", id: primaryId });
			const script: MockResponse[] = [
				{
					content: [
						{ type: "thinking", thinking: "Signed Sonnet reasoning.", thinkingSignature: "sonnet-signature" },
						"Seeded turn",
					],
				},
				cyberRefusal("Classifier declined this turn.", {
					content: [
						{
							type: "thinking",
							thinking: "Fable thinking before refusal.",
							thinkingSignature: "sig_fable_opaque_signature_12345",
						},
					],
					stopDetails: {
						type: "refusal",
						category: "cyber",
						explanation: "Classifier declined this turn.",
						fallback_credit_token: "fct_signed_test",
						fallback_has_prefill_claim: true,
					},
					fallbackCreditHandle: {
						token: "fct_signed_test",
						prefillClaim: true,
						params: {
							model: primaryId,
							messages: [{ role: "user", content: "Test prompt" }],
							max_tokens: 1024,
							stream: true,
						},
						betas: ["fallback-credit-2026-06-01"],
						expiresAt: Date.now() + 60000,
					},
				}),
				{ content: ["Recovered on Opus with credit"] },
			];
			// Its one same-model resend is refused before the credit moves to the fallback.
			script.splice(2, 0, script[1]);
			let redemption: AnthropicFallbackCreditHandle | undefined;
			const run: FallbackRun = h.fallback({
				model: primary,
				chains: [...(nonTargetFirst ? ["anthropic/claude-opus-5-5"] : []), fallback],
				settings: { "retry.maxRetries": 1 },
				respond: (model, { context }) => {
					if (run.requested.length === 4) redemption = run.session.consumeActiveFallbackCreditRedemption(model);
					anthropicMock.push(script[run.requested.length - 1]);
					return anthropicMock.stream(model, context);
				},
			});
			run.session.subscribe(event => {
				// The frozen body carries the refused request's system prompt; a swap that
				// rebuilt it must not replay the stale body.
				if (event.type === "retry_fallback_applied" && swapRebuildsPrompt) {
					run.agent.setSystemPrompt(["Rebuilt for the fallback model"]);
				}
			});

			await turn(run.session, "Seed signed thinking");
			restampLastAssistant(run.agent, bundled(primary));
			await turn(run.session, "Recover from classifier refusal with signed thinking");

			expect(run.requested).toEqual([primary, primary, primary, fallback]);
			expect(run.events("retry_fallback_applied").map(event => event.to)).toEqual([fallback]);
			expect(sel(run.session.model!)).toBe(fallback);
			expect(redemption).toEqual(
				swapRebuildsPrompt ? undefined : expect.objectContaining({ token: "fct_signed_test" }),
			);
			expect(run.session.consumeActiveFallbackCreditRedemption(bundled(fallback))).toBeUndefined();
			expect(run.session.consumeActiveFallbackCreditRedemption()).toBeUndefined();
		},
	);

	describe("signed-thinking refusal credit requires a target admitted by the current walk", () => {
		const primary = "anthropic/claude-fable-5";
		const target = "anthropic/claude-opus-4-8";
		const nonTarget = "anthropic/claude-opus-5-5";

		/** A reply the fixture scripts: a mock response, or a stream built for the model the request reached. */
		type CreditReply = MockResponse | ((model: Model<Api>) => AssistantMessageEventStream);

		/**
		 * Fable seeds signed thinking, then refuses the next request with signed thinking and a fallback credit. A
		 * refused request goes to the same model again before the walk (501eb636df): under `retry.maxRetries: 1` its
		 * one resend (`resends`) is refused too, and `walked` answers the request the walk then sends.
		 */
		function signedCreditFallback(
			setup: FallbackSetup = {},
			refusalThinking = "Fable thinking before refusal.",
			{
				resends = 1,
				walked = { content: ["Recovered on the admitted fallback"] },
			}: { resends?: number; walked?: CreditReply } = {},
		) {
			const primaryModel = bundled(primary);
			const anthropicMock = createMockModel({ provider: primaryModel.provider, id: primaryModel.id });
			const refusal = cyberRefusal("Classifier declined this turn.", {
				content: [{ type: "thinking", thinking: refusalThinking, thinkingSignature: "fable-signature" }],
				fallbackCreditHandle: {
					token: "fct_admission_test",
					prefillClaim: true,
					params: {
						model: primaryModel.id,
						messages: [{ role: "user", content: "Test prompt" }],
						max_tokens: 1024,
						stream: true,
					},
					betas: ["fallback-credit-2026-06-01"],
					expiresAt: Date.now() + 60_000,
				},
			});
			const script: CreditReply[] = [SIGNED_SEED, refusal, ...Array<CreditReply>(resends).fill(refusal), walked];
			const redemptions: (AnthropicFallbackCreditHandle | undefined)[] = [];
			const run: FallbackRun = h.fallback({
				model: primaryModel,
				chains: [nonTarget, target],
				settings: { "retry.maxRetries": 1 },
				...setup,
				respond: (model, { context }) => {
					if (sel(model) !== primary) {
						redemptions.push(run.session.consumeActiveFallbackCreditRedemption(model));
					}
					const reply = script[run.requested.length - 1];
					if (typeof reply === "function") return reply(model);
					anthropicMock.push(reply);
					return anthropicMock.stream(model, context);
				},
			});
			return { ...run, redemptions };
		}

		async function seedSignedCreditFallback(run: FallbackRun): Promise<void> {
			await turn(run.session, "Seed signed thinking");
			restampLastAssistant(run.agent, bundled(primary));
		}

		it.each<{
			rejection: "absent" | "before-current" | "suppression" | "context" | "effort" | "key" | "pool" | "key-error";
		}>([
			{ rejection: "absent" },
			{ rejection: "before-current" },
			{ rejection: "suppression" },
			{ rejection: "context" },
			{ rejection: "effort" },
			{ rejection: "key" },
			{ rejection: "pool" },
			{ rejection: "key-error" },
		])(
			"runs the usable non-target without redemption when target admission fails: $rejection",
			async ({ rejection }) => {
				let targetModel = bundled(target);
				if (rejection === "context") targetModel = { ...targetModel, contextWindow: 4000 };
				if (rejection === "effort") {
					targetModel = {
						...targetModel,
						reasoning: true,
						thinking: { mode: "anthropic-adaptive", efforts: [Effort.High] },
					};
				}
				vi.spyOn(h.registry, "getAvailable").mockReturnValue([bundled(primary), bundled(nonTarget), targetModel]);
				if (rejection === "suppression") h.registry.suppressSelector(target, Date.now() + 60_000);
				if (rejection === "key" || rejection === "pool" || rejection === "key-error") {
					const getApiKey = h.registry.getApiKey.bind(h.registry);
					vi.spyOn(h.registry, "getApiKey").mockImplementation((model, sessionId, options) => {
						if (sel(model) !== target) return getApiKey(model, sessionId, options);
						if (rejection === "pool") {
							return Promise.reject(
								new AIError.MissingApiKeyError(
									model.provider,
									"No available account in the session's OAuth pool",
								),
							);
						}
						if (rejection === "key-error") return Promise.reject(new Error("Target credential lookup failed"));
						return Promise.resolve(undefined);
					});
				}
				const chains =
					rejection === "absent"
						? [nonTarget]
						: rejection === "before-current"
							? [target, primary, nonTarget]
							: rejection === "pool"
								? [target, nonTarget]
								: [nonTarget, target];
				const run = signedCreditFallback({
					chains,
					...(rejection === "before-current" ? { roles: { default: SONNET } } : {}),
					session: {
						thinkingLevelCeiling: model =>
							rejection === "effort" && model?.id === targetModel.id ? Effort.Low : undefined,
					},
				});
				await seedSignedCreditFallback(run);

				await turn(run.session, rejection === "context" ? BIG_TEXT : "Recover from the signed refusal");

				// The refused request's one resend on Fable comes before the walk (501eb636df).
				expect(run.requested).toEqual([primary, primary, primary, nonTarget]);
				expect(run.events("retry_fallback_applied").map(event => event.to)).toEqual([nonTarget]);
				expect(lastAssistant(run.session).content).toEqual([
					{ type: "text", text: "Recovered on the admitted fallback" },
				]);
				expect(run.redemptions).toEqual([undefined]);
				expect(run.session.consumeActiveFallbackCreditRedemption()).toBeUndefined();
			},
		);

		it("releases the non-target hold if credit expires during the target credential probe", async () => {
			const advance = frozenClock();
			const getApiKey = h.registry.getApiKey.bind(h.registry);
			vi.spyOn(h.registry, "getApiKey").mockImplementation((model, ...rest) => {
				if (sel(model) === target) advance(60_001);
				return getApiKey(model, ...rest);
			});
			const run = signedCreditFallback();
			await seedSignedCreditFallback(run);

			await turn(run.session, "Recover after the target probe outlives the credit");

			expect(run.requested).toEqual([primary, primary, primary, nonTarget]);
			expect(run.events("retry_fallback_applied").map(event => event.to)).toEqual([nonTarget]);
			expect(run.redemptions).toEqual([undefined]);
			expect(run.session.consumeActiveFallbackCreditRedemption()).toBeUndefined();
		});

		it("admits a target whose context fits after the failed signed-thinking turn is removed", async () => {
			const targetModel = { ...bundled(target), contextWindow: 4000 };
			vi.spyOn(h.registry, "getAvailable").mockReturnValue([bundled(primary), bundled(nonTarget), targetModel]);
			const run = signedCreditFallback({}, BIG_TEXT);
			await seedSignedCreditFallback(run);

			await turn(run.session, "Remove the refused thinking before checking context fit");

			expect(run.requested).toEqual([primary, primary, primary, target]);
			expect(run.redemptions).toEqual([expect.objectContaining({ token: "fct_admission_test" })]);
			expect(run.session.consumeActiveFallbackCreditRedemption()).toBeUndefined();
		});

		it("records a context-fit rejection only in the real walk, not its credit probe", async () => {
			const targetModel = { ...bundled(target), contextWindow: 4000 };
			vi.spyOn(h.registry, "getAvailable").mockReturnValue([bundled(primary), targetModel, bundled(nonTarget)]);
			// The walk passes over a candidate the context does not fit only while another candidate fits: the
			// non-target after the target does. With no retry budget there is no resend, and the non-target's thinking
			// loop never walks, so the saga ends on it and names what the real walk skipped.
			const run = signedCreditFallback(
				{ chains: [target, nonTarget], settings: { "retry.maxRetries": 0 } },
				undefined,
				{ resends: 0, walked: thinkingLoopErrorStream },
			);
			await seedSignedCreditFallback(run);

			await turn(run.session, BIG_TEXT);

			expect(run.requested).toEqual([primary, primary, nonTarget]);
			expect(run.events("retry_fallback_applied").map(event => event.to)).toEqual([nonTarget]);
			expect(run.events("auto_retry_end")).toMatchObject([
				{
					success: false,
					finalError: expect.stringContaining(`Fallback skipped for context fit: ${target}.`),
				},
			]);
			expect(run.session.consumeActiveFallbackCreditRedemption()).toBeUndefined();
		});

		it("surfaces a credential error when the real walk reaches the target", async () => {
			const getApiKey = h.registry.getApiKey.bind(h.registry);
			vi.spyOn(h.registry, "getApiKey").mockImplementation((model, ...rest) =>
				sel(model) === target
					? Promise.reject(new Error("Target credential lookup failed"))
					: getApiKey(model, ...rest),
			);
			const run = signedCreditFallback({ chains: [target, nonTarget] });
			await seedSignedCreditFallback(run);

			await turn(run.session, "Surface a real selection credential failure");

			expect(run.requested).toEqual([primary, primary, primary]);
			expect(run.events("retry_fallback_applied")).toEqual([]);
			expect(run.events("notice")).toContainEqual(
				expect.objectContaining({
					source: "agent-end",
					message: expect.stringContaining("Target credential lookup failed"),
				}),
			);
			expect(run.session.consumeActiveFallbackCreditRedemption()).toBeUndefined();
		});
	});

	it("prunes a classifier refusal from later prompts while reporting it as the settled outcome until the next run", async () => {
		const declined = "Classifier declined this turn.";
		const stops: Array<{ requests: number; last?: AssistantMessage }> = [];
		const extensionRunner = {
			emit: vi.fn().mockResolvedValue(undefined),
			emitBeforeAgentStart: vi.fn().mockResolvedValue(undefined),
			hasHandlers: vi.fn((eventType: string) => eventType === "session_stop"),
			hasHandlersThatMaySwitchModel: () => false,
			emitSessionStop: vi.fn((event: { last_assistant_message?: AssistantMessage }) => {
				stops.push({ requests: run.requested.length, last: event.last_assistant_message });
				return Promise.resolve(undefined);
			}),
		} as unknown as ExtensionRunner;
		const run: FallbackRun = h.fallback({
			settings: { "retry.maxRetries": 1, "retry.modelFallback": false },
			respond: { [SONNET]: [cyberRefusal(declined, { content: [declined] })] },
			session: { extensionRunner },
		});
		const refusalDetails = { type: "refusal", category: "cyber", explanation: declined };

		await turn(run.session, "Trigger classifier refusal");

		// The refusal turn is pruned from active context (no assistant tail), but terminal-outcome
		// consumers (print mode, task executor) still see the settled error.
		expect(run.session.agent.state.messages.at(-1)?.role).toBe("user");
		expect(run.session.getLastAssistantMessage()).toMatchObject({
			stopReason: "error",
			errorMessage: `Refusal (cyber): ${declined}`,
			stopDetails: refusalDetails,
		});

		await turn(run.session, "Next prompt should not replay the refusal");

		expect(run.requested).toEqual([SONNET, SONNET]);
		expect(JSON.stringify(run.contexts[1].messages)).not.toContain(declined);
		expect(run.session.getLastAssistantMessage()).toMatchObject({
			stopReason: "stop",
			content: [{ type: "text", text: `ok:${SONNET}` }],
		});
		// session_stop fires after each settled turn, including the refusal turn (regression: before
		// PR #3594's review fix the refusal branch short-circuited before `#emitSessionStopEvent`).
		expect(stops).toMatchObject([
			{ requests: 1, last: { stopReason: "error", stopDetails: refusalDetails } },
			{ requests: 2 },
		]);
	});

	it("keeps the pruned refusal visible to getLastAssistantMessage until the next run", async () => {
		const refusal = cyberRefusal("Declined.", {
			content: [{ type: "thinking", thinking: "Classifier evaluation before refusal." }],
		});
		const { session } = h.fallback({
			settings: { "retry.maxRetries": 3, "retry.modelFallback": false },
			respond: { [SONNET]: [refusal, refusal, refusal, { content: ["recovered"] }] },
		});

		await turn(session, "Trigger classifier refusal");

		expect(session.agent.state.messages.at(-1)?.role).toBe("user");
		const settled = session.getLastAssistantMessage();
		expect(settled?.stopReason).toBe("error");
		expect(settled?.errorMessage).toBe("Refusal (cyber): Declined.");
		expect(settled?.stopDetails).toEqual({ type: "refusal", category: "cyber", explanation: "Declined." });

		await turn(session, "Next prompt supersedes the pruned refusal");

		const recovered = session.getLastAssistantMessage();
		expect(recovered?.stopReason).toBe("stop");
		expect(recovered?.content).toEqual([{ type: "text", text: "recovered" }]);
	});

	it("keeps walking the chain on a refusal after the retry budget is spent, each model once", async () => {
		const declined = "Classifier declined this fallback turn.";
		let now = Date.now();
		vi.spyOn(Date, "now").mockImplementation(() => now);
		const { session, requested, events } = h.fallback({
			chains: [MINI, GPT4O],
			settings: { "retry.maxRetries": 1 },
			respond: (model, { attempt }) => {
				if (sel(model) === SONNET) {
					// The 503 cools the primary (45 to 75 s); once that cooldown ends, the walk goes back to it, and it answers.
					return attempt === 0
						? { throw: OVERLOADED_503 }
						: { content: ["primary answered once its cooldown ended"] };
				}
				// The primary's cooldown ends while the second fallback answers.
				if (sel(model) === GPT4O) now += 2 * 60 * 1000;
				return cyberRefusal(declined);
			},
		});

		await turn(session, "Walk the chain once the budget is spent");

		// The budget bounds same-model retries against a failing provider; it does not stop a
		// refusal from reaching the rest of the chain. The walk is bounded by the chain instead: every
		// fallback is tried exactly once, and the walk after the last refusal goes back to the requested
		// model, whose cooldown has ended.
		expect(requested).toEqual([SONNET, MINI, GPT4O, SONNET]);
		expect(events("retry_fallback_applied").map(event => `${event.from} -> ${event.to}`)).toEqual([
			`${SONNET} -> ${MINI}`,
			`${MINI} -> ${GPT4O}`,
		]);
		const ends = events("auto_retry_end");
		expect(ends).toMatchObject([{ success: true }]);
		// The provider error and both refusals are aggregated onto the one terminal event, so the
		// transcript renders them as recovered rather than a row per model the walk tried.
		const recovered = expect.objectContaining({ kind: "auto-retry", recovery: "model", status: "recovered" });
		expect(ends[0].retryErrors?.map(error => error.retryRecovery)).toEqual([recovered, recovered, recovered]);
	});

	it.each([{ thinkingLevel: undefined }, { thinkingLevel: Effort.High }])(
		"terminates a refusal walk across chains that name each other, and starts each later turn's walk fresh (%o)",
		async ({ thinkingLevel }) => {
			// The walk visits each model at most once; at a thinking level the current selector
			// (`…:high`) and the bare chain entries must reduce to the same model. Every model declines
			// the first prompt; each later turn is declined once and then answered.
			const { session, requested } = h.fallback({
				chains: { [SONNET]: [MINI], [MINI]: [SONNET] },
				settings: { "retry.maxRetries": 0 },
				session: { thinkingLevel },
				respond: {
					[SONNET]: [cyberRefusal(), cyberRefusal(), cyberRefusal()],
					[MINI]: [cyberRefusal(), { content: ["answered request 4"] }, { content: ["answered request 6"] }],
				},
			});
			// A classifier refusal cools the model that refused for five minutes; each later turn here starts after them.
			let now = Date.now();
			vi.spyOn(Date, "now").mockImplementation(() => now);

			await turn(session, "Both chains point at each other");
			expect(requested).toEqual([SONNET, MINI]);

			// The walk belongs to that turn. Once the refusals' cooldowns end, the next turn starts on the requested
			// model again, which declines, and the other model, which would now answer, has to be asked rather than
			// skipped as already tried.
			now += 10 * 60 * 1000;
			await turn(session, "Ask again");
			expect(requested.slice(2)).toEqual([SONNET, MINI]);
			expect(lastAssistant(session).content).toEqual([{ type: "text", text: "answered request 4" }]);

			// The same holds for an extension-started turn, which skips prompt()'s per-prompt reset, after a
			// turn whose walk ended in an answer rather than a refusal.
			now += 10 * 60 * 1000;
			await session.sendCustomMessage(
				{ customType: "test-nudge", content: "Carry on", display: false },
				{ triggerTurn: true },
			);
			await session.waitForIdle();
			expect(requested.slice(4)).toEqual([SONNET, MINI]);
			expect(lastAssistant(session).content).toEqual([{ type: "text", text: "answered request 6" }]);
		},
	);

	it("walks a refusal on an Anthropic fallback to the next entry of the requested model's chain", async () => {
		// A Codex session running on its Anthropic fallback signs its thinking every turn. A refusal
		// there must follow the chain that served the refused model, not skip the remaining Anthropic
		// entries because the latest turn carried another Anthropic model's signed thinking.
		const codex = "openai-codex/gpt-5.6-terra";
		const opus55 = "anthropic/claude-opus-5-5";
		const opus5 = "anthropic/claude-opus-5";
		const { session, requested, events, agent, sessionManager } = h.fallback({
			model: codex,
			chains: { [codex]: [opus55, opus5], [opus55]: ["anthropic/claude-opus-4-8"] },
			settings: { "retry.maxRetries": 1 },
			respond: {
				[codex]: { throw: "503 overloaded_error: provider returned error" },
				[opus55]: [
					{
						content: [
							{ type: "thinking", thinking: "Opus 5.5 reasoning.", thinkingSignature: "opus-5-5-signature" },
							"Answered on the fallback",
						],
					},
					cyberRefusal(),
					cyberRefusal(),
				],
				[opus5]: { content: ["Answered on the next chain entry"] },
			},
		});

		await turn(session, "Fail over to the Anthropic fallback");
		restampLastAssistant(agent, bundled(opus55));
		await turn(session, "Declined by the fallback's classifier");

		expect(requested).toEqual([codex, opus55, opus55, opus55, opus5]);
		expect(events("retry_fallback_applied").map(event => `${event.from} -> ${event.to}`)).toEqual([
			`${codex} -> ${opus55}`,
			`${opus55} -> ${opus5}`,
		]);
		expect(sel(session.model!)).toBe(opus5);
		expect(lastAssistant(session).content).toEqual([{ type: "text", text: "Answered on the next chain entry" }]);
		// The transcript's default stays the requested model: a route change writes only a `model_change` flagged
		// `resolvedModelIsFallback`, which a restore skips; each reply records the route that answered it.
		const walkedChanges = sessionManager
			.getEntries()
			.flatMap(entry =>
				entry.type === "model_change" && (entry.model === opus55 || entry.model === opus5) ? [entry] : [],
			);
		expect(new Set(walkedChanges.map(entry => entry.model))).toEqual(new Set([opus55, opus5]));
		expect(walkedChanges.every(entry => entry.resolvedModelIsFallback === true)).toBe(true);
		// A restore of this transcript lands on no walked fallback (U's restore skips flagged entries).
		expect([opus55, opus5]).not.toContain(sessionManager.buildSessionContext().models.default);
	});

	it("starts a fresh refusal walk on the next turn after an abort cut the previous one short", async () => {
<<<<<<< HEAD
		// An extension-started turn skips prompt()'s reset, so abort must clear the fallback's refusal walk.
||||||| 571236a1085b
		// An abort during the fallback's request ends the turn without closing the retry saga, and an
		// extension-started turn skips prompt()'s reset; the aborted turn's walk must still not carry over.
=======
		// An abort closes the saga; an extension-started turn, after the requested model's refusal cooldown
		// ends, starts a fresh refusal walk on it and gives each model its own two unchanged resends.
>>>>>>> 899836acd5f0
		const fallbackRequestStarted = Promise.withResolvers<void>();
		const run: FallbackRun = h.fallback({
			chains: { [SONNET]: [MINI], [MINI]: [SONNET] },
			settings: { "retry.maxRetries": 3, "retry.maxDelayMs": 0 },
			respond: () => {
				const request = run.requested.length;
				if (request === 4) {
					fallbackRequestStarted.resolve();
					return { content: ["never delivered"], delayMs: 60_000 };
				}
				return request === 8 ? { content: ["answered after the abort"] } : cyberRefusal();
			},
		});
		let now = Date.now();
		vi.spyOn(Date, "now").mockImplementation(() => now);
		mockSchedulerWaitWithClock();

		const firstPrompt = run.session.prompt("Refused, then aborted on the fallback");
		await fallbackRequestStarted.promise;
		await run.session.abort();
		await firstPrompt;
		expect(run.requested).toEqual([SONNET, SONNET, SONNET, MINI]);
		expect(run.events("auto_retry_end")).toMatchObject([{ success: false, finalError: "Retry cancelled" }]);

		now += 10 * 60 * 1000;
		await run.session.sendCustomMessage(
			{ customType: "test-nudge", content: "Carry on", display: false },
			{ triggerTurn: true },
		);
		await run.session.waitForIdle();

		expect(run.requested.slice(4)).toEqual([SONNET, SONNET, SONNET, MINI]);
		expect(lastAssistant(run.session).content).toEqual([{ type: "text", text: "answered after the abort" }]);
		expect(run.events("auto_retry_end")).toHaveLength(2);
		expect(run.events("auto_retry_end")[1]).toMatchObject({ success: true });
	});

	it("emits auto_retry_end when a mid-saga classifier refusal has no fallback to switch to", async () => {
		// Regression: the classifier-refusal branch returned without `auto_retry_end` when no fallback
		// was available, latching open a saga an earlier attempt had announced. With maxRetries 4,
		// the fourth attempt's refusal has spent its two resends but is below the budget-exceeded path.
		const finalError = "Refusal (cyber): Classifier declined.";
		const { session, requested, events } = h.fallback({
			settings: { "retry.maxRetries": 4 },
			respond: {
				[SONNET]: [
					{ throw: "overloaded_error: provider returned error 503" },
					cyberRefusal("Classifier declined."),
					cyberRefusal("Classifier declined."),
					cyberRefusal("Classifier declined."),
				],
			},
		});

		await turn(session, "Retry once, then hit a classifier refusal with no fallback");

		expect(requested).toEqual([SONNET, SONNET, SONNET, SONNET]);
		expect(events("auto_retry_start").map(event => event.attempt)).toEqual([1, 2, 3]);
		expect(events("auto_retry_end")).toEqual([{ type: "auto_retry_end", success: false, attempt: 3, finalError }]);
	});

	interface SameModelRetryCase {
		name: string;
		model: string;
		error: string;
		delayMs?: number;
		chains?: string[];
		settings?: Record<string, unknown>;
	}
	it.each<SameModelRetryCase>([
		{
			name: "a Google quota error, honouring its retry hint before quota backoff",
			model: "google/gemini-1.5-flash",
			error: "Google API error (429): Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_input_token_count, limit: 250000. Please retry in 0.05s.",
			delayMs: 50,
		},
		{
			name: "a rate limit on the primary model when retry model fallback is disabled",
			model: SONNET,
			error: "rate limit exceeded retry-after-ms=200",
			delayMs: 200,
			chains: [MINI],
			settings: { "retry.modelFallback": false },
		},
		{
			name: "a preserved OpenAI first-event timeout",
			model: MINI,
			error: "OpenAI responses stream timed out while waiting for the first event",
		},
		{ name: "a stream stall", model: MINI, error: "Provider stream stalled while waiting for the next event" },
		{
			name: "an OpenAI processing-request transient error",
			model: MINI,
			error: "An error occurred while processing your request. You can retry your request, or contact us through our help center at help.openai.com if the error persists. Please include the request ID 4a4c6b73-a07c-4de0-aaaf-82560f9f626a in your message.",
		},
		{
			name: "an Anthropic stream-envelope failure before message_stop",
			model: SONNET,
			error: "Anthropic stream envelope error: stream ended before message_stop",
		},
	])("auto-retries $name on the same model", async ({ model, error, delayMs, chains, settings }) => {
		mockSchedulerWaitWithClock();
		const { session, requested, events } = h.fallback({
			model,
			chains,
			settings: { "retry.maxRetries": 1, ...settings },
			respond: { [model]: [{ throw: error }] },
		});

		await turn(session);

		expect(requested).toEqual([model, model]);
		expect(events("auto_retry_start")).toMatchObject([
			{ attempt: 1, maxAttempts: 1, errorMessage: error, ...(delayMs === undefined ? {} : { delayMs }) },
		]);
		expect(events("auto_retry_end")).toMatchObject([{ success: true, attempt: 1 }]);
		expect(events("retry_fallback_applied")).toEqual([]);
		expect(sel(session.model!)).toBe(model);
		expect(lastAssistant(session)).toMatchObject({
			stopReason: "stop",
			content: [{ type: "text", text: `ok:${model}` }],
		});
	});

	it.each([
		{ name: "stale item-id replay", error: "Item with id 'rs_stale' not found." },
		// The live wire error from OpenAI ZDR orgs after the in-provider retry exhausted itself.
		{
			name: "Zero Data Retention",
			error: "400 Previous response cannot be used for this organization due to Zero Data Retention.",
		},
	])("restarts Responses provider state before retrying $name errors instead of falling back", async ({ error }) => {
		const { session, requested, events } = h.fallback({
			model: MINI,
			chains: [SONNET],
			settings: { "retry.maxRetries": 1 },
			respond: { [MINI]: [{ throw: error }] },
		});
		const close = vi.fn();
		session.providerSessionState.set("openai-responses:openai", { close } satisfies ProviderSessionState);

		await turn(session);

		expect(close).toHaveBeenCalledTimes(1);
		expect(session.providerSessionState.has("openai-responses:openai")).toBe(true);
		expect(requested).toEqual([MINI, MINI]);
		expect(events("retry_fallback_applied")).toEqual([]);
		expect(events("auto_retry_start")).toMatchObject([{ attempt: 1, delayMs: 0, errorMessage: error }]);
		expect(events("auto_retry_end")).toMatchObject([{ success: true, attempt: 1 }]);
		expect(lastAssistant(session).stopReason).toBe("stop");
	});

	it("falls back on mid-stream Anthropic envelope failures without same-model retries", async () => {
		// Partial content may have been delivered, so no same-model retry, but a different model is a
		// fresh chance. The fallback fails the same way and the exhausted chain surfaces the failure.
		const envelopeError = "Anthropic stream envelope error: received content_block_delta before terminal stop signal";
		const { session, requested, events } = h.fallback({
			chains: [MINI],
			settings: { "retry.maxRetries": 1 },
			respond: () => ({ throw: envelopeError }),
		});

		await turn(session);

		expect(requested).toEqual([SONNET, MINI]);
		expect(events("retry_fallback_applied")).toEqual([
			applied(SONNET, MINI, "default", "content_block_delta before terminal stop signal"),
		]);
		expect(events("retry_fallback_succeeded")).toEqual([]);
		expect(events("auto_retry_start")).toHaveLength(1);
		expect(lastAssistant(session)).toMatchObject({ stopReason: "error", errorMessage: envelopeError });
	});

	it("closes the retry lifecycle when a retried turn ends with a non-retryable error", async () => {
		mockSchedulerWaitWithClock();
		const terminalError = "invalid request: schema violation";
		const { session, requested, events } = h.fallback({
			model: MINI,
			settings: { "retry.maxRetries": 1 },
			respond: { [MINI]: [{ throw: "rate limit exceeded retry-after-ms=5" }, { throw: terminalError }] },
		});

		await turn(session);

		expect(requested).toEqual([MINI, MINI]);
		expect(events("auto_retry_start")).toHaveLength(1);
		expect(events("auto_retry_end")).toEqual([
			expect.objectContaining({ success: false, attempt: 1, finalError: terminalError }),
		]);
		expect(session.retryAttempt).toBe(0);
		expect(lastAssistant(session).stopReason).toBe("error");
	});

	it.each(["Request was aborted.", "The operation was aborted", "The operation was aborted."])(
		"auto-retries empty abort errors: %s",
		async abortMessage => {
			// A dropped stream surfaces the bare abort sentinel; the same model is retried once.
			const { session, requested, events } = h.fallback({
				model: MINI,
				settings: { "retry.maxRetries": 1 },
				respond: { [MINI]: [{ throw: abortMessage }, { content: ["recovered after bare abort error"] }] },
			});
			mockSchedulerWaitWithClock();

			await turn(session, "Retry the bare abort error");

			expect(requested).toEqual([MINI, MINI]);
			expect(events("auto_retry_start")).toHaveLength(1);
			expect(events("auto_retry_end")).toMatchObject([{ success: true, attempt: 1 }]);
			expect(lastAssistant(session).stopReason).toBe("stop");
			expect(lastAssistant(session).content).toContainEqual({
				type: "text",
				text: "recovered after bare abort error",
			});
		},
	);

	it("matches plain fallback roles for compat-routed primary models", async () => {
		const routedPrimary = buildModel({
			id: "z-ai/glm-4.7",
			name: "GLM 4.7",
			api: "openai-completions",
			provider: "openrouter",
			baseUrl: "https://openrouter.ai/api/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 8192,
			compat: { openRouterRouting: { only: ["cerebras"] } },
		});
		const { session, routed } = routedFallback(h, routedPrimary, GLM);

		await turn(session);

		expect(routed).toEqual([`${GLM}@cerebras`, MINI]);
		expect(sel(session.model!)).toBe(MINI);
	});

	it("restores routed fallback primaries after cooldown expiry", async () => {
		const routedPrimary = parseModelPattern(`${GLM}@cerebras`, [bundled(GLM)]).model;
		if (!routedPrimary) throw new Error("Expected routed OpenRouter primary to resolve");
		const { session, routed } = routedFallback(h, routedPrimary, `${GLM}@cerebras`);
		const advance = frozenClock();

		await turn(session);
		expect(routed).toEqual([`${GLM}@cerebras`, MINI]);

		advance(240);
		await turn(session);
		expect(routed).toEqual([`${GLM}@cerebras`, MINI, `${GLM}@cerebras`]);
		expect(routedSelector(session.model!)).toBe(`${GLM}@cerebras`);
	});

	it("keeps exact @-suffixed model IDs in fallback selectors", async () => {
		const vertex = "google-vertex/claude-opus-4-8@default";
		// Vertex partner rows carry a `{project}`/`{location}` URL template; the registry only offers them
		// once both are configured.
		const savedEnv = ["GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION"].map(key => [key, process.env[key]] as const);
		restoreEnvValue("GOOGLE_CLOUD_PROJECT", "test-project");
		restoreEnvValue("GOOGLE_CLOUD_LOCATION", "us-east5");
		try {
			h.registry = new ModelRegistry(h.authStorage, path.join(h.tempDir.path(), "models-vertex.yml"));
			const { session, requested } = h.fallback({
				model: MINI,
				chains: [vertex],
				respond: { [MINI]: [RATE_LIMITED] },
			});

			await turn(session);

			expect(requested).toEqual([MINI, vertex]);
			expect(sel(session.model!)).toBe(vertex);
		} finally {
			for (const [key, value] of savedEnv) restoreEnvValue(key, value);
		}
	});

	// The session's effort is the requested model's: a route's effort applies to its run only. A bare fallback selector
	// runs at the requested effort fitted to its model (none on a model without reasoning), and the return to the
	// primary runs at the effort the user chose meanwhile.
	it("runs a bare fallback selector at the requested effort fitted to it, and returns at the user's later effort", async () => {
		const { session, agent, requested } = h.fallback({
			chains: [MINI],
			roles: { default: `${SONNET}:high` },
			session: { thinkingLevel: Effort.High },
			respond: { [SONNET]: [RATE_LIMITED] },
		});
		const reasoning: Array<Effort | undefined> = [];
		const scriptedStream = agent.streamFn;
		agent.streamFn = (model, context, options) => {
			reasoning.push(options?.reasoning);
			return scriptedStream(model, context, options);
		};
		const advance = frozenClock();

		await turn(session, "First prompt triggers bare-selector fallback");
		expect(requested).toEqual([SONNET, MINI]);
		expect(reasoning).toEqual([Effort.High, undefined]);
		expect(sel(session.model!)).toBe(MINI);
		expect(session.thinkingLevel).toBe(Effort.High);

		session.setThinkingLevel(Effort.Low);
		await turn(session, "Immediate second prompt should stay on fallback");
		expect(requested).toEqual([SONNET, MINI, MINI]);

		advance(240);
		await turn(session, "Third prompt returns to the primary at the user's effort");
		expect(requested).toEqual([SONNET, MINI, MINI, SONNET]);
		expect(reasoning).toEqual([Effort.High, undefined, undefined, Effort.Low]);
		expect(sel(session.model!)).toBe(SONNET);
		expect(session.thinkingLevel).toBe(Effort.Low);
		// The restored primary answered, so attribution moves back with it.
		expect(session.servingModel).toEqual({
			...servedBy(SONNET, false),
			selector: `${SONNET}:low`,
			thinkingLevel: Effort.Low,
		});
	});

	it("keeps credit with the fallback when a restored primary fails without serving", async () => {
		const { session, requested } = h.fallback({
			chains: [MINI],
			settings: { "retry.maxRetries": 2 },
			respond: { [SONNET]: RATE_LIMITED },
		});
		const advance = frozenClock();

		await turn(session, "Fail over to the fallback");
		expect(session.servingModel).toEqual(servedBy(MINI, true));

		// Capture attribution inside the restore's synchronous `model_changed` fan-out.
		const servingDuringSwaps: Array<ServingModel | undefined> = [];
		session.subscribe(event => {
			if (event.type === "model_changed") servingDuringSwaps.push(session.servingModel);
		});

		advance(240);
		await turn(session, "Cooldown expired: revert to the primary and fail there");

		expect(requested).toContain(SONNET);
		expect(servingDuringSwaps.length).toBeGreaterThan(0);
		for (const serving of servingDuringSwaps) expect(serving?.selector).not.toBe(SONNET);
	});

	it("reports a Fireworks Fast degrade as fallback-routed even though it arms no chain", async () => {
		const fast = "fireworks/kimi-k3-fast";
		const base = "fireworks/kimi-k3";
		const { session, requested } = h.fallback({ model: fast, respond: { [fast]: RATE_LIMITED } });

		await turn(session, "Degrade off Fast and answer on the base model");

		expect(requested).toEqual([fast, base]);
		expect(session.servingModel).toEqual(servedBy(base, true));
		// Switching sessions in place must not describe the new session's model as fallback-routed.
		vi.spyOn(session.sessionManager, "getSessionId").mockReturnValue("some-other-session");
		expect(session.servingModel).toEqual(servedBy(base, false));
	});

	// A subagent held to its own model list (`exclusiveRetryFallbackRole`) gets no Fast-to-Standard move outside
	// that list, so `retry.enabled` and `retry.fallbackOn` hold for its Fast model as for any other.
	it.each([
		{ name: "retries off, held to that model alone", list: [], settings: RETRIES_OFF, expected: [KIMI_FAST] },
		{
			name: "retries off, held to a list that names a second model",
			list: [MINI],
			settings: RETRIES_OFF,
			expected: [KIMI_FAST],
		},
		{
			name: "retries on, held to that model alone",
			list: [],
			settings: { "retry.maxRetries": 1 },
			expected: [KIMI_FAST, KIMI_FAST],
		},
		{
			name: "retries off, held to a list that names Standard",
			list: [KIMI],
			settings: RETRIES_OFF,
			expected: [KIMI_FAST],
		},
		{ name: "retries off, not held", list: undefined, settings: RETRIES_OFF, expected: [KIMI_FAST, KIMI] },
		{
			name: "retries on, held to a list that names Standard",
			list: [KIMI],
			settings: {},
			expected: [KIMI_FAST, KIMI],
		},
		{
			name: "fallback on usage limits only, held to a list that names Standard",
			list: [KIMI],
			settings: { "retry.maxRetries": 1, "retry.fallbackOn": "usage-limit" },
			expected: [KIMI_FAST, KIMI_FAST],
		},
	])("after a Fireworks Fast 503 ($name), the turn asks $expected", async row => {
		const { session, requested } = h.fallback({
			model: KIMI_FAST,
			...(row.list && {
				chains: { "subagent:held": row.list },
				roles: { default: KIMI_FAST, "subagent:held": KIMI_FAST },
				session: { exclusiveRetryFallbackRole: "subagent:held" },
			}),
			settings: row.settings,
			respond: { [KIMI_FAST]: { throw: OVERLOADED_503 } },
		});

		await turn(session, "Fast refuses every request");

		expect(requested).toEqual([...row.expected]);
	});

	it("sends no over-window request when a run returns to a smaller-window requested model in the auto-continue path", async () => {
		// Regression for #7952: the agent.continue() path skipped the post-revert context check, so a
		// queued follow-up after cooldown expiry sent the accumulated context to the 4000-window primary.
		const windowed = await useWindowedRegistry(h);
		const { session, agent, requested } = h.fallback({
			model: windowed(MINI),
			chains: [GPT4O],
			settings: { ...COMPACTING, "compaction.keepRecentTokens": 1 },
			respond: { [MINI]: [RATE_LIMITED], [GPT4O]: [{ content: [BIG_TEXT] }] },
		});
		// The serialized context of each request, by model.
		const sent: Array<{ model: string; size: number }> = [];
		const scriptedStream = agent.streamFn;
		agent.streamFn = (model, context, options) => {
			sent.push({ model: sel(model), size: JSON.stringify(context.messages).length });
			return scriptedStream(model, context, options);
		};
		// The compaction the chain's smallest window triggers answers with a short summary, sent nowhere.
		vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "Summary of the earlier conversation.",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
		}));
		// The clock runs (a cooldown of 200 ms can end) and jumps ahead below.
		const realNow = Date.now.bind(Date);
		let offsetMs = 0;
		vi.spyOn(Date, "now").mockImplementation(() => realNow() + offsetMs);

		await turn(session, "Trigger fallback and grow context past the primary window");
		expect(requested).toEqual([MINI, GPT4O]);

		// Cooldown expires; a queued follow-up drains through the auto-continue (agent.continue) path, whose run
		// returns to the requested 4000-window model. Its context is compacted to fit that window before the run's
		// first request, or the run sends that model nothing: no request to it carries the oversized payload.
		offsetMs += 60_000;
		await session.followUp("Please continue on the reverted primary");
		await session.waitForIdle();

		for (const request of sent.filter(entry => entry.model === MINI).slice(1)) {
			expect(request.size).toBeLessThan(BIG_TEXT.length);
		}
	});

<<<<<<< HEAD
	it.each([
		{ name: "returns to the primary at the first turn after its cooldown ends", failure: RATE_LIMITED, back: true },
		{ name: "keeps a pinned fallback", failure: cyberRefusal("Classifier declined this turn."), back: false },
	])("in one tool loop on a fallback, with no new prompt, $name", async ({ failure, back }) => {
		const advance = frozenClock();
		const { tool, moves } = clockTool(advance);
		const { session, requested, contexts, events } = h.fallback({
			chains: [MINI],
			settings: { ...COOLDOWN_REVERT, "retry.maxRetries": 1 },
			agent: { state: { tools: [tool] } },
			session: { toolRegistry: registryOf([tool]) },
			// The primary cools for 200ms: the first wait ends inside the cooldown, the second past it.
			respond: { [SONNET]: [failure], [MINI]: [{ content: [waitCall(100)] }, { content: [waitCall(140)] }] },
		});

		await turn(session, "Work through the tool loop");

		expect(requested).toEqual([SONNET, MINI, MINI, back ? SONNET : MINI]);
		expect(moves).toEqual([100, 140]);
		// The returned request carries both of the fallback's tool results.
		expect(contexts.at(-1)!.messages.filter(message => message.role === "toolResult")).toHaveLength(2);
		expect(events("retry_fallback_applied")).toHaveLength(1);
	});

	it("promotes a tool loop's return to a primary whose window the history outgrew to the large-window model", async () => {
		const windowed = await useWindowedRegistry(h);
		const advance = frozenClock();
		const { tool } = clockTool(advance);
		const { session, requested } = h.fallback({
			model: windowed(MINI),
			chains: [GPT4O],
			settings: { ...COMPACTING, ...COOLDOWN_REVERT },
			agent: { state: { tools: [tool] } },
			session: { toolRegistry: registryOf([tool]) },
			respond: { [MINI]: [RATE_LIMITED], [GPT4O]: [{ content: [BIG_TEXT, waitCall(240)] }] },
		});

		await turn(session, "Grow the context past the primary window, then wait out its cooldown");

		// The return reaches the 4000-window primary, so mid-run maintenance promotes it to the large
		// window: the next request goes to gpt-4o as a promotion, not as the fallback, and none to the primary.
		expect(requested).toEqual([MINI, GPT4O, GPT4O]);
		expect(session.servingModel).toMatchObject({ selector: GPT4O, isFallback: false });
	});

	it.each([false, true])(
		"keeps a pause_turn re-sample on its fallback past the cooldown (queued steer: %p)",
		async steer => {
			const run = await primedFallback(h, (run, _model, advance) => {
				advance(240);
				if (steer) run.agent.steer({ role: "user", content: "queued steer", timestamp: Date.now() });
				return { content: ["Still working"], stopDetails: { type: "pause_turn" } };
			});

			await turn(run.session, "Continue the same provider turn across pause_turn");

			if (steer) expect(JSON.stringify(run.contexts.at(-1)!.messages)).toContain("queued steer");
			expect(run.requested.slice(2)).toEqual([HAIKU, HAIKU]);
		},
	);

	it("keeps a pause_turn reply that ran a tool call on its fallback past the cooldown", async () => {
		const { tool, moves } = clockTool(() => {});
		const run = await primedFallback(
			h,
			(_run, _model, advance) => {
				advance(240);
				return { content: [waitCall(0)], stopReason: "stop", stopDetails: { type: "pause_turn" } };
			},
			{ tools: [tool] },
		);

		await turn(run.session, "Continue the paused turn after its tool result");

		expect(moves).toEqual([0]);
		expect(run.requested.slice(2)).toEqual([HAIKU, HAIKU]);
	});

	it("keeps the continuation of a tool call cut at the output limit on its fallback", async () => {
		const { tool } = clockTool(() => {});
		const run = await primedFallback(
			h,
			(_run, _model, advance) => {
				advance(240);
				return { content: [waitCall(0)], stopReason: "length" };
			},
			{ tools: [tool] },
		);

		await turn(run.session, "Continue a truncated tool call");

		expect(run.requested.slice(2)).toEqual([HAIKU, HAIKU]);
	});

	it("changes no model when a fallback's text reply stops at its output limit", async () => {
		const run = await primedFallback(h, (_run, _model, advance) => {
			advance(240);
			return { content: ["An incomplete answ"], stopReason: "length" };
		});
		const changes: string[] = [];
		run.session.subscribe(event => {
			if (event.type === "model_changed") changes.push(sel(run.session.model!));
		});

		await turn(run.session, "Continue after a max-tokens stop");

		expect(changes).toEqual([]);
		expect(run.requested.slice(2)).toEqual([HAIKU]);
	});

	it("still recovers a thinking-only fallback reply cut at the output limit after the cooldown ends", async () => {
		const run = await primedFallback(
			h,
			(_run, model, advance) => {
				advance(240);
				return finishedReply(model, {
					content: [{ type: "thinking", thinking: "Still reasoning" }],
					usage: { ...emptyUsage(), output: 100, totalTokens: 100 },
					stopReason: "length",
				});
			},
			{
				settings: {
					"compaction.enabled": true,
					"compaction.methodOrder": ["soft"],
					"contextPromotion.enabled": false,
				},
			},
		);

		await turn(run.session, "Finish the reply after its thinking exhausted the output budget");

		expect(run.requested.slice(2)).toHaveLength(2);
		expect(lastAssistant(run.session).stopReason).toBe("stop");
	});

	it("never sends a steer queued behind a final answer to a primary too small for the history", async () => {
		const windowed = await useWindowedRegistry(h);
		const advance = frozenClock();
		const run: FallbackRun = h.fallback({
			model: windowed(MINI),
			chains: [GPT4O],
			settings: { ...COMPACTING, ...COOLDOWN_REVERT, "retry.maxRetries": 1 },
			respond: (model, { attempt }) => {
				if (sel(model) === MINI) return attempt === 0 ? RATE_LIMITED : { content: ["done"] };
				if (attempt === 1) {
					advance(240);
					run.agent.steer({ role: "user", content: "One more detail", timestamp: Date.now() });
					return { content: [BIG_TEXT] };
				}
				return { content: ["done"] };
			},
		});
		await turn(run.session, "Fall back inside the primary's cooldown");
		expect(run.requested).toEqual([MINI, GPT4O]);

		await turn(run.session, "Give a long final answer while a steer is queued");

		expect(JSON.stringify(run.contexts.at(-1)!.messages)).toContain("One more detail");
		expect(run.requested).toEqual([MINI, GPT4O, GPT4O, GPT4O]);
	});

	describe("a turn-end restore waiting on the primary's credential", () => {
		/** Falls back to mini, then holds sonnet's credential lookup at the turn end after mini's tool batch. */
		async function pendingTurnEndRestore() {
			const advance = frozenClock();
			const { tool } = clockTool(advance);
			const run = h.fallback({
				chains: [MINI],
				settings: { ...COOLDOWN_REVERT, "retry.maxRetries": 1 },
				agent: { state: { tools: [tool] } },
				session: { toolRegistry: registryOf([tool]) },
				respond: { [SONNET]: [RATE_LIMITED], [MINI]: [{ content: ["primed"] }, { content: [waitCall(240)] }] },
			});
			await turn(run.session, "Fall back inside the primary's cooldown");
			expect(run.requested).toEqual([SONNET, MINI]);
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const getApiKey = h.registry.getApiKey.bind(h.registry);
			let held = false;
			vi.spyOn(h.registry, "getApiKey").mockImplementation(async (model, sessionId, options) => {
				if (sel(model) === SONNET && !held) {
					held = true;
					entered.resolve();
					await release.promise;
				}
				return getApiKey(model, sessionId, options);
			});
			const prompting = run.session.prompt("Restore after this tool batch");
			await entered.promise;
			return { ...run, prompting, release };
		}

		it("keeps a model chosen with /model while the lookup runs", async () => {
			const run = await pendingTurnEndRestore();
			await run.session.setModel(bundled(GPT4O));
			expect(sel(run.session.model!)).toBe(GPT4O);

			run.release.resolve();
			await run.prompting;
			await run.session.waitForIdle();

			expect(run.requested).toEqual([SONNET, MINI, MINI, GPT4O]);
			expect(sel(run.session.model!)).toBe(GPT4O);
		});

		it("changes no model after an abort during the lookup", async () => {
			const run = await pendingTurnEndRestore();
			const aborting = run.session.abort();
			run.release.resolve();
			await aborting;
			await run.prompting;
			await run.session.waitForIdle();

			expect(run.requested).toEqual([SONNET, MINI, MINI]);
			expect(sel(run.session.model!)).toBe(MINI);
		});

		it("does not carry the restore past the abort of a session switch", async () => {
			const run = await pendingTurnEndRestore();
			const priorId = run.session.sessionId;
			const switching = run.session.newSession();
			run.release.resolve();
			expect(await switching).toBe(true);
			expect(run.session.sessionId).not.toBe(priorId);
			const modelAtSwitch = sel(run.session.model!);
			await run.prompting;

			expect(modelAtSwitch).not.toBe(SONNET);
			expect(sel(run.session.model!)).toBe(modelAtSwitch);
		});

		it.each([
			{ settles: "returns no key", reject: false },
			{ settles: "rejects", reject: true },
		])("cancels the lookup when the run aborts (the cancelled lookup $settles)", async ({ reject }) => {
			const advance = frozenClock();
			const { tool } = clockTool(advance);
			const run = h.fallback({
				chains: [MINI],
				settings: { ...COOLDOWN_REVERT, "retry.maxRetries": 1 },
				agent: { state: { tools: [tool] } },
				session: { toolRegistry: registryOf([tool]) },
				respond: { [SONNET]: [RATE_LIMITED], [MINI]: [{ content: ["primed"] }, { content: [waitCall(240)] }] },
			});
			await turn(run.session, "Fall back inside the primary's cooldown");
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<string | undefined>();
			const getApiKey = h.registry.getApiKey.bind(h.registry);
			let lookupSignal: AbortSignal | undefined;
			// The held lookup settles only on its own abort signal, or on the release in `finally`.
			vi.spyOn(h.registry, "getApiKey").mockImplementation((model, sessionId, options) => {
				if (sel(model) !== SONNET) return getApiKey(model, sessionId, options);
				lookupSignal = options?.signal;
				options?.signal?.addEventListener(
					"abort",
					() => (reject ? release.reject(options.signal?.reason) : release.resolve(undefined)),
					{ once: true },
				);
				entered.resolve();
				return release.promise;
			});
			const prompting = run.session.prompt("Restore after this tool batch");
			await entered.promise;

			try {
				expect(lookupSignal).toBeDefined();
				// Without the signal reaching the lookup, this abort would wait for the release.
				await run.session.abort();
				await prompting;
				await run.session.waitForIdle();
			} finally {
				release.resolve("primary-key");
			}

			expect(lookupSignal?.aborted).toBe(true);
			expect(sel(run.session.model!)).toBe(MINI);
			expect(lastAssistant(run.session).stopReason).toBe("aborted");
		});
	});

	it.each([false, true])(
		"disableModelFallback=%p gates context promotion, usage-aware fallback and retry fallback",
		async disableModelFallback => {
			const windowed = await useWindowedRegistry(h);
			const promotion = h.fallback({
				model: windowed(MINI),
				settings: COMPACTING,
				session: { disableModelFallback },
			});
			promotion.session.agent.appendMessage({
				role: "user",
				content: [{ type: "text", text: BIG_TEXT }],
				timestamp: Date.now(),
			});
			await turn(promotion.session);
			expect(promotion.requested).toContain(disableModelFallback ? MINI : GPT4O);
			expect(promotion.requested).not.toContain(disableModelFallback ? GPT4O : MINI);
||||||| 571236a1085b
	it.each([false, true])(
		"disableModelFallback=%p gates context promotion, usage-aware fallback and retry fallback",
		async disableModelFallback => {
			const windowed = await useWindowedRegistry(h);
			const promotion = h.fallback({
				model: windowed(MINI),
				settings: COMPACTING,
				session: { disableModelFallback },
			});
			promotion.session.agent.appendMessage({
				role: "user",
				content: [{ type: "text", text: BIG_TEXT }],
				timestamp: Date.now(),
			});
			await turn(promotion.session);
			expect(promotion.requested).toContain(disableModelFallback ? MINI : GPT4O);
			expect(promotion.requested).not.toContain(disableModelFallback ? GPT4O : MINI);
=======
	it.each([false, true])("disableModelFallback=%p gates context promotion", async disableModelFallback => {
		const windowed = await useWindowedRegistry(h);
		const promotion = h.fallback({
			model: windowed(MINI),
			settings: COMPACTING,
			session: { disableModelFallback },
		});
		promotion.session.agent.appendMessage({
			role: "user",
			content: [{ type: "text", text: BIG_TEXT }],
			timestamp: Date.now(),
		});
		await turn(promotion.session);
		expect(promotion.requested).toContain(disableModelFallback ? MINI : GPT4O);
		expect(promotion.requested).not.toContain(disableModelFallback ? GPT4O : MINI);
	});
>>>>>>> 899836acd5f0

	// A `cyber_policy` refusal that also reads as a context overflow is never replayed: the refusal guard refuses the
	// send to the promoted OpenAI model, so the larger model's handler never runs. An ordinary overflow still promotes
	// and answers. The stream runs through pi-ai's `streamSimple`, so the process guard sees each call.
	it.each([
		{
			label: "a cyber_policy refusal that also reads as a context overflow is not replayed on the promoted model",
			errorMessage:
				"cyber_policy: This content was flagged for possible cybersecurity risk. context_length_exceeded: This model's maximum context length is 4000 tokens.",
			refusal: true,
		},
		{
			label: "an ordinary context overflow still promotes to the larger model and answers (control)",
			errorMessage: "context_length_exceeded: This model's maximum context length is 4000 tokens.",
			refusal: false,
		},
	])("context promotion after an overflow error: $label", async ({ errorMessage, refusal }) => {
		const mockApiSource = `test/retry-fallback-promotion-${refusal}`;
		registerMockApi(mockApiSource);
		const modelsConfigPath = path.join(tempDir.path(), `refusal-overflow-${refusal}.json`);
		await Bun.write(
			modelsConfigPath,
			JSON.stringify({
				providers: {
					openai: {
						modelOverrides: {
							"gpt-4o-mini": { contextWindow: 4000, contextPromotionTarget: "openai/gpt-4o" },
							"gpt-4o": { contextWindow: 1_000_000 },
						},
					},
				},
			}),
		);
		modelRegistry = new ModelRegistry(authStorage, modelsConfigPath);
		const small = modelRegistry.find("openai", "gpt-4o-mini");
		const large = modelRegistry.find("openai", "gpt-4o");
		if (!small || !large) throw new Error("Expected override models to resolve");

		const sent: string[] = [];
		const mocks = new Map<string, MockModel>();
		const mockFor = (model: Model): MockModel => {
			const key = `${model.provider}/${model.id}`;
			let mock = mocks.get(key);
			if (!mock) {
				mock = createMockModel({
					id: model.id,
					provider: model.provider,
					handler: () => {
						sent.push(key);
						return model.id === small.id ? { stopReason: "error", errorMessage } : { content: ["ok"] };
					},
				});
				mocks.set(key, mock);
			}
			return mock;
		};
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: { model: small, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: (model, context, options) => aiStream.streamSimple(mockFor(model).model, context, options),
		});
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({
				"compaction.enabled": true,
				"compaction.methodOrder": ["soft"],
				"compaction.thresholdTokens": -1,
				"contextPromotion.enabled": true,
				"retry.baseDelayMs": 1,
			}),
			modelRegistry,
		});

		await session.prompt("A short request");
		await session.waitForIdle();

		const smallId = `${small.provider}/${small.id}`;
		const largeId = `${large.provider}/${large.id}`;
		if (refusal) {
			// The refused content was never sent to the promoted OpenAI model, and nothing answered the turn.
			expect(sent).toEqual([smallId]);
			expect(
				session.messages.some(
					message => message.role === "assistant" && message.content.some(block => block.type === "text"),
				),
			).toBe(false);
		} else {
			expect(sent).toEqual([smallId, largeId]);
			expect(session.getLastAssistantMessage()?.stopReason).toBe("stop");
		}
		unregisterCustomApis(mockApiSource);
	});

	it.each([false, true])("disableModelFallback=%p gates usage-aware fallback", async disableModelFallback => {
		depleteUsageOf(h, "claude-sonnet-4-5");
		const usage = h.fallback({ chains: [MINI], settings: RESERVE_AUTO, session: { disableModelFallback } });
		expect(
			await sendSessionUserInput(usage.session, "Run on the depleted model", { tag: "opening-usage-check" }),
		).toEqual({ handled: "prompt" });
		await usage.session.waitForIdle();
		expect(usage.requested).toEqual([disableModelFallback ? SONNET : MINI]);
		expect(sel(usage.session.model!)).toBe(disableModelFallback ? SONNET : MINI);
	});

	it.each([false, true])("disableModelFallback=%p gates retry fallback", async disableModelFallback => {
		const retry = h.fallback({
			chains: [MINI],
			respond: { [SONNET]: [{ throw: "overloaded_error: provider returned error 503" }] },
			session: { disableModelFallback },
		});
		await turn(retry.session);
		expect(retry.requested).toEqual([SONNET, disableModelFallback ? SONNET : MINI]);
		expect(sel(retry.session.model!)).toBe(disableModelFallback ? SONNET : MINI);
	});

	const bigToolCall: ToolCall = {
		type: "toolCall",
		id: "large-transport-call",
		name: "write",
		arguments: { path: "report.txt", content: BIG_TEXT },
	};
	it.each<{ name: string; prompt: string; settings: Record<string, unknown>; respond: Responder; expected: string[] }>(
		[
			{
				// #8065: a large-window primary must not fall onto an undersized candidate.
				name: "skips a candidate too small for the live prompt (#8065)",
				prompt: BIG_TEXT,
				settings: COMPACTING,
				respond: (model, { attempt }) =>
					sel(model) === SONNET && attempt === 0 ? RATE_LIMITED : { content: ["ok"] },
				expected: [SONNET, GPT4O],
			},
			{
				name: "excludes the failed thinking-only assistant turn, which is dropped before retry",
				prompt: "small retry input",
				settings: COMPACTING,
				respond: model =>
					sel(model) === SONNET
						? {
								content: [{ type: "thinking", thinking: BIG_TEXT }],
								stopReason: "error",
								errorMessage: RATE_LIMITED.throw,
							}
						: { content: ["ok"] },
				expected: [SONNET, MINI],
			},
			{
				// The first mid-stream drop gets one same-model retry before fallback selection.
				name: "includes a preserved transport-error turn",
				prompt: "Write a large report",
				settings: { "retry.maxRetries": 1 },
				respond: (model, { attempt }) =>
					sel(model) === SONNET && attempt < 2
						? transportErrorAfterToolCallStream(model, bigToolCall)
						: { content: ["Recovered on a fitting fallback"] },
				expected: [SONNET, SONNET, GPT4O],
			},
		],
	)("fits retry fallback windows to the resent context: $name", async ({ prompt, settings, respond, expected }) => {
		const windowed = await useWindowedRegistry(h);
		const { session, requested } = h.fallback({ model: windowed(SONNET), chains: [MINI, GPT4O], settings, respond });

		await turn(session, prompt);

		expect(requested).toEqual(expected);
		expect(sel(session.model!)).toBe(expected.at(-1)!);
	});

	/**
	 * The scenarios of 1b0f25058e (#21531) and 4304a62a39, adapted to the router: the only fallback (a 4000 window)
	 * cannot hold BIG_TEXT and no other candidate can, so the router keeps it eligible, the run the walk gives it
	 * compacts to fit it before its first request, and it serves the turn. It was not passed over, so nothing says it
	 * was skipped for context fit. The compaction answers with a short summary, sent nowhere. Every reply carries the
	 * identity of the model it answers for, as a real provider stamps it: the mock stamps its own
	 * (`restampLastAssistant`), which the router would read as a failure on another route than Sonnet's.
	 */
	async function expectOnlyFallbackCompactedAndServed(run: FallbackRun): Promise<void> {
		const requestedAtCompaction: string[][] = [];
		vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => {
			requestedAtCompaction.push([...run.requested]);
			return {
				summary: "Summary of the earlier conversation.",
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
			};
		});
		const seen: AgentSessionEvent[] = [];
		run.session.subscribe(event => {
			seen.push(event);
		});

		await turn(run.session, BIG_TEXT);

		// The route: the walk takes the undersized fallback.
		expect(run.events("retry_fallback_applied").map(({ from, to }) => [from, to])).toEqual([[SONNET, MINI]]);
		// A compaction runs before that route is served: each one saw only the failed request.
		expect(requestedAtCompaction.length).toBeGreaterThan(0);
		for (const sent of requestedAtCompaction) expect(sent).toEqual([SONNET]);
		expect(run.requested).toEqual([SONNET, MINI]);
		// The terminal outcome: the fallback answers and the saga ends in success.
		const last = lastAssistant(run.session);
		expect(sel({ provider: last.provider, id: last.model })).toBe(MINI);
		expect(last.stopReason).toBe("stop");
		expect(run.events("auto_retry_end")).toMatchObject([{ success: true }]);
		// No event and no error text names the fallback as skipped (a repeated reference is written once).
		const written = new WeakSet<object>();
		const eventText = JSON.stringify(seen, (_key, value: unknown) => {
			if (typeof value !== "object" || value === null) return value;
			if (written.has(value)) return undefined;
			written.add(value);
			return value;
		});
		expect(eventText).not.toContain("skipped for context fit");
		const errorTexts = run.session.messages.flatMap(message =>
			message.role === "assistant" && message.errorMessage ? [message.errorMessage] : [],
		);
		expect(errorTexts.join("\n")).not.toContain("skipped for context fit");
	}

	it("serves the only, undersized fallback after compacting for it when the provider's wait exceeds the cap (#21531)", async () => {
		const windowed = await useWindowedRegistry(h);
		await expectOnlyFallbackCompactedAndServed(
			h.fallback({
				model: windowed(SONNET),
				chains: [MINI],
				settings: { ...COMPACTING, "retry.maxDelayMs": 100 },
				respond: (model, { attempt }) =>
					sel(model) === SONNET && attempt === 0
						? errorStream(model, { errorMessage: "rate limit exceeded retry-after-ms=200000" })
						: textStream(model, `ok:${sel(model)}`),
			}),
		);
	});

	it("serves the only, undersized fallback after compacting for it under a one-retry budget", async () => {
		const windowed = await useWindowedRegistry(h);
		await expectOnlyFallbackCompactedAndServed(
			h.fallback({
				model: windowed(SONNET),
				chains: [MINI],
				settings: { ...COMPACTING, "retry.maxRetries": 1, "retry.baseDelayMs": 1 },
				respond: model =>
					sel(model) === SONNET
						? errorStream(model, { errorMessage: "overloaded_error: provider returned error 503" })
						: textStream(model, "ok"),
			}),
		);
	});

	// A real exclusion (#21531): GPT-4o holds the prompt and can serve, so the router passes the undersized MINI over for
	// it. GPT-4o then fails in a way that stays on its model (a thinking loop, #8760), so the saga ends at the named exit
	// instead of walking on: a walk from GPT-4o would find no other candidate that fits and keep MINI eligible. Each
	// failure carries its model's identity, as a real provider's does, so MINI is passed over only because GPT-4o fits.
	it.each([
		{
			name: "the delay cap",
			// GPT-4o's second-attempt backoff (1500-2000 ms) exceeds the cap.
			settings: { "retry.maxDelayMs": 100, "retry.baseDelayMs": 1_000, "retry.maxRetries": 3 },
			primaryError: "rate limit exceeded retry-after-ms=200000",
			finalError: `exceeds retry.maxDelayMs (100ms). Fallback skipped for context fit: ${MINI}.`,
		},
		{
			name: "the retry budget",
			settings: { "retry.maxRetries": 1, "retry.baseDelayMs": 1 },
			primaryError: "overloaded_error: provider returned error 503",
			finalError: `\n\nFallback skipped for context fit: ${MINI}.`,
		},
	])(
		"names the fallback skipped for context fit when $name ends the saga on a fallback that fits",
		async ({ settings, primaryError, finalError }) => {
			const windowed = await useWindowedRegistry(h);
			const { session, requested, events } = h.fallback({
				model: windowed(SONNET),
				chains: [MINI, GPT4O],
				settings: { ...COMPACTING, "model.loopGuard.enabled": true, ...settings },
				respond: model =>
					sel(model) === SONNET
						? errorStream(model, { errorMessage: primaryError })
						: thinkingLoopErrorStream(model),
			});

			await turn(session, BIG_TEXT);

			expect(requested).toEqual([SONNET, GPT4O]);
			expect(requested).not.toContain(MINI);
			expect(events("auto_retry_end")).toEqual([
				expect.objectContaining({ success: false, finalError: expect.stringContaining(finalError) }),
			]);
		},
	);

	// The session's configured effort is the requested model's; an explicit fallback effort applies to that route's
	// run only (`routeReasoning`, the effort its request carries).
	it.each<{
		name: string;
		primary: ConfiguredThinkingLevel;
		suffix: string;
		routeReasoning?: Effort;
		ceiling?: Effort;
	}>([
		{
			name: "keeps the session's fixed effort when an explicit :auto fallback serves",
			primary: Effort.High,
			suffix: ":auto",
		},
		{ name: "preserves auto thinking for a bare fallback", primary: "auto", suffix: "" },
		{
			name: "runs an explicit concrete fallback effort on its route and keeps the session's auto thinking",
			primary: "auto",
			suffix: ":low",
			routeReasoning: Effort.Low,
		},
		{
			name: "clamps a fallback selector's explicit thinking level to the session effort ceiling",
			primary: Effort.Low,
			suffix: ":high",
			ceiling: Effort.Low,
		},
	])("$name", async ({ primary, suffix, routeReasoning, ceiling }) => {
		const { session, agent, requested } = h.fallback({
			chains: [`${CODEX}${suffix}`],
			roles: { default: `${SONNET}:${primary}` },
			session: { thinkingLevel: primary, thinkingLevelCeiling: ceiling },
			respond: { [SONNET]: [RATE_LIMITED] },
		});
		const reasoning: Array<Effort | undefined> = [];
		const scriptedStream = agent.streamFn;
		agent.streamFn = (model, context, options) => {
			reasoning.push(options?.reasoning);
			return scriptedStream(model, context, options);
		};

		await turn(session, "Recover with the configured fallback thinking");

		expect(requested).toEqual([SONNET, CODEX]);
		expect(session.isAutoThinking).toBe(primary === "auto");
		expect(session.configuredThinkingLevel()).toBe(primary);
		if (routeReasoning !== undefined) expect(reasoning.at(-1)).toBe(routeReasoning);
		if (ceiling) expect(session.thinkingLevel).toBe(ceiling);
	});

	it("skips usage fallbacks whose effort floor exceeds the session ceiling", async () => {
		const { session, requested } = h.fallback({
			chains: ["openrouter/deepseek/deepseek-v4-pro", MINI],
			settings: RESERVE_AUTO,
			session: { thinkingLevel: Effort.Low, thinkingLevelCeiling: Effort.Low },
		});
		const checks = depleteUsageOf(h, "claude-sonnet-4-5");

		await turn(session, "Use an effort-compatible fallback");

		// The incompatible fallback is never read. The compatible one is read by the run's route hook and by the
		// check before its call.
		expect(checks).toEqual(["claude-sonnet-4-5", "gpt-4o-mini", "gpt-4o-mini"]);
		expect(requested).toEqual([MINI]);
	});

	it("passes over a requested primary that cannot honor the session effort ceiling", async () => {
		const primary = "openrouter/deepseek/deepseek-v4-pro";
		const { session, requested } = h.fallback({
			model: primary,
			chains: { [primary]: [MINI] },
			session: {
				thinkingLevel: Effort.Low,
				thinkingLevelCeiling: Effort.Low,
			},
		});

		await turn(session, "Follow-up after the primary's credentials return");

		expect(requested).toEqual([MINI]);
		expect(sel(session.model!)).toBe(MINI);
	});

	it("accepts cached Ollama Cloud fallback selectors during startup validation", () => {
		const models = [catalogModel({ ...OLLAMA_CLOUD, id: "deepseek-v4-pro", contextWindow: 1_000_000 })];
		writeModelCache("ollama-cloud", Date.now(), models, true, "", path.join(h.tempDir.path(), "models.db"));
		const registry = new ModelRegistry(h.authStorage, path.join(h.tempDir.path(), "models.json"));

		const session = chainSession(h, registry, ["ollama-cloud/deepseek-v4-pro"]);

		expect(session.configWarnings).not.toContain(chainWarning("ollama-cloud/deepseek-v4-pro"));
	});

	// Cold cache: the provider contributes no models yet and its discovery is pending — the exact
	// state that made valid selectors look unknown (#10048).
	it.each([
		{ kind: "config-declared discovery", provider: { discovery: { type: "litellm" } }, hydrate: false },
		// LiteLLM's cache is keyed by credential, so its cold state is known only after hydration.
		{ kind: "catalog descriptor", provider: { apiKey: "sk-litellm-test" }, hydrate: true },
	])("suppresses unknown-model warnings for a cold-cache $kind provider", async ({ kind, provider, hydrate }) => {
		const config = await writeLitellmConfig(h.tempDir, `${kind}.json`, provider);
		const registry = new ModelRegistry(h.authStorage, config);
		if (hydrate) await registry.hydrateCredentialScopedModelCaches();
		expect(registry.find("litellm", "Qwen3.8-27B")).toBeUndefined();
		expect(registry.isProviderDiscoveryPending("litellm")).toBe(true);

		const session = chainSession(h, registry, LITELLM_CHAINS);
		await session.waitForIdle();

		expect(session.configWarnings.filter(warning => warning.includes("litellm/"))).toEqual([]);
	});

	it("defers warnings for a cached provider during refresh, then resolves supplied selectors and warns once for others", () =>
		withScratchAuth(async (dir, auth) => {
			const { registry, variantSelector, publishVariant } = await hydrateCopilotCacheWithoutVariant(dir, auth);
			expect(registry.getProviderDiscoveryState("github-copilot")?.status).toBe("cached");
			expect(registry.find("github-copilot", "gpt-5.3-codex-1m")).toBeUndefined();
			const unknown = chainWarning("github-copilot/no-such-model");
			// An embedder managing discovery itself never starts a background refresh, so nothing would lift a deferral.
			expect(chainSession(h, registry, ["github-copilot/no-such-model"]).configWarnings).toContain(unknown);

			publishVariant();
			const session = cliChainSession(h, registry, [variantSelector, "github-copilot/no-such-model"]);
			const warningsChanged = nextSessionEvent(session, "config_warnings_changed");
			expect(session.configWarnings).not.toContain(chainWarning(variantSelector));
			expect(session.configWarnings).not.toContain(unknown);
			await warningsChanged;

			expect(registry.find("github-copilot", "gpt-5.3-codex-1m")).toBeDefined();
			expect(session.configWarnings).not.toContain(chainWarning(variantSelector));
			expect(session.configWarnings.filter(message => message === unknown)).toHaveLength(1);
		}));

	it("defers unknown-model warnings for an authenticated special provider on a cold cache and resolves or warns once after online discovery settles", () =>
		withScratchAuth(async (dir, auth) => {
			auth.keys.setRuntime("openai-codex", "codex-startup-token");
			const discoveredId = "codex-discovery-only-model";
			const fetch = codexDiscoveryFetch(discoveredId);
			const registry = new ModelRegistry(auth, path.join(dir.path(), "models.yml"), { fetch });
			expect(registry.find("openai-codex", discoveredId)).toBeUndefined();
			expect(registry.getProviderDiscoveryState("openai-codex")?.status).toBe("idle");
			expect(registry.isProviderDiscoveryPending("openai-codex")).toBe(true);

			const resolved = `openai-codex/${discoveredId}:xhigh`;
			const unresolved = "openai-codex/no-such-codex-model";
			const session = cliChainSession(h, registry, [resolved, unresolved], "online-if-uncached");
			const warningsChanged = nextSessionEvent(session, "config_warnings_changed");
			expect(session.configWarnings).not.toContain(chainWarning(resolved));
			expect(session.configWarnings).not.toContain(chainWarning(unresolved));
			await warningsChanged;

			expect(registry.getProviderDiscoveryState("openai-codex")?.status).toBe("ok");
			expect(session.configWarnings).not.toContain(chainWarning(resolved));
			expect(session.configWarnings.filter(message => message === chainWarning(unresolved))).toHaveLength(1);
		}));

	it("does not overwrite completed special-provider discovery status during lazy composition", () =>
		withScratchAuth(async (dir, auth) => {
			const cacheDbPath = path.join(dir.path(), "models.db");
			const baseCodex = bundled("openai-codex/gpt-6.1-sol");
			writeModelCache(resolveModelCacheProviderId("openai-codex"), Date.now(), [baseCodex], true, "", cacheDbPath);
			auth.keys.setRuntime("openai-codex", "codex-startup-token");
			// No find("openai-codex", ...) before the refresh, so the startup cache stays lazy.
			const fetch = codexDiscoveryFetch("codex-lazy-discovery-model");
			const registry = new ModelRegistry(auth, path.join(dir.path(), "models.yml"), { fetch });
			await registry.refresh("online");

			expect(registry.getProviderDiscoveryState("openai-codex")?.status).toBe("ok");
			expect(registry.find("openai-codex", "codex-lazy-discovery-model")).toBeDefined();
			expect(registry.getProviderDiscoveryState("openai-codex")?.status).toBe("ok");
		}));

	it("does not defer unknown-model warnings for unauthenticated or disabled special model-manager providers", () =>
		withScratchAuth(async (dir, auth) => {
			const previousCodexToken = process.env.OPENAI_CODEX_OAUTH_TOKEN;
			delete process.env.OPENAI_CODEX_OAUTH_TOKEN;
			try {
				const unauthed = new ModelRegistry(auth, path.join(dir.path(), "models.yml"));
				expect(unauthed.find("openai-codex", "codex-discovery-only-model")).toBeUndefined();
				expect(unauthed.isProviderDiscoveryPending("openai-codex")).toBe(false);
				const selector = "openai-codex/codex-discovery-only-model:xhigh";
				expect(cliChainSession(h, unauthed, [selector]).configWarnings).toContain(chainWarning(selector));
				await unauthed.awaitInitialBackgroundRefresh();

				auth.keys.setRuntime("openai-codex", "codex-startup-token");
				const disabled = new ModelRegistry(auth, path.join(dir.path(), "disabled-models.yml"), {
					settings: Settings.isolated({ disabledProviders: ["openai-codex"] }),
				});
				// Force standard-cache materialization before checking pending state.
				disabled.getAll();
				expect(disabled.getAvailable().some(model => model.provider === "openai-codex")).toBe(false);
				expect(disabled.find("openai-codex", "codex-discovery-only-model")).toBeUndefined();
				expect(disabled.isProviderDiscoveryPending("openai-codex")).toBe(false);
			} finally {
				restoreEnvValue("OPENAI_CODEX_OAUTH_TOKEN", previousCodexToken);
			}
		}));

	it("defers unknown-model warnings for a cached special provider during refresh and warns at construction for an empty cache", () =>
		withScratchAuth(async (dir, auth) => {
			const baseCodex = bundled("openai-codex/gpt-6.1-sol");
			const discovered = { ...baseCodex, id: "codex-cached-later-model" };
			const cacheDbPath = path.join(dir.path(), "models.db");
			const writeCodexCache = (models: Model<Api>[]) =>
				writeModelCache(resolveModelCacheProviderId("openai-codex"), Date.now(), models, true, "", cacheDbPath);
			auth.keys.setRuntime("openai-codex", "codex-startup-token");
			const selector = `openai-codex/${discovered.id}:xhigh`;

			// A fresh authoritative row with zero models is settled, not pending.
			writeCodexCache([]);
			const emptyCache = new ModelRegistry(auth, path.join(dir.path(), "empty-models.yml"));
			expect(emptyCache.find("openai-codex", discovered.id)).toBeUndefined();
			expect(emptyCache.getProviderDiscoveryState("openai-codex")?.status).toBe("unavailable");
			expect(emptyCache.isProviderDiscoveryPending("openai-codex")).toBe(false);
			expect(chainSession(h, emptyCache, [selector]).configWarnings).toContain(chainWarning(selector));

			writeCodexCache([baseCodex]);
			const registry = new ModelRegistry(auth, path.join(dir.path(), "models.yml"));
			expect(registry.find("openai-codex", discovered.id)).toBeUndefined();
			expect(registry.getProviderDiscoveryState("openai-codex")?.status).toBe("cached");
			writeCodexCache([baseCodex, discovered]);
			const session = cliChainSession(h, registry, [selector]);
			expect(session.configWarnings).not.toContain(chainWarning(selector));
			await registry.awaitInitialBackgroundRefresh();
			await scheduler.wait(0);

			expect(registry.find("openai-codex", discovered.id)).toBeDefined();
			expect(session.configWarnings).not.toContain(chainWarning(selector));
		}));

	it("defers fallback warnings while a selector's provider discovery is pending, then surfaces them once settled", () => {
		const settings = Settings.isolated({ "retry.fallbackChains": LITELLM_CHAINS });
		const warnings: string[] = [];
		const collect = (message: string) => warnings.push(message);
		validateRetryFallbackChains(settings, h.registry, collect, {
			isDiscoveryPending: provider => provider === "litellm",
		});
		expect(warnings).toEqual([]);
		validateRetryFallbackChains(settings, h.registry, collect);
		expect(warnings).toEqual([
			"retry.fallbackChains key references unknown model: litellm/Qwen3.8-27B",
			"Fallback chain for model 'litellm/Qwen3.8-27B' references unknown model: litellm/Qwen3.8-27B-hetzner",
		]);
	});

	it("resolves awaitInitialBackgroundRefresh for a refresh started after the waiter is armed (#10048)", async () => {
		const config = await writeLitellmConfig(h.tempDir, "late-refresh-models.json", {
			discovery: { type: "litellm" },
		});
		const registry = new ModelRegistry(h.authStorage, config);
		const cancelled = new AbortController();
		const cancelledWaiter = registry.awaitInitialBackgroundRefresh(cancelled.signal);
		cancelled.abort();
		await cancelledWaiter;

		// The CLI starts background discovery only after the session (and this waiter) is constructed.
		let settled = false;
		const waiter = registry.awaitInitialBackgroundRefresh().then(() => {
			settled = true;
		});
		await scheduler.wait(10);
		expect(settled).toBe(false);
		registry.refreshInBackground("offline");
		await waiter;

		// Once settled, a fresh waiter resolves immediately.
		await registry.awaitInitialBackgroundRefresh();
	});

	it("rebinds the active model to its post-discovery same-selector window (#10488)", async () => {
		// Discovery caps the selector below the pre-discovery snapshot pinned at startup (cf. Copilot gpt-5.6-sol).
		h.authStorage.keys.setRuntime("ollama-cloud", "ollama-cloud-test-key");
		const models = [catalogModel({ ...OLLAMA_CLOUD, id: "deepseek-v4-tiered", contextWindow: 400_000 })];
		writeModelCache("ollama-cloud", Date.now(), models, true, "", path.join(h.tempDir.path(), "models.db"));
		const registry = new ModelRegistry(h.authStorage, path.join(h.tempDir.path(), "models.json"));
		const { session } = h.fallback({
			model: catalogModel({
				...OLLAMA_CLOUD,
				id: "deepseek-v4-tiered",
				contextWindow: 1_050_000,
				input: ["text", "image"],
			}),
			session: { modelRegistry: registry, rebindModelAfterDiscovery: true },
		});
		expect(session.model?.contextWindow).toBe(1_050_000);
		expect(session.getContextUsage()?.contextWindow).toBe(1_050_000);

		const modelChanged = nextSessionEvent(session, "model_changed");
		registry.refreshInBackground("offline");
		await modelChanged;

		expect(session.model?.id).toBe("deepseek-v4-tiered");
		expect(session.model?.contextWindow).toBe(400_000);
		expect(session.getContextUsage()?.contextWindow).toBe(400_000);
	});

<<<<<<< HEAD
	it("stops counting pass list prices when the active Stencil model moves to the free pool", async () => {
		const spec = {
			provider: "stencil",
			api: "openai-completions",
			id: "vendor/chat",
			baseUrl: "https://pass.example.test/v1",
			contextWindow: 128_000,
		} as const;
		const model = catalogModel({ ...spec, cost: { input: 1, output: 4, cacheRead: 0, cacheWrite: 0 } });
		vi.spyOn(h.registry, "find").mockReturnValue(catalogModel({ ...spec, pricingStatus: "free" }));
		const { session } = h.fallback({ model });
		await session.refreshScopedModels();
		expect(session.model).toMatchObject({ pricingStatus: "free", cost: { input: 0, output: 0 } });
	});

	it("revokes a pass speed on discovery even when the selected model and window stay the same", async () => {
		const model = catalogModel({
			provider: "stencil",
			api: "openai-responses",
			id: "openai/gpt-6.2-sol",
			baseUrl: "https://pass.example.test/v1",
			contextWindow: 128_000,
			serviceTiers: ["priority", "ultrafast"],
		});
		const { promise: discovered, resolve: settleDiscovery } = Promise.withResolvers<void>();
		vi.spyOn(h.registry, "awaitInitialBackgroundRefresh").mockReturnValue(discovered);
		vi.spyOn(h.registry, "find").mockReturnValue({ ...model, serviceTiers: ["priority"] });
		const { session } = h.fallback({
			model,
			session: { rebindModelAfterDiscovery: true, serviceTierByFamily: { openai: "ultrafast" } },
		});
		expect(session.isFastModeActive()).toBe(true);
		const changed = nextSessionEvent(session, "model_changed");
		settleDiscovery();
		await changed;
		expect(session.isFastModeActive()).toBe(false);
		expect(session.model && session.effectiveServiceTier(session.model)).toBeUndefined();
	});

	it("gains image input on discovery when a pinned context window hides every other change", async () => {
		const model = catalogModel({
			provider: "anthropic",
			id: "claude-test-vision",
			api: "anthropic-messages",
			baseUrl: "https://api.anthropic.com/v1",
			contextWindow: 500_000,
			input: ["text"],
		});
		const { promise: discovered, resolve: settleDiscovery } = Promise.withResolvers<void>();
		vi.spyOn(h.registry, "awaitInitialBackgroundRefresh").mockReturnValue(discovered);
		vi.spyOn(h.registry, "find").mockReturnValue({ ...model, input: ["text", "image"] });
		const { session } = h.fallback({ model, session: { rebindModelAfterDiscovery: true } });
		const changed = nextSessionEvent(session, "model_changed");
		settleDiscovery();
		await changed;
		expect(session.model?.input).toEqual(["text", "image"]);
	});

	it("gains image input when a local model's first response reveals it at an unchanged window", async () => {
		const model = catalogModel({
			provider: "llama.cpp",
			id: "local-vision",
			api: "openai-completions",
			baseUrl: "http://127.0.0.1:8080/v1",
			contextWindow: 32_000,
			input: ["text"],
		});
		vi.spyOn(h.registry, "hasLazyRuntimeMetadata").mockReturnValue(true);
		vi.spyOn(h.registry, "refreshSelectedModelMetadata").mockResolvedValue({ ...model, input: ["text", "image"] });
		const { session } = h.fallback({
			model,
			session: {
				sideStreamFn: async (requested, _context, options) => {
					await options?.onResponse?.({ status: 200, headers: {} }, requested);
					return gatedTextStream(requested, Promise.resolve(), "ok");
				},
			},
		});
		await session.runEphemeralTurn({ promptText: "Question?" });
		expect(session.model?.input).toEqual(["text", "image"]);
||||||| 571236a1085b
=======
	/** A registry for a gateway that lists `rows`, with no list stored: its models have the catalog's description. */
	async function gatewayRegistry(dir: TempDir, rows: Record<string, unknown>[]): Promise<ModelRegistry> {
		const gateway = "https://gateway.example/v1";
		const configPath = path.join(dir.path(), "models.json");
		// Built from parts so the repository's secret scan does not read the fixture as a credential.
		const providers = { anthropic: { baseUrl: gateway, ["api" + "Key"]: "gateway-key" } };
		await Bun.write(configPath, JSON.stringify({ providers }));
		const fetch: FetchImpl = async input =>
			String(input).startsWith(gateway) ? Response.json({ data: rows }) : new Response("", { status: 404 });
		return new ModelRegistry(h.authStorage, configPath, { fetch });
	}

	/** What a gateway's list can say of a model. */
	const describeModel = ({ contextWindow, maxTokens, input, reasoning, thinking }: Model<Api>) => ({
		contextWindow,
		maxTokens,
		input,
		reasoning,
		efforts: thinking?.efforts,
	});

	it.each<{
		says: string;
		row: Record<string, unknown>;
		takes: Partial<Pick<Model<Api>, "maxTokens" | "input" | "reasoning">> & { efforts?: readonly Effort[] };
	}>([
		{ says: "another output limit", row: { max_tokens: 8_192 }, takes: { maxTokens: 8_192 } },
		{ says: "other input types", row: { input_modalities: ["text"] }, takes: { input: ["text"] } },
		{
			says: "other reasoning levels",
			row: { supported_reasoning_levels: ["low", "high"] },
			takes: { efforts: [Effort.Low, Effort.High] },
		},
		{ says: "no reasoning", row: { supports_reasoning: false }, takes: { reasoning: false, efforts: undefined } },
		{ says: "nothing new", row: {}, takes: {} },
	])("takes $says from a gateway's first list when the context window stays the same", async ({ row, takes }) => {
		using dir = TempDir.createSync("@omp-first-list-");
		const registry = await gatewayRegistry(dir, [{ id: "claude-sonnet-4-5", max_input_tokens: 200_000, ...row }]);
		const model = registry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected the catalog's model in the registry");
		const before = describeModel(model);
		expect(before).toMatchObject({ contextWindow: 200_000, maxTokens: 64_000, input: ["text", "image"] });
		const sent: Model<Api>[] = [];
		const { session, events } = h.fallback({
			model,
			respond: requested => {
				sent.push(requested);
				return { content: ["ok"] };
			},
			session: { modelRegistry: registry, rebindModelAfterDiscovery: true },
		});

		registry.refreshInBackground();
		await registry.awaitInitialBackgroundRefresh();
		await turn(session);

		// Control: the list arrived and the registry has its description.
		const after = { ...before, ...takes };
		expect(describeModel(registry.find("anthropic", "claude-sonnet-4-5")!)).toEqual(after);
		expect(sent.map(describeModel)).toEqual([after]);
		expect(session.model && describeModel(session.model)).toEqual(after);
		expect(events("model_changed")).toHaveLength(Object.keys(takes).length > 0 ? 1 : 0);
	});

	it("takes the first list's description of a model that was picked while the startup model answered", async () => {
		using dir = TempDir.createSync("@omp-first-list-picked-");
		const registry = await gatewayRegistry(dir, [
			{ id: "claude-sonnet-4-5", max_input_tokens: 200_000 },
			{ id: "claude-haiku-4-5", max_input_tokens: 200_000, max_tokens: 8_192, input_modalities: ["text"] },
		]);
		const model = registry.find("anthropic", "claude-sonnet-4-5");
		const picked = registry.find("anthropic", "claude-haiku-4-5");
		if (!model || !picked) throw new Error("Expected the catalog's models in the registry");
		const before = describeModel(picked);
		expect(before).toMatchObject({ contextWindow: 200_000, maxTokens: 64_000, input: ["text", "image"] });

		const sent: Model<Api>[] = [];
		const answering = Promise.withResolvers<void>();
		const answer = new AssistantMessageEventStream();
		const { session } = h.fallback({
			model,
			respond: requested => {
				sent.push(requested);
				if (sent.length > 1) return { content: ["ok"] };
				answering.resolve();
				return answer;
			},
			session: { modelRegistry: registry, rebindModelAfterDiscovery: true },
		});
		const first = turn(session);
		await answering.promise;
		await session.setModel(picked);
		// Control: the startup model still answers when the list arrives.
		expect(session.model?.id).toBe("claude-sonnet-4-5");
		registry.refreshInBackground();
		await registry.awaitInitialBackgroundRefresh();
		answer.push({
			type: "done",
			reason: "stop",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "ok" }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: emptyUsage(),
				stopReason: "stop",
				timestamp: Date.now(),
			},
		});
		await first;
		await turn(session);

		expect(sent.map(({ id }) => id)).toEqual(["claude-sonnet-4-5", "claude-haiku-4-5"]);
		expect(describeModel(sent[1]!)).toEqual({ ...before, maxTokens: 8_192, input: ["text"] });
	});

	describe("a redirected endpoint's periodic refresh", () => {
		const PERIOD = 30 * 60 * 1000;
		/** A session on `model` that rebinds after discovery, as the CLI builds it. */
		const startSession = (registry: ModelRegistry, model: Model<Api> | undefined) => {
			if (!model) throw new Error("Expected the endpoint's model in the registry");
			const agent = new Agent({
				getApiKey: candidate => `${candidate.provider}-test-key`,
				initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
				streamFn: () => {
					throw new Error("Not exercised");
				},
			});
			return h.session({
				agent,
				settings: Settings.isolated({ "compaction.enabled": false }),
				modelRegistry: registry,
				rebindModelAfterDiscovery: true,
			});
		};
		/**
		 * Lands one periodic refresh and lets the session react to it. The first background refresh is
		 * the one the startup refinement (#10488) waits for, so each row lands an unchanged list first.
		 */
		const landPeriodicRefresh = async (registry: ModelRegistry) => {
			vi.advanceTimersByTime(PERIOD);
			await registry.awaitBackgroundRefresh();
			for (let turn = 0; turn < 20; turn++) await Promise.resolve();
		};
		/** Counts the session's `model_changed` events. */
		const countModelChanges = (active: AgentSession) => {
			const counter = { changes: 0 };
			active.subscribe(event => {
				if (event.type === "model_changed") counter.changes++;
			});
			return counter;
		};

		it("keeps the active model's description through a later periodic refresh until the next pick", async () => {
			using dir = TempDir.createSync("@omp-endpoint-roster-");
			const gateway = "https://gateway.example/v1";
			const configPath = path.join(dir.path(), "models.json");
			// Built from parts so the repository's secret scan does not read the fixture as a credential.
			const providers = { anthropic: { baseUrl: gateway, ["api" + "Key"]: "gateway-key" } };
			await Bun.write(configPath, JSON.stringify({ providers }));
			let contextLength = 150_000;
			const fetch: FetchImpl = async input =>
				String(input).startsWith(gateway)
					? Response.json({ data: [{ id: "claude-sonnet-4-5", max_input_tokens: contextLength }] })
					: new Response("", { status: 404 });
			vi.useFakeTimers();
			try {
				const registry = new ModelRegistry(h.authStorage, configPath, { fetch });
				await registry.refreshProvider("anthropic", "online");
				const active = startSession(registry, registry.find("anthropic", "claude-sonnet-4-5"));
				expect(active.model?.contextWindow).toBe(150_000);
				await landPeriodicRefresh(registry);
				const counter = countModelChanges(active);

				// A later list re-describes the model in the registry, not in the running session.
				contextLength = 120_000;
				await landPeriodicRefresh(registry);
				const refreshed = registry.find("anthropic", "claude-sonnet-4-5");
				expect(refreshed?.contextWindow).toBe(120_000);
				expect({ window: active.model?.contextWindow, changes: counter.changes }).toEqual({
					window: 150_000,
					changes: 0,
				});

				// The next pick takes the registry's current description.
				await active.setModel(refreshed!);
				expect(active.model?.contextWindow).toBe(120_000);
			} finally {
				vi.useRealTimers();
			}
		});

		it("follows a vendor-protocol entry's periodic refresh: a new model is listed, and the active model's window stays until the next pick", async () => {
			using dir = TempDir.createSync("@omp-endpoint-roster-");
			const gateway = "https://gateway.example/teams/claude";
			const configPath = path.join(dir.path(), "models.json");
			// Built from parts so the repository's secret scan does not read the fixture as a credential.
			const providers = {
				"claude-team": { api: "anthropic-messages", baseUrl: gateway, ["api" + "Key"]: "gateway-key" },
			};
			await Bun.write(configPath, JSON.stringify({ providers }));
			let rows: Array<Record<string, unknown>> = [{ id: "claude-sonnet-4-5", max_input_tokens: 150_000 }];
			const fetch: FetchImpl = async input =>
				String(input).startsWith(`${gateway}/v1/models`)
					? Response.json({ data: rows })
					: new Response("", { status: 404 });
			vi.useFakeTimers();
			try {
				const registry = new ModelRegistry(h.authStorage, configPath, { fetch });
				await registry.refreshProvider("claude-team", "online");
				const offered = () =>
					registry
						.getAvailable()
						.filter(model => model.provider === "claude-team")
						.map(model => model.id)
						.sort();
				expect(offered()).toEqual(["claude-sonnet-4-5"]);
				const active = startSession(registry, registry.find("claude-team", "claude-sonnet-4-5"));
				expect(active.model?.contextWindow).toBe(150_000);
				await landPeriodicRefresh(registry);
				const counter = countModelChanges(active);

				rows = [{ id: "claude-sonnet-4-5", max_input_tokens: 120_000 }, { id: "claude-opus-4-5" }];
				await landPeriodicRefresh(registry);
				expect(offered()).toEqual(["claude-opus-4-5", "claude-sonnet-4-5"]);
				expect(registry.find("claude-team", "claude-sonnet-4-5")?.contextWindow).toBe(120_000);
				expect({ window: active.model?.contextWindow, changes: counter.changes }).toEqual({
					window: 150_000,
					changes: 0,
				});
			} finally {
				vi.useRealTimers();
			}
		});

		it("keeps the active model when its endpoint lists it under the provider's prefix instead: that listing is another model", async () => {
			using dir = TempDir.createSync("@omp-endpoint-roster-");
			const gateway = "https://gateway.example/v1";
			const configPath = path.join(dir.path(), "models.json");
			// Built from parts so the repository's secret scan does not read the fixture as a credential.
			const providers = { openai: { baseUrl: gateway, ["api" + "Key"]: "gateway-key" } };
			await Bun.write(configPath, JSON.stringify({ providers }));
			let listedId = "gpt-5";
			const fetch: FetchImpl = async input =>
				String(input).startsWith(gateway)
					? Response.json({ data: [{ id: listedId }] })
					: new Response("", { status: 404 });
			vi.useFakeTimers();
			try {
				const registry = new ModelRegistry(h.authStorage, configPath, { fetch });
				await registry.refreshProvider("openai", "online");
				const active = startSession(registry, registry.find("openai", "gpt-5"));
				expect(active.model?.requestModelId ?? active.model?.id).toBe("gpt-5");

				// The endpoint now lists the model under the provider's prefix. That listing is a model of
				// its own, offered under its listed id; the active model is not re-described by it and is
				// still sent under its own id.
				listedId = "openai/gpt-5";
				await registry.refreshProvider("openai", "online");
				const listed = registry.find("openai", "openai/gpt-5");
				expect(listed && (listed.requestModelId ?? listed.id)).toBe("openai/gpt-5");
				expect(active.model?.id).toBe("gpt-5");
				expect(active.model?.requestModelId ?? active.model?.id).toBe("gpt-5");
			} finally {
				vi.useRealTimers();
			}
		});

		it("does not re-describe a running session when the endpoint's 30-minute refresh lands a new window", async () => {
			// A caller-supplied registry runs no startup background refresh, so the session's startup
			// refinement is still waiting when the roster's periodic pass runs. That pass is no startup
			// refresh and must not release it: the session keeps the window it started with.
			using dir = TempDir.createSync("@omp-endpoint-roster-");
			const gateway = "https://gateway.example/v1";
			const configPath = path.join(dir.path(), "models.json");
			// Built from parts so the repository's secret scan does not read the fixture as a credential.
			const providers = { anthropic: { baseUrl: gateway, ["api" + "Key"]: "gateway-key" } };
			await Bun.write(configPath, JSON.stringify({ providers }));
			let contextLength = 150_000;
			const fetch: FetchImpl = async input =>
				String(input).startsWith(gateway)
					? Response.json({ data: [{ id: "claude-sonnet-4-5", max_input_tokens: contextLength }] })
					: new Response("", { status: 404 });
			vi.useFakeTimers();
			try {
				const registry = new ModelRegistry(h.authStorage, configPath, { fetch });
				await registry.refreshProvider("anthropic", "online");
				const active = startSession(registry, registry.find("anthropic", "claude-sonnet-4-5"));
				expect(active.model?.contextWindow).toBe(150_000);

				contextLength = 120_000;
				vi.advanceTimersByTime(PERIOD);
				await registry.awaitBackgroundRefresh();
				for (let turn = 0; turn < 5; turn++) await Promise.resolve();
				// Control: the periodic pass ran and the registry has the new window.
				expect(registry.find("anthropic", "claude-sonnet-4-5")?.contextWindow).toBe(120_000);
				expect(active.model?.contextWindow).toBe(150_000);
			} finally {
				vi.useRealTimers();
			}
		});
>>>>>>> 899836acd5f0
	});

	it("keeps an upstream pin when the post-discovery rebind refreshes the window", async () => {
		const routedModel = (contextWindow: number, upstream?: string) =>
			catalogModel({
				id: "z-ai/glm-tiered",
				api: "openai-completions",
				provider: "openrouter",
				baseUrl: "https://openrouter.ai/api/v1",
				contextWindow,
				...(upstream ? { compat: { openRouterRouting: { only: [upstream] } } } : {}),
			});
		const { promise: discovered, resolve: settleDiscovery } = Promise.withResolvers<void>();
		vi.spyOn(h.registry, "awaitInitialBackgroundRefresh").mockReturnValue(discovered);
		vi.spyOn(h.registry, "find").mockReturnValue(routedModel(128_000));
		const { session } = h.fallback({
			model: routedModel(200_000, "cerebras"),
			session: { rebindModelAfterDiscovery: true },
		});

		const modelChanged = nextSessionEvent(session, "model_changed");
		settleDiscovery();
		await modelChanged;

		expect(session.model?.contextWindow).toBe(128_000);
		expect(session.model && formatModelStringWithRouting(session.model)).toBe("openrouter/z-ai/glm-tiered@cerebras");
	});

	it("surfaces an unresolved retired-key chain at construction without warning for valid model keys", () => {
		const warning = "retry.fallbackChains key references unknown model: nonexistent-provider/nonexistent-model";
		const chains = {
			"nonexistent-provider/nonexistent-model": [MINI, "openai/missing-model"],
			[MINI]: [GPT4O],
		};
		const session = chainSession(h, h.registry, chains);
		expect(session.configWarnings).toContain(warning);
		expect(session.configWarnings.filter(message => message.includes(MINI))).toEqual([]);
	});

	it.each([
		{ name: "an unresolved target", chain: [MINI, "openai/missing-model"] },
		{ name: "an empty chain", chain: [] },
	])(
		"surfaces deferred unknown chain-key warnings once for $name, with a config_warnings_changed event",
		({ chain }) => {
			const warning = "retry.fallbackChains key references unknown model: nonexistent-provider/nonexistent-model";
			const chains = { "nonexistent-provider/nonexistent-model": chain, [MINI]: [GPT4O] };
			const session = chainSession(h, h.registry, chains, true);
			const events = recordEvents(session);

			expect(session.configWarnings).not.toContain(warning);
			session.validateRetryFallbackChains();
			session.validateRetryFallbackChains();

			expect(session.configWarnings.filter(message => message === warning)).toHaveLength(1);
			expect(session.configWarnings.filter(message => message.includes(MINI))).toEqual([]);
			expect(events("config_warnings_changed")).toHaveLength(1);
		},
	);

	it("normalizes suppression by base selector, and a model refresh keeps it until its deadline", async () => {
		h.registry.suppressSelector("openai/gpt-4o:max", Date.now() + 60_000);
		for (const selector of ["openai/gpt-4o", "openai/gpt-4o:low", "openai/gpt-4o:xhigh", "openai/gpt-4o:max"]) {
			expect(h.registry.isSelectorSuppressed(selector)).toBe(true);
		}

		// A cooldown ends at its deadline only: a catalog refresh leaves it.
		await h.registry.refresh("offline");
		expect(h.registry.isSelectorSuppressed("openai/gpt-4o")).toBe(true);
	});

	it("auto-retries Gemini MALFORMED_FUNCTION_CALL after an unexecuted tool call", async () => {
		let toolExecutions = 0;
		const toolSchema = type({ value: type("string") });
		const tool: AgentTool<typeof toolSchema, { value: string }> = {
			name: "record",
			label: "Record",
			description: "Record a value",
			parameters: toolSchema,
			async execute(_toolCallId, params) {
				toolExecutions += 1;
				return { content: [{ type: "text", text: params.value }], details: params };
			},
		};
		const toolCall = { type: "toolCall", id: "malformed-call", name: "record", arguments: { value: "no" } } as const;
		const { session, requested, events } = h.fallback({
			model: GEMINI_1_5,
			settings: { "retry.maxRetries": 1 },
			agent: { state: { tools: [tool] } },
			session: { toolRegistry: registryOf([tool]) },
			respond: {
				[GEMINI_1_5]: [{ content: [toolCall], stopReason: "error", errorMessage: MALFORMED_FUNCTION_CALL }],
			},
		});

		await turn(session, "recover from Gemini malformed error");

		expect(requested).toEqual([GEMINI_1_5, GEMINI_1_5]);
		expect(toolExecutions).toBe(0);
		expect(events("auto_retry_start")).toHaveLength(1);
		expect(events("auto_retry_end")).toHaveLength(1);
		expect(session.agent.state.messages).toMatchObject([
			{ role: "user" },
			{ role: "assistant", errorMessage: MALFORMED_FUNCTION_CALL },
			{
				role: "toolResult",
				toolCallId: "malformed-call",
				details: { executed: false, source: "assistant_stop_error" },
			},
			{ role: "assistant", content: [{ type: "text", text: `ok:${GEMINI_1_5}` }] },
		]);
	});

	const TRANSCRIBED_CALL = "```call:default_api:read{i:Read call_frame.rs,path:src/call_frame.rs:215-320}```";
	it.each([
		{
			// The committed text vetoes the replay retry; the preserved-turn continuation carries the
			// failed turn plus the corrective reminder.
			name: "continues a Gemini MALFORMED_FUNCTION_CALL transcribed as text with a corrective reminder",
			reply: { content: [TRANSCRIBED_CALL], stopReason: "error" as const, errorMessage: MALFORMED_FUNCTION_CALL },
			retries: 0,
			request: [
				{ role: "user" },
				{ role: "assistant", content: [{ type: "text", text: TRANSCRIBED_CALL }] },
				{ role: "developer" },
			],
			reminder: ["malformed"],
			// The live turns keep the reminder as a custom continue-reminder message.
			live: [
				{ role: "user" },
				{ role: "assistant" },
				{ role: "custom", customType: CONTINUE_REMINDER_MESSAGE_TYPE },
				{ role: "assistant" },
			],
		},
		{
			name: "injects a corrective developer reminder when retrying a content-less MALFORMED_RESPONSE on the same model",
			reply: {
				content: [],
				stopReason: "error" as const,
				errorMessage: "Provider returned error (native_finish_reason: MALFORMED_RESPONSE); response ID: gen-1",
			},
			retries: 1,
			request: [{ role: "user" }, { role: "developer" }],
			reminder: ["malformed", "Attempt #1/1"],
			live: undefined,
		},
	])("$name", async ({ reply, retries, request, reminder, live }) => {
		const { session, contexts, events } = h.fallback({
			model: GEMINI_1_5,
			settings: { "retry.maxRetries": 1 },
			// agent-core's default converter drops developer messages; the CLI wires the coding-agent one.
			agent: { convertToLlm },
			respond: { [GEMINI_1_5]: [reply] },
		});

		await turn(session, "recover from a malformed response");

		expect(events("auto_retry_start")).toHaveLength(retries);
		expect(events("auto_retry_end")).toHaveLength(retries);
		expect(contexts).toHaveLength(2);
		expect(contexts[1].messages).toMatchObject(request);
		const text = developerText(contexts[1].messages.at(-1));
		for (const fragment of reminder) expect(text).toContain(fragment);
		if (live) expect(session.agent.state.messages).toMatchObject(live);
		expect(lastAssistant(session).content).toEqual([{ type: "text", text: `ok:${GEMINI_1_5}` }]);
	});

	it("retries a finish_reason error after partial text even when the failed tail was recreated mid-retry", async () => {
		// Issue #5382: a context rebuild can recreate the failed turn's message object between settle
		// and retry (fresh identity, same failed tail), so the identity-keyed removal misses. The
		// scheduled continue() then rejected the assistant tail before any provider request,
		// auto_retry_end never fired, and the in-flight prompt() hung behind the pending retryPromise.
		const errorMessage = "Provider returned error finish_reason";
		const { session, agent, requested, events } = h.fallback({
			model: MINI,
			settings: NO_FALLBACK_RETRY,
			respond: { [MINI]: [{ content: ["   "], stopReason: "error", errorMessage }] },
		});
		session.subscribe(event => {
			if (event.type !== "auto_retry_start") return;
			const messages = agent.state.messages;
			const tail = messages.at(-1);
			if (tail?.role !== "assistant" || tail.stopReason !== "error") return;
			agent.replaceMessages([...messages.slice(0, -1), { ...tail, timestamp: tail.timestamp + 1 }]);
		});

		const outcome = await Promise.race([
			session.prompt("recover after the failed tail is rebuilt").then(() => "completed" as const),
			scheduler.wait(3_000).then(() => "stuck" as const),
		]);

		expect(outcome).toBe("completed");
		expect(requested).toEqual([MINI, MINI]);
		expect(events("auto_retry_start")).toMatchObject([{ errorMessage }]);
		expect(events("auto_retry_end")).toEqual([expect.objectContaining({ success: true, attempt: 1 })]);
		expect(session.isRetrying).toBe(false);
		expect(session.agent.state.messages).toMatchObject([
			{ role: "user" },
			{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: `ok:${MINI}` }] },
		]);
	});

	describe("when a retry saga's session write throws", () => {
		// A saga annotates the attempts it retried on its way out (the give-up after an exhausted budget
		// and the close of a successful retry) by appending one entry_patch record
		// (`SessionManager.patchEntries`) after setting the markers on the live entries. Appends record their
		// own write failures instead of throwing, so the "record" rows inject a throw at that append, and the
		// "error-turn" rows inject one at the append of an empty error turn, to cover every exit. The saga
		// must close anyway and publish its auto_retry_end. Left open, prompt() hangs as in #5382,
		// `isStreaming` stays true, and every later message (an extension's wake-up) is queued as a steer
		// that never drains.
		const delivery = "DELIVERY-1 from an extension";

		it.each(SAGA_WRITE_FAILURES)("$name", async scenario => {
			// The only chain (the hard-error row) has no usable credential.
			const getApiKey = h.registry.getApiKey.bind(h.registry);
			vi.spyOn(h.registry, "getApiKey").mockImplementation((model, sessionId) =>
				model.provider === "openai" ? Promise.resolve(undefined) : getApiKey(model, sessionId),
			);
			const { session, sessionManager, requested, contexts, events } = h.fallback({
				chains: scenario.chains,
				settings: scenario.settings,
				// The coding-agent converter turns the extension message into model input.
				agent: { convertToLlm },
				respond: { [SONNET]: scenario.responses },
			});

			let failedWrites = 0;
			if (scenario.failingWrite === "record") {
				// The saga's record write sets the markers on the live entries, then appends the record: the throw
				// comes at that append, so the markers are set and no record lands.
				vi.spyOn(sessionManager, "patchEntries").mockImplementation(async patches => {
					for (const patch of patches) {
						const target = sessionManager.getEntry(patch.entryId);
						if (!target) throw new Error(`Expected session entry ${patch.entryId}`);
						setPatchedFields(target, patch);
					}
					sessionManager.notifyBodyMutated();
					failedWrites++;
					throw new Error("EACCES: permission denied, open 'session.jsonl'");
				});
			} else {
				let armed = scenario.failingWrite === "error-turn";
				session.subscribe(event => {
					if (
						event.type === "auto_retry_start" &&
						event.attempt >= (scenario.failingWrite === "error-turn-after-third-retry" ? 3 : 1)
					)
						armed = true;
				});
				const appendMessage = sessionManager.appendMessage.bind(sessionManager);
				vi.spyOn(sessionManager, "appendMessage").mockImplementation(message => {
					if (armed && message.role === "assistant" && message.stopReason === "error") {
						failedWrites++;
						throw new RangeError("Out of memory");
					}
					return appendMessage(message);
				});
			}

			await session.prompt("Fail, then settle the retry saga");

			expect(failedWrites).toBeGreaterThan(0);
			expect(session.isRetrying).toBe(false);
			expect(session.isStreaming).toBe(false);
			expect(events("auto_retry_end")).toEqual([expect.objectContaining(scenario.end)]);
			if (scenario.failingWrite === "record") {
				// The markers stay set on the live attempts although their record failed to land.
				expect(
					sessionManager
						.getEntries()
						.some(
							entry =>
								entry.type === "message" &&
								entry.message.role === "assistant" &&
								entry.message.retryRecovery !== undefined,
						),
				).toBe(true);
			}

			// A walk that ended the saga cooled the model it left; that cooldown has ended by the delivery.
			h.registry.clearSuppressedSelectors();
			const callsBeforeDelivery = requested.length;
			await session.sendCustomMessage(
				{ customType: "test-delivery", content: delivery, display: true, attribution: "agent" },
				{ deliverAs: "steer", triggerTurn: true },
			);
			await session.waitForIdle();
			expect(requested).toHaveLength(callsBeforeDelivery + 1);
			expect(JSON.stringify(contexts.at(-1)?.messages)).toContain(delivery);
			expect(lastAssistant(session).content).toEqual([{ type: "text", text: `ok:${SONNET}` }]);
		});
	});

	// `session.servingModel` is what the Agent Hub row reads. A fallback that errors on its first
	// request produced none of the session's work, so announcing it credits the primary's output to it.
	it("withholds the fallback selector until the target has served a turn", async () => {
		const { session, requested } = h.fallback({
			chains: [MINI],
			settings: {
				"retry.maxRetries": 1,
				// The primary still cools (45 to 75 s) when its fallback fails: past this bound the turn ends rather than wait.
				"retry.maxDelayMs": 1_000,
			},
			respond: (model, { attempt }) =>
				sel(model) === SONNET && attempt === 0 ? { content: ["primary did the work"] } : { throw: OVERLOADED_503 },
		});

		await turn(session, "Do the work on the primary");
		expect(session.servingModel).toEqual(servedBy(SONNET, false));

		await turn(session, "Fail over and die on the fallback");
		// Routing moved; attribution stayed with the model that produced the work.
		expect(sel(session.model!)).toBe(MINI);
		expect(requested).toContain(MINI);
		expect(session.servingModel).toEqual(servedBy(SONNET, false));
		// Attribution and routing belong to the session they were earned in. Every real switch mints a
		// new session id, so both drop, leaving only the model this session currently points at.
		vi.spyOn(session.sessionManager, "getSessionId").mockReturnValue("some-other-session");
		expect(session.servingModel).toEqual(servedBy(MINI, false));
	});

	it("carries an explicit pick beside the served attribution until the pick answers", async () => {
		const { session } = h.fallback({ chains: [MINI] });

		await turn(session, "Do the work on the primary");
		expect(session.servingModel).toEqual(servedBy(SONNET, false));

		// The user picks another model: the hub names it at once, still crediting the primary's work.
		await session.setModelTemporary(bundled(MINI));
		expect(session.servingModel).toMatchObject({
			selector: SONNET,
			isFallback: false,
			picked: { modelIdentity: MINI },
		});
		expect(session.servingModel).toBe(session.servingModel);

		await turn(session, "Answer on the pick");
		expect(session.servingModel?.picked).toBeUndefined();
		expect(session.servingModel).toMatchObject({ modelIdentity: MINI, isFallback: false });
	});

	it("reports the fallback selector once the target serves a turn and carries it across a fork", async () => {
		const dir = path.join(h.tempDir.path(), "fork");
		const { session, sessionManager } = h.fallback({
			chains: [MINI],
			respond: { [SONNET]: [{ throw: "rate limit exceeded retry-after-ms=60000" }] },
			session: { sessionManager: SessionManager.create(dir, dir) },
		});
		// Observers poll this per streaming event and render; before anything served it is computed,
		// so a fresh allocation per call would show up here.
		expect(session.servingModel).toBe(session.servingModel);

		await turn(session, "Fail over to a working fallback");
		expect(sel(session.model!)).toBe(MINI);
		expect(session.servingModel).toEqual(servedBy(MINI, true));

		const sessionIdBeforeFork = sessionManager.getSessionId();
		expect(await session.fork()).toBe(true);
		expect(sessionManager.getSessionId()).not.toBe(sessionIdBeforeFork);
		// A fork keeps running the same session, so the fallback's work is still this session's.
		expect(session.servingModel).toEqual(servedBy(MINI, true));
	});

	it("keeps attribution on a served fallback while the next candidate is unproven", async () => {
		const { session } = h.fallback({
			chains: [MINI, FLASH],
			settings: {
				"retry.maxRetries": 1,
				// Every route the second turn tries fails and cools for 5 minutes: past this bound the turn ends on the
				// cooldown stop instead of waiting for the soonest one.
				"retry.maxDelayMs": 1_000,
			},
			respond: (model, { attempt }) =>
				sel(model) === MINI && attempt === 0
					? { content: ["candidate A did the work"] }
					: { throw: OVERLOADED_503 },
		});

		await turn(session, "Fail over to candidate A");
		expect(session.servingModel).toEqual(servedBy(MINI, true));

		// `model_changed` fans out synchronously from inside the swap: the window where the incoming
		// candidate could inherit the previous one's proof.
		const servingAtModelChange: Array<ServingModel | undefined> = [];
		session.subscribe(event => {
			if (event.type === "model_changed") servingAtModelChange.push(session.servingModel);
		});
		await turn(session, "Advance to candidate B and die there");

		expect(sel(session.model!)).toBe(FLASH);
		expect(session.servingModel).toEqual(servedBy(MINI, true));
		expect(servingAtModelChange.length).toBeGreaterThan(0);
		for (const serving of servingAtModelChange) expect(serving?.selector).not.toBe(FLASH);
	});

	// A usage-aware fallback is applied before a request and never increments the retry counter, so
	// gating "served" on a retry saga hid it for the whole session.
	it("reports a usage-aware fallback selector without any retry saga", async () => {
		vi.spyOn(h.registry.authStorage.health, "model").mockImplementation(async provider =>
			provider === "anthropic"
				? {
						state: "depleted",
						accounts: [{ ...account(1, "depleted"), resetsAt: Date.parse("2030-01-02T03:04:05Z") }],
					}
				: { state: "healthy", accounts: [] },
		);
		const { session, sessionManager, requested, events } = h.fallback({
			chains: [MINI],
			settings: { "retry.usageAwareFallback": true },
		});

		await turn(session, "Work on the healthy model");

		expect(requested).toEqual([MINI]);
		const fallbacks = events("retry_fallback_applied");
		expect(fallbacks).toHaveLength(1);
		expect(fallbacks[0].reason).toMatch(/preflight/i);
		expect(fallbacks[0].reason).toMatch(/no request.*source model/i);
		expect(session.servingModel).toEqual(servedBy(MINI, true));
		// #13240: the transcript alone attributes the switch, with what the live event carried.
		const fallbackChange = sessionManager
			.getEntries()
			.find(entry => entry.type === "model_change" && entry.resolvedModelIsFallback === true);
		expect(fallbackChange).toMatchObject({
			model: MINI,
			fallback: { from: SONNET, trigger: "usage-preflight", reason: fallbacks[0].reason },
		});
	});

	it("returns to the model a usage fallback left once its usage reads healthy, even before its reported reset", async () => {
		const advance = frozenClock();
		const hour = 60 * 60_000;
		const firstReset = Date.now() + hour;
		let anthropic: ModelUsageHealth = {
			state: "depleted",
			accounts: [account(1, "depleted", { resetsAt: firstReset })],
		};
		vi.spyOn(h.registry.authStorage.health, "model").mockImplementation(async provider =>
			provider === "anthropic" ? anthropic : { state: "healthy", accounts: [] },
		);
		const { session, requested, events } = h.fallback({ chains: [MINI], settings: USAGE_AWARE });

		await turn(session, "Work on the fallback");
		expect(session.preferredModel).toEqual({ selector: SONNET, returns: true, resetsAt: firstReset });
		expect(events("retry_fallback_applied")[0].reason).toMatch(/returns to it once its usage recovers/);

		advance(hour);
		const secondReset = Date.now() + hour;
		anthropic = {
			state: "reserve",
			accounts: [account(1, "reserve", { remainingFraction: 0.05, resetsAt: secondReset })],
		};
		await turn(session, "Still inside the reserve after the reset");
		expect(session.preferredModel?.resetsAt).toBe(secondReset);

		anthropic = { state: "healthy", accounts: [account(1, "healthy", { remainingFraction: 0.9 })] };
		await turn(session, "Back on the preferred model");

		expect(requested).toEqual([MINI, MINI, SONNET]);
		expect(session.preferredModel).toBeUndefined();
		expect(session.servingModel).toEqual(servedBy(SONNET, false));
		expect(events("notice").map(event => event.message)).toEqual([`Back on ${SONNET}: its usage recovered.`]);
	});

	it("keeps the fallback model exactly once it is picked explicitly", async () => {
		const advance = frozenClock();
		let anthropic: ModelUsageHealth = { state: "depleted", accounts: [account(1, "depleted")] };
		vi.spyOn(h.registry.authStorage.health, "model").mockImplementation(async provider =>
			provider === "anthropic" ? anthropic : { state: "healthy", accounts: [] },
		);
		const { session, requested } = h.fallback({ chains: [MINI], settings: USAGE_AWARE });

		await turn(session, "Work on the fallback");
		await session.setModelTemporary(bundled(MINI));
		expect(session.preferredModel).toBeUndefined();
		advance(60 * 60_000);
		anthropic = { state: "healthy", accounts: [account(1, "healthy", { remainingFraction: 0.9 })] };
		await turn(session, "Stay on the picked model");

		expect(requested).toEqual([MINI, MINI]);
	});

	it("returns from a rate-limit fallback after its cooldown in a new session", async () => {
		const advance = frozenClock();
		const { session, requested } = h.fallback({
			chains: [HAIKU],
			settings: { ...COOLDOWN_REVERT, "retry.maxRetries": 1 },
			respond: (model, { attempt }) =>
				sel(model) === SONNET && attempt === 0 ? RATE_LIMITED : { content: ["answer"] },
		});
		await turn(session, "Fall back on a rate limit");
		await session.newSession();
		advance(60 * 60_000);
		await turn(session, "Back on the primary");
		expect(requested).toEqual([SONNET, HAIKU, SONNET]);
	});

	it("returns from a new session's fallback to its own model, not the previous session's", async () => {
		let depleted = "anthropic";
		vi.spyOn(h.registry.authStorage.health, "model").mockImplementation(async provider =>
			provider === depleted
				? { state: "depleted", accounts: [account(1, "depleted")] }
				: { state: "healthy", accounts: [] },
		);
		const { session, requested } = h.fallback({
			chains: { [SONNET]: [MINI], [MINI]: [HAIKU] },
			settings: USAGE_AWARE,
		});
		await turn(session, "Work on the fallback");
		await session.newSession();
		expect(session.preferredModel).toBeUndefined();
		depleted = "openai";
		await turn(session, "Fall back again");
		expect(session.preferredModel?.selector).toBe(MINI);
		depleted = "";
		await turn(session, "Return to this session's model");
		expect(requested).toEqual([MINI, HAIKU, MINI]);
	});

	it("keeps a usage fallback under the never revert policy", async () => {
		const advance = frozenClock();
		let anthropic: ModelUsageHealth = { state: "depleted", accounts: [account(1, "depleted")] };
		vi.spyOn(h.registry.authStorage.health, "model").mockImplementation(async provider =>
			provider === "anthropic" ? anthropic : { state: "healthy", accounts: [] },
		);
		const { session, requested } = h.fallback({
			chains: [MINI],
			settings: { ...USAGE_AWARE, "retry.fallbackRevertPolicy": "never" },
		});

		await turn(session, "Work on the fallback");
		expect(session.preferredModel).toEqual({ selector: SONNET, returns: false, resetsAt: undefined });
		advance(60 * 60_000);
		anthropic = { state: "healthy", accounts: [account(1, "healthy", { remainingFraction: 0.9 })] };
		await turn(session, "Stay on the fallback");

		expect(requested).toEqual([MINI, MINI]);
	});

	// A thinking-loop abort is a same-model resample signal, not a provider failure. It must not walk
	// `retry.fallbackChains` or park the selector on a cooldown (issue #8760).
	it("retries the same model on a thinking-loop error instead of switching via fallback", async () => {
		mockSchedulerWaitWithClock();
		const { session, requested, events } = h.fallback({
			chains: [MINI],
			settings: {
				"retry.baseDelayMs": 0,
				"retry.maxRetries": 2,
				"retry.modelFallback": true,
				"model.loopGuard.enabled": true,
			},
			respond: (model, { attempt }) =>
				attempt === 0 ? thinkingLoopErrorStream(model) : textStream(model, "Recovered on the same model."),
		});

		await turn(session, "Plan the ticket, then act");

		expect(requested).toEqual([SONNET, SONNET]);
		expect(sel(session.model!)).toBe(SONNET);
		expect(events("retry_fallback_applied")).toHaveLength(0);
		const retries = events("auto_retry_start");
		expect(retries).toHaveLength(1);
		expect(AIError.is(retries[0].errorId, AIError.Flag.ThinkingLoop)).toBe(true);
		expect(h.registry.isSelectorSuppressed(SONNET)).toBe(false);
		expect(lastAssistant(session).content).toEqual([{ type: "text", text: "Recovered on the same model." }]);
	});

	// A chain entry that is a different selector string for the request already failing is not a
	// switch: the retry budget must still bound attempts (it used to reset on every failure).
	const GLM_5 = "openrouter/z-ai/glm-5.2";
	it.each([
		{
			name: "does not reset the retry budget for a chain entry that resolves to the failing model",
			entry: "openrouter/glm-5.2",
			session: {},
		},
		{
			// `:high` clamps back to the `low` ceiling already in use: the same request.
			name: "treats a chain entry clamped back to the current effort as no switch",
			entry: "openrouter/glm-5.2:high",
			session: { thinkingLevel: Effort.Low, thinkingLevelCeiling: Effort.Low },
		},
	])("$name", async ({ entry, session: sessionOptions }) => {
		mockSchedulerWaitWithClock();
		const { session, requested } = h.fallback({
			model: GLM_5,
			roles: {},
			chains: { [GLM_5]: [entry] },
			settings: { "retry.maxRetries": 2 },
			respond: () => ({ throw: "500 upstream is unwell" }),
			session: sessionOptions,
		});

		await turn(session, "Fail on a route that cannot recover");

		expect(requested.length).toBeLessThanOrEqual(1 + 2);
		expect(requested.every(selector => selector === GLM_5)).toBe(true);
		expect(lastAssistant(session).stopReason).toBe("error");
	});

	it("still switches to the same model on a different upstream route", async () => {
		const routedPrimary = parseModelPattern("openrouter/z-ai/glm-4.7@cerebras", [
			bundled("openrouter/z-ai/glm-4.7"),
		]).model;
		if (!routedPrimary) throw new Error("Expected routed OpenRouter primary to resolve");
		const routes: string[] = [];
		mockSchedulerWaitWithClock();
		const { session } = h.fallback({
			model: routedPrimary,
			roles: { default: "openrouter/z-ai/glm-4.7@cerebras" },
			chains: ["openrouter/z-ai/glm-4.7@chutes"],
			settings: { "retry.maxRetries": 2 },
			respond: model => {
				const route = (model.compat as { openRouterRouting?: { only?: string[] } } | undefined)?.openRouterRouting
					?.only?.[0];
				const requested = `${sel(model)}${route ? `@${route}` : ""}`;
				routes.push(requested);
				return requested === "openrouter/z-ai/glm-4.7@cerebras"
					? { throw: "500 upstream is unwell" }
					: { content: [`ok:${requested}`] };
			},
		});

		await turn(session, "Fail over to another route of the same model");

		expect(routes).toContain("openrouter/z-ai/glm-4.7@chutes");
		expect(lastAssistant(session).stopReason).not.toBe("error");
	});
	describe("a continued run that the usage check refuses under fail-closed", () => {
		const { fallback } = h;
		const HARD_ERROR: MockResponse = { throw: "unrecoverable model quirk" };
		const DENIAL = "OAuth authentication is currently not allowed for this organization.";
		const ACCOUNT_POLICY_DENIAL: MockResponse = { stopReason: "error", errorMessage: DENIAL };
		const NO_ROUTE = `No model this turn can use may serve it: ${SONNET} and the models of its chain are passed over by the turn (spent usage, a usage reserve the policy keeps, a model the turn holds back), and none is cooling, so the turn ends without a request.`;
		const HARD_FAILURE = String(HARD_ERROR.throw);
		type Summary = [role: string, stopReason: string | null, errorMessage: string | null];
		const summary = (message: AgentMessage): Summary => [
			message.role,
			"stopReason" in message ? (message.stopReason ?? null) : null,
			"errorMessage" in message ? (message.errorMessage ?? null) : null,
		];

		/**
		 * Usage health that reports reserve for `reserveModelId` from its second read on. Its first read is the route
		 * choice after the primary's failure, which under `fail-closed` passes over a fallback at its reserve (sami
		 * 50581373): the account reaches the reserve after the walk chose the fallback, before the retry's own check.
		 */
		function spyReserveForModel(reserveModelId: string): void {
			let reads = 0;
			vi.spyOn(authStorage.health, "model").mockImplementation(async (_provider, options) =>
				usageHealthReport(options?.modelId === reserveModelId && reads++ > 0),
			);
		}

		/** What the session leaves from here on: its run and retry events, the state's messages, the file's message entries. */
		function observe(target: AgentSession, sessionManager: SessionManager) {
			const trace: string[] = [];
			target.subscribe(event => {
				if (event.type === "agent_start" || event.type === "auto_retry_start" || event.type === "auto_retry_end") {
					trace.push(event.type);
				}
			});
			return {
				trace,
				state: () => target.messages.map(summary),
				entries: () =>
					sessionManager.getEntries().flatMap(entry => (entry.type === "message" ? [summary(entry.message)] : [])),
			};
		}

		/** An extension whose `before_agent_start` handler appends a block, keeps the model and records each reason. */
		async function guideExtension(sessionManager: SessionManager, reasons: string[]): Promise<ExtensionRunner> {
			const runtime = new ExtensionRuntime();
			const extension = await loadExtensionFromFactory(
				pi => {
					pi.on("before_agent_start", event => {
						reasons.push(event.reason);
						return { systemPrompt: [...event.systemPrompt, "Guide."] };
					});
				},
				tempDir.path(),
				new EventBus(),
				runtime,
				"guide",
			);
			return new ExtensionRunner([extension], runtime, tempDir.path(), sessionManager, modelRegistry);
		}

		/** A user follow-up, as the queue holds it. */
		const userFollowUp = (): AgentMessage => ({
			role: "user",
			content: [{ type: "text", text: "A user follow-up" }],
			timestamp: Date.now(),
		});

		/** Queues a user follow-up as the agent's next run ends, after the loop's last read of the queue. */
		function queueUserFollowUpAtRunEnd(agent: Agent): void {
			const unsubscribe = agent.subscribe(event => {
				if (event.type !== "agent_end") return;
				unsubscribe();
				agent.followUp(userFollowUp());
			});
		}

		it.each([{ handler: "no before_agent_start handler" }, { handler: "a before_agent_start handler" }])(
			"refuses an automatic retry at its route boundary before any request, leaving no reply, with $handler",
			async ({ handler }) => {
				spyReserveForModel("gpt-4o-mini");
				const sessionManager = SessionManager.inMemory();
				const reasons: string[] = [];
				const extensionRunner =
					handler === "a before_agent_start handler" ? await guideExtension(sessionManager, reasons) : undefined;
				// The walk takes the chain's only fallback while its account is healthy; it reaches the reserve before the
				// retry's run chooses its route (see spyReserveForModel).
				const { session, requested, events } = fallback({
					chains: [MINI],
					settings: FAIL_CLOSED,
					respond: { [SONNET]: ACCOUNT_POLICY_DENIAL },
					session: { sessionManager, extensionRunner },
				});
				const seen = observe(session, sessionManager);

				await turn(session, "Fail on the primary");

				expect(requested).toEqual([SONNET]);
				// sami 50581373 and 7aa98165: the retry's run chooses its route once, at its boundary, through the router,
				// which under fail-closed admits no route at its reserve. The run starts and stops with the router's
				// `no_route` stop before any request; no route is installed, so no `retry_fallback_applied` is announced.
				expect(events("retry_fallback_applied").map(event => event.to)).toEqual([]);
				expect(seen.trace).toEqual(["agent_start", "auto_retry_start", "agent_start", "auto_retry_end"]);
				expect(events("auto_retry_end")).toMatchObject([{ success: false, finalError: NO_ROUTE }]);
				expect(session.lastRouteStop).toEqual({
					code: "no_route",
					reason: NO_ROUTE,
					route: SONNET,
					retryable: false,
				});
				expect(seen.state()).toEqual([["user", null, null]]);
				expect(seen.entries()).toEqual([
					["user", null, null],
					["assistant", "error", DENIAL],
				]);
				expect(reasons).toEqual(extensionRunner ? ["prompt"] : []);
			},
		);

		it("refuses an automatic retry at its route boundary and records a waiting user follow-up with the stop, with a before_agent_start handler", async () => {
			spyReserveForModel("gpt-4o-mini");
			const sessionManager = SessionManager.inMemory();
			const reasons: string[] = [];
			const extensionRunner = await guideExtension(sessionManager, reasons);
			const { session, requested, events, agent } = fallback({
				chains: [MINI],
				settings: FAIL_CLOSED,
				respond: { [SONNET]: ACCOUNT_POLICY_DENIAL },
				session: { sessionManager, extensionRunner },
			});
			const seen = observe(session, sessionManager);
			// sami 7aa98165 makes the old queued-follow-up assertion moot: a route stop records every waiting input
			// with the stopped run instead of leaving it to another run the same stop would end.
			queueUserFollowUpAtRunEnd(agent);

			await turn(session, "Fail on the primary");

			expect(requested).toEqual([SONNET]);
			expect(events("retry_fallback_applied").map(event => event.to)).toEqual([]);
			expect(seen.trace).toEqual(["agent_start", "auto_retry_start", "agent_start", "auto_retry_end"]);
			expect(events("auto_retry_end")).toMatchObject([{ success: false, finalError: NO_ROUTE }]);
			expect(session.lastRouteStop).toEqual({ code: "no_route", reason: NO_ROUTE, route: SONNET, retryable: false });
			expect(seen.state()).toEqual([
				["user", null, null],
				["user", null, null],
			]);
			expect(seen.entries()).toEqual([
				["user", null, null],
				["assistant", "error", DENIAL],
				["user", null, null],
			]);
			expect(reasons).toEqual(["prompt", "prompt"]);
			expect(agent.peekFollowUpQueue()).toHaveLength(0);
		});

		it("refuses an automatic retry after its turn's preparation ended at its route boundary, leaving no reply, with no before_agent_start handler", async () => {
			spyReserveForModel("gpt-4o-mini");
			const { session, sessionManager, settings, requested, events } = fallback({
				chains: [MINI],
				settings: { ...FAIL_CLOSED, "retry.enabled": false },
				respond: { [SONNET]: [HARD_ERROR, ACCOUNT_POLICY_DENIAL] },
			});
			await turn(session, "Fail without a retry");
			cfgRetryEnabled.override(settings, true);
			const seen = observe(session, sessionManager);

			// The manual retry ends its preparation before the automatic retry starts. sami 7aa98165 chooses the
			// route before that retry prepares a wake, and 50581373 refuses the newly reserved fallback there.
			const retryEnded = untilEvent(session, event => event.type === "auto_retry_end");
			expect(await session.retry()).toBe(true);
			await withTimeout(retryEnded, 4_000, "The retry did not end");
			await session.waitForIdle();

			expect(requested).toEqual([SONNET, SONNET]);
			expect(events("retry_fallback_applied").map(event => event.to)).toEqual([]);
			expect(seen.trace).toEqual(["agent_start", "auto_retry_start", "agent_start", "auto_retry_end"]);
			expect(events("auto_retry_end")).toMatchObject([{ success: false, finalError: NO_ROUTE }]);
			expect(session.lastRouteStop).toEqual({ code: "no_route", reason: NO_ROUTE, route: SONNET, retryable: false });
			expect(seen.state()).toEqual([["user", null, null]]);
			expect(seen.entries()).toEqual([
				["user", null, null],
				["assistant", "error", HARD_FAILURE],
				["assistant", "error", DENIAL],
			]);
		});

		it("refuses an automatic retry after its turn's preparation ended at its route boundary before its wake, with a before_agent_start handler", async () => {
			spyReserveForModel("gpt-4o-mini");
			const sessionManager = SessionManager.inMemory();
			const reasons: string[] = [];
			const extensionRunner = await guideExtension(sessionManager, reasons);
			const { session, settings, requested, events } = fallback({
				chains: [MINI],
				settings: { ...FAIL_CLOSED, "retry.enabled": false },
				respond: { [SONNET]: [HARD_ERROR, ACCOUNT_POLICY_DENIAL] },
				session: { sessionManager, extensionRunner },
			});
			await turn(session, "Fail without a retry");
			cfgRetryEnabled.override(settings, true);
			const seen = observe(session, sessionManager);

			const retryEnded = untilEvent(session, event => event.type === "auto_retry_end");
			expect(await session.retry()).toBe(true);
			await withTimeout(retryEnded, 4_000, "The retry did not end");
			await session.waitForIdle();

			// The old after-wake refusal is moot under sami 7aa98165/50581373: this route choice precedes the wake
			// and finds no admissible route, so it ends without preparing or sending another request.
			expect(requested).toEqual([SONNET, SONNET]);
			expect(reasons).toEqual(["prompt", "wake"]);
			expect(seen.trace).toEqual(["agent_start", "auto_retry_start", "agent_start", "auto_retry_end"]);
			expect(events("auto_retry_end")).toMatchObject([{ success: false, finalError: NO_ROUTE }]);
			expect(session.lastRouteStop).toEqual({ code: "no_route", reason: NO_ROUTE, route: SONNET, retryable: false });
			expect(seen.state()).toEqual([["user", null, null]]);
			expect(seen.entries()).toEqual([
				["user", null, null],
				["assistant", "error", HARD_FAILURE],
				["assistant", "error", DENIAL],
			]);
		});

		it("stops an automatic retry at its route boundary and records a waiting user follow-up with that stop", async () => {
			spyReserveForModel("gpt-4o-mini");
			const sessionManager = SessionManager.inMemory();
			const reasons: string[] = [];
			const extensionRunner = await guideExtension(sessionManager, reasons);
			const { session, settings, requested, agent, events } = fallback({
				chains: [MINI],
				settings: { ...FAIL_CLOSED, "retry.enabled": false },
				respond: { [SONNET]: [HARD_ERROR, ACCOUNT_POLICY_DENIAL] },
				session: { sessionManager, extensionRunner },
			});
			await turn(session, "Fail without a retry");
			cfgRetryEnabled.override(settings, true);
			const seen = observe(session, sessionManager);
			// Queued while the automatic retry the manual retry's failure schedules waits out its backoff, when no
			// drain can start.
			const unsubscribe = session.subscribe(event => {
				if (event.type !== "auto_retry_start") return;
				unsubscribe();
				agent.followUp(userFollowUp());
			});

			const retryEnded = untilEvent(session, event => event.type === "auto_retry_end");
			expect(await session.retry()).toBe(true);
			await withTimeout(retryEnded, 4_000, "The retry did not end");
			await session.waitForIdle();

			// sami 7aa98165 makes the old after-wake refusal/queued-follow-up assertions moot: the stopped run records
			// waiting input, without a request or another error reply. 50581373 passes over the reserved fallback.
			expect(requested).toEqual([SONNET, SONNET]);
			expect(reasons).toEqual(["prompt", "wake", "prompt"]);
			expect(seen.trace).toEqual(["agent_start", "auto_retry_start", "agent_start", "auto_retry_end"]);
			expect(events("auto_retry_end")).toMatchObject([{ success: false, finalError: NO_ROUTE }]);
			expect(session.lastRouteStop).toEqual({ code: "no_route", reason: NO_ROUTE, route: SONNET, retryable: false });
			expect(seen.state()).toEqual([
				["user", null, null],
				["user", null, null],
			]);
			expect(seen.entries().filter(([, stopReason]) => stopReason === "error")).toEqual([
				["assistant", "error", HARD_FAILURE],
				["assistant", "error", DENIAL],
			]);
			expect(seen.entries().at(-1)).toEqual(["user", null, null]);
			expect(agent.peekFollowUpQueue()).toHaveLength(0);
		});

		it("stops the drain after refusing a drain of agent-only follow-ups at the model call, after its wake, leaving the next follow-up queued", async () => {
			let useReserve = false;
			vi.spyOn(authStorage.health, "model").mockImplementation(async () => usageHealthReport(useReserve));
			const sessionManager = SessionManager.inMemory();
			const reasons: string[] = [];
			const extensionRunner = await guideExtension(sessionManager, reasons);
			const { session, requested, agent } = fallback({
				settings: FAIL_CLOSED,
				session: { sessionManager, extensionRunner },
			});
			await turn(session, "Answer once");
			const seen = observe(session, sessionManager);
			useReserve = true;

			// Two agent notes, one batch each. The first batch's wake could switch the model, so step 4 refuses its run;
			// the refusal holds the queue, so no drain delivers the second note and no second error turn appears.
			agent.followUp({
				role: "developer",
				content: [{ type: "text", text: "A first agent note" }],
				attribution: "agent",
				timestamp: Date.now(),
				synthetic: true,
			});
			await session.followUp("A second agent note", undefined, { synthetic: true });
			await session.waitForIdle();

			expect(requested).toEqual([SONNET]);
			expect(reasons).toEqual(["prompt", "wake"]);
			expect(seen.trace).toEqual(["agent_start"]);
			// sami c91f4bff accepts a dequeued batch only at provider start. Step 4 refuses before that boundary:
			// the first note is restored, not recorded, while the second remains queued.
			expect(seen.state().map(([role]) => role)).toEqual(["user", "assistant", "assistant"]);
			expect(seen.state().filter(([, stopReason]) => stopReason === "error")).toEqual([
				["assistant", "error", expect.stringContaining("Usage preflight blocked: ")],
			]);
			expect(seen.entries().filter(([, stopReason]) => stopReason === "error")).toHaveLength(1);
			expect(agent.peekFollowUpQueue()).toHaveLength(2);
		});

		it("refuses a continuation that an empty reply schedules inside the prompt's turn before it dispatches, leaving no turn", async () => {
			let useReserve = false;
			vi.spyOn(authStorage.health, "model").mockImplementation(async () => usageHealthReport(useReserve));
			const { session, sessionManager, requested } = fallback({
				settings: FAIL_CLOSED,
				respond: () => {
					// An empty reply schedules a continuation once it lands.
					useReserve = true;
					return { content: [], stopReason: "stop" };
				},
			});
			const seen = observe(session, sessionManager);

			await turn(session, "Retry the empty reply");

			expect(requested).toEqual([SONNET]);
			expect(seen.trace).toEqual(["agent_start"]);
			expect(seen.entries().filter(([, stopReason]) => stopReason === "error")).toEqual([]);
			expect(seen.state().filter(([, stopReason]) => stopReason === "error")).toEqual([]);
		});

		it("refuses a continuation that an empty reply schedules inside the prompt's turn before it dispatches, leaving no turn and a user follow-up queued, with a before_agent_start handler", async () => {
			let useReserve = false;
			vi.spyOn(authStorage.health, "model").mockImplementation(async () => usageHealthReport(useReserve));
			const sessionManager = SessionManager.inMemory();
			const reasons: string[] = [];
			const extensionRunner = await guideExtension(sessionManager, reasons);
			const { session, requested, agent } = fallback({
				settings: FAIL_CLOSED,
				respond: () => {
					// An empty reply schedules a continuation once it lands.
					useReserve = true;
					return { content: [], stopReason: "stop" };
				},
				session: { sessionManager, extensionRunner },
			});
			const seen = observe(session, sessionManager);
			// The continuation runs from its nudge, so its first request takes no follow-up: the open turn's
			// preparation governs it, and nothing can switch its model.
			queueUserFollowUpAtRunEnd(agent);

			await turn(session, "Retry the empty reply");

			expect(requested).toEqual([SONNET]);
			expect(reasons).toEqual(["prompt"]);
			expect(seen.trace).toEqual(["agent_start"]);
			expect(seen.entries().filter(([, stopReason]) => stopReason === "error")).toEqual([]);
			expect(seen.state().filter(([, stopReason]) => stopReason === "error")).toEqual([]);
			expect(agent.peekFollowUpQueue()).toHaveLength(1);
		});

		it("refuses a drain of agent-only follow-ups before it dispatches, leaving no turn, with no before_agent_start handler", async () => {
			let useReserve = false;
			vi.spyOn(authStorage.health, "model").mockImplementation(async () => usageHealthReport(useReserve));
			const { session, sessionManager, requested } = fallback({ settings: FAIL_CLOSED });
			await turn(session, "Answer once");
			const seen = observe(session, sessionManager);
			useReserve = true;

			// The drain delivers the agent's own note alone: no preparation of its can change the model.
			await session.followUp("An agent note", undefined, { synthetic: true });
			await session.waitForIdle();

			expect(requested).toEqual([SONNET]);
			expect(seen.trace).toEqual([]);
			expect(seen.entries().filter(([, stopReason]) => stopReason === "error")).toEqual([]);
			expect(seen.state().filter(([, stopReason]) => stopReason === "error")).toEqual([]);
		});

		it("refuses a drain of a user follow-up before it dispatches, leaving no turn and the follow-up queued, when nothing can switch the model", async () => {
			let useReserve = false;
			vi.spyOn(authStorage.health, "model").mockImplementation(async () => usageHealthReport(useReserve));
			const { session, sessionManager, requested, agent } = fallback({ settings: FAIL_CLOSED });
			await turn(session, "Answer once");
			const seen = observe(session, sessionManager);
			useReserve = true;

			// No before_agent_start handler and no prewalk move: the follow-up's preparation cannot change the model.
			await session.followUp("A user follow-up");
			await session.waitForIdle();

			expect(requested).toEqual([SONNET]);
			expect(seen.trace).toEqual([]);
			expect(seen.state().map(([role]) => role)).toEqual(["user", "assistant"]);
			expect(seen.entries().map(([role]) => role)).toEqual(["user", "assistant"]);
			expect(agent.peekFollowUpQueue()).toHaveLength(1);
		});

		it("refuses a drain of a user follow-up at step 4 after a first check that only holds, and keeps the queue blocked, when a before_agent_start handler that keeps the model could switch it", async () => {
			// Once armed: reserve for the drain's first check, healthy for the run's route choice, reserve at the model call.
			let armed = false;
			const reads: string[] = [];
			vi.spyOn(authStorage.health, "model").mockImplementation(async (_provider, options) => {
				if (!armed) return usageHealthReport(false);
				reads.push(String(options?.modelId));
				return usageHealthReport(reads.length !== 2);
			});
			const sessionManager = SessionManager.inMemory();
			const reasons: string[] = [];
			const extensionRunner = await guideExtension(sessionManager, reasons);
			const { session, requested, agent } = fallback({
				settings: FAIL_CLOSED,
				session: { sessionManager, extensionRunner },
			});
			await turn(session, "Answer once");
			const seen = observe(session, sessionManager);
			armed = true;

			// The handler could switch the model, so the drain's first check only holds before the dequeue: its reserve
			// answer neither refuses the run nor marks the route checked. The run's route hook admits the route, and step 4
			// checks it afresh after the first follow-up's preparation and refuses it: the run ends in one error turn,
			// "Usage preflight blocked: reserve reached for …". No request goes out, and the refusal blocks the queue as
			// 54e755b0's check does: no drain takes the second follow-up.
			await session.followUp("A first user follow-up");
			await session.followUp("A second user follow-up");
			await session.waitForIdle();

			expect(requested).toEqual([SONNET]);
			expect(reads).toEqual(["claude-sonnet-4-5", "claude-sonnet-4-5", "claude-sonnet-4-5"]);
			expect(reasons).toEqual(["prompt", "prompt"]);
			expect(seen.trace).toEqual(["agent_start"]);
			expect(seen.state().filter(([, stopReason]) => stopReason === "error")).toEqual([
				["assistant", "error", expect.stringContaining(`Usage preflight blocked: reserve reached for ${SONNET}`)],
			]);
			expect(seen.entries().filter(([, stopReason]) => stopReason === "error")).toHaveLength(1);
			expect(agent.peekFollowUpQueue()).toHaveLength(1);
		});
	});
});
