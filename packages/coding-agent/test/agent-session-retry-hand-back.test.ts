/**
 * The retry walk hands the failed route back to the policy (`#handedBackRoutes` in turn-recovery.ts) when the only
 * alternates cool past `retry.maxDelayMs`, and only for the serving route it walked from: a turn ends on
 * `model_cooldown` unless a usable route was left, and then the attempt budget ends it with the provider's text.
 * These rows pin the bounds of that hand-back: a same-route 429 retry, the reasons that prohibit another send, the
 * end of the saga (after a recovered turn, and a new session or a session switch while a retry is in flight), an
 * account rotation on one route, a retry that a model resolver moves to another API under the same selector, two
 * retries it moves to another API and back, and a walk that switches or waits away from a handed-back route, which
 * empties the saga's handed-back routes before it comes back to that route.
 */
import { expect, it, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import { Agent } from "@oh-my-pi/pi-agent-core";
import * as compaction from "@oh-my-pi/pi-agent-core/compaction";
import { streamSimple } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	ModelRouter,
	type RouteAnswer,
	type RouteCandidate,
	type RouteRequest,
} from "@oh-my-pi/pi-coding-agent/session/model-router";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgRetryMaxRetries } from "@oh-my-pi/pi-coding-agent/session/settings";
import { withTimeout } from "@oh-my-pi/pi-utils";
import {
	CONTEXT_OVERFLOW,
	expectCooldownStop,
	lastRouteStopOf,
	OK,
	OPUS_ROUTE,
	OVERLOADED,
	routeOf,
	routesOf,
	seedTurns,
	SOL_ROUTE,
	terminalTurn,
	type TerminalResult,
	useRouteRows,
} from "./helpers/model-route-rows";

const rows = useRouteRows({ name: "agent-session-retry-hand-back" });
const cap = 1_000;
const wait = 120_000;
const deny: MockResponse = {
	stopReason: "error",
	errorMessage: "OAuth authentication is currently not allowed for this organization.",
};
const refusal: MockResponse = {
	stopReason: "error",
	stopDetails: { type: "refusal", category: "cyber", explanation: "Classifier declined." },
	errorMessage: "Refusal (cyber): Classifier declined this turn.",
};
const RATE_LIMIT_BODY = JSON.stringify({
	type: "error",
	error: {
		type: "rate_limit_error",
		message: "This request would exceed your account's rate limit. Please try again later.",
	},
});
const throttle = (ms: number): MockResponse => ({
	stopReason: "error",
	errorMessage: `429 ${RATE_LIMIT_BODY} retry-after-ms=${ms}`,
});
const creditBalance: MockResponse = { stopReason: "error", errorMessage: "402 Insufficient credit balance" };

function coolFor(route: string, ms: number) {
	const deadline = Date.now() + ms;
	rows.registry.suppressSelector(route, deadline, "cooling in this test");
	return deadline;
}

function keepCold(route: string) {
	return coolFor(route, wait);
}

const originalSchedulerWait = scheduler.wait.bind(scheduler);

/**
 * The row's clock: `Date.now` and `performance.now` stand still, and only a wait of the product on `scheduler.wait`
 * (a retry's delay, a run's wait for a cooling route: `sleepLong`) moves them, by the time it asked for, rounded up
 * to a whole millisecond; the wait then ends after one macrotask. A runner that stalls cannot age a cooldown the
 * row set, as it can under `mockSchedulerWaitWithClock`, which adds the wall clock's own time. `onWait` hears each
 * wait.
 */
function standStillClock(onWait: (ms: number) => void): void {
	const wall = Date.now();
	const ticks = Math.floor(performance.now());
	let waited = 0;
	vi.spyOn(Date, "now").mockImplementation(() => wall + waited);
	vi.spyOn(performance, "now").mockImplementation(() => ticks + waited);
	vi.spyOn(scheduler, "wait").mockImplementation((delayMs, options) => {
		const ms = Math.ceil(delayMs);
		waited += ms;
		onWait(ms);
		return originalSchedulerWait(0, options);
	});
}

/** A router answer as a row compares it: `model <route>`, `wait <route> <ms left>ms` (or `blocked`), else its kind. */
function answerText<T extends RouteCandidate>(answer: RouteAnswer<T>): string {
	if (answer.kind === "model") return `model ${routeOf(answer.candidate.model)}`;
	if (answer.kind === "wait" || answer.kind === "blocked") {
		return `${answer.kind} ${answer.cooling.route} ${answer.cooling.untilMs - Date.now()}ms`;
	}
	return answer.kind;
}

function expectBudget(result: TerminalResult, tries: number) {
	const spent = `Retry budget exhausted after ${tries} ${tries === 1 ? "retry" : "retries"}`;
	expect(result.prompt.status).toBe("error");
	expect(result.prompt.error?.code ?? null).not.toBe("model_cooldown");
	expect(result.reply?.errorMessage).toContain(spent);
	expect(result.reply?.errorMessage).toContain(OVERLOADED.errorMessage!);
}

it.each([false, true])(
	"overload after a same-route 429 retry with rateLimitWalksChain=%p ends on attempts",
	async walk => {
		const { live, requests } = rows.session({
			model: rows.opus,
			chains: { [OPUS_ROUTE]: [SOL_ROUTE] },
			maxRetries: 1,
			settings: { "retry.maxDelayMs": cap, "retry.rateLimitWalksChain": walk },
			answer: (_model, n) => (n === 1 ? throttle(25) : OVERLOADED),
		});
		const originalStream = live.agent.streamFn;
		live.agent.streamFn = async (model, context, options) => {
			const events = await originalStream(model, context, options);
			const output = new AssistantMessageEventStream();
			void (async () => {
				try {
					for await (const event of events) {
						if (event.type === "error" && event.error.errorMessage?.includes("rate_limit_error")) {
							event.error.errorStatus = 429;
							event.error.errorRetryAfterMs = 25;
						}
						output.push(event);
					}
				} catch (error) {
					output.fail(error);
				}
			})();
			return output;
		};
		keepCold(SOL_ROUTE);
		const result = await terminalTurn(live, "Retry on the same route, then fail on the attempt budget");
		expect(routesOf(requests)).toEqual([OPUS_ROUTE, OPUS_ROUTE]);
		expectBudget(result, 1);
	},
);

it.each([
	["per-wait cap", throttle(30_000)],
	["classifier refusal", refusal],
	["account-policy denial", deny],
	["empty balance", creditBalance],
] as const)("a handed-back route blocked by %s still reports the cooling alternate", async (_case, stop) => {
	const { live, requests } = rows.session({
		model: rows.opus,
		chains: { [OPUS_ROUTE]: [SOL_ROUTE] },
		maxRetries: 1,
		settings: { "retry.maxDelayMs": cap },
		answer: (_model, n) => (n === 1 ? OVERLOADED : stop),
	});
	const deadline = keepCold(SOL_ROUTE);
	const result = await terminalTurn(live, "The retry failed with a reason that prohibits another send");
	expect(routesOf(requests)).toEqual([OPUS_ROUTE, OPUS_ROUTE]);
	expect(result.prompt.error?.code).toBe("model_cooldown");
	expectCooldownStop(lastRouteStopOf(live), SOL_ROUTE, deadline);
});

it.each(["next prompt", "manual compaction", "switch away and back"] as const)(
	"a recovered saga cannot lend its hand-back across %s",
	async boundary => {
		const summaries = vi.spyOn(compaction, "compact").mockImplementation(async preparation => ({
			summary: "Compact the previous discussion",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
		}));
		const { live, requests } = rows.session({
			model: rows.opus,
			chains: { [OPUS_ROUTE]: [SOL_ROUTE] },
			maxRetries: 1,
			settings: { "retry.maxDelayMs": cap, "compaction.methodOrder": ["soft"], "compaction.keepRecentTokens": 300 },
			seed: manager => seedTurns(manager, rows.opus, 40),
			answer: (_model, n) => (n === 2 ? OK : OVERLOADED),
		});
		const firstDeadline = keepCold(SOL_ROUTE);
		const first = await terminalTurn(live, "Recover after one failure");
		expect(first.reply?.stopReason).toBe("stop");
		expect(routesOf(requests)).toEqual([OPUS_ROUTE, OPUS_ROUTE]);
		if (boundary === "manual compaction") {
			await live.compact();
			expect(summaries).toHaveBeenCalledTimes(1);
		}
		if (boundary === "switch away and back") {
			await live.setModel(rows.sol, "default", { persist: false });
			expect(live.model?.id).toBe(rows.sol.id);
			await live.setModel(rows.opus, "default", { persist: false });
			expect(live.model?.id).toBe(rows.opus.id);
		}
		cfgRetryMaxRetries.override(live.settings, 0);
		const second = await terminalTurn(live, "A fresh turn gets zero retries");
		expect(routesOf(requests)).toEqual([OPUS_ROUTE, OPUS_ROUTE, OPUS_ROUTE]);
		expect(second.prompt.error?.code).toBe("model_cooldown");
		expectCooldownStop(lastRouteStopOf(live), SOL_ROUTE, firstDeadline);
	},
);

it("same-saga compaction clears the hand-back before a fresh attempt budget", async () => {
	const summaries = vi.spyOn(compaction, "compact").mockImplementation(async preparation => ({
		summary: "Compact the previous discussion",
		firstKeptEntryId: preparation.firstKeptEntryId,
		tokensBefore: preparation.tokensBefore,
	}));
	const { live, requests } = rows.session({
		model: rows.opus,
		chains: { [OPUS_ROUTE]: [SOL_ROUTE] },
		maxRetries: 1,
		settings: {
			"retry.maxDelayMs": cap,
			"compaction.enabled": true,
			"compaction.methodOrder": ["soft"],
			"compaction.keepRecentTokens": 300,
		},
		seed: manager => seedTurns(manager, rows.opus, 40),
		answer: (_model, n) => (n === 2 ? CONTEXT_OVERFLOW : OVERLOADED),
	});
	const deadline = keepCold(SOL_ROUTE);
	live.subscribe(event => {
		if (event.type === "auto_compaction_end" && event.result) cfgRetryMaxRetries.override(live.settings, 0);
	});
	const result = await terminalTurn(live, "Compact the overflow, then fail the new attempt");
	expect(summaries).toHaveBeenCalled();
	expect(routesOf(requests)).toEqual([OPUS_ROUTE, OPUS_ROUTE, OPUS_ROUTE]);
	expect(result.prompt.error?.code).toBe("model_cooldown");
	expectCooldownStop(lastRouteStopOf(live), SOL_ROUTE, deadline);
});

it("one model route keeps its turn budget when the provider rotates from one account to another", async () => {
	const model = rows.model("openai-codex", "gpt-5.6-sol");
	const label = routeOf(model);
	const sessionId = "agent-session-retry-hand-back-rotation";
	const accountKeys = ["codex-fake-a", "codex-fake-b"];
	await rows.authStorage.credentials.set(
		model.provider,
		accountKeys.map(key => ({ type: "api_key", key })),
	);
	rows.onCleanup(() => rows.authStorage.credentials.set(model.provider, []));
	const keys: string[] = [];
	const accountDenial: MockResponse = {
		stopReason: "error",
		errorMessage: `Codex error event: The '${model.id}' model is not supported when using Codex with a ChatGPT account. (code=model_not_found)`,
	};
	const mock = createMockModel({
		id: model.id,
		provider: model.provider,
		handler: (_context, options) => {
			const key = options?.apiKey;
			expect(typeof key).toBe("string");
			keys.push(String(key));
			return keys.length === 2 ? accountDenial : OVERLOADED;
		},
	});
	const agent = new Agent({
		getApiKey: selected => rows.registry.resolver(selected, sessionId),
		sessionId,
		initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
		streamFn: (_selected, context, options) => streamSimple(mock.model, context, options),
	});
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"retry.baseDelayMs": 1,
		"retry.maxRetries": 2,
		"retry.maxDelayMs": cap,
		"retry.modelFallback": true,
		"retry.fallbackChains": { [label]: [OPUS_ROUTE] },
	});
	settings.setModelRole("default", label);
	const live = rows.track(
		new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry: rows.registry,
			providerSessionId: sessionId,
		}),
	);
	keepCold(OPUS_ROUTE);
	const result = await terminalTurn(live, "Recover a different account on this model");
	expect(keys).toHaveLength(4);
	expect(keys[1]).toBe(keys[0]);
	expect(keys[2]).not.toBe(keys[1]);
	expect(keys[3]).toBe(keys[2]);
	expect([...new Set(keys)].sort()).toEqual(accountKeys);
	expectBudget(result, 2);
});

it.each([false, true])("an active retry changes API under the same selector=%p", async changesApi => {
	const original = rows.sol;
	const replacement = { ...original, api: "openai-completions" } as typeof original;
	const apis: string[] = [];
	const { live, requests } = rows.session({
		model: original,
		chains: { [SOL_ROUTE]: [OPUS_ROUTE] },
		maxRetries: 1,
		settings: { "retry.maxDelayMs": cap },
		answer: () => OVERLOADED,
	});
	const originalStream = live.agent.streamFn;
	live.agent.streamFn = (model, context, options) => {
		apis.push(model.api);
		return originalStream(model, context, options);
	};
	const deadline = keepCold(OPUS_ROUTE);
	live.subscribe(event => {
		if (changesApi && event.type === "auto_retry_start") {
			live.agent.setModelResolver(model => (model.id === original.id ? replacement : model));
		}
	});
	const result = await terminalTurn(live, "Retry after checking the serving configuration");
	expect(routesOf(requests)).toEqual([SOL_ROUTE, SOL_ROUTE]);
	expect(apis).toEqual([original.api, changesApi ? replacement.api : original.api]);
	if (changesApi) {
		// Chat Completions is another route than Responses under the same selector: no walk handed it back, so the
		// alternate's cooldown ends the turn.
		expect(result.prompt.error?.code).toBe("model_cooldown");
		expectCooldownStop(lastRouteStopOf(live), OPUS_ROUTE, deadline);
	} else {
		expectBudget(result, 1);
	}
});

// `plan[k]` is the API the model resolver gives the one selector from the retry k+1 on: X is the model's own API
// (OpenAI Responses), Y is Chat Completions under the same selector.
it.each([
	["walk 1 handed back the route that fails last (X, Y, X)", ["chat", "orig"]],
	["the last walk handed back the route that fails last (X, Y, Y)", ["chat", "chat"]],
	["one route serves throughout (X, X, X)", ["orig", "orig"]],
] as const)("two retries end on the attempt budget where %s", async (_name, plan) => {
	const original = rows.sol;
	const replacement = { ...original, api: "openai-completions" } as typeof original;
	const apis: string[] = [];
	const { live, requests } = rows.session({
		model: original,
		chains: { [SOL_ROUTE]: [OPUS_ROUTE] },
		maxRetries: 2,
		settings: { "retry.maxDelayMs": cap },
		answer: () => OVERLOADED,
	});
	const originalStream = live.agent.streamFn;
	live.agent.streamFn = (model, context, options) => {
		apis.push(model.api);
		return originalStream(model, context, options);
	};
	keepCold(OPUS_ROUTE);
	let retry = -1;
	live.subscribe(event => {
		if (event.type !== "auto_retry_start") return;
		retry++;
		const serving = plan[retry] === "chat" ? replacement : original;
		live.agent.setModelResolver(model => (model.id === original.id ? serving : model));
	});
	const result = await terminalTurn(live, "Retry twice while the serving API moves");
	expect(routesOf(requests)).toEqual([SOL_ROUTE, SOL_ROUTE, SOL_ROUTE]);
	expect(apis).toEqual([original.api, ...plan.map(api => (api === "chat" ? replacement.api : original.api))]);
	// A walk of this saga handed back every route that fails last (walk 1 handed back X before walk 2 handed back
	// Y), so a usable route was left and the attempt budget ends the turn, not the alternate's cooldown.
	expectBudget(result, 2);
});

it.each(["new", "switch"])("a hand-back cannot cross a mid-retry session transition via %s", async transition => {
	const { live } = rows.session({
		model: rows.sol,
		chains: { [SOL_ROUTE]: [OPUS_ROUTE] },
		maxRetries: 1,
		settings: { "retry.maxDelayMs": cap },
		answer: () => OVERLOADED,
	});
	const target = transition === "switch" ? SessionManager.createEmptySessionFile(rows.dir) : undefined;
	const originalStream = live.agent.streamFn;
	const secondStarted = Promise.withResolvers<void>();
	const outbound: string[] = [];
	const retries: number[] = [];
	live.subscribe(event => {
		if (event.type === "auto_retry_start") retries.push(event.attempt);
	});
	// The same-route retry's request waits until the transition aborts it, so the transition lands mid-saga.
	live.agent.streamFn = async (model, context, options) => {
		outbound.push(routeOf(model));
		if (outbound.length === 2) {
			const signal = options?.signal;
			if (!signal) throw new Error("retry has no abort signal");
			const aborted = Promise.withResolvers<void>();
			signal.addEventListener("abort", () => aborted.resolve(), { once: true });
			if (signal.aborted) aborted.resolve();
			secondStarted.resolve();
			await aborted.promise;
		}
		return originalStream(model, context, options);
	};
	const oldId = live.sessionManager.getSessionId();
	keepCold(OPUS_ROUTE);
	const oldTurn = live.prompt("Hold the retry while the session changes").then(
		() => {},
		() => {},
	);
	try {
		await withTimeout(secondStarted.promise, 5_000, "no same-route retry started");
		// Walk 1 handed the route back to the policy, and its same-route retry is in flight.
		expect(retries).toEqual([1]);
		expect(outbound).toEqual([SOL_ROUTE, SOL_ROUTE]);
		const changed = target
			? await live.switchSession(target, { keepModel: true, preserveLocalCwd: true })
			: await live.newSession();
		expect(changed).toBe(true);
		expect(live.sessionManager.getSessionId()).not.toBe(oldId);
		await oldTurn;
		cfgRetryMaxRetries.override(live.settings, 0);
		const deadline = keepCold(OPUS_ROUTE);
		const fresh = await terminalTurn(live, "Fail the new session's first and only attempt");
		expect(outbound).toEqual([SOL_ROUTE, SOL_ROUTE, SOL_ROUTE]);
		// The transition ended the old saga, so its hand-back does not reach the new session's turn.
		expect(fresh.prompt.error?.code).toBe("model_cooldown");
		expectCooldownStop(lastRouteStopOf(live), OPUS_ROUTE, deadline);
	} finally {
		live.agent.abort();
		await oldTurn;
	}
});

it("a walk that switched away clears this saga's hand-back of the route it comes back to", async () => {
	const third = routeOf(rows.model("anthropic", "claude-sonnet-4-5"));
	const { live, requests } = rows.session({
		model: rows.sol,
		chains: { [SOL_ROUTE]: [OPUS_ROUTE, third] },
		maxRetries: 3,
		settings: { "retry.maxDelayMs": cap },
		answer: () => OVERLOADED,
	});
	// Walk 1 finds every alternate a dead end, so it hands the requested route back to the policy.
	keepCold(OPUS_ROUTE);
	let deadline = keepCold(third);
	let retry = 0;
	live.subscribe(event => {
		if (event.type !== "auto_retry_start") return;
		retry++;
		// Before requests 3 and 4 every route but the third can serve: walk 2 switches to the alternate, and walk 3
		// comes back to the requested route (`#heldRoutes` holds the requested route only until the next walk). The
		// third route stays a dead end, so at walk 4 it is the only alternate left: walk 3 held back the one it left.
		if (retry === 1 || retry === 2) {
			rows.registry.clearSuppressedSelectors();
			deadline = keepCold(third);
		}
		if (retry === 3) keepCold(OPUS_ROUTE);
	});
	const result = await terminalTurn(live, "Walk away from the requested route and come back to it");
	expect(routesOf(requests)).toEqual([SOL_ROUTE, SOL_ROUTE, OPUS_ROUTE, SOL_ROUTE]);
	// Walk 2 switched, which emptied this saga's handed-back routes, so no usable route is left when walk 4 finds
	// the attempts spent, and the third route's cooldown ends the turn.
	expect(result.prompt.error?.code).toBe("model_cooldown");
	expectCooldownStop(lastRouteStopOf(live), third, deadline);
});

it("a walk that switches away and back revokes the original hand-back", async () => {
	const thirdRoute = "anthropic/claude-haiku-4-5-20251001";
	let calls = 0;
	let deadline = 0;
	const { live, requests } = rows.session({
		model: rows.sol,
		chains: { [SOL_ROUTE]: [OPUS_ROUTE, thirdRoute] },
		maxRetries: 4,
		settings: { "retry.maxDelayMs": cap },
		answer: () => {
			calls++;
			// Calls 2 to 4 find every route usable but the third: walk 2 switches to the alternate and walk 3 back to
			// the requested route. Call 4 leaves no retry, so walk 4 finds only the third route, cooling past the cap.
			if (calls === 2 || calls === 3 || calls === 4) {
				rows.registry.clearSuppressedSelectors();
				deadline = keepCold(thirdRoute);
				if (calls === 4) cfgRetryMaxRetries.override(live.settings, 0);
			}
			return OVERLOADED;
		},
	});
	keepCold(OPUS_ROUTE);
	keepCold(thirdRoute);
	const result = await terminalTurn(live, "Use the first route again after two fallback switches");
	expect(routesOf(requests)).toEqual([SOL_ROUTE, SOL_ROUTE, OPUS_ROUTE, SOL_ROUTE]);
	expect(result.prompt.error?.code).toBe("model_cooldown");
	expectCooldownStop(lastRouteStopOf(live), thirdRoute, deadline);
});

it("an await away from a handed-back route clears this saga's hand-back of the route it comes back to", async () => {
	const third = routeOf(rows.model("anthropic", "claude-sonnet-4-5"));
	// Each walk that started a retry, at the retry's notice: the router answer it decided on (the last one before
	// the notice), then how far the row's clock moved before the next request went out.
	const walks: { answer: string; waitedMs: number }[] = [];
	let lastAnswer = "";
	let waiting: (typeof walks)[number] | undefined;
	standStillClock(ms => {
		if (waiting) waiting.waitedMs += ms;
	});
	const choose = ModelRouter.prototype.choose;
	vi.spyOn(ModelRouter.prototype, "choose").mockImplementation(async function <T extends RouteCandidate>(
		this: ModelRouter,
		request: RouteRequest<T>,
	): Promise<RouteAnswer<T>> {
		const answer = await (choose.call(this, request) as Promise<RouteAnswer<T>>);
		lastAnswer = answerText(answer);
		return answer;
	});
	let calls = 0;
	let deadline = 0;
	const { live, requests } = rows.session({
		model: rows.sol,
		chains: { [SOL_ROUTE]: [OPUS_ROUTE, third] },
		maxRetries: 1,
		settings: { "retry.maxDelayMs": cap },
		answer: () => {
			calls++;
			waiting = undefined;
			// Call 1 finds both alternates cooling past the cap (set before the turn): walk 1 hands the requested
			// route back.
			if (calls === 1) return OVERLOADED;
			rows.registry.clearSuppressedSelectors();
			deadline = keepCold(third);
			// Call 2 spends the attempt budget, and walk 2 finds the alternate cooling within the cap: it answers
			// `await`, as a policy that waits for a cooling alternate keeps the count.
			if (calls === 2) coolFor(OPUS_ROUTE, 300);
			// Call 3 fails on the alternate, and walk 3 finds the requested route cooling within the cap: `await` again.
			if (calls === 3) coolFor(SOL_ROUTE, 300);
			// Call 4 fails on the requested route again: the alternate it left is held and cold, and the third route
			// cools past the cap.
			if (calls === 4) keepCold(OPUS_ROUTE);
			return OVERLOADED;
		},
	});
	live.subscribe(event => {
		if (event.type !== "auto_retry_start") return;
		waiting = { answer: lastAnswer, waitedMs: 0 };
		walks.push(waiting);
	});
	keepCold(OPUS_ROUTE);
	deadline = keepCold(third);
	const result = await terminalTurn(live, "Hand the route back, wait away from it, come back to it, fail on it");
	expect(routesOf(requests)).toEqual([SOL_ROUTE, SOL_ROUTE, OPUS_ROUTE, SOL_ROUTE]);
	// The row's own precondition: walks 2 and 3 answered `await`. With the attempts spent, each found the route it
	// walked to cooling for the 300 ms the row set (the row's clock stood still meanwhile), within the cap: a walk
	// answers that with `await` (`switch` needs a route that can serve now, `same` sends to the route that failed),
	// and the run waited the cooldown out before it sent there. Cooldowns of 0 ms make both walks switch.
	expect(walks.slice(1, 3)).toEqual([
		{ answer: `wait ${OPUS_ROUTE} 300ms`, waitedMs: 300 },
		{ answer: `wait ${SOL_ROUTE} 300ms`, waitedMs: 300 },
	]);
	// Walk 2 left the requested route by `await`, which empties the set as any answer but `same` does, so walk 4
	// finds no usable route left and the third route's cooldown ends the turn.
	expect(result.prompt.error?.code).toBe("model_cooldown");
	expectCooldownStop(lastRouteStopOf(live), third, deadline);
});
