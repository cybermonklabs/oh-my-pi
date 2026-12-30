/**
 * Model-route rows for the advisor route hook's two answers. When only one route may serve a batch and it is not
 * cooling, the hook answers at once, without a key read, since no key read could change what serves
 * (`advisor-tool-call-loop-guard.test.ts`'s owed review relies on that). Every other batch gets the router's full
 * choice, which reads each candidate's key in order and reads every candidate's cooldown: these rows run such batches
 * through a session's prompts and assert the requests the mock providers received.
 */
import { describe, expect, it, vi } from "bun:test";
import { advisorBatch, OK, type RouteRequest, routesOf, useRouteRows } from "./helpers/model-route-rows";

const SONNET_ROUTE = "anthropic/claude-sonnet-4-5";
const GEMINI_ROUTE = "google/gemini-2.5-flash";
const MINUTE_MS = 60_000;
const OUTAGE = "error: 503 Service Unavailable";

const rows = useRouteRows({ name: "model-route-advisor-full-choice" });

const advisorRoutes = (requests: readonly RouteRequest[]) =>
	routesOf(requests.filter(request => request.by === "advisor"));

/** The registry's key read (`ModelRegistry.getApiKey`, what the router's choice reads) finds none for `provider`. */
function keylessFor(provider: string): void {
	const getApiKey = rows.registry.getApiKey.bind(rows.registry);
	vi.spyOn(rows.registry, "getApiKey").mockImplementation((model, ...rest) =>
		model.provider === provider ? Promise.resolve(undefined) : getApiKey(model, ...rest),
	);
}

describe("model-route rows: the advisor route hook's full choice", () => {
	it("several open routes: the choice reads each candidate's key, so with the requested Sonnet keyless the batch goes to Gemini of its chain, named as the move's reason, and nothing goes to Sonnet", async () => {
		keylessFor("anthropic");
		const { live, requests, calls } = rows.session({
			model: rows.model("openai", "gpt-4o-mini"),
			chains: { advisor: [GEMINI_ROUTE] },
			roles: { advisor: SONNET_ROUTE },
			settings: { "advisor.syncBacklog": "1" },
			answer: () => OK,
			advisor: () => OK,
		});
		const moves: Array<{ to: string; reason?: string }> = [];
		live.subscribe(event => {
			if (event.type === "retry_fallback_applied") moves.push({ to: event.to, reason: event.reason });
		});
		expect(live.setAdvisorEnabled(true)).toBe(true);

		await advisorBatch(live, "The turn under review, while Sonnet has no key");

		expect(advisorRoutes(requests)).toEqual([GEMINI_ROUTE]);
		expect(calls.filter(route => route === SONNET_ROUTE)).toEqual([]);
		expect(moves).toEqual([{ to: GEMINI_ROUTE, reason: "no credential for anthropic" }]);
	});

	it("a cooling route: with the requested Sonnet cooling past the bound and Gemini, the only route not cooling, keyless, the choice is the cooldown's stop, so nothing goes to Gemini", async () => {
		rows.registry.suppressSelector(SONNET_ROUTE, Date.now() + 10 * MINUTE_MS, OUTAGE);
		keylessFor("google");
		const { live, requests, calls } = rows.session({
			model: rows.model("openai", "gpt-4o-mini"),
			chains: { advisor: [GEMINI_ROUTE] },
			roles: { advisor: SONNET_ROUTE },
			settings: { "advisor.syncBacklog": "1", "retry.maxDelayMs": 100 },
			answer: () => OK,
			advisor: () => OK,
		});
		expect(live.setAdvisorEnabled(true)).toBe(true);

		await advisorBatch(live, "The turn under review, while Sonnet cools and Gemini has no key");

		expect(advisorRoutes(requests)).toEqual([]);
		expect(calls.filter(route => route === GEMINI_ROUTE || route === SONNET_ROUTE)).toEqual([]);
	});
});
