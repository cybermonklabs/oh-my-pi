/**
 * The retry walk compares a route with the API. When discovery moves the requested model to another API of the same
 * model while a run on the old API is going, a failure of that run leaves a route the requested model no longer
 * names: the walk goes to the requested model on its new API rather than answer that no other route can serve, and
 * the route it leaves holds no request on the new one. The failed turn's own route is read from the key the host
 * stamped on it (`isTurnOnRoute`), not from its provider and model id.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AnthropicFallbackCreditHandle, AssistantMessage } from "@oh-my-pi/pi-ai";
import { modelCallHoldReason, runInModelCallScope } from "@oh-my-pi/pi-ai/model-call-guard";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { Model, Usage } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry, type ModelRegistryOwner } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { formatModelStringWithRouting, servingRouteKey } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { installModelCooldownGuard } from "@oh-my-pi/pi-coding-agent/session/model-cooldown-guard";
import {
	keylessServing,
	ModelRouter,
	type RouteAnswer,
	type RouteCandidate,
} from "@oh-my-pi/pi-coding-agent/session/model-router";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionTools } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import { promptCacheModelKey } from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";
import {
	type RecoveryCompactionResult,
	TurnRecovery,
	type TurnRecoveryHost,
} from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { joinWorker, type RowHarness } from "../helpers/model-route-rows-thread";
import { GATEWAY, gatewaySessionOptions } from "../helpers/anthropic-gateway";
import { asGlobalFetch } from "../helpers/fetch-mock";

/** The key the gateway accepts, kept out of every `apiKey:` assignment the public leak check reads. */
function gatewayKey(): string {
	return "gateway-test-key";
}

/** A gateway that serves gpt-5.4 on OpenAI Responses. */
const RATE_LIMIT_MODELS_YML = `providers:
  openai:
    baseUrl: ${GATEWAY}
    api: openai-responses
    auth: apiKey
    apiKey: ${gatewayKey()}
    compat:
      statefulResponses: false
    models:
      - {id: gpt-5.4, name: GPT-5.4, reasoning: true, input: [text], contextWindow: 400000, maxTokens: 128000, cost: {input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 0}}
`;

function bundled(provider: string, id: string): Model {
	const model = getBundledModel(provider, id);
	if (!model) throw new Error(`Expected bundled model ${provider}/${id}`);
	return model;
}

const USAGE: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const TRANSIENT = "503 overloaded_error: provider returned error";

/**
 * A failed reply of `model`'s route; `wire` is the API its request went out on, `stamped` adds the host's key, and
 * `extra` replaces fields of the turn (another error, a refusal's credit handle).
 */
function failedTurn(
	model: Model,
	options: { wire?: AssistantMessage["api"]; stamped?: boolean; extra?: Partial<AssistantMessage> } = {},
): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: options.wire ?? model.api,
		provider: model.provider,
		model: model.id,
		usage: { ...USAGE },
		stopReason: "error",
		errorMessage: TRANSIENT,
		timestamp: Date.now(),
		...(options.stamped ? { promptCacheModelKey: promptCacheModelKey(model, undefined) } : {}),
		...options.extra,
	};
}

// gpt-5.4's catalog row is on OpenAI Responses; discovery moves it to chat completions under the same name.
const RESPONSES = bundled("openai", "gpt-5.4");
const COMPLETIONS = { ...RESPONSES, api: "openai-completions" } as Model;
// A fallback on another provider: the failed-turn check reads it when its window cannot hold the context.
const FALLBACK = bundled("anthropic", "claude-sonnet-4-5");
const FALLBACK_SELECTOR = `${FALLBACK.provider}/${FALLBACK.id}`;
// Kimi Code's catalog row is on chat completions; its requests go out on Anthropic messages (a wrapper transport).
const KIMI = bundled("kimi-code", "k3");
// A host's model resolver that serves gpt-5.4 on Anthropic messages, and the route the agent adopts for the row.
const onAnthropic = (model: Model): Model =>
	model.id === RESPONSES.id ? ({ ...model, api: "anthropic-messages" } as Model) : model;
const ADOPTED = onAnthropic(RESPONSES);
// Opus, a same-provider Anthropic model that cannot read Sonnet's signed thinking, and a model of another provider.
const SIBLING = bundled("anthropic", "claude-opus-4-5");
const THIRD = bundled("openai", "gpt-4o");

describe("the retry walk compares a route with the API", () => {
	let temp: TempDir | undefined;
	let auth: AuthStorage | undefined;

	afterEach(() => {
		auth?.close();
		auth = undefined;
		temp?.removeSync();
		temp = undefined;
	});

	/**
	 * A `TurnRecovery` whose session asks for `requested` while its run serves on `serving` (a run that started before
	 * discovery moved the requested model). `fits` answers the context-window check; `resolver` is the agent's model
	 * resolver (`Agent.resolveModel`). The router's answers and the session events are kept; `route.serving` is the
	 * model the run serves on, which a test moves.
	 */
	async function recoveryFor(options: {
		serving: Model;
		requested: Model;
		chains?: Record<string, string[]>;
		maxRetries?: number;
		fits?: (model: Model) => boolean;
		resolver?: (model: Model) => Model;
		settings?: Record<string, unknown>;
		messages?: AgentMessage[];
		/** The session's effort, which a candidate's spelling carries (`formatRetryFallbackSelector`). */
		thinkingLevel?: Effort;
	}): Promise<{
		recovery: TurnRecovery;
		router: ModelRouter;
		registry: ModelRegistry;
		answers: RouteAnswer<RouteCandidate>[];
		events: { type: string; to?: string }[];
		route: { serving: Model };
	}> {
		temp = TempDir.createSync("@pi-route-identity-retry-walk-");
		auth = await AuthStorage.create(temp.join("auth.db"));
		// `anthropic-relabelled` is a relabelled Anthropic endpoint a resolver serves a target on: its credential is
		// its own, as a choice now reads it (`ModelRouter.choose` probes the serving route's key).
		for (const provider of ["openai", "anthropic", "kimi-code", "anthropic-relabelled"]) {
			auth.keys.setRuntime(provider, "test-key");
		}
		const registry = new ModelRegistry(auth, temp.join("models.yml"), { settings: Settings.isolated() });
		const settings = Settings.isolated({
			"retry.baseDelayMs": 1,
			"retry.usageAwareFallback": false,
			"retry.fallbackChains": options.chains ?? {},
			...(options.maxRetries === undefined ? {} : { "retry.maxRetries": options.maxRetries }),
			...options.settings,
		});
		const router = new ModelRouter({ registry, settings });
		const answers: RouteAnswer<RouteCandidate>[] = [];
		const choose = router.choose.bind(router);
		router.choose = (async request => {
			const answer = await choose(request);
			answers.push(answer as RouteAnswer<RouteCandidate>);
			return answer;
		}) as typeof router.choose;
		const agentState: { messages: AgentMessage[] } = { messages: options.messages ?? [] };
		const fits = options.fits ?? (() => true);
		const resolver = options.resolver ?? ((model: Model) => model);
		const events: { type: string; to?: string }[] = [];
		const route = { serving: options.serving };
		const journal: SessionManager = {
			getLastModelChangeRole: () => undefined,
			getBranch: () => [],
			getBranchView: () => [],
			getSessionId: () => "test-session",
		} as never;
		const host: TurnRecoveryHost = {
			agent: {
				state: agentState,
				replaceMessages(next: AgentMessage[]) {
					agentState.messages = next;
				},
				resolveModel: resolver,
			} as never,
			sessionManager: journal,
			persistedAssistantEntryId: () => undefined,
			settings,
			modelRegistry: registry,
			configWarnings: [],
			model: () => route.serving,
			requestedModel: () => options.requested,
			modelRouter: () => router,
			contextFitsModel: model => fits(model),
			getContextUsage: () => undefined,
			textOutputCommitted: () => true,
			thinkingLevel: () => options.thinkingLevel,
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
			sendFromCommitted: () => Promise.reject(new Error("no request is built in this test")),
			emitSessionEvent: async event => {
				events.push(event as { type: string; to?: string });
			},
			scheduleAgentContinue: () => {},
			waitForSessionMessagePersistence: async () => {},
			appendSessionMessage: () => {},
			sessionMessageAlreadyPersisted: () => false,
			resolveActiveEditMode: () => "hashline",
			syncAfterModelChange: async () => {},
			resetCurrentResponsesProviderSession: () => {},
			maybeAutoRedeemReset: async () => ({ restored: false }),
			runAutoCompaction: async () => ({ continuationScheduled: false }) as RecoveryCompactionResult,
			shakeForRequestBodyReadTimeout: async () => false,
			withBashBranchTransition: <T>(operation: () => T): T => operation(),
		};
		return { recovery: new TurnRecovery(host, {}, journal), router, registry, answers, events, route };
	}

	/** The answer's route (`servingRouteKey`), or its kind when it names no model. */
	function routeOf(answer: RouteAnswer<RouteCandidate> | undefined): string | undefined {
		return answer?.kind === "model" ? servingRouteKey(answer.candidate.model) : answer?.kind;
	}

	// The chain layer names a route by its selector, so a fallback the configuration gives on another API of the serving
	// selector reaches the walk only when the candidate list keys a route by its API too. Two chains that name each
	// other put gpt-5.4's catalog row (Responses) after Sonnet, while the session serves gpt-5.4 on chat completions.
	describe("a configured fallback on another API of the serving selector", () => {
		const MUTUAL = {
			[`${RESPONSES.provider}/${RESPONSES.id}`]: [FALLBACK_SELECTOR],
			[FALLBACK_SELECTOR]: [`${RESPONSES.provider}/${RESPONSES.id}`],
		};
		/** Two chains that reach Sonnet twice: its route is named by one selector, so it stays one candidate. */
		const REPEATED = {
			[`${RESPONSES.provider}/${RESPONSES.id}`]: [FALLBACK_SELECTOR, `${SIBLING.provider}/${SIBLING.id}`],
			[`${SIBLING.provider}/${SIBLING.id}`]: [FALLBACK_SELECTOR],
		};

		/** Every candidate of a walk for `requested`, by its route (`servingRouteKey`), in the walk's order. */
		async function candidateRoutes(requested: Model, chains: Record<string, string[]>): Promise<string[]> {
			const { recovery } = await recoveryFor({ serving: requested, requested, chains });
			return recovery.routeCandidates(requested).map(candidate => servingRouteKey(candidate.model));
		}

		it("is a candidate of the walk", async () => {
			expect(await candidateRoutes(COMPLETIONS, MUTUAL)).toEqual([
				servingRouteKey(COMPLETIONS),
				servingRouteKey(FALLBACK),
				servingRouteKey(RESPONSES),
			]);
		});

		it("is one candidate when two chains name one route, as before (control)", async () => {
			expect(await candidateRoutes(RESPONSES, REPEATED)).toEqual([
				servingRouteKey(RESPONSES),
				servingRouteKey(FALLBACK),
				servingRouteKey(SIBLING),
			]);
		});

		it("is seen by the rate-limit precheck when it is the only route that can serve", async () => {
			const { recovery, registry } = await recoveryFor({
				serving: COMPLETIONS,
				requested: COMPLETIONS,
				chains: MUTUAL,
				settings: { "retry.rateLimitWalksChain": true },
			});
			// Sonnet cools, so the walk's only other route is gpt-5.4's catalog row on Responses.
			registry.suppressSelector(FALLBACK_SELECTOR, Date.now() + 600_000, "error: 503 overloaded");
			expect(recovery.hasRateLimitFallback(COMPLETIONS)).toBe(true);
		});

		it("is not seen by the rate-limit precheck when the chain names no other route (control)", async () => {
			const { recovery, registry } = await recoveryFor({
				serving: COMPLETIONS,
				requested: COMPLETIONS,
				chains: { [`${RESPONSES.provider}/${RESPONSES.id}`]: [FALLBACK_SELECTOR] },
				settings: { "retry.rateLimitWalksChain": true },
			});
			registry.suppressSelector(FALLBACK_SELECTOR, Date.now() + 600_000, "error: 503 overloaded");
			expect(recovery.hasRateLimitFallback(COMPLETIONS)).toBe(false);
		});

		it("serves the walk after a 503 on the serving route", async () => {
			const { recovery, registry, answers } = await recoveryFor({
				serving: COMPLETIONS,
				requested: COMPLETIONS,
				chains: MUTUAL,
				maxRetries: 0,
			});
			registry.suppressSelector(FALLBACK_SELECTOR, Date.now() + 600_000, "error: 503 overloaded");
			expect(await recovery.handleRetryableError(failedTurn(COMPLETIONS, { stamped: true }))).toBe(true);
			expect(routeOf(answers.at(-1))).toBe(servingRouteKey(RESPONSES));
		});

		// The window of a selector's two rows can differ (a discovery landing re-describes it), so the walk's
		// context-fit answers are per route: one row's answer is not the other's.
		it("holds the context when the serving route does not: a fallback that cannot hold it is passed over", async () => {
			const { recovery } = await recoveryFor({
				serving: COMPLETIONS,
				requested: COMPLETIONS,
				chains: MUTUAL,
				fits: model => model.api === RESPONSES.api,
			});
			const request = recovery.routeRequest(COMPLETIONS);
			const fallback = [...request.candidates].find(candidate => candidate.model.id === FALLBACK.id);
			if (!fallback) throw new Error(`Expected ${FALLBACK_SELECTOR} among the walk's candidates`);
			expect(request.excludes?.(fallback)).toBe(true);
		});

		it("keeps a fallback that cannot hold the context when no candidate holds it (control)", async () => {
			const { recovery } = await recoveryFor({
				serving: COMPLETIONS,
				requested: COMPLETIONS,
				chains: MUTUAL,
				fits: () => false,
			});
			const request = recovery.routeRequest(COMPLETIONS);
			const fallback = [...request.candidates].find(candidate => candidate.model.id === FALLBACK.id);
			if (!fallback) throw new Error(`Expected ${FALLBACK_SELECTOR} among the walk's candidates`);
			expect(request.excludes?.(fallback)).toBe(false);
		});
	});

	it("rechecks a cached fallback after setModelResolver moves it to another API", async () => {
		const agent = new Agent({ initialState: { model: RESPONSES } });
		const { recovery, registry } = await recoveryFor({
			serving: RESPONSES,
			requested: RESPONSES,
			chains: { [`${RESPONSES.provider}/${RESPONSES.id}`]: [FALLBACK_SELECTOR] },
			resolver: model => agent.resolveModel(model),
		});
		const fallbackRoute = () => {
			const candidate = recovery.routeCandidates(RESPONSES).find(row => row.model.id === FALLBACK.id);
			if (!candidate) throw new Error("Expected a fallback candidate");
			return servingRouteKey(candidate.serving ?? candidate.model);
		};
		const available = registry.getAvailable();
		const sameSelector = { ...FALLBACK, api: "openai-completions" } as Model;
		expect(formatModelStringWithRouting(sameSelector)).toBe(formatModelStringWithRouting(FALLBACK));
		expect(servingRouteKey(sameSelector)).not.toBe(servingRouteKey(FALLBACK));
		expect(fallbackRoute()).toBe(servingRouteKey(FALLBACK));
		agent.setModelResolver(model => (model.id === FALLBACK.id ? sameSelector : model));
		expect(agent.resolveModel(FALLBACK).api).toBe(sameSelector.api);
		expect(registry.getAvailable().find(model => model.id === FALLBACK.id)).toBe(
			available.find(model => model.id === FALLBACK.id),
		);
		expect(fallbackRoute()).toBe(servingRouteKey(sameSelector));
	});

	it("chooses the fallback after it moves off its cooling API without a selector change", async () => {
		const agent = new Agent({ initialState: { model: RESPONSES } });
		const { recovery, router } = await recoveryFor({
			serving: RESPONSES,
			requested: RESPONSES,
			chains: { [`${RESPONSES.provider}/${RESPONSES.id}`]: [FALLBACK_SELECTOR] },
			resolver: model => agent.resolveModel(model),
			settings: { "retry.maxDelayMs": 100 },
		});
		const newApi = { ...FALLBACK, api: "openai-completions" } as Model;
		const choose = () => router.chooseNow(recovery.routeRequest(RESPONSES));
		expect(formatModelStringWithRouting(newApi)).toBe(formatModelStringWithRouting(FALLBACK));
		expect(choose().kind).toBe("model");
		router.recordFailure(RESPONSES, { cause: "error", retryAfterMs: 60_000 });
		router.recordFailure(FALLBACK, { cause: "error", retryAfterMs: 60_000 });
		expect(choose().kind).toBe("blocked");
		expect(router.cooldown(newApi)).toBeUndefined();
		agent.setModelResolver(model => (model.id === FALLBACK.id ? newApi : model));
		const answer = choose();
		expect(answer.kind).toBe("model");
		if (answer.kind === "model") {
			expect(servingRouteKey(answer.candidate.serving ?? answer.candidate.model)).toBe(servingRouteKey(newApi));
		}
	});

	describe("a failure on the route the requested model left", () => {
		it.each([
			{ left: "no retry is left", maxRetries: 0 },
			{ left: "a same-model retry is left", maxRetries: undefined },
		])("walks to the requested model on its new API, and the next run serves it ($left)", async ({ maxRetries }) => {
			const { recovery, router, answers } = await recoveryFor({
				serving: RESPONSES,
				requested: COMPLETIONS,
				maxRetries,
			});
			expect(await recovery.handleRetryableError(failedTurn(RESPONSES, { stamped: true }))).toBe(true);
			// The walk asked the router, and the router answered the requested model on chat completions.
			expect(routeOf(answers.at(-1))).toBe(servingRouteKey(COMPLETIONS));
			// The session's next run asks the router the walk's own request (the agent's route hook): it serves there.
			const nextRun = await router.choose({ ...recovery.routeRequest(COMPLETIONS) });
			expect(routeOf(nextRun)).toBe(servingRouteKey(COMPLETIONS));
			// The walk holds back the route it left, Responses, and no other: a request for it passes it over. The report
			// names a held route without its API.
			const left = recovery.routeRequest(RESPONSES);
			expect([...left.candidates].map(candidate => left.excludes?.(candidate) === true)).toEqual([true]);
			expect(recovery.routeHolds().heldRoutes).toEqual([`${RESPONSES.provider}/${RESPONSES.id}`]);
		});

		// The same API under the same name is the failed route itself, also as another object (a catalog reload's row).
		it.each([
			{ requested: "the serving model", model: RESPONSES },
			{ requested: "a copy of the serving model's row", model: { ...RESPONSES } as Model },
		])("ends the turn when the requested model is $requested and no retry is left (control)", async ({ model }) => {
			const { recovery, answers } = await recoveryFor({ serving: RESPONSES, requested: model, maxRetries: 0 });
			expect(await recovery.handleRetryableError(failedTurn(RESPONSES, { stamped: true }))).toBe(false);
			expect(answers).toEqual([]);
		});
	});

	describe("the context-fit check reads the failed turn's route from its stamped key", () => {
		/** Whether the walk's request passes over the fallback, whose window cannot hold the context. */
		async function fallbackPassedOver(
			serving: Model,
			requested: Model,
			failed: AssistantMessage,
			resolver?: (model: Model) => Model,
		): Promise<boolean> {
			const { recovery } = await recoveryFor({
				serving,
				requested,
				chains: { [`${requested.provider}/${requested.id}`]: [FALLBACK_SELECTOR] },
				fits: model => model.provider !== FALLBACK.provider || model.id !== FALLBACK.id,
				resolver,
			});
			const request = recovery.routeRequest(requested, failed);
			const fallback = [...request.candidates].find(
				candidate => candidate.model.provider === FALLBACK.provider && candidate.model.id === FALLBACK.id,
			);
			if (!fallback) throw new Error(`Expected ${FALLBACK_SELECTOR} among the walk's candidates`);
			return request.excludes?.(fallback) === true;
		}

		it("passes over an unfit fallback when the requested model on another API holds the context", async () => {
			// The failed turn went out on Responses; the requested model on chat completions is another route that fits.
			expect(await fallbackPassedOver(RESPONSES, COMPLETIONS, failedTurn(RESPONSES, { stamped: true }))).toBe(true);
		});

		it("keeps an unfit fallback when the only route that holds the context is the failed one (control)", async () => {
			expect(await fallbackPassedOver(RESPONSES, RESPONSES, failedTurn(RESPONSES, { stamped: true }))).toBe(false);
		});

		// Kimi Code's reply records the wire API, Anthropic messages, under a chat-completions catalog row: its stamped key
		// still names the requested model's own route.
		it("keeps an unfit fallback when the failed turn is a wrapper transport's own route on its wire API (wrapper control)", async () => {
			const failed = failedTurn(KIMI, { wire: "anthropic-messages", stamped: true });
			expect(failed.api).not.toBe(KIMI.api);
			expect(await fallbackPassedOver(KIMI, KIMI, failed)).toBe(false);
		});

		it("keeps an unfit fallback when the requested model's route, as the agent adopts it, is the failed one (resolver control)", async () => {
			const failed = failedTurn(ADOPTED, { stamped: true });
			expect(await fallbackPassedOver(ADOPTED, RESPONSES, failed, onAnthropic)).toBe(false);
		});

		// The failed turn is stamped with the route the run sent on; a resolver set since then moves that row's own
		// route, so a candidate of the row is no longer the route the failure came from.
		it("passes over an unfit fallback when a resolver has moved the failed row's route since the failure", async () => {
			const failed = failedTurn(RESPONSES, { stamped: true });
			expect(await fallbackPassedOver(RESPONSES, RESPONSES, failed, onAnthropic)).toBe(true);
		});
	});

	// A resolver set while a run was going leaves that run on its route (`Agent.setModelResolver`), so the route the
	// failure came from is the catalog row's own while a run of that row would now go elsewhere. Every question about
	// where a request goes reads the adopted model, so the row is another route the walk may take.
	describe("a failure on a route a resolver has since moved the requested model off", () => {
		it("walks to the requested model on the route the resolver adopts, with no other candidate", async () => {
			const { recovery, answers } = await recoveryFor({
				serving: RESPONSES,
				requested: RESPONSES,
				resolver: onAnthropic,
				maxRetries: 0,
			});
			expect(await recovery.handleRetryableError(failedTurn(RESPONSES, { stamped: true }))).toBe(true);
			expect(routeOf(answers.at(-1))).toBe(servingRouteKey(RESPONSES));
		});

		it("ends the turn when the resolver leaves the requested model on the failed route (control)", async () => {
			const { recovery, answers } = await recoveryFor({
				serving: RESPONSES,
				requested: RESPONSES,
				resolver: model => model,
				maxRetries: 0,
			});
			expect(await recovery.handleRetryableError(failedTurn(RESPONSES, { stamped: true }))).toBe(false);
			expect(answers).toEqual([]);
		});

		it("tells the rate-limit precheck another route serves", async () => {
			const { recovery } = await recoveryFor({
				serving: RESPONSES,
				requested: RESPONSES,
				resolver: onAnthropic,
				settings: { "retry.rateLimitWalksChain": true },
			});
			expect(recovery.hasRateLimitFallback(RESPONSES)).toBe(true);
		});

		it("tells the rate-limit precheck nothing else serves while the resolver keeps the route (control)", async () => {
			const { recovery } = await recoveryFor({
				serving: RESPONSES,
				requested: RESPONSES,
				resolver: model => model,
				settings: { "retry.rateLimitWalksChain": true },
			});
			expect(recovery.hasRateLimitFallback(RESPONSES)).toBe(false);
		});
	});

	// A cooldown is the router's record, which the send guard reads before every request
	// (`model-cooldown-guard.ts`). A transient failure cools the serving route it came from and nothing else, so the
	// walk records the failed route whatever row it went to, and the row it chose still serves — through the agent's
	// resolver, which may adopt a catalog candidate onto another route before it sends.
	describe("a transient failure cools the failed route and leaves the route the walk chose", () => {
		const PRIMARY_SELECTOR = `${RESPONSES.provider}/${RESPONSES.id}`;
		const chains = { [PRIMARY_SELECTOR]: [FALLBACK_SELECTOR] };

		it("cools the failed route when the chosen fallback is adopted onto the failed selector", async () => {
			const { recovery, router, registry, answers } = await recoveryFor({
				serving: RESPONSES,
				requested: RESPONSES,
				resolver: model => (model.id === FALLBACK.id ? COMPLETIONS : model),
				chains,
				maxRetries: 0,
			});
			expect(await recovery.handleRetryableError(failedTurn(RESPONSES, { stamped: true }))).toBe(true);
			expect(routeOf(answers.at(-1))).toBe(servingRouteKey(FALLBACK));
			// The failed route cools; Sonnet's own route, and the chat-completions route it is adopted onto, do not.
			expect(registry.selectorSuppression(PRIMARY_SELECTOR, servingRouteKey(RESPONSES))).toBeDefined();
			expect(registry.selectorSuppression(PRIMARY_SELECTOR, servingRouteKey(COMPLETIONS))).toBeUndefined();
			expect(router.cooldown(FALLBACK, undefined, true, COMPLETIONS)).toBeUndefined();
		});

		it("cools the failed route when the chosen fallback keeps its own selector (control)", async () => {
			const { recovery, registry, answers } = await recoveryFor({
				serving: RESPONSES,
				requested: RESPONSES,
				resolver: model => model,
				chains,
				maxRetries: 0,
			});
			expect(await recovery.handleRetryableError(failedTurn(RESPONSES, { stamped: true }))).toBe(true);
			expect(routeOf(answers.at(-1))).toBe(servingRouteKey(FALLBACK));
			expect(registry.selectorSuppression(PRIMARY_SELECTOR, servingRouteKey(RESPONSES))).toBeDefined();
		});

		// The chosen candidate keeps the failed selector in the catalog, where the next choice screens it
		// (`ModelRouter.cooldownOf` reads the candidate's own route and its spelling), while the resolver sends it
		// elsewhere: the record holds the route the failure came from, so it holds no request of that candidate.
		it("serves the chosen candidate again when it keeps the failed selector in the catalog", async () => {
			const { recovery, router, registry, answers } = await recoveryFor({
				serving: RESPONSES,
				requested: RESPONSES,
				resolver: model => (model.id === RESPONSES.id ? FALLBACK : model),
				// The candidate's spelling carries the effort, so only its catalog route reads as the failed selector.
				thinkingLevel: Effort.High,
				maxRetries: 0,
			});
			expect(await recovery.handleRetryableError(failedTurn(RESPONSES, { stamped: true }))).toBe(true);
			// The walk chose the requested model's row, whose requests the resolver sends to Sonnet's route.
			expect(routeOf(answers.at(-1))).toBe(servingRouteKey(RESPONSES));
			expect(registry.selectorSuppression(PRIMARY_SELECTOR, servingRouteKey(RESPONSES))).toBeDefined();
			// The next choice screens that candidate by the same selector, and still serves it: its requests leave
			// from Sonnet's route, which the record does not hold.
			const next = await router.choose({ ...recovery.routeRequest(RESPONSES) });
			expect(routeOf(next)).toBe(servingRouteKey(RESPONSES));
		});
	});

	// A credential is a route's, not a name's: the same model on another API reaches another endpoint with its own
	// key. The preflight that decides whether a missing key ends the prompt passes over the keyless serving route
	// alone, so a sibling row that has a key still serves the next run.
	describe("the missing-key preflight passes over the keyless route, not the model's name", () => {
		// Two chains that name each other put gpt-5.4's catalog row behind Sonnet, so the walk reaches the sibling.
		const chains = {
			[`${RESPONSES.provider}/${RESPONSES.id}`]: [FALLBACK_SELECTOR],
			[FALLBACK_SELECTOR]: [`${RESPONSES.provider}/${RESPONSES.id}`],
		};

		/** Whether the preflight finds a route for a run whose serving route has no key; `keyed` names the rows that do. */
		async function servesWithoutKeyOf(keyless: Model, keyed: readonly Model[]): Promise<boolean> {
			const { recovery, registry } = await recoveryFor({
				serving: keyless,
				requested: keyless,
				chains,
				maxRetries: 0,
			});
			const routes = new Set(keyed.map(model => servingRouteKey(model)));
			vi.spyOn(registry, "getApiKey").mockImplementation(async model =>
				routes.has(servingRouteKey(model)) ? "test-key" : undefined,
			);
			return recovery.hasRouteWithoutKeyOf(keyless, new AbortController().signal);
		}

		it("serves the next run on the model's other API when only that row has a key", async () => {
			expect(await servesWithoutKeyOf(COMPLETIONS, [RESPONSES])).toBe(true);
		});

		it("reports the missing key when no row of any candidate has one (control)", async () => {
			expect(await servesWithoutKeyOf(COMPLETIONS, [])).toBe(false);
		});
	});

	// The window a candidate must hold the context in is its serving route's, the model the agent adopts for it.
	describe("the context-fit check measures the route the next run would send to", () => {
		const chains = {
			[`${RESPONSES.provider}/${RESPONSES.id}`]: [FALLBACK_SELECTOR, `${THIRD.provider}/${THIRD.id}`],
		};

		/** Whether the walk's request passes over Sonnet, which the resolver serves on chat completions. */
		async function sonnetPassedOver(fits: (model: Model) => boolean): Promise<boolean> {
			const { recovery } = await recoveryFor({
				serving: RESPONSES,
				requested: RESPONSES,
				resolver: model => (model.id === FALLBACK.id ? COMPLETIONS : model),
				chains,
				fits,
			});
			const request = recovery.routeRequest(RESPONSES);
			const sonnet = [...request.candidates].find(candidate => candidate.model.id === FALLBACK.id);
			if (!sonnet) throw new Error(`Expected ${FALLBACK_SELECTOR} among the walk's candidates`);
			return request.excludes?.(sonnet) === true;
		}

		it("passes over a candidate whose adopted route cannot hold the context", async () => {
			// Sonnet's catalog row holds the context; the chat-completions route the resolver serves it on does not.
			expect(await sonnetPassedOver(model => model.api !== COMPLETIONS.api)).toBe(true);
		});

		it("keeps it when no other candidate holds the context either (control)", async () => {
			expect(await sonnetPassedOver(() => false)).toBe(false);
		});
	});

	// A host's model resolver (`Agent.resolveModel`) serves gpt-5.4 on Anthropic messages: the requested model's route is
	// the one the agent adopts, and a failure there leaves that route.
	describe("a failure on the route the agent adopts for the requested model", () => {
		const chains = { [`${RESPONSES.provider}/${RESPONSES.id}`]: [FALLBACK_SELECTOR] };

		it("ends the turn when no retry is left and no other route serves (resolver control)", async () => {
			const { recovery, answers } = await recoveryFor({
				serving: ADOPTED,
				requested: RESPONSES,
				resolver: onAnthropic,
				maxRetries: 0,
			});
			expect(await recovery.handleRetryableError(failedTurn(ADOPTED, { stamped: true }))).toBe(false);
			expect(answers).toEqual([]);
		});

		it("walks past the requested model to the fallback, holds the adopted route back, and lets the next walk go back to it", async () => {
			const { recovery, answers, route } = await recoveryFor({
				serving: ADOPTED,
				requested: RESPONSES,
				resolver: onAnthropic,
				maxRetries: 0,
				chains,
			});
			expect(await recovery.handleRetryableError(failedTurn(ADOPTED, { stamped: true }))).toBe(true);
			expect(routeOf(answers.at(-1))).toBe(servingRouteKey(FALLBACK));
			// Until the next walk, a request for the requested model passes it over: its adopted route is held.
			const held = recovery.routeRequest(RESPONSES);
			expect([...held.candidates].map(candidate => held.excludes?.(candidate) === true)).toEqual([true, false]);
			// The fallback fails too: the next walk may go back to the requested model, which waits for its cooldown.
			route.serving = FALLBACK;
			expect(await recovery.handleRetryableError(failedTurn(FALLBACK))).toBe(true);
			expect(routeOf(answers.at(-1))).toBe("wait");
		});

		it("holds back a same-provider Anthropic model by the route the agent adopts for it while the signer is retried", async () => {
			// The resolver serves Opus on chat completions; Sonnet signed the replayed thinking and is retried.
			const signed: AssistantMessage = {
				...failedTurn(FALLBACK),
				content: [
					{ type: "thinking", thinking: "Signed Sonnet reasoning.", thinkingSignature: "sonnet-signature" },
					{ type: "text", text: "Seeded turn" },
				],
				stopReason: "stop",
				errorMessage: undefined,
			};
			const { recovery, answers } = await recoveryFor({
				serving: FALLBACK,
				requested: FALLBACK,
				resolver: model => (model.id === SIBLING.id ? ({ ...model, api: "openai-completions" } as Model) : model),
				messages: [signed],
				chains: { [FALLBACK_SELECTOR]: [`${SIBLING.provider}/${SIBLING.id}`, `${THIRD.provider}/${THIRD.id}`] },
			});
			expect(await recovery.handleRetryableError(failedTurn(FALLBACK))).toBe(true);
			expect(routeOf(answers.at(-1))).toBe(servingRouteKey(THIRD));
			const request = recovery.routeRequest(FALLBACK);
			const sibling = [...request.candidates].find(candidate => candidate.model.id === SIBLING.id);
			if (!sibling) throw new Error("Expected Opus among the walk's candidates");
			expect(request.excludes?.(sibling)).toBe(true);
		});
	});

	// `retry.rateLimitWalksChain`: with another route now, a request asks the provider not to resend a 429.
	describe("a rate limit on the serving route reaches the walk after one request when another route serves", () => {
		const walks = { "retry.rateLimitWalksChain": true };

		it("does when the requested model is on another API of the serving model", async () => {
			const { recovery } = await recoveryFor({ serving: RESPONSES, requested: COMPLETIONS, settings: walks });
			expect(recovery.hasRateLimitFallback(RESPONSES)).toBe(true);
		});

		it("does not when the requested model is the serving route (control)", async () => {
			const { recovery } = await recoveryFor({ serving: RESPONSES, requested: RESPONSES, settings: walks });
			expect(recovery.hasRateLimitFallback(RESPONSES)).toBe(false);
		});

		it("does not when the agent adopts the requested model on the serving route (resolver control)", async () => {
			const { recovery } = await recoveryFor({
				serving: RESPONSES,
				requested: COMPLETIONS,
				resolver: model => (model.id === RESPONSES.id ? RESPONSES : model),
				settings: walks,
			});
			expect(recovery.hasRateLimitFallback(RESPONSES)).toBe(false);
		});
	});

	// The serving route is the agent's adopted model; the requested model is a catalog model.
	describe("the fallback attribution compares the serving route with the requested model's route", () => {
		/** A resolver that serves the fallback on gpt-5.4's chat-completions route: the primary's model, another API. */
		const fallbackOnPrimary = (model: Model): Model => (model.id === FALLBACK.id ? COMPLETIONS : model);
		/** A resolver that serves gpt-5.4 on chat completions: the requested model's own route. */
		const primaryOnCompletions = (model: Model): Model => (model.id === RESPONSES.id ? COMPLETIONS : model);
		const applied = (events: { type: string; to?: string }[]) =>
			events.filter(event => event.type === "retry_fallback_applied").map(event => event.to);
		const PRIMARY_ROUTE = `${RESPONSES.provider}/${RESPONSES.id}`;

		it("attributes an installed route on the primary's model and another API, the fallback's, as a fallback", async () => {
			const { recovery, events } = await recoveryFor({
				serving: COMPLETIONS,
				requested: RESPONSES,
				resolver: fallbackOnPrimary,
			});
			await recovery.onRouteInstalled(RESPONSES, COMPLETIONS, RESPONSES, () => true);
			expect(applied(events)).toEqual([PRIMARY_ROUTE]);
		});

		it("attributes a kept route on the primary's model and another API, the fallback's, as a fallback", async () => {
			const { recovery, events } = await recoveryFor({
				serving: COMPLETIONS,
				requested: RESPONSES,
				resolver: fallbackOnPrimary,
			});
			await recovery.onRouteKept(COMPLETIONS, RESPONSES);
			expect(applied(events)).toEqual([PRIMARY_ROUTE]);
		});

		it("attributes no fallback to an installed route the agent adopts for the requested model (resolver control)", async () => {
			const { recovery, events } = await recoveryFor({
				serving: COMPLETIONS,
				requested: RESPONSES,
				resolver: primaryOnCompletions,
			});
			await recovery.onRouteInstalled(FALLBACK, COMPLETIONS, RESPONSES, () => true);
			expect(applied(events)).toEqual([]);
		});

		it("attributes no fallback to a kept route the agent adopts for the requested model (resolver control)", async () => {
			const { recovery, events } = await recoveryFor({
				serving: COMPLETIONS,
				requested: RESPONSES,
				resolver: primaryOnCompletions,
			});
			await recovery.onRouteKept(COMPLETIONS, RESPONSES);
			expect(applied(events)).toEqual([]);
		});

		it("ends the fallback the session served on at a kept route the agent adopts for the requested model (resolver control)", async () => {
			const { recovery, events } = await recoveryFor({
				serving: FALLBACK,
				requested: RESPONSES,
				resolver: primaryOnCompletions,
			});
			await recovery.onRouteInstalled(RESPONSES, FALLBACK, RESPONSES, () => true);
			expect(applied(events)).toEqual([FALLBACK_SELECTOR]);
			expect(recovery.snapshotRetryFallbackState().routedFallback).toBeDefined();
			await recovery.onRouteKept(COMPLETIONS, RESPONSES);
			expect(applied(events)).toEqual([FALLBACK_SELECTOR]);
			expect(recovery.snapshotRetryFallbackState()).toMatchObject({
				fallbackRoutedFor: undefined,
				routedFallback: undefined,
			});
		});
	});

	// A cooldown is the router's record of a route's name, which every row of the model shares, so a switch to another
	// row of the failed model records none. What the failure says decides: a usage limit the account spent holds for
	// every row, so the walk records it whatever row it chose, as the advisor's walk does (`modelWideFailure`).
	describe("a usage limit on the serving route records a cooldown whatever row the walk chose", () => {
		const PRIMARY_SELECTOR = `${RESPONSES.provider}/${RESPONSES.id}`;
		const MUTUAL = {
			[PRIMARY_SELECTOR]: [FALLBACK_SELECTOR],
			[FALLBACK_SELECTOR]: [PRIMARY_SELECTOR],
		};
		const usageLimit = {
			errorStatus: 429,
			errorMessage: "429 usage_limit_reached: Weekly limit reached, retry-after-ms=1000",
		} satisfies Partial<AssistantMessage>;

		/**
		 * Walks a usage limit on `serving`; answers the route the walk chose and the record of the failed selector.
		 * `coolFallback` cools Sonnet first, so the walk reaches the failed model's other row behind it.
		 */
		async function walkAfterUsageLimit(options: {
			serving: Model;
			requested: Model;
			chains: Record<string, string[]>;
			coolFallback?: boolean;
		}) {
			const { recovery, registry, answers } = await recoveryFor({ ...options, maxRetries: 0 });
			if (options.coolFallback) {
				registry.suppressSelector(FALLBACK_SELECTOR, Date.now() + 600_000, "error: 503 overloaded");
			}
			expect(await recovery.handleRetryableError(failedTurn(options.serving, { extra: usageLimit }))).toBe(true);
			return { chose: routeOf(answers.at(-1)), recorded: registry.selectorSuppression(PRIMARY_SELECTOR) };
		}

		it("records it when the walk serves the failed model's other row", async () => {
			const { chose, recorded } = await walkAfterUsageLimit({
				serving: COMPLETIONS,
				requested: COMPLETIONS,
				chains: MUTUAL,
				coolFallback: true,
			});
			expect(chose).toBe(servingRouteKey(RESPONSES));
			expect(recorded).toBeDefined();
		});

		it("records it when the walk serves the row the requested model moved to", async () => {
			const { chose, recorded } = await walkAfterUsageLimit({
				serving: RESPONSES,
				requested: COMPLETIONS,
				chains: {},
			});
			expect(chose).toBe(servingRouteKey(COMPLETIONS));
			expect(recorded).toBeDefined();
		});

		it("records it when the walk serves another selector (control)", async () => {
			const { chose, recorded } = await walkAfterUsageLimit({
				serving: COMPLETIONS,
				requested: COMPLETIONS,
				chains: { [PRIMARY_SELECTOR]: [FALLBACK_SELECTOR] },
			});
			expect(chose).toBe(servingRouteKey(FALLBACK));
			expect(recorded).toBeDefined();
		});

		it("cools only the failed row for a transient failure the walk answers with the model's other row", async () => {
			const { recovery, registry, answers } = await recoveryFor({
				serving: COMPLETIONS,
				requested: COMPLETIONS,
				chains: MUTUAL,
				maxRetries: 0,
			});
			registry.suppressSelector(FALLBACK_SELECTOR, Date.now() + 600_000, "error: 503 overloaded");
			expect(await recovery.handleRetryableError(failedTurn(COMPLETIONS))).toBe(true);
			expect(routeOf(answers.at(-1))).toBe(servingRouteKey(RESPONSES));
			// The row that failed waits; the row the walk went to, the same model on its catalog API, serves.
			expect(registry.selectorSuppression(PRIMARY_SELECTOR, servingRouteKey(COMPLETIONS))).toBeDefined();
			expect(registry.selectorSuppression(PRIMARY_SELECTOR, servingRouteKey(RESPONSES))).toBeUndefined();
		});
	});

	// A refusal's fallback credit is queued for the catalog candidate the walk chose, under the catalog policy of the
	// refused model (`canRedeem`: the Anthropic Messages API, the refused model's provider, a permitted model id, and
	// the endpoint that target reaches). A host resolver decides the route a request goes out on, so the redemption
	// reads that policy again on the adopted route before it hands the frozen body and the token over.
	describe("a refusal's fallback credit is redeemed only on the route its catalog policy permits", () => {
		const REFUSED = bundled("anthropic", "claude-fable-5");
		const TARGET = bundled("anthropic", "claude-opus-4-8");
		/** A host that re-describes the target's window: the same API, provider, model id and endpoint. */
		const eligibleTarget = { ...TARGET, contextWindow: 123_456 } as Model;
		/** A gateway that serves the target over an OpenAI-compatible endpoint: another API, so another route. */
		const onOtherApi = { ...TARGET, api: "openai-completions" } as Model;
		/** A host that serves the target's own API at another endpoint: the same route string, another endpoint. */
		const onOtherEndpoint = { ...TARGET, baseUrl: "https://anthropic.gateway.test.local" } as Model;
		/** A host that serves the target as another Anthropic model, which the refused model's policy does not permit. */
		const asAnotherModel = bundled("anthropic", "claude-opus-4-5");
		/** A host that re-labels the provider, whose name decides the credential a request sends with the credit. */
		const underAnotherProvider = { ...TARGET, provider: "anthropic-relabelled" } as Model;
		/** A host that keeps the permitted catalog id but sends another id on the wire (`requestModelId`). */
		const withWireIdOverride = { ...TARGET, requestModelId: "claude-opus-4-8-internal" } as Model;
		/** A host whose collapsed effort tiers route to another id (`thinking.effortRouting`), as the wire id does. */
		const withEffortRouting = {
			...TARGET,
			thinking: { ...TARGET.thinking, effortRouting: { high: "claude-opus-4-8-internal" } },
		} as Model;
		/** The refused model's other permitted target: the policy admits it, but this credit is not queued for it. */
		const otherPermittedTarget = bundled("anthropic", "claude-opus-5");
		const resolverServing = (adopted: Model) => (model: Model) => (model.id === TARGET.id ? adopted : model);
		/**
		 * A host whose resolver answers differently each time it is applied to its own answer: the target's catalog row
		 * is served at another endpoint, and that row is served back at the catalog endpoint. The model the run
		 * dispatches is the first answer; a second application names the other endpoint.
		 */
		const flipEndpoint = (model: Model): Model =>
			model.id !== TARGET.id ? model : model.baseUrl === TARGET.baseUrl ? onOtherEndpoint : ({ ...TARGET } as Model);
		const HANDLE: AnthropicFallbackCreditHandle = {
			token: "fct_route_identity_resolver",
			prefillClaim: true,
			params: {
				model: REFUSED.id,
				messages: [{ role: "user", content: "Test prompt" }],
				max_tokens: 1024,
				stream: true,
			},
			betas: ["fallback-credit-2026-06-01"],
			expiresAt: Date.now() + 600_000,
		};

		/** Walks a refusal on Fable to Opus 4.8, the credit's catalog target, which `resolver` serves elsewhere. */
		async function creditQueuedForTarget(
			adopted: Model,
			resolver: (model: Model) => Model = resolverServing(adopted),
		): Promise<TurnRecovery> {
			const { recovery, answers } = await recoveryFor({
				serving: REFUSED,
				requested: REFUSED,
				resolver,
				chains: { [`${REFUSED.provider}/${REFUSED.id}`]: [`${TARGET.provider}/${TARGET.id}`] },
				maxRetries: 0,
			});
			const failed = failedTurn(REFUSED, {
				extra: {
					errorMessage: "Refusal (cyber): Classifier declined this turn.",
					stopDetails: { type: "refusal", category: "cyber", explanation: "Classifier declined this turn." },
					fallbackCreditHandle: { ...HANDLE, expiresAt: Date.now() + 600_000 },
				} as Partial<AssistantMessage>,
			});
			expect(await recovery.handleRetryableError(failed)).toBe(true);
			expect(routeOf(answers.at(-1))).toBe(servingRouteKey(TARGET));
			return recovery;
		}

		it("hands the credit to a request on a resolved target the policy permits (control)", async () => {
			const recovery = await creditQueuedForTarget(eligibleTarget);
			expect(recovery.consumeActiveFallbackCreditRedemption(eligibleTarget)?.token).toBe(HANDLE.token);
		});

		it("keeps the credit while the run installed a resolved target the policy permits (control)", async () => {
			const recovery = await creditQueuedForTarget(eligibleTarget);
			await recovery.onRouteInstalled(REFUSED, eligibleTarget, REFUSED, () => true);
			expect(recovery.consumeActiveFallbackCreditRedemption(eligibleTarget)?.token).toBe(HANDLE.token);
		});

		it.each([
			{ moved: "to another API", adopted: onOtherApi },
			{ moved: "to another endpoint", adopted: onOtherEndpoint },
			{ moved: "to a model the policy does not permit", adopted: asAnotherModel },
			{ moved: "under another provider", adopted: underAnotherProvider },
		])("hands no credit to a request on a resolved target moved $moved", async ({ adopted }) => {
			const recovery = await creditQueuedForTarget(adopted);
			expect(recovery.consumeActiveFallbackCreditRedemption(adopted)).toBeUndefined();
		});

		it.each([
			{ moved: "to another API", adopted: onOtherApi },
			{ moved: "to another endpoint", adopted: onOtherEndpoint },
			{ moved: "to a model the policy does not permit", adopted: asAnotherModel },
			{ moved: "under another provider", adopted: underAnotherProvider },
		])("leaves nothing to redeem once the run installed a resolved target moved $moved", async ({ adopted }) => {
			const recovery = await creditQueuedForTarget(adopted);
			await recovery.onRouteInstalled(REFUSED, adopted, REFUSED, () => true);
			// Neither the moved route nor the target's own reads a handle: every request goes out on the moved route.
			expect(recovery.consumeActiveFallbackCreditRedemption(adopted)).toBeUndefined();
			expect(recovery.consumeActiveFallbackCreditRedemption(TARGET)).toBeUndefined();
		});

		it("keeps the credit from a request on a route the target does not serve on (control)", async () => {
			const recovery = await creditQueuedForTarget(eligibleTarget);
			expect(recovery.consumeActiveFallbackCreditRedemption(FALLBACK)).toBeUndefined();
			// The credit is still queued: the target's own catalog route redeems it.
			expect(recovery.consumeActiveFallbackCreditRedemption(TARGET)?.token).toBe(HANDLE.token);
		});

		it("drops the credit when the run installed a route the target does not serve on (control)", async () => {
			const recovery = await creditQueuedForTarget(eligibleTarget);
			await recovery.onRouteInstalled(REFUSED, FALLBACK, REFUSED, () => true);
			expect(recovery.consumeActiveFallbackCreditRedemption(eligibleTarget)).toBeUndefined();
		});

		// The model the run dispatches is the agent's own, resolved once when it installed the route; the credit gate
		// reads that model, not what a second pass of the resolver answers for it.
		it("hands no credit to the dispatched model when a second resolver pass names an eligible endpoint", async () => {
			const recovery = await creditQueuedForTarget(onOtherEndpoint, flipEndpoint);
			// `flipEndpoint(onOtherEndpoint)` is the catalog endpoint, which the policy permits; the request goes to the
			// other endpoint all the same.
			expect(flipEndpoint(onOtherEndpoint).baseUrl).toBe(TARGET.baseUrl);
			expect(recovery.consumeActiveFallbackCreditRedemption(onOtherEndpoint)).toBeUndefined();
		});

		it("hands the credit to the dispatched model when a second resolver pass names an ineligible endpoint", async () => {
			const recovery = await creditQueuedForTarget(onOtherEndpoint, flipEndpoint);
			const dispatched = { ...TARGET } as Model;
			expect(flipEndpoint(dispatched).baseUrl).toBe(onOtherEndpoint.baseUrl);
			expect(recovery.consumeActiveFallbackCreditRedemption(dispatched)?.token).toBe(HANDLE.token);
		});

		it("forgets the credit when the run installed a route a second resolver pass names eligible", async () => {
			const recovery = await creditQueuedForTarget(onOtherEndpoint, flipEndpoint);
			await recovery.onRouteInstalled(REFUSED, onOtherEndpoint, REFUSED, () => true);
			// The installed route is the one the run dispatches; nothing is left for the catalog endpoint either.
			expect(recovery.consumeActiveFallbackCreditRedemption({ ...TARGET } as Model)).toBeUndefined();
		});

		// The body the transport sends names `options.requestModelId ?? model.requestModelId ?? model.id`, and the
		// option is the collapsed variant's wire id (`resolveWireModelId`): a permitted catalog id with an override to
		// an unlisted id would carry the token to a model the policy never named.
		it.each([
			{ override: "a wire model id", adopted: withWireIdOverride },
			{ override: "an effort-routed wire model id", adopted: withEffortRouting },
		])("hands no credit to a target whose request would send $override", async ({ adopted }) => {
			const recovery = await creditQueuedForTarget(adopted);
			expect(recovery.consumeActiveFallbackCreditRedemption(adopted)).toBeUndefined();
		});

		// Fable's policy permits Opus 4.8 and Opus 5 (`anthropic.kdl`), so policy membership alone cannot tell the
		// target the walk chose from the other permitted model: the route question answers that.
		it("keeps the credit from a request on the policy's other permitted target", async () => {
			const recovery = await creditQueuedForTarget(eligibleTarget);
			expect(otherPermittedTarget.id).not.toBe(TARGET.id);
			expect(recovery.consumeActiveFallbackCreditRedemption(otherPermittedTarget)).toBeUndefined();
			// The credit is still queued for the target the walk chose.
			expect(recovery.consumeActiveFallbackCreditRedemption(TARGET)?.token).toBe(HANDLE.token);
		});
	});
});

describe("a session compares the route a run installs or sends on with the requested model's route", () => {
	const cleanups: (() => Promise<void> | void)[] = [];
	// A session's disposal awaits its pending work; on a loaded machine that outlasts the default hook timeout.
	afterEach(async () => {
		try {
			for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
		} finally {
			vi.restoreAllMocks();
		}
	}, 60_000);

	/**
	 * An `AgentSession` on `initial` whose agent adopts models through `resolver`, with gpt-5.4's chain to Sonnet.
	 * `keylessPrimary` leaves gpt-5.4 on Responses without a key; `holdFirstRun` holds the first run's request open
	 * until `release()`. It records each `retry_fallback_applied` event's `to` and, for each prompt rebuild after a route
	 * change (`SessionTools.syncAfterModelChange`), whether it was a fallback hop's (`retryFallback`): `rebuilds` all of
	 * them, `betweenRuns` those no run was in flight for (the route a prompt serves before its preparation).
	 */
	async function sessionWith(options: {
		initial: Model;
		resolver: (model: Model) => Model;
		keylessPrimary: boolean;
		/** A serving route the credential lookup finds no key for, by its `servingRouteKey`; else only the primary. */
		keylessServingRoute?: Model;
		holdFirstRun?: boolean;
	}): Promise<{
		session: AgentSession;
		agent: Agent;
		modelRegistry: ModelRegistry;
		applied: (string | undefined)[];
		rebuilds: boolean[];
		betweenRuns: boolean[];
		/** The model each request went out as, in order. */
		sent: Model[];
		firstArrived: Promise<void>;
		release: () => void;
	}> {
		const dir = TempDir.createSync("@pi-route-identity-install-");
		cleanups.push(() => dir.removeSync());
		const authStorage = await AuthStorage.create(dir.join("auth.db"));
		cleanups.push(() => authStorage.close());
		for (const provider of ["openai", "anthropic"]) authStorage.keys.setRuntime(provider, "test-key");
		const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"), { settings: Settings.isolated() });
		if (options.keylessPrimary || options.keylessServingRoute) {
			const getApiKey = modelRegistry.getApiKey.bind(modelRegistry);
			const keylessKey =
				options.keylessServingRoute !== undefined ? servingRouteKey(options.keylessServingRoute) : undefined;
			vi.spyOn(modelRegistry, "getApiKey").mockImplementation((model, ...rest) => {
				const primaryKeyless =
					options.keylessPrimary && model.provider === RESPONSES.provider && model.api === RESPONSES.api;
				const routeKeyless = keylessKey !== undefined && servingRouteKey(model) === keylessKey;
				return primaryKeyless || routeKeyless ? Promise.resolve(undefined) : getApiKey(model, ...rest);
			});
		}
		const firstArrived = Promise.withResolvers<void>();
		const released = Promise.withResolvers<void>();
		if (!options.holdFirstRun) released.resolve();
		cleanups.push(() => released.resolve());
		let requests = 0;
		const sent: Model[] = [];
		const mock = createMockModel();
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: options.initial, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: async (model, context, streamOptions) => {
				sent.push(model);
				if (++requests === 1) {
					firstArrived.resolve();
					await released.promise;
				}
				mock.push({ content: ["ok"] });
				return mock.stream(model, context, streamOptions);
			},
		});
		agent.setModelResolver(options.resolver);
		const session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({
				"compaction.enabled": false,
				"retry.usageAwareFallback": false,
				"retry.fallbackChains": { [`${RESPONSES.provider}/${RESPONSES.id}`]: [FALLBACK_SELECTOR] },
			}),
			modelRegistry,
		});
		cleanups.push(() => session.dispose());
		const applied: (string | undefined)[] = [];
		session.subscribe(event => {
			if (event.type === "retry_fallback_applied") applied.push(event.to);
		});
		const rebuilds: boolean[] = [];
		const betweenRuns: boolean[] = [];
		const sync = SessionTools.prototype.syncAfterModelChange;
		vi.spyOn(SessionTools.prototype, "syncAfterModelChange").mockImplementation(function (
			this: SessionTools,
			...args: Parameters<SessionTools["syncAfterModelChange"]>
		) {
			rebuilds.push(args[2]?.retryFallback === true);
			if (!session.agent.state.isStreaming) betweenRuns.push(args[2]?.retryFallback === true);
			return sync.apply(this, args);
		});
		return {
			session,
			agent,
			modelRegistry,
			applied,
			rebuilds,
			betweenRuns,
			sent,
			firstArrived: firstArrived.promise,
			release: () => released.resolve(),
		};
	}

	it("installs a fallback the agent adopts on the primary's model and another API as a fallback: its event and its prompt hop", async () => {
		// gpt-5.4 on Responses has no key: the run's hook installs Sonnet, which the agent adopts on gpt-5.4's
		// chat-completions route.
		const { session, applied, rebuilds } = await sessionWith({
			initial: RESPONSES,
			resolver: model => (model.id === FALLBACK.id ? COMPLETIONS : model),
			keylessPrimary: true,
		});
		await session.prompt("Work on the fallback");
		await session.waitForIdle();
		expect(session.model?.api).toBe(COMPLETIONS.api);
		expect(applied).toEqual([`${RESPONSES.provider}/${RESPONSES.id}`]);
		expect(rebuilds).toEqual([true]);
	}, 60_000);

	// A resolver whose answer for one model can change between two calls: the run must install the route the hook
	// compared, so the install carries that adoption and the agent asks no second time.
	it("installs the route the hook compared for a candidate whose resolver answer changes between calls", async () => {
		// Sonnet is served on chat completions, then on gpt-4o, alternating on every ask; each answer is recorded.
		const answers: Model[] = [];
		const alternate = (model: Model): Model => {
			if (model.id !== FALLBACK.id) return model;
			const answer = answers.length % 2 === 0 ? COMPLETIONS : (THIRD as Model);
			answers.push(answer);
			return answer;
		};
		// How many answers the resolver had given when the run's hook handed its route to the agent.
		const answeredAtInstall: number[] = [];
		const setModel = Agent.prototype.setModel;
		vi.spyOn(Agent.prototype, "setModel").mockImplementation(function (
			this: Agent,
			...args: Parameters<Agent["setModel"]>
		) {
			answeredAtInstall.push(answers.length);
			return setModel.apply(this, args);
		});
		// gpt-5.4 on Responses has no key, so the run's hook installs Sonnet, whose adoption alternates.
		const { session, sent } = await sessionWith({ initial: RESPONSES, resolver: alternate, keylessPrimary: true });
		answeredAtInstall.length = 0;
		await session.prompt("Work on the fallback");
		await session.waitForIdle();
		const answered = answeredAtInstall.at(-1);
		if (!answered) throw new Error("Expected the hook to adopt Sonnet and install it");
		// The route the hook compared is the last answer before the install; the run serves it and sends to it.
		const compared = servingRouteKey(answers[answered - 1] as Model);
		expect(servingRouteKey(session.model as Model)).toBe(compared);
		expect(servingRouteKey(sent.at(-1) as Model)).toBe(compared);
	}, 60_000);

	// The prompt the hop rebuilds and the fallback it announces read one question: whether a run of the requested
	// model would send to the installed route. Here the resolver serves gpt-5.4 on Anthropic messages, whose
	// credential is missing, while it serves Sonnet on gpt-5.4's own Responses row, which has one: the installed
	// route is the requested model's catalog row and not the route it sends to.
	it("rebuilds the prompt as a fallback hop for an installed route the requested model no longer sends to", async () => {
		const { session, applied, rebuilds } = await sessionWith({
			initial: THIRD,
			resolver: model =>
				model.id === FALLBACK.id ? RESPONSES : model.id === RESPONSES.id ? (ADOPTED as Model) : model,
			keylessPrimary: false,
			// The requested model's serving route (Anthropic messages) has no key, so its run walks to the fallback.
			keylessServingRoute: ADOPTED,
		});
		await session.setModel(RESPONSES);
		applied.length = 0;
		rebuilds.length = 0;
		await session.prompt("Work while gpt-5.4 has no key");
		await session.waitForIdle();
		expect(session.model?.api).toBe(RESPONSES.api);
		// The install is announced as a fallback, and the prompt it rebuilds is that hop's.
		expect(applied).toEqual([`${RESPONSES.provider}/${RESPONSES.id}`]);
		expect(rebuilds.at(-1)).toBe(true);
	}, 60_000);

	it("keeps the route the agent adopts for the requested model, attributing no fallback (resolver control)", async () => {
		const { session, applied, rebuilds } = await sessionWith({
			initial: FALLBACK,
			resolver: model => (model.id === RESPONSES.id ? COMPLETIONS : model),
			keylessPrimary: false,
		});
		await session.setModel(RESPONSES);
		applied.length = 0;
		rebuilds.length = 0;
		await session.prompt("Work on the requested model");
		await session.waitForIdle();
		expect(session.model?.api).toBe(COMPLETIONS.api);
		expect(applied).toEqual([]);
		// The selection already served the adopted route between runs, and the run's hook keeps it: no hop, no rebuild.
		expect(rebuilds).toEqual([]);
	}, 60_000);

	/**
	 * gpt-5.4 selected during a run on gpt-4o waits for the next prompt, which serves the route the next run will most
	 * likely take before its preparation (`#serveRequestedModel`); the route gpt-5.4 is served on cools first when
	 * `coolsServingRoute` names it, so that serve goes to Sonnet instead. The record holds that one serving route, as
	 * a 503 of its endpoint does, so a candidate the resolver adopts onto another API of the same name still serves.
	 * The rebuilds are the next prompt's.
	 */
	async function servedBeforeTheNextPrompt(resolver: (model: Model) => Model, coolsServingRoute?: Model) {
		const harness = await sessionWith({ initial: THIRD, resolver, keylessPrimary: false, holdFirstRun: true });
		const { session } = harness;
		const first = session.prompt("Work on gpt-4o");
		await harness.firstArrived;
		await session.setModel(RESPONSES);
		harness.release();
		await first;
		await session.waitForIdle();
		if (coolsServingRoute) {
			harness.modelRegistry.suppressSelector(
				formatModelStringWithRouting(coolsServingRoute),
				Date.now() + 600_000,
				"error: 503 overloaded",
				undefined,
				servingRouteKey(coolsServingRoute),
			);
		}
		harness.applied.length = 0;
		harness.rebuilds.length = 0;
		harness.betweenRuns.length = 0;
		await session.prompt("Work after the selection");
		await session.waitForIdle();
		return harness;
	}

	it("serves a fallback the agent adopts on the primary's model and another API before a prompt as a fallback hop", async () => {
		// gpt-5.4's Responses route cools: the next prompt serves Sonnet, which the agent adopts on gpt-5.4's
		// chat-completions route — another route, which that record does not hold.
		const { session, betweenRuns } = await servedBeforeTheNextPrompt(
			model => (model.id === FALLBACK.id ? COMPLETIONS : model),
			RESPONSES,
		);
		expect(session.model?.api).toBe(COMPLETIONS.api);
		expect(betweenRuns).toEqual([true]);
	}, 60_000);

	it("serves the route the agent adopts for the requested model before a prompt as the requested model's (resolver control)", async () => {
		const { session, betweenRuns } = await servedBeforeTheNextPrompt(
			model => (model.id === RESPONSES.id ? COMPLETIONS : model),
			undefined,
		);
		expect(session.model?.api).toBe(COMPLETIONS.api);
		expect(betweenRuns).toEqual([false]);
	}, 60_000);

	// The pre-prompt serve reads the same question as a run's hop: here the resolver serves Sonnet on gpt-5.4's own
	// catalog row while it serves gpt-5.4 itself on Anthropic messages, so the served route is the requested model's
	// row and not its route.
	it("rebuilds the prompt as a fallback hop when the pre-prompt serve lands on the requested model's raw row", async () => {
		const { session, betweenRuns } = await servedBeforeTheNextPrompt(
			model => (model.id === FALLBACK.id ? RESPONSES : model.id === RESPONSES.id ? (ADOPTED as Model) : model),
			// The requested model is served on Anthropic messages, so that is the route that cools.
			ADOPTED,
		);
		expect(session.model?.api).toBe(RESPONSES.api);
		expect(betweenRuns).toEqual([true]);
	}, 60_000);

	// A resolver set while a run is going leaves that run on its route (`Agent.setModelResolver`), so the next run's
	// hook sees a candidate whose catalog row matches the route serving while a request on it would go elsewhere.
	it("sends the next run on the route a resolver set during the run adopts for the requested model", async () => {
		const harness = await sessionWith({
			initial: RESPONSES,
			resolver: model => model,
			keylessPrimary: false,
			holdFirstRun: true,
		});
		const run = harness.session.prompt("Work on Responses");
		await harness.firstArrived;
		harness.agent.setModelResolver(onAnthropic);
		harness.release();
		await run;
		await harness.session.waitForIdle();
		await harness.session.prompt("Work after the resolver");
		await harness.session.waitForIdle();
		expect(harness.sent.map(model => model.api)).toEqual([RESPONSES.api, ADOPTED.api]);
	}, 60_000);

	// A resolver may answer by the object it is given, not by its id: the hook must install the route it compared,
	// not a copy the resolver does not recognise.
	it("sends the next run on the adopted route when the resolver answers by object identity", async () => {
		const harness = await sessionWith({
			initial: RESPONSES,
			resolver: model => model,
			keylessPrimary: false,
			holdFirstRun: true,
		});
		const run = harness.session.prompt("Work on Responses");
		await harness.firstArrived;
		// Only the catalog object the session started on is moved; a copy of it is left alone.
		harness.agent.setModelResolver(model => (model === RESPONSES ? ADOPTED : model));
		harness.release();
		await run;
		await harness.session.waitForIdle();
		await harness.session.prompt("Work after the resolver");
		await harness.session.waitForIdle();
		expect(harness.sent.map(model => model.api)).toEqual([RESPONSES.api, ADOPTED.api]);
	}, 60_000);

	// A non-idempotent resolver: Responses maps to Anthropic messages and Anthropic messages back to Responses. The
	// install must be the route the hook compared (Anthropic messages), so a second application of the resolver — which
	// would flip it back to Responses — must not happen.
	it("sends the next run on the adopted route under a non-idempotent resolver", async () => {
		const flip = (model: Model): Model =>
			model.id !== RESPONSES.id ? model : model.api === RESPONSES.api ? (ADOPTED as Model) : (RESPONSES as Model);
		const harness = await sessionWith({
			initial: RESPONSES,
			resolver: model => model,
			keylessPrimary: false,
			holdFirstRun: true,
		});
		const run = harness.session.prompt("Work on Responses");
		await harness.firstArrived;
		harness.agent.setModelResolver(flip);
		harness.release();
		await run;
		await harness.session.waitForIdle();
		await harness.session.prompt("Work after the resolver");
		await harness.session.waitForIdle();
		expect(harness.sent.map(model => model.api)).toEqual([RESPONSES.api, ADOPTED.api]);
	}, 60_000);

	/**
	 * How many requests a main-loop request on gpt-5.4's Responses route sends to the gateway, which refuses each with a
	 * 429: the provider resends a rate limit itself unless the session tells it another route serves
	 * (`retryRateLimits: false`), so the walk gets the refusal after one request.
	 */
	async function responsesRequests(requestOnCompletions: boolean): Promise<number> {
		const dir = TempDir.createSync("@pi-route-identity-rate-limit-");
		cleanups.push(() => dir.removeSync());
		await Bun.write(dir.join("models.yml"), RATE_LIMIT_MODELS_YML);
		let sent = 0;
		const spy = vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async input => {
				if (String(input) !== `${GATEWAY}/responses`) throw new Error(`Unexpected request to ${String(input)}`);
				sent++;
				return new Response(
					JSON.stringify({
						error: { message: "Rate limit reached for requests", type: "requests", code: "rate_limit_exceeded" },
					}),
					{ status: 429, headers: { "content-type": "application/json", "retry-after-ms": "1" } },
				);
			}),
		);
		cleanups.push(() => spy.mockRestore());
		const authStorage = createInMemoryAuthStorage();
		cleanups.push(() => authStorage.close());
		const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
		const row = modelRegistry.find("openai", "gpt-5.4");
		if (!row) throw new Error("Expected the gateway's gpt-5.4");
		const { session } = await createAgentSession({
			...gatewaySessionOptions(dir),
			sessionManager: SessionManager.inMemory(),
			authStorage,
			modelRegistry,
			settings: Settings.isolated({
				"compaction.enabled": false,
				"retry.usageAwareFallback": false,
				"retry.rateLimitWalksChain": true,
			}),
			model: row,
			toolNames: [],
			contextFiles: [],
			skills: [],
		});
		cleanups.push(() => session.dispose());
		// The requested model moves to chat completions while a request still goes out on Responses.
		if (requestOnCompletions) await session.setModel({ ...row, api: "openai-completions" } as Model);
		// The run's admission issues each model call its ticket (`model-call`): this request stands in for a call of the
		// run it admitted, and the send point checks that ticket.
		vi.spyOn(session, "takeModelCallTicket").mockImplementationOnce(() => session.requestSend("model-call").ticket);
		const stream = await session.agent.streamFn(
			row,
			{
				systemPrompt: ["Test"],
				messages: [{ role: "user", content: "Rate-limited prompt", timestamp: Date.now() }],
			},
			// The agent loop resolves the request's key before it calls the stream function.
			{ apiKey: gatewayKey() },
		);
		await stream.result();
		return sent;
	}

	it("sends a rate-limited request on the route the requested model left once: the walk gets the refusal", async () => {
		expect(await responsesRequests(true)).toBe(1);
	}, 60_000);

	it("lets the provider resend a rate-limited request when no other route serves (control)", async () => {
		expect(await responsesRequests(false)).toBeGreaterThan(1);
	}, 60_000);
});

// A `none` answer serves a candidate the router passed over for its key alone (`keylessServing`): the requested
// model's, by its route with its API.
describe("a keyless answer serves the requested model's route", () => {
	/** The route (`servingRouteKey`) of the candidate `keylessServing` serves of `keyless` for `requested`. */
	function served(keyless: Model[], requested: Model): string | undefined {
		const candidate = keylessServing(
			keyless.map(model => ({ model })),
			[requested],
		);
		return candidate && servingRouteKey(candidate.model);
	}

	it("serves the requested model on its own API over the same model on another API", () => {
		expect(served([COMPLETIONS, RESPONSES], RESPONSES)).toBe(servingRouteKey(RESPONSES));
	});

	it("serves the first keyless candidate when the requested model is not keyless but the same model on another API is", () => {
		expect(served([FALLBACK, COMPLETIONS], RESPONSES)).toBe(servingRouteKey(FALLBACK));
	});

	it("serves the requested model after another keyless candidate (control)", () => {
		expect(served([FALLBACK, RESPONSES], RESPONSES)).toBe(servingRouteKey(RESPONSES));
	});
});

// A cooldown the router records says where a request may not go, so its scope is a route question too. A failure of
// the endpoint alone (a 503, a timed rate limit) cools the serving route it came from: the same model on another API
// is another endpoint, and a resolver may serve the next request there. A failure the account or the model shares (a
// usage limit, an account-policy denial, a content refusal) cools the name, so every row of it waits. The send guard
// (`model-cooldown-guard.ts`) reads the record for the model each request goes out as.
describe("a cooldown holds the route it was recorded for", () => {
	let temp: TempDir | undefined;
	let auth: AuthStorage | undefined;

	afterEach(() => {
		auth?.close();
		auth = undefined;
		temp?.removeSync();
		temp = undefined;
	});

	/**
	 * A registry and router of their own, and the session-scoped send guard installed on them. `mirror` builds the
	 * registry as a worker's mirror of an owner that answers nothing, so its own record stands until an owner batch
	 * reaches it (`applyMirrorBatch`).
	 */
	async function guarded(options: { mirror?: boolean } = {}): Promise<{
		registry: ModelRegistry;
		router: ModelRouter;
		/** The guard's reason for a request on `model`, or undefined when it lets the request out. */
		held: (model: Model) => string | undefined;
	}> {
		temp = TempDir.createSync("@pi-route-identity-cooldown-");
		auth = await AuthStorage.create(temp.join("auth.db"));
		auth.keys.setRuntime("openai", "test-key");
		const owner = options.mirror
			? ({
					invalidateCommandConfigs: () => {},
					suppressSelector: () => undefined,
					clearSuppressedSelectors: () => {},
					commandKeyRetryAfterMs: async () => undefined,
					refresh: async () => {},
					refreshProvider: async () => {},
					refreshDiscoverableProviders: async () => {},
				} as unknown as ModelRegistryOwner)
			: undefined;
		const registry = new ModelRegistry(auth, temp.join("models.yml"), { settings: Settings.isolated(), owner });
		const router = new ModelRouter({ registry, settings: Settings.isolated() });
		const scope = {};
		const release = installModelCooldownGuard(registry, scope);
		afterEach(release);
		return {
			registry,
			router,
			held: model => runInModelCallScope(scope, () => modelCallHoldReason(model)),
		};
	}

	const transient = { cause: "error", errorMessage: TRANSIENT, untilMs: Date.now() + 600_000 } as const;
	const usageLimit = {
		cause: "usage",
		modelWide: true,
		errorMessage: "usage limit reached",
		untilMs: Date.now() + 600_000,
	} as const;

	it("holds a request on the route a transient failure came from (control)", async () => {
		const { router, held } = await guarded();
		router.recordFailure(RESPONSES, transient);
		expect(held(RESPONSES)).toContain(`${RESPONSES.provider}/${RESPONSES.id}`);
	});

	it("lets a request on the same model's other API through after a transient failure", async () => {
		const { router, held } = await guarded();
		router.recordFailure(RESPONSES, transient);
		expect(held(COMPLETIONS)).toBeUndefined();
	});

	it("holds a request on every API of the model after a usage limit", async () => {
		const { router, held } = await guarded();
		router.recordFailure(RESPONSES, usageLimit);
		expect(held(RESPONSES)).toBeDefined();
		expect(held(COMPLETIONS)).toBeDefined();
	});

	it("passes over only the failed route in a choice, and keeps the model's other API a candidate", async () => {
		const { router } = await guarded();
		router.recordFailure(RESPONSES, transient);
		expect(router.cooldownUntil(RESPONSES)).toBeDefined();
		expect(router.cooldownUntil(COMPLETIONS)).toBeUndefined();
	});

	it("holds the route a resolver serves a candidate on, not the row that named it", async () => {
		const { router } = await guarded();
		// The run failed on the route the agent adopts for gpt-5.4 (Anthropic messages), not on its catalog row.
		router.recordFailure(ADOPTED, transient);
		expect(router.cooldownOf({ model: RESPONSES, serving: ADOPTED })).toBeDefined();
		expect(router.cooldownOf({ model: RESPONSES })).toBeUndefined();
	});

	// The record of the name and the records of its routes are separate entries: a route write adds or extends its
	// own entry and never touches the name's, so a request on any route still waits for the name's record.
	it("keeps holding every route through the name's record when one route fails for longer", async () => {
		const { registry, router, held } = await guarded();
		const usageUntil = Date.now() + 600_000;
		router.recordFailure(RESPONSES, { ...usageLimit, untilMs: usageUntil });
		router.recordFailure(RESPONSES, { ...transient, untilMs: Date.now() + 1_200_000 });
		expect(held(COMPLETIONS)).toBeDefined();
		// The name's entry is unchanged by the route write: same deadline, still the record of the whole name.
		const name = registry.selectorSuppression(`${RESPONSES.provider}/${RESPONSES.id}`, servingRouteKey(COMPLETIONS));
		expect({ untilMs: name?.untilMs, routeKey: name?.routeKey }).toEqual({
			untilMs: usageUntil,
			routeKey: undefined,
		});
	});

	// Two endpoints of one model can be down at once, which is the case route scope exists for: one record per name
	// would let the second write end the first route's wait.
	it("holds both routes of a model, each until its own deadline, when each endpoint fails", async () => {
		const { registry, router, held } = await guarded();
		const now = Date.now();
		router.recordFailure(RESPONSES, { cause: "error", errorMessage: TRANSIENT, untilMs: now + 30_000 });
		router.recordFailure(COMPLETIONS, { cause: "error", errorMessage: TRANSIENT, untilMs: now + 60_000 });
		expect(held(RESPONSES)).toBeDefined();
		expect(held(COMPLETIONS)).toBeDefined();
		expect(
			registry.selectorSuppression(`${RESPONSES.provider}/${RESPONSES.id}`, servingRouteKey(RESPONSES))?.untilMs,
		).toBe(now + 30_000);
		expect(
			registry.selectorSuppression(`${RESPONSES.provider}/${RESPONSES.id}`, servingRouteKey(COMPLETIONS))?.untilMs,
		).toBe(now + 60_000);
	});

	// The same storage seen from the two sides a reader measured: a write for one route must neither end the other
	// route's running wait nor be swallowed by it.
	it("leaves the first route's cooldown running when the sibling row fails after it", async () => {
		const { registry, router, held } = await guarded();
		const now = Date.now();
		router.recordFailure(RESPONSES, { cause: "error", errorMessage: TRANSIENT, untilMs: now + 300_000 });
		router.recordFailure(COMPLETIONS, { cause: "error", errorMessage: TRANSIENT, untilMs: now + 60_000 });
		expect(held(RESPONSES)).toBeDefined();
		expect(
			registry.selectorSuppression(`${RESPONSES.provider}/${RESPONSES.id}`, servingRouteKey(RESPONSES))?.untilMs,
		).toBe(now + 300_000);
	});

	it("cools the sibling row for its own time when a longer record of the first route already runs", async () => {
		const { registry, router, held } = await guarded();
		const now = Date.now();
		router.recordFailure(RESPONSES, { cause: "error", errorMessage: TRANSIENT, untilMs: now + 900_000 });
		router.recordFailure(COMPLETIONS, { cause: "error", errorMessage: TRANSIENT, untilMs: now + 30_000 });
		expect(held(COMPLETIONS)).toBeDefined();
		expect(
			registry.selectorSuppression(`${RESPONSES.provider}/${RESPONSES.id}`, servingRouteKey(COMPLETIONS))?.untilMs,
		).toBe(now + 30_000);
	});

	it("holds the second route alone when only it failed (control)", async () => {
		const { router, held } = await guarded();
		router.recordFailure(COMPLETIONS, transient);
		expect(held(COMPLETIONS)).toBeDefined();
		expect(held(RESPONSES)).toBeUndefined();
	});

	// A worker's mirror takes the owner's record when the owner's is at least as strict, equal deadlines included:
	// the mirror's job is to match the owner, not to keep an older view of the same deadline.
	it("adopts an owner record that widens a route hold at the deadline the mirror already holds", async () => {
		const { registry, held } = await guarded({ mirror: true });
		const untilMs = Date.now() + 600_000;
		const name = `${RESPONSES.provider}/${RESPONSES.id}`;
		registry.suppressSelector(name, untilMs, "error: 503", undefined, servingRouteKey(RESPONSES));
		// The owner's batch holds every row of the name at the same deadline (a usage limit it recorded).
		registry.applyMirrorBatch({
			seq: 1,
			changes: [{ kind: "cooldowns", entries: [[name, { untilMs, cause: "usage: limit reached" }]], seq: 1 }],
		});
		expect(held(COMPLETIONS)).toBeDefined();
		expect(held(RESPONSES)).toBeDefined();
	});

	it("keeps its own route record when the owner's model-wide one is shorter (control)", async () => {
		const { registry, held } = await guarded({ mirror: true });
		const untilMs = Date.now() + 600_000;
		const name = `${RESPONSES.provider}/${RESPONSES.id}`;
		registry.suppressSelector(name, untilMs, "error: 503", undefined, servingRouteKey(RESPONSES));
		registry.applyMirrorBatch({
			seq: 1,
			changes: [{ kind: "cooldowns", entries: [[name, { untilMs: untilMs - 60_000, cause: "usage" }]], seq: 1 }],
		});
		expect(held(RESPONSES)).toBeDefined();
		// The owner's shorter model-wide record still holds the sibling until its own deadline: it is the owner's.
		expect(held(COMPLETIONS)).toBeDefined();
	});

	// The same record, from both sides: the owner's is the one every thread shares, so a mirror holding a record of
	// the same route at the same deadline takes the owner's, which names why the route cools.
	it("takes the owner's record of a route it already holds at the same deadline", async () => {
		const { registry, held } = await guarded({ mirror: true });
		const untilMs = Date.now() + 600_000;
		const name = `${RESPONSES.provider}/${RESPONSES.id}`;
		const routeKey = servingRouteKey(RESPONSES);
		registry.suppressSelector(name, untilMs, "error: this worker's own 503", undefined, routeKey);
		registry.applyMirrorBatch({
			seq: 1,
			changes: [
				{
					kind: "cooldowns",
					entries: [[`${name}\u0000${routeKey}`, { untilMs, cause: "error: the owner's 503", routeKey }]],
					seq: 1,
				},
			],
		});
		expect(held(RESPONSES)).toContain("the owner's 503");
		expect(held(COMPLETIONS)).toBeUndefined();
	});

	it("keeps its own record of a route when the owner's ends sooner (control)", async () => {
		const { registry, held } = await guarded({ mirror: true });
		const untilMs = Date.now() + 600_000;
		const name = `${RESPONSES.provider}/${RESPONSES.id}`;
		const routeKey = servingRouteKey(RESPONSES);
		registry.suppressSelector(name, untilMs, "error: this worker's own 503", undefined, routeKey);
		registry.applyMirrorBatch({
			seq: 1,
			changes: [
				{
					kind: "cooldowns",
					entries: [
						[
							`${name}\u0000${routeKey}`,
							{ untilMs: untilMs - 60_000, cause: "error: the owner's 503", routeKey },
						],
					],
					seq: 1,
				},
			],
		});
		expect(held(RESPONSES)).toContain("this worker's own 503");
	});

	// A walk-only record of the name can be running when a route fails (the router writes one for a usage limit of a
	// model with no other candidate). A route write must not touch it: it keeps its own kind, so it holds no request
	// at the send guard, and the route write holds only the route that failed.
	it("leaves a walk-only record of the name untouched when a route of it fails", async () => {
		const { registry, router, held } = await guarded();
		const name = `${RESPONSES.provider}/${RESPONSES.id}`;
		const walkOnlyUntil = Date.now() + 900_000;
		registry.suppressSelector(name, walkOnlyUntil, "usage: limit reached", true);
		router.recordFailure(COMPLETIONS, transient);
		// The failed route is held; the sibling the walk would hand the turn to is not.
		expect(held(COMPLETIONS)).toBeDefined();
		expect(held(RESPONSES)).toBeUndefined();
		// The walk-only entry is the one a read for the sibling route finds, with its kind and deadline unchanged.
		const sibling = registry.selectorSuppression(name, servingRouteKey(RESPONSES));
		expect({ untilMs: sibling?.untilMs, walkOnly: sibling?.walkOnly }).toEqual({
			untilMs: walkOnlyUntil,
			walkOnly: true,
		});
	});

	it("holds the sibling when the record of the name holds every request (control)", async () => {
		const { registry, router, held } = await guarded();
		const name = `${RESPONSES.provider}/${RESPONSES.id}`;
		registry.suppressSelector(name, Date.now() + 900_000, "usage: limit reached");
		router.recordFailure(COMPLETIONS, transient);
		expect(held(RESPONSES)).toBeDefined();
	});

	// What a choice selects and what the guard lets out must agree: a candidate the resolver adopts as another model
	// is screened by the record of the selector it is adopted as, not only by the row that named it.
	it("passes over a candidate whose adopted model the send guard holds", async () => {
		const { router, held } = await guarded();
		router.recordFailure(FALLBACK, transient);
		// gpt-5.4's row is adopted onto Sonnet, whose route cools: a choice that selected it could not send.
		expect(held(FALLBACK)).toBeDefined();
		expect(router.cooldownOf({ model: RESPONSES, serving: FALLBACK })).toBeDefined();
	});

	it("keeps a candidate whose adopted model is not cooling (control)", async () => {
		const { router } = await guarded();
		router.recordFailure(FALLBACK, transient);
		expect(router.cooldownOf({ model: RESPONSES, serving: COMPLETIONS })).toBeUndefined();
	});

	// A credential belongs to the route a request leaves from, not to the catalog name that reached it: a choice
	// that read the name's key would pass over a route whose own key exists, and report no usable fallback.
	describe("a choice reads the credential of the route the candidate would send on", () => {
		/** The router's answer for one candidate; `keyed` names the routes a credential exists for. */
		async function chooseServing(
			candidate: RouteCandidate,
			keyed: readonly Model[],
		): Promise<RouteAnswer<RouteCandidate>> {
			const { registry, router } = await guarded();
			const routes = new Set(keyed.map(model => servingRouteKey(model)));
			vi.spyOn(registry, "getApiKey").mockImplementation(async model =>
				routes.has(servingRouteKey(model)) ? "serving-route-key" : undefined,
			);
			return router.choose({ candidates: [candidate] });
		}

		it("selects a candidate whose serving route has a credential its catalog name has not", async () => {
			// The only usable route is gpt-5.4 on Responses, reached through Sonnet's catalog entry.
			const answer = await chooseServing({ model: FALLBACK, serving: RESPONSES }, [RESPONSES]);
			expect(answer.kind).toBe("model");
			expect(answer.kind === "model" && answer.apiKey).toBe("serving-route-key");
		});

		it("passes over a candidate whose serving route has no credential (control)", async () => {
			const answer = await chooseServing({ model: FALLBACK, serving: COMPLETIONS }, [RESPONSES]);
			expect(answer.kind).toBe("none");
			expect(answer.kind === "none" && answer.keyless?.length).toBe(1);
		});

		it("selects a candidate no resolver moves when its own route has the credential (control)", async () => {
			const answer = await chooseServing({ model: RESPONSES }, [RESPONSES]);
			expect(answer.kind).toBe("model");
		});
	});

	// On a worker's mirror, a model-wide hold the owner answers a route write with must land on the name key, where
	// a sibling route's read finds it. The owner's record is the one every thread shares; filing it under the
	// request's route would leave the sibling admitted until the owner's own batch arrived.
	describe("a model-wide hold the owner answers a route write with holds the sibling on a mirror", () => {
		const NAME = `${RESPONSES.provider}/${RESPONSES.id}`;

		/** A worker's mirror of a fresh owner registry, joined over the real mirror plumbing (`joinWorker`). */
		async function ownerAndWorker() {
			temp = TempDir.createSync("@pi-route-identity-mirror-");
			auth = await AuthStorage.create(temp.join("auth.db"));
			const owner = new ModelRegistry(auth, temp.join("models.yml"), { settings: Settings.isolated() });
			// `joinWorker` takes a row harness for its cleanups and its sessions; these rows read the registries.
			const harness: RowHarness = {
				onCleanup: cleanup => {
					afterEach(() => cleanup());
				},
				session: () => {
					throw new Error("these rows drive the registries, not a session");
				},
			};
			return { owner, join: () => joinWorker(harness, owner) };
		}

		it("holds the sibling after a worker route write the owner answers model-wide, before the owner batch", async () => {
			const { owner, join } = await ownerAndWorker();
			const { worker, toWorker } = join();
			// The owner takes a model-wide hold of the name (a content refusal); its batch reaches the link on the
			// owner's mirror flush, a microtask, and waits there undelivered.
			owner.suppressSelector(NAME, Date.now() + 900_000, "refusal: content", undefined, undefined);
			await Promise.resolve();
			expect(toWorker.length).toBeGreaterThan(0);
			// The worker makes a route write for one row; the owner answers with its stricter model-wide record.
			worker.suppressSelector(NAME, Date.now() + 600_000, "error: 503", undefined, servingRouteKey(RESPONSES));
			// The owner's hold is a request on every row of the name, the sibling row included.
			expect(worker.selectorSuppression(NAME, servingRouteKey(COMPLETIONS))).toBeDefined();
		});

		it("holds the sibling once the owner's model-wide batch is delivered (healing control)", async () => {
			const { owner, join } = await ownerAndWorker();
			const thread = join();
			owner.suppressSelector(NAME, Date.now() + 900_000, "refusal: content", undefined, undefined);
			// The owner's batch reaches the link on its flush, a microtask, then reaches the worker: whatever the
			// worker filed meanwhile, the owner's model-wide record lands on the name key and holds the sibling.
			await Promise.resolve();
			thread.deliverToWorker();
			expect(thread.worker.selectorSuppression(NAME, servingRouteKey(COMPLETIONS))).toBeDefined();
		});

		it("holds the sibling when the owner's hold is in the join snapshot (snapshot-first control)", async () => {
			const { owner, join } = await ownerAndWorker();
			owner.suppressSelector(NAME, Date.now() + 900_000, "refusal: content", undefined, undefined);
			const { worker } = join();
			expect(worker.selectorSuppression(NAME, servingRouteKey(COMPLETIONS))).toBeDefined();
		});
	});
});
