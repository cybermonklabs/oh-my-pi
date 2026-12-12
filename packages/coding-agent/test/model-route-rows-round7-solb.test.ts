/**
 * The rows of LINUX-2309's `c-member-tests` for GPT-6.1 Sol's verdict on the member (e23d9142, comment 2fb0c639)
 * that hold findings S2 (the stop of a steer queued while a run chooses its route), S4 (an advisor's context fitted
 * to the route that serves it) and S6 (fallback attribution when the route a person's choice is served on between
 * runs is already installed), each named after it (`round 7, verdict finding SN (...)`). Each row drives a
 * production entry point (RPC mode's `prompt` and its `prompt_result` / `session_settled` reports, an advisor batch
 * through a session's prompt, a person's model choice through `AgentSession.setModel`) and asserts what the caller
 * sees: the frames an RPC client gets, the size of each request a provider received, the serving model the task
 * executor publishes as a subagent's receipt. A second row of S2 and S6 asserts the same outcome without the
 * member's route stop or idle route, so the code before the member answers it too.
 */
import { describe, expect, it, vi } from "bun:test";
import type { Context, Model } from "@oh-my-pi/pi-ai";
import { RpcPromptResults, reportPromptResult } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-prompt-results";
import { RpcSessionSettleWatcher } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-session-settle";
import type { RpcPromptResultFrame } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import {
	advisorBatch,
	HOUR_MS,
	OK,
	OPUS_ROUTE,
	type RouteRequest,
	requestedOf,
	routeOf,
	routesOf,
	SOL_ROUTE,
	turn,
	useRouteRows,
} from "./helpers/model-route-rows";

const OPUS_4_5_ROUTE = "anthropic/claude-opus-4-5";
const MINI_ROUTE = "openai/gpt-4o-mini";
const GEMINI_ROUTE = "google/gemini-2.5-flash";
const MINUTE_MS = 60_000;
const OUTAGE = "error: 503 Service Unavailable";
const SOL_TO_OPUS = { [SOL_ROUTE]: [OPUS_ROUTE] };

const rows = useRouteRows({
	name: "model-route-rows-round7-solb",
	// A 1,000-token window for Opus 4.5, whose context promotion goes to Opus 5.5 (round 6's advisor writer row):
	// an advisor batch on Opus 4.5 overflows it, so the advisor's maintenance promotes it before the batch runs.
	extraYml: `  anthropic:
    modelOverrides:
      claude-opus-4-5:
        contextWindow: 1000
        contextPromotionTarget: ${OPUS_ROUTE}
`,
});

/**
 * Whether `predicate` holds within `ms`, polled on the real clock: the session's runs wait on real timers, and a
 * row must read a report that never comes as `false`, not hang.
 */
async function eventually(predicate: () => boolean, ms = 3_000): Promise<boolean> {
	const end = performance.now() + ms;
	while (!predicate()) {
		if (performance.now() > end) return false;
		await Bun.sleep(20);
	}
	return true;
}

/** What an RPC client reads off a `prompt_result`: its status and its error's stop fields, or that none came. */
function outcomeOf(frame: RpcPromptResultFrame | undefined) {
	if (!frame) return "no prompt_result";
	return {
		status: frame.status,
		code: frame.error?.code,
		retryable: frame.error?.retryable,
		route: frame.error?.route,
		retryAtMs: frame.error?.retryAtMs,
	};
}

const STEER = "A steer sent while the run chose its route";

/**
 * Sol cools an hour, past `retry.maxDelayMs`; the chain is Sol, then Opus. An RPC client sends a prompt; while its
 * run's route choice reads Opus's key, the client sends a `prompt` with `streamingBehavior: "steer"`, and Opus then
 * has no key. (Where a run reads no route's key before its request, the steer arrives at the run's own key read, as
 * the run starts.) Returns what the client received: each prompt's `prompt_result` and the `session_settled` frames,
 * waited for up to three seconds after the session is idle.
 */
async function steerDuringRouteChoice() {
	const cooldownEnd = Date.now() + HOUR_MS;
	rows.registry.suppressSelector(SOL_ROUTE, cooldownEnd);
	const { live, requests } = rows.session({ model: rows.sol, chains: SOL_TO_OPUS, answer: () => OK });
	// RPC mode's reporters, fed every session event as rpc-mode feeds them.
	const frames = new Map<string | undefined, RpcPromptResultFrame>();
	let settledFrames = 0;
	const results = new RpcPromptResults(live, frame => frames.set(frame.id, frame));
	const settleWatcher = new RpcSessionSettleWatcher(live, () => settledFrames++);
	live.subscribe(event => {
		results.observe(event);
		settleWatcher.observe(event);
	});

	let steerSent: Promise<boolean> | undefined;
	let steerQueued = false;
	const sendSteer = async (): Promise<void> => {
		if (!steerSent) {
			// RPC mode's `prompt` command with `streamingBehavior: "steer"` (dispatchOrderedUserInput).
			const ticket = results.begin("steer");
			steerSent = live.prompt(STEER, { streamingBehavior: "steer", origin: "outside" });
			reportPromptResult({ ticket, prompt: steerSent, results, onError: () => {} });
			void steerSent.then(
				queued => {
					steerQueued = queued && live.queuedMessageCount > 0;
				},
				() => {},
			);
		}
		// The key read goes on once the steer is queued (bounded, so a queue that waited on the run would not hang it).
		await Promise.race([steerSent.catch(() => false), Bun.sleep(2_000)]);
	};
	const getApiKey = rows.registry.getApiKey.bind(rows.registry);
	vi.spyOn(rows.registry, "getApiKey").mockImplementation(async (model, ...rest) => {
		if (model.provider !== "anthropic") return getApiKey(model, ...rest);
		if (live.agent.state.isStreaming) await sendSteer();
		return undefined;
	});
	const agentKey = live.agent.getApiKey;
	live.agent.getApiKey = async (model: Model) => {
		if (live.agent.state.isStreaming) await sendSteer();
		return agentKey?.(model);
	};

	const first = results.begin("first");
	reportPromptResult({
		ticket: first,
		prompt: live.prompt("Every route Sol's chain names is closed now", { origin: "outside" }),
		results,
		onError: () => {},
	});
	await eventually(() => frames.has("first"), 10_000);
	await live.waitForIdle();
	await eventually(() => frames.has("steer") && settledFrames > 0);
	return {
		cooldownEnd,
		routes: routesOf(requests),
		steerQueued,
		first: frames.get("first"),
		steer: frames.get("steer"),
		sessionSettled: settledFrames > 0,
		streaming: live.isStreaming,
	};
}

/** Four characters a token: the size of a request a provider received, its system prompt, messages and tools. */
const requestTokens = (context: Context): number =>
	Math.ceil(JSON.stringify([context.systemPrompt ?? "", context.messages, context.tools ?? []]).length / 4);

/** The context window of the registry's model of `route` (`provider/id`). */
function windowOf(route: string): number {
	const slash = route.indexOf("/");
	return rows.model(route.slice(0, slash), route.slice(slash + 1)).contextWindow ?? 0;
}

/**
 * The session starts on GPT-4o mini; Sol cools an hour and its chain is Sol, then Opus. A person chooses Sol between
 * runs (RPC `set_model` and the model picker call `AgentSession.setModel`), and the next run is answered.
 */
async function chooseCoolingSolBetweenRuns() {
	rows.registry.suppressSelector(SOL_ROUTE, Date.now() + HOUR_MS);
	const { live, requests } = rows.session({
		model: rows.model("openai", "gpt-4o-mini"),
		chains: SOL_TO_OPUS,
		answer: () => OK,
	});
	await live.setModel(rows.sol);
	const between = live.model && routeOf(live.model);
	await turn(live, "The first run after the person chose Sol");
	return { live, requests, between };
}

describe("c-member-tests rows: GPT-6.1 Sol's verdict on the member (e23d9142, 2fb0c639), slice solb", () => {
	describe("round 7, verdict finding S2 (report the stop for steering queued during route selection)", () => {
		it("round 7, verdict finding S2 (report the stop for steering queued during route selection): an RPC prompt with streamingBehavior steer queued while the run's route choice reads Opus's key, Opus then keyless and Sol cooling past the bound: both prompts' prompt_result is the retryable stop naming Sol and its deadline, and the RPC session settles", async () => {
			const outcome = await steerDuringRouteChoice();
			const stop = {
				status: "error" as const,
				code: "model_cooldown" as const,
				retryable: true,
				route: SOL_ROUTE,
				retryAtMs: outcome.cooldownEnd,
			};

			expect({
				steerQueued: outcome.steerQueued,
				routes: outcome.routes,
				first: outcomeOf(outcome.first),
				steer: outcomeOf(outcome.steer),
				sessionSettled: outcome.sessionSettled,
			}).toEqual({ steerQueued: true, routes: [], first: stop, steer: stop, sessionSettled: true });
		}, 20_000);

		it("round 7, verdict finding S2 (report the stop for steering queued during route selection), outcome only: an RPC prompt with streamingBehavior steer accepted as a run starts on a chain whose first route cools receives its prompt_result, and the RPC session settles", async () => {
			const outcome = await steerDuringRouteChoice();

			expect({
				steerQueued: outcome.steerQueued,
				firstAnswered: outcome.first !== undefined,
				steerAnswered: outcome.steer !== undefined,
				sessionSettled: outcome.sessionSettled,
				streaming: outcome.streaming,
			}).toEqual({
				steerQueued: true,
				firstAnswered: true,
				steerAnswered: true,
				sessionSettled: true,
				streaming: false,
			});
		}, 20_000);
	});

	it("round 7, verdict finding S4 (fit advisor context to the route that will serve it): an advisor whose history overflows Opus 4.5's 1,000-token window is promoted to Opus 5.5, which cools: no advisor request is larger than the window of the route that receives it", async () => {
		rows.registry.suppressSelector(OPUS_ROUTE, Date.now() + 10 * MINUTE_MS, OUTAGE);
		const { live, requests } = rows.session({
			model: rows.model("openai", "gpt-4o-mini"),
			// The advisor role's chain: its candidates are the requested model, then the role's model and Gemini.
			chains: { advisor: [GEMINI_ROUTE] },
			roles: { advisor: OPUS_4_5_ROUTE },
			settings: {
				"advisor.syncBacklog": "1",
				"compaction.enabled": true,
				"compaction.methodOrder": ["soft"],
				"contextPromotion.enabled": true,
			},
			answer: () => OK,
			advisor: () => OK,
		});
		expect(live.setAdvisorEnabled(true)).toBe(true);

		// The reviewed turn carries about a thousand tokens of its own, beside the advisor's system prompt: the batch
		// overflows Opus 4.5 and fits Opus 5.5.
		await advisorBatch(live, `Review this turn. ${"the quick brown fox jumps over the lazy dog. ".repeat(90)}`);
		const advisorRequests = requests
			.filter((request: RouteRequest) => request.by === "advisor")
			.map(request => ({
				route: request.route,
				tokens: requestTokens(request.context),
				window: windowOf(request.route),
			}));

		expect(advisorRequests.filter(request => request.tokens > request.window)).toEqual([]);
	}, 20_000);

	describe("round 7, verdict finding S6 (keep fallback attribution when the idle route is already installed)", () => {
		it("round 7, verdict finding S6 (keep fallback attribution when the idle route is already installed): a person's choice of cooling Sol between runs is served on Opus, and once Opus answered the session's serving model, the receipt the task executor publishes, names Opus as a fallback", async () => {
			const { live, requests, between } = await chooseCoolingSolBetweenRuns();
			const served = live.servingModel;
			const requested = requestedOf(live);

			expect({
				between,
				routes: routesOf(requests),
				requested: requested && routeOf(requested),
				served: served?.modelIdentity,
				isFallback: served?.isFallback,
			}).toEqual({
				between: OPUS_ROUTE,
				routes: [OPUS_ROUTE],
				requested: SOL_ROUTE,
				served: OPUS_ROUTE,
				isFallback: true,
			});
		});

		it("round 7, verdict finding S6 (keep fallback attribution when the idle route is already installed), outcome only: after a person's choice of cooling Sol, the serving model the task executor publishes names the route that answered, and marks it a fallback exactly when it is not Sol", async () => {
			const { live, requests } = await chooseCoolingSolBetweenRuns();
			const answeredBy = requests.at(-1)?.route;
			const served = live.servingModel;

			expect({
				answered: requests.length > 0 && requests.every(request => request.route !== MINI_ROUTE),
				served: served?.modelIdentity,
				isFallback: served?.isFallback,
			}).toEqual({ answered: true, served: answeredBy, isFallback: answeredBy !== SOL_ROUTE });
		});
	});
});
