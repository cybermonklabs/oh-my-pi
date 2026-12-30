/**
 * A model's row on another API is another route (`isSameServingRoute`): the history it reads, its provider state, its
 * prompt cache and its per-message effort follow the API. These cases pin that identity where the advisor controller,
 * the kept Model line of the system prompt and the transcript's cache-miss markers decide whether two models are one
 * route. In each, gpt's row on Responses and its row on chat completions share provider and id, and differ in API.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createCompactionSummaryMessage } from "@oh-my-pi/pi-agent-core/compaction";
import { type Api, type Context, Effort, type Model, type SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { cfgAdvisorReviewInterval } from "@oh-my-pi/pi-coding-agent/advisor/settings";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { servingRouteKey } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	ModelRouter,
	type RouteCandidate,
	type RouteFailure,
	type RouteRequest,
} from "@oh-my-pi/pi-coding-agent/session/model-router";
import { buildSessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import type { SessionEntry, SessionMessageEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionTools, type SessionToolsHost } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import { AUTO_THINKING } from "@oh-my-pi/pi-tui/thinking";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

function bundled(provider: string, id: string): Model {
	const model = getBundledModel(provider, id);
	if (!model) throw new Error(`Expected the bundled model ${provider}/${id}`);
	return model;
}

/** `model`'s row on `api`: the same provider and id, another route. */
function onApi(model: Model, api: Api): Model {
	return { ...model, api } as Model;
}

const selector = (model: Model): string => `${model.provider}/${model.id}`;

const GPT5 = bundled("openai", "gpt-5");
const GPT5_COMPLETIONS = onApi(GPT5, "openai-completions");
const SONNET = bundled("anthropic", "claude-sonnet-4-5");
/** The summary text a kept advisor history carries to a route that reads its compaction as text. */
const ADVISOR_SUMMARY = "ADVISOR-NATIVE-SUMMARY: the advisor reviewed the migration plan.";

/** An advisor compaction summary whose history only gpt on Responses replays (an OpenAI remote compaction). */
function advisorNativeSummary() {
	const compactionItem = { type: "compaction", encrypted_content: "advisor-native-state" };
	const replacementHistory = [
		{ type: "message", role: "user", content: [{ type: "input_text", text: "advisor-retained-decision" }] },
		compactionItem,
	];
	return {
		...createCompactionSummaryMessage(ADVISOR_SUMMARY, 100_000, new Date().toISOString(), {
			providerPayload: { type: "openaiResponsesHistory", provider: "openai", items: replacementHistory },
		}),
		preserveData: { openaiRemoteCompaction: { provider: "openai", replacementHistory, compactionItem } },
		advisorUsageAnchorStartIndex: 1,
	};
}

interface AdvisorRequest {
	model: Model;
	context: Context;
	options: SimpleStreamOptions | undefined;
}

describe("advisor route identity includes the API", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession | undefined;

	beforeAll(() => {
		tempDir = TempDir.createSync("@pi-route-identity-advisors-");
		authStorage = createInMemoryAuthStorage();
		for (const provider of ["openai", "anthropic"]) authStorage.keys.setRuntime(provider, "test-key");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await session?.dispose();
		session = undefined;
	});

	afterAll(async () => {
		authStorage.close();
		await tempDir.remove();
	});

	/**
	 * A session on Sonnet whose `advisor` role is `advisorRole`, resolved over `available` (read at each build, into a
	 * fresh array as the registry returns one: resolution caches its indexes on the array). Each advisor request is
	 * recorded and answered; `keyless` names the rows the router finds no key for, `fails` the rows whose request the
	 * provider fails with a transient error, `spendsQuota` the rows whose request the account's usage limit ends and
	 * `refuses` the rows that refuse the content.
	 */
	function advisorSession(options: {
		advisorRole: string;
		available: Model[];
		settings?: Record<string, unknown>;
		keyless?: (model: Model) => boolean;
		fails?: (model: Model) => boolean;
		spendsQuota?: (model: Model) => boolean;
		refuses?: (model: Model) => boolean;
	}): { live: AgentSession; settings: Settings; requests: AdvisorRequest[] } {
		const registry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		vi.spyOn(registry, "getAvailable").mockImplementation(() => [...options.available]);
		vi.spyOn(registry, "getApiKey").mockImplementation(async model =>
			options.keyless?.(model) ? undefined : "test-key",
		);
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"advisor.syncBacklog": "1",
			"retry.baseDelayMs": 1,
			...options.settings,
		});
		settings.setModelRole("advisor", options.advisorRole);
		const primary = createMockModel({ handler: { content: ["primary complete"] } });
		const scripted =
			options.fails !== undefined || options.refuses !== undefined || options.spendsQuota !== undefined;
		const advisorMock = createMockModel(scripted ? undefined : { handler: { content: ["advisor reviewed"] } });
		const requests: AdvisorRequest[] = [];
		const live = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model: SONNET, systemPrompt: ["Test"], tools: [], messages: [] },
				streamFn: primary.stream,
			}),
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry: registry,
			advisorTools: [],
			advisorStreamFn: (model, context, streamOptions) => {
				requests.push({ model, context, options: streamOptions });
				if (options.refuses?.(model)) {
					advisorMock.push({
						content: [],
						stopReason: "error",
						stopDetails: { type: "refusal", category: "content", explanation: "Declined." },
						errorMessage: "Refusal (content): Declined.",
					});
				} else if (options.spendsQuota?.(model)) {
					advisorMock.push({
						content: [],
						stopReason: "error",
						errorMessage: "429 insufficient_quota: You exceeded your current quota for this account.",
					});
				} else if (options.fails?.(model)) {
					advisorMock.push({ throw: "overloaded_error: provider returned error 503" });
				} else if (scripted) {
					advisorMock.push({ content: ["advisor reviewed"] });
				}
				return advisorMock.stream(model, context, streamOptions);
			},
		});
		session = live;
		return { live, settings, requests };
	}

	/** A primary turn, then the advisor's review of it once that review has ended. */
	async function review(live: AgentSession, text: string): Promise<void> {
		await live.prompt(text);
		await live.waitForIdle();
		expect(await live.waitForAdvisorCatchup(10_000)).toBe(true);
	}

	/**
	 * A primary turn and the advisor's review of it, waited through the review's own retries and route walk (a
	 * failing advisor releases the drain at once without it); true when the review ended with the advisor caught up.
	 */
	async function reviewed(live: AgentSession, text: string): Promise<boolean> {
		await live.prompt(text);
		await live.waitForIdle();
		return live.waitForAdvisorCatchup(10_000, { waitThroughRecovery: true });
	}

	function advisorAgent(live: AgentSession): Agent {
		const agent = live.getAdvisorAgent();
		if (!agent) throw new Error("Expected a live advisor agent");
		return agent;
	}

	it("rebuilds the advisor runtime when the registry re-describes its model on another API", () => {
		const available = [GPT5];
		const { live } = advisorSession({ advisorRole: selector(GPT5), available });
		expect(live.setAdvisorEnabled(true)).toBe(true);
		const before = advisorAgent(live);
		expect(before.state.model.api).toBe("openai-responses");

		// The registry's gpt-5 row moves to chat completions: the advisor's history and cache belong to the old route.
		available[0] = GPT5_COMPLETIONS;
		expect(live.setAdvisorEnabled(true)).toBe(true);

		const after = advisorAgent(live);
		expect(after).not.toBe(before);
		expect(after.state.model.api).toBe("openai-completions");
	});

	it("installs the requested model's row when the advisor agent holds the same model on another API", async () => {
		const { live, requests } = advisorSession({ advisorRole: selector(GPT5), available: [GPT5] });
		expect(live.setAdvisorEnabled(true)).toBe(true);
		const advisor = advisorAgent(live);
		// The agent holds gpt-5's chat-completions row while the router chooses the requested Responses row.
		advisor.setModel(GPT5_COMPLETIONS);
		expect(advisor.state.model.api).toBe("openai-completions");

		await review(live, "Review the migration.");

		expect(requests).toHaveLength(1);
		expect(selector(requests[0].model)).toBe(selector(GPT5));
		expect(requests[0].model.api).toBe("openai-responses");
		expect(advisor.state.model.api).toBe("openai-responses");
	});

	it("judges the advisor's native history for the route's API, not the agent's row of the same model", async () => {
		const { live, requests } = advisorSession({ advisorRole: selector(GPT5), available: [GPT5_COMPLETIONS] });
		expect(live.setAdvisorEnabled(true)).toBe(true);
		const advisor = advisorAgent(live);
		expect(advisor.state.model.api).toBe("openai-completions");
		// The agent holds the Responses row, which replays the native compaction; the route it will serve on, the
		// requested chat-completions row, does not, so the batch goes on a fresh context.
		advisor.setModel(GPT5);
		advisor.replaceMessages([advisorNativeSummary()]);

		await review(live, "Review after the API switch.");

		expect(requests).toHaveLength(1);
		const sent = JSON.stringify(requests[0].context.messages);
		expect(sent).toContain("Review after the API switch.");
		expect(sent).not.toContain("ADVISOR-NATIVE-SUMMARY");
		expect(sent).not.toContain("advisor-native-state");
	});

	it("keeps the effort a concrete chain entry gave an auto advisor serving the requested model's id on another API", async () => {
		const { live, settings, requests } = advisorSession({
			advisorRole: `${selector(GPT5)}:${AUTO_THINKING}`,
			available: [GPT5, SONNET],
			settings: { "retry.modelFallback": true, "retry.fallbackChains": { advisor: [`${selector(SONNET)}:low`] } },
			// The requested Responses row has no key, so the batch serves on the chain's `:low` entry.
			keyless: model => model === GPT5,
		});
		live.setThinkingLevel(Effort.Medium);
		expect(live.setAdvisorEnabled(true)).toBe(true);
		const advisor = advisorAgent(live);
		// The advisor agent adopts gpt-5's chat-completions row for the chain's Sonnet entry: it serves the requested
		// model's id on another API, a route other than the requested one, at the entry's effort.
		advisor.setModelResolver(model => (model.id === SONNET.id ? GPT5_COMPLETIONS : model));

		await review(live, "First turn.");
		expect(requests).toHaveLength(1);
		expect(requests[0].model.api).toBe("openai-completions");
		expect(selector(requests[0].model)).toBe(selector(GPT5));
		expect(advisor.state.thinkingLevel).toBe(Effort.Low);

		// The next boundary runs no review: only its retune of `auto` advisors could move the effort.
		cfgAdvisorReviewInterval.set(settings, 1000);
		live.setThinkingLevel(Effort.High);
		await review(live, "Second turn.");

		expect(requests).toHaveLength(1);
		expect(advisor.state.thinkingLevel).toBe(Effort.Low);
	});

	/**
	 * A live advisor keeps the row it was built on. Once discovery re-describes its model on another API, the
	 * `advisor` chain's entry for that selector resolves to the new row: one selector, two routes, as the session's
	 * own walk sees them (`route-identity-retry-walk.test.ts`). The walk reaches the new row only when it keys a
	 * route by its API too, while what belongs to the model rather than to one of its APIs — a classifier refusal —
	 * still covers both rows.
	 */
	describe("the advisor's walk keys a route by its API", () => {
		const GPT4O = bundled("openai", "gpt-4o");
		/**
		 * Model fallback on, with two chains that name each other: the advisor's role chain names gpt-4o, and
		 * gpt-4o's chain names the advisor's own selector, which resolves to whichever row the registry offers.
		 * gpt-4o, not the session's own model, is the middle, so only the advisor walks in these cases.
		 */
		const CHAIN = {
			"retry.modelFallback": true,
			"retry.fallbackChains": { advisor: [selector(GPT4O)], [selector(GPT4O)]: [selector(GPT5)] },
		};

		/** The advisor session these cases drive; the router spy reads the route it serves on as a request is made. */
		let watched: AgentSession | undefined;

		afterEach(() => {
			watched = undefined;
		});

		/**
		 * What a walk asked its router for: the candidates in order, whether each was passed over, and the route
		 * the advisor served on, all read when the request was made (the walk's own state moves on, so a test that
		 * reads the predicate later reads another moment).
		 */
		interface RouterRequest {
			candidates: RouteCandidate[];
			excluded: boolean[];
			serving: Model | undefined;
		}

		/** Every `ModelRouter.choose` of the session, in order; the answers stay the router's own. */
		function routerRequests(): RouterRequest[] {
			const calls: RouterRequest[] = [];
			const choose = ModelRouter.prototype.choose;
			vi.spyOn(ModelRouter.prototype, "choose").mockImplementation(function (
				this: ModelRouter,
				request: RouteRequest<RouteCandidate>,
			) {
				const candidates = [...request.candidates];
				calls.push({
					candidates,
					excluded: candidates.map(entry => request.excludes?.(entry) === true),
					serving: watched?.getAdvisorAgent()?.state.model,
				});
				return choose.call(this, { ...request, candidates });
			} as typeof ModelRouter.prototype.choose);
			return calls;
		}

		/**
		 * Record every cooldown a failure makes as one millisecond. A failure cools its route by the selector, which
		 * covers both rows of one model (an account's limit is not one API's), and these cases read where the batch
		 * goes, not how long a route cools.
		 */
		function shortCooldowns(): void {
			const record = ModelRouter.prototype.recordFailure;
			vi.spyOn(ModelRouter.prototype, "recordFailure").mockImplementation(function (
				this: ModelRouter,
				route: Model | string,
				failure: RouteFailure,
			) {
				return record.call(this, route, { ...failure, untilMs: Date.now() + 1 });
			} as typeof ModelRouter.prototype.recordFailure);
		}

		/** Every cooldown the session records, in order, as `selector cause`; the router records them as it would. */
		function recordedCooldowns(): string[] {
			const recorded: string[] = [];
			const record = ModelRouter.prototype.recordFailure;
			vi.spyOn(ModelRouter.prototype, "recordFailure").mockImplementation(function (
				this: ModelRouter,
				route: Model | string,
				failure: RouteFailure,
			) {
				recorded.push(`${typeof route === "string" ? route : selector(route)} ${failure.cause}`);
				return record.call(this, route, failure);
			} as typeof ModelRouter.prototype.recordFailure);
			return recorded;
		}

		/** The routes of `entries`, in order (`servingRouteKey`: the route string with its API). */
		const routesOf = (entries: readonly { model: Model }[]): string[] =>
			entries.map(entry => servingRouteKey(entry.model));

		/** The router requests of the advisor's own walk: its candidates start at the advisor's requested row. */
		const advisorCalls = (calls: RouterRequest[]): RouterRequest[] =>
			calls.filter(call => call.candidates[0]?.model.id === GPT5.id);

		/** Whether `request` passed over `model`'s route, as it answered when the request was made. */
		function excludedOn(request: RouterRequest, model: Model): boolean {
			const wanted = servingRouteKey(model);
			const index = request.candidates.findIndex(entry => servingRouteKey(entry.model) === wanted);
			if (index < 0) throw new Error(`Expected a candidate on ${wanted}`);
			return request.excluded[index];
		}

		/**
		 * An advisor built on gpt-5's chat-completions row (`builtOn` names another), after discovery moved the
		 * registry's gpt-5 to its catalog row on Responses (`movedTo` names another): the advisor's requested model
		 * stays the row it was built on, while the chain's entry `openai/gpt-5` now resolves to the other row.
		 * gpt-4o, the chain's middle model, has no key.
		 */
		function advisorAfterApiMove(options: {
			settings?: Record<string, unknown>;
			builtOn?: Model;
			middle?: Model;
			movedTo?: Model;
			keyless?: (model: Model) => boolean;
			fails?: (model: Model) => boolean;
			spendsQuota?: (model: Model) => boolean;
			refuses?: (model: Model) => boolean;
		}): { live: AgentSession; requests: AdvisorRequest[] } {
			const available = [options.builtOn ?? GPT5_COMPLETIONS, options.middle ?? GPT4O, SONNET];
			const { live, requests } = advisorSession({
				advisorRole: selector(GPT5),
				available,
				settings: { ...CHAIN, ...options.settings },
				keyless: model => model.id === GPT4O.id || options.keyless?.(model) === true,
				fails: options.fails,
				spendsQuota: options.spendsQuota,
				refuses: options.refuses,
			});
			expect(live.setAdvisorEnabled(true)).toBe(true);
			expect(advisorAgent(live).state.model.api).toBe("openai-completions");
			available[0] = options.movedTo ?? GPT5;
			watched = live;
			return { live, requests };
		}

		it("lists the chain's row of the requested model on another API as its own candidate", async () => {
			const calls = routerRequests();
			const { live } = advisorAfterApiMove({});

			await review(live, "Review the migration.");

			const walk = advisorCalls(calls);
			expect(walk.length).toBeGreaterThan(0);
			expect(routesOf(walk[0].candidates)).toEqual([
				servingRouteKey(GPT5_COMPLETIONS),
				servingRouteKey(GPT4O),
				servingRouteKey(GPT5),
			]);
		});

		it("lists a route two chains name once, as before (control)", async () => {
			const calls = routerRequests();
			const { live } = advisorSession({
				advisorRole: selector(GPT5),
				available: [GPT5_COMPLETIONS, SONNET, GPT4O],
				settings: {
					"retry.modelFallback": true,
					"retry.fallbackChains": {
						advisor: [selector(SONNET), selector(GPT4O)],
						[selector(SONNET)]: [selector(GPT4O)],
					},
				},
			});
			expect(live.setAdvisorEnabled(true)).toBe(true);

			await review(live, "Review the migration.");

			const walk = advisorCalls(calls);
			expect(walk.length).toBeGreaterThan(0);
			expect(routesOf(walk[0].candidates)).toEqual([
				servingRouteKey(GPT5_COMPLETIONS),
				servingRouteKey(SONNET),
				servingRouteKey(GPT4O),
			]);
		});

		it("serves the chain's row on the other API when the row it was built on has no key", async () => {
			const { live, requests } = advisorAfterApiMove({ keyless: model => model.api === "openai-completions" });

			await review(live, "Review the migration.");

			expect(routesOf(requests)).toEqual([servingRouteKey(GPT5)]);
		});

		it("fast-fails a rate limit when the only other usable route is the same model's other row", async () => {
			const { live, requests } = advisorAfterApiMove({});

			await review(live, "Review the migration.");

			expect(requests.map(request => request.options?.retryRateLimits)).toEqual([false]);
		});

		it("keeps the provider's rate-limit retries when the chain names no other route (control)", async () => {
			const { live, requests } = advisorSession({
				advisorRole: selector(GPT5),
				available: [GPT5_COMPLETIONS],
				settings: { "retry.modelFallback": true },
			});
			expect(live.setAdvisorEnabled(true)).toBe(true);

			await review(live, "Review the migration.");

			expect(requests.map(request => request.options?.retryRateLimits)).toEqual([undefined]);
		});

		it("walks a failed route to the same model's row on another API", async () => {
			// The failure is the endpoint's, so it cools the row the batch left and nothing else: the row the walk
			// chose serves, and the record still holds the row that failed, which a later choice reads.
			const recorded = recordedCooldowns();
			const { live, requests } = advisorAfterApiMove({ fails: model => model.api === "openai-completions" });

			expect(await reviewed(live, "Review the migration.")).toBe(true);

			expect(routesOf(requests)).toEqual([servingRouteKey(GPT5_COMPLETIONS), servingRouteKey(GPT5)]);
			expect(recorded).toEqual([`${selector(GPT5)} error`]);
			// The record holds the row that failed, and the walk's own next request still goes out on the row it
			// chose: a route record of one row holds no request of the other.
		});

		it("cools the selector when the account spends its quota, and the batch takes no row of it (control)", async () => {
			// A usage limit is the account's, not the route's: it holds every row of the model, so the walk's
			// choice does not stop it being recorded, and the batch asks no second row.
			vi.spyOn(authStorage.limits, "markReached").mockResolvedValue({ switched: false });
			const recorded = recordedCooldowns();
			const { live, requests } = advisorAfterApiMove({
				settings: { "retry.maxDelayMs": 1000 },
				spendsQuota: model => model.api === "openai-completions",
			});

			await reviewed(live, "Review the migration.");

			expect(recorded).toEqual([`${selector(GPT5)} usage`]);
			expect(routesOf(requests)).toEqual([servingRouteKey(GPT5_COMPLETIONS)]);
		});

		it("holds back only the route the walk left, not the same model's row on another API", async () => {
			const calls = routerRequests();
			const { live } = advisorAfterApiMove({ fails: model => model.api === "openai-completions" });

			expect(await reviewed(live, "Review the migration.")).toBe(true);

			// A request made while the batch is not on the Responses row, and that passes over the route the walk
			// left, keeps that row open: the walk holds one route, not every row of the selector. (A walk request
			// passes over the route it is leaving, which is that row itself while the batch serves on it.)
			const held = advisorCalls(calls).filter(
				call => excludedOn(call, GPT5_COMPLETIONS) && call.serving?.api !== GPT5.api,
			);
			expect(held.length).toBeGreaterThan(0);
			expect(held.map(call => excludedOn(call, GPT5))).toEqual(held.map(() => false));
			expect(advisorAgent(live).state.model.api).toBe("openai-responses");
		});

		it("announces the move to the same model's other row as a fallback", async () => {
			const applied: string[] = [];
			const { live } = advisorAfterApiMove({ fails: model => model.api === "openai-completions" });
			live.subscribe(event => {
				if (event.type === "retry_fallback_applied") applied.push(event.to);
			});

			expect(await reviewed(live, "Review the migration.")).toBe(true);

			// A move between the rows of one selector is a fallback like any other: before, a route string equal to
			// the requested model's ended the fallback silently, and nothing was announced.
			expect(applied.length).toBeGreaterThan(0);
			expect(new Set(applied)).toEqual(new Set([selector(GPT5)]));
		});

		it("judges each row of one selector against its own window", async () => {
			// The batch fits neither gpt-4o nor the narrow Responses row discovery moved gpt-5 to, so the walk
			// passes both over for Sonnet, the chain's last entry. Reading the Responses row's fit off the row the
			// advisor was built on, which shares its selector and keeps the catalog's window, would serve it.
			const { live, requests } = advisorAfterApiMove({
				settings: {
					"retry.fallbackChains": {
						advisor: [selector(GPT4O)],
						[selector(GPT4O)]: [selector(GPT5), selector(SONNET)],
					},
				},
				movedTo: { ...GPT5, contextWindow: 100 } as Model,
				middle: { ...GPT4O, contextWindow: 100 } as Model,
				keyless: model => model.api === "openai-completions",
			});

			await review(live, "Review the migration.");

			expect(routesOf(requests)).toEqual([servingRouteKey(SONNET)]);
		});

		it("passes over both rows of one selector after a classifier refusal (control)", async () => {
			// The cooldown a refusal records covers both rows by selector; shortened, so what this case reads is
			// the advisor's own pin, not that cooldown.
			shortCooldowns();
			const { live, requests } = advisorAfterApiMove({ refuses: model => model.api === "openai-completions" });

			// The refused batch ends on the routes left to it, which the drain reports as it may; the routes it
			// asked for are what this case reads.
			await reviewed(live, "Review the migration.");

			// The refusal judges the content for the model, not for one of its APIs: the chain's row of the
			// refusing model is passed over too, and the batch never asks it.
			expect(routesOf(requests)[0]).toBe(servingRouteKey(GPT5_COMPLETIONS));
			expect(routesOf(requests)).not.toContain(servingRouteKey(GPT5));
		});
	});
});

describe("the kept Model line follows the route with its API", () => {
	/** The Model line a hop kept: the prompt names Sonnet while the requests go to gpt-4o on Responses. */
	const ANCHOR = SONNET;
	const HOP = bundled("openai", "gpt-4o");
	const HOP_COMPLETIONS = onApi(HOP, "openai-completions");

	/** Session tools over a host that serves the model `serve` writes. */
	interface ToolsHarness {
		tools: SessionTools;
		serve: (model: Model) => void;
	}

	function sessionTools(): ToolsHarness {
		let current: Model | undefined;
		const host: SessionToolsHost = {
			agent: new Agent(),
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated(),
			effectiveExtensionRoots: () => ({}) as never,
			modelRegistry: {} as never,
			extensionRunner: () => undefined,
			clientBridge: () => undefined,
			agentKind: () => "main",
			isDisposed: () => false,
			isStreaming: () => false,
			steeringArrivalSignal: () => new AbortController().signal,
			steeringArrivalSeq: () => 0,
			steeringArrivalAdmitted: () => undefined,
			steeringArrivalRelease: () => {},
			queuedMessageCount: () => 0,
			planModeEnabled: () => false,
			sessionSpawns: () => "*",
			model: () => current,
			memoryBackendSession: () => ({}) as never,
			clearInheritedProviderPromptCacheKey: () => {},
			transcriptPromptCacheLive: () => false,
			toolDefinitionsDigest: () => "",
			clearMemoryPromotionSnapshot: () => {},
			captureMemoryPromotionSnapshot: () => {},
			adoptMemoryRecall: () => {},
			memoryRecall: () => undefined,
			memoryRecallScope: () => undefined,
			emitNotice: () => {},
			notifyCommandMetadataChanged: () => {},
			localProtocolOptions: () => ({}),
			evalPreludes: () => [],
			sessionAgents: () => [],
			waitForUser: dialog => dialog(),
		};
		const tools = new SessionTools(host, {
			baseSystemPrompt: [],
			rebuildSystemPrompt: async toolNames => ({ systemPrompt: [toolNames.join(",")] }),
		});
		// The rebuild a switch may start renders nothing these cases read.
		vi.spyOn(tools, "refreshBaseSystemPrompt").mockResolvedValue(undefined);
		return {
			tools,
			serve: model => {
				current = model;
			},
		};
	}

	/** A retry-fallback hop from Sonnet to gpt-4o on Responses that keeps Sonnet's Model line. */
	function hop(): ToolsHarness {
		const harness = sessionTools();
		harness.serve(ANCHOR);
		harness.serve(HOP);
		harness.tools.keepModelLineForHop(ANCHOR);
		// The kept line holds while the requests go to the hop's route.
		expect(harness.tools.promptModelString).toBe(selector(ANCHOR));
		return harness;
	}

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("names the model the requests go to once they go to the hop model's row on another API", () => {
		const { tools, serve } = hop();

		serve(HOP_COMPLETIONS);

		expect(tools.promptModelString).toBe(selector(HOP));
	});

	it("ends the kept line on a switch to the hop model's row on another API", async () => {
		const { tools, serve } = hop();

		serve(HOP_COMPLETIONS);
		await tools.syncAfterModelChange(tools.resolveActiveEditMode(), HOP);
		serve(HOP);
		await tools.syncAfterModelChange(tools.resolveActiveEditMode(), HOP_COMPLETIONS);

		expect(tools.promptModelString).toBe(selector(HOP));
	});
});

describe("transcript cache-miss markers", () => {
	function message(id: string, parentId: string | null, api?: Api): SessionMessageEntry {
		const base = { type: "message" as const, id, parentId, timestamp: "2025-01-01T00:00:00Z" };
		if (!api) return { ...base, message: { role: "user", content: `request ${id}`, timestamp: 1 } };
		return {
			...base,
			message: {
				role: "assistant",
				content: [{ type: "text", text: `reply ${id}` }],
				api,
				provider: "openai",
				model: "gpt-5",
				usage: {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 1,
			},
		};
	}

	function markers(secondApi: Api): boolean[] | undefined {
		const entries: SessionEntry[] = [
			message("1", null),
			message("2", "1", "openai-responses"),
			message("3", "2"),
			message("4", "3", secondApi),
		];
		return buildSessionContext(entries, undefined, undefined, { transcript: true }).cacheMissExplainedAt;
	}

	it("explains a cache miss on a turn whose API differs from the previous turn's on the same model", () => {
		// Control: the same route twice explains nothing.
		expect(markers("openai-responses")).toEqual([false, false, false, false]);
		expect(markers("openai-completions")).toEqual([false, false, false, true]);
	});
});
