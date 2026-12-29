/**
 * The rows of LINUX-2309's `c-member-tests` for three advisor gaps found while fixing the eighth review of the
 * member (87d725fd), each the advisor's side of a fix the session's own runs received in that round: a classifier
 * refusal cools the refused route (Kimi finding 2), a walk goes back to the requested model once its cooldown ended
 * (Kimi finding 3), and a route choice that every candidate's own tests passed over sends nothing (Sol finding 1).
 * Each row runs advisor batches through a session's prompts and asserts the requests the mock providers received.
 */
import { describe, expect, it } from "bun:test";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import {
	advisorBatch,
	clockAt,
	OK,
	OVERLOADED,
	type RouteRequest,
	routeOf,
	routesOf,
	turn,
	useRouteRows,
} from "./helpers/model-route-rows";

const SONNET_ROUTE = "anthropic/claude-sonnet-4-5";
const GEMINI_ROUTE = "google/gemini-2.5-flash";
const GPT_4O_ROUTE = "openai/gpt-4o";
const MINUTE_MS = 60_000;
/** The fixed cooldown of a refusal (`DEFAULT_FAILURE_COOLDOWN_MS`). */
const REFUSAL_COOLDOWN_MS = 5 * MINUTE_MS;

const rows = useRouteRows({ name: "model-route-rows-round8-advisor-routes" });

/** Anthropic's classifier refusal of a reply, as the advisor's refusal tests answer it. */
const REFUSAL: MockResponse = {
	content: [],
	stopReason: "error",
	stopDetails: { type: "refusal", category: "cyber", explanation: "Declined." },
	errorMessage: "Refusal (cyber): Declined.",
};

const advisorRoutes = (requests: readonly RouteRequest[]) =>
	routesOf(requests.filter(request => request.by === "advisor"));

describe("c-member-tests rows: review round 8 of the member (87d725fd), advisor routes found while fixing", () => {
	it("round 8, builder gap A (cool a route that refused an advisor batch): a classifier refusal of the advisor's batch on Sonnet cools Sonnet for the fixed five minutes, so the session's next turn, which asks for Sonnet, goes to Gemini", async () => {
		const { live, requests } = rows.session({
			model: rows.model("anthropic", "claude-sonnet-4-5"),
			chains: { [SONNET_ROUTE]: [GEMINI_ROUTE], advisor: [GEMINI_ROUTE] },
			roles: { advisor: SONNET_ROUTE },
			settings: { "advisor.syncBacklog": "1" },
			answer: () => OK,
			advisor: model => (routeOf(model) === SONNET_ROUTE ? REFUSAL : OK),
		});
		expect(live.setAdvisorEnabled(true)).toBe(true);

		const refusedFrom = Date.now();
		await advisorBatch(live, "The first turn, which the advisor's Sonnet refuses to review");
		const refusedTo = Date.now();
		expect(advisorRoutes(requests).at(-1)).toBe(GEMINI_ROUTE);

		await turn(live, "The second turn, inside the refusal's cooldown");

		expect(routesOf(requests.filter(request => request.by === "agent"))).toEqual([SONNET_ROUTE, GEMINI_ROUTE]);
		const until = rows.coolingUntil(SONNET_ROUTE) ?? 0;
		expect(until).toBeGreaterThanOrEqual(refusedFrom + REFUSAL_COOLDOWN_MS);
		expect(until).toBeLessThanOrEqual(refusedTo + REFUSAL_COOLDOWN_MS);
	}, 20_000);

	it("round 8, builder gap B (go back to the requested model whose cooldown ended during the batch's retries): Sonnet fails a batch, Gemini serves it and fails after Sonnet's cooldown ended, and the batch goes back to Sonnet, which answers it", async () => {
		const { live, requests } = rows.session({
			model: rows.model("openai", "gpt-4o-mini"),
			chains: { advisor: [GEMINI_ROUTE] },
			roles: { advisor: SONNET_ROUTE },
			settings: { "advisor.syncBacklog": "1" },
			answer: () => OK,
			advisor: (model, attempt) => {
				if (routeOf(model) === SONNET_ROUTE) return attempt === 1 ? OVERLOADED : OK;
				// Gemini's request runs past the end of Sonnet's cooldown, then fails.
				clockAt((rows.coolingUntil(SONNET_ROUTE) ?? Date.now()) + MINUTE_MS);
				return OVERLOADED;
			},
		});
		expect(live.setAdvisorEnabled(true)).toBe(true);

		await advisorBatch(live, "The turn under review");

		expect(advisorRoutes(requests)).toEqual([SONNET_ROUTE, GEMINI_ROUTE, SONNET_ROUTE]);
		expect(live.getAdvisorStatusOverview().advisors[0]?.status).toBe("running");
	}, 20_000);

	it("round 8, builder gap A (cool a route that refused an advisor batch): the last route of the chain that refuses is cooled and passed over too, so with Sonnet and Gemini both refusing the advisor's content, the next batch, once both cooldowns ended, sends no request to either", async () => {
		const { live, requests } = rows.session({
			model: rows.model("openai", "gpt-4o-mini"),
			chains: { advisor: [GEMINI_ROUTE] },
			roles: { advisor: SONNET_ROUTE },
			settings: { "advisor.syncBacklog": "1" },
			answer: () => OK,
			advisor: () => REFUSAL,
		});
		expect(live.setAdvisorEnabled(true)).toBe(true);

		// Both routes refuse this content; the advisor passes over each until a compaction replaces it.
		await advisorBatch(live, "The first turn, which every advisor route refuses to review");
		expect(new Set(advisorRoutes(requests))).toEqual(new Set([SONNET_ROUTE, GEMINI_ROUTE]));
		expect(rows.isCooling(GEMINI_ROUTE)).toBe(true);
		const sent = requests.length;

		// Past both refusals' cooldowns: nothing cools, and every route is passed over by the advisor's own tests.
		clockAt(Date.now() + 2 * REFUSAL_COOLDOWN_MS);
		await turn(live, "The second turn, while every advisor route is passed over");
		expect(await live.waitForAdvisorCatchup(15_000, { waitThroughRecovery: true })).toBe(true);

		expect(advisorRoutes(requests.slice(sent))).toEqual([]);
	}, 30_000);

	it("round 8, builder gap C (serve no advisor route its own tests passed over when no route can serve): with Sonnet (requested) and GPT-4o refusing the advisor's content and Gemini, which served it, left without a key, the next batch sends nothing to Sonnet or GPT-4o", async () => {
		const { live, requests } = rows.session({
			model: rows.model("openai", "gpt-4o-mini"),
			chains: { advisor: [GPT_4O_ROUTE, GEMINI_ROUTE] },
			roles: { advisor: SONNET_ROUTE },
			settings: { "advisor.syncBacklog": "1" },
			answer: () => OK,
			advisor: model => (routeOf(model) === GEMINI_ROUTE ? OK : REFUSAL),
		});
		expect(live.setAdvisorEnabled(true)).toBe(true);

		// Sonnet and GPT-4o refuse this content, and the advisor passes over each until a compaction replaces it.
		await advisorBatch(live, "The first turn, which Sonnet and GPT-4o refuse to review");
		expect(advisorRoutes(requests).at(-1)).toBe(GEMINI_ROUTE);
		const sent = requests.length;

		// Past the refusals' cooldowns, Gemini has no key: the router passes it over for its key alone.
		rows.authStorage.keys.removeRuntime("google");
		clockAt(Date.now() + 2 * REFUSAL_COOLDOWN_MS);
		await turn(live, "The second turn, with Gemini keyless");
		expect(await live.waitForAdvisorCatchup(15_000, { waitThroughRecovery: true })).toBe(true);

		expect(advisorRoutes(requests.slice(sent)).filter(route => route !== GEMINI_ROUTE)).toEqual([]);
	}, 30_000);
});
