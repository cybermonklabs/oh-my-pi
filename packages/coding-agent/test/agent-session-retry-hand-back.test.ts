/**
 * The retry walk hands the failed route back to the policy (`#handedBackRoutes` in turn-recovery.ts) when the only
 * alternates cool past `retry.maxDelayMs`, and only for the serving route it walked from: a turn ends on
 * `model_cooldown` unless a usable route was left, and then the attempt budget ends it with the provider's text.
 * These rows pin the bounds of that hand-back: a same-route 429 retry, the reasons that prohibit another send, the
 * end of the saga, an account rotation on one route, a retry that a model resolver moves to another API under
 * the same selector, and two retries it moves to another API and back.
 */
import { expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import * as compaction from "@oh-my-pi/pi-agent-core/compaction";
import { streamSimple } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgRetryMaxRetries } from "@oh-my-pi/pi-coding-agent/session/settings";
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

function keepCold(route: string) {
	const deadline = Date.now() + wait;
	rows.registry.suppressSelector(route, deadline, "cooling in this test");
	return deadline;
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
