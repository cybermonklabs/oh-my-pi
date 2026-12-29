/**
 * The rows of LINUX-2309's `c-member-tests` for the sixth review of the member (9aa51ddd, comment
 * 95153588) that concern the advisor: finding 11 (a blocked advisor batch is a stop that sent nothing,
 * not a provider failure) and the review's note on the writers of an advisor's live model (its
 * context promotion). Each row runs an advisor batch through a session's prompt, as the advisor
 * reviews a primary turn, and asserts the requests the mock providers received, the advisor's status
 * and what the session records about each route.
 */
import { describe, expect, it, vi } from "bun:test";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	advisorBatch,
	clockAt,
	OK,
	OPUS_ROUTE,
	type RouteRequest,
	routeOf,
	routesOf,
	useRouteRows,
} from "./helpers/model-route-rows";

const OPUS_4_5_ROUTE = "anthropic/claude-opus-4-5";

const rows = useRouteRows({
	name: "model-route-rows-round6-advisor",
	// A small window for Opus 4.5, whose context promotion goes to Opus 5.5: every advisor batch on it
	// overflows, so the advisor's maintenance promotes it before the batch runs.
	extraYml: `  anthropic:
    modelOverrides:
      claude-opus-4-5:
        contextWindow: 1000
        contextPromotionTarget: ${OPUS_ROUTE}
`,
});

const MINI_ROUTE = "openai/gpt-4o-mini";
const SONNET_ROUTE = "anthropic/claude-sonnet-4-5";
const GEMINI_ROUTE = "google/gemini-2.5-flash";
const MINUTE_MS = 60_000;
const OUTAGE = "error: 503 Service Unavailable";
const INSUFFICIENT_QUOTA =
	"usage: 429 insufficient_quota: You exceeded your current quota, please check your plan and billing details.";

const advisorRoutes = (requests: readonly RouteRequest[]) =>
	routesOf(requests.filter(request => request.by === "advisor"));

/** The text of each notice the session's advisor emitted, in order. */
function advisorNotices(live: AgentSession): string[] {
	const notices: string[] = [];
	live.subscribe(event => {
		if (event.type === "notice" && event.source === "advisor") notices.push(event.message);
	});
	return notices;
}

describe("LINUX-2309 c-member-tests: review round 6, the advisor", () => {
	it("round 6, finding 11 (end a blocked advisor batch without treating the stop as a provider failure): a batch whose only route cools about half a second past a 100 ms bound ends with the stop, and no retry sends it once the cooldown ends", async () => {
		let coolsUntil = 0;
		const { live, requests, calls } = rows.session({
			model: rows.model("openai", "gpt-4o-mini"),
			roles: { advisor: SONNET_ROUTE },
			settings: { "advisor.syncBacklog": "1", "retry.maxDelayMs": 100 },
			// The advisor's model starts an ordinary outage as the primary's turn is answered: the batch that
			// reviews that turn asks for its route with about 600 ms of the cooldown left, past the bound.
			answer: () => {
				coolsUntil = Date.now() + 600;
				rows.registry.suppressSelector(SONNET_ROUTE, coolsUntil, OUTAGE);
				return OK;
			},
			advisor: () => OK,
		});
		const notices = advisorNotices(live);
		expect(live.setAdvisorEnabled(true)).toBe(true);

		await advisorBatch(live, "Review this turn");
		// A real wait, past the cooldown's end and past the advisor runtime's one-second retry delay: that retry
		// sleeps on the real clock (`Bun.sleep`), and the row asserts that no request follows it.
		await Bun.sleep(1_500);

		expect(routesOf(requests.filter(request => request.by === "agent"))).toEqual([MINI_ROUTE]);
		expect(advisorRoutes(requests)).toEqual([]);
		expect(calls.filter(route => route === SONNET_ROUTE)).toEqual([]);
		expect(live.getAdvisorStatusOverview().advisors[0]?.status).toBe("error");
		const deadline = new Date(coolsUntil).toISOString();
		expect(notices.filter(notice => notice.includes(SONNET_ROUTE) && notice.includes(deadline))).toHaveLength(1);
	});

	it("round 6, finding 11 (end a blocked advisor batch without treating the stop as a provider failure): a stop that names B's insufficient_quota cooldown marks no credential of A and cools A no longer, and A serves the next batch", async () => {
		const startedAt = Date.now();
		const aUntil = startedAt + 20 * MINUTE_MS;
		const bUntil = startedAt + 10 * MINUTE_MS;
		rows.registry.suppressSelector(SONNET_ROUTE, aUntil, OUTAGE);
		rows.registry.suppressSelector(GEMINI_ROUTE, bUntil, INSUFFICIENT_QUOTA);
		const markReached = vi.spyOn(rows.authStorage.limits, "markReached");
		const rotate = vi.spyOn(rows.authStorage.limits, "rotate");
		const { live, requests } = rows.session({
			model: rows.model("openai", "gpt-4o-mini"),
			chains: { advisor: [GEMINI_ROUTE] },
			roles: { advisor: SONNET_ROUTE },
			settings: { "advisor.syncBacklog": "1", "retry.maxDelayMs": 60_000 },
			answer: () => OK,
			advisor: () => OK,
		});
		expect(live.setAdvisorEnabled(true)).toBe(true);

		// A and B cool past the bound; B's cooldown ends first, so the stop names B and its cause.
		await advisorBatch(live, "The first batch, while A and B cool");

		expect(advisorRoutes(requests)).toEqual([]);
		expect(markReached).not.toHaveBeenCalled();
		expect(rotate).not.toHaveBeenCalled();
		expect(rows.coolingUntil(SONNET_ROUTE)).toBe(aUntil);
		expect(rows.coolingUntil(GEMINI_ROUTE)).toBe(bUntil);
		expect(live.getAdvisorStatusOverview().advisors[0]?.status).not.toBe("quota_exhausted");

		clockAt(aUntil + MINUTE_MS);
		await advisorBatch(live, "The second batch, once both cooldowns ended");

		expect(advisorRoutes(requests)).toEqual([SONNET_ROUTE]);
		expect(markReached).not.toHaveBeenCalled();
		expect(live.getAdvisorStatusOverview().advisors[0]?.status).toBe("running");
	});

	it("round 6, writers (the advisor's context promotion writes its live model directly): a promotion writes the requested model only: while the promoted model cools the router sends the batch to a route of its chain whose window the batch fits, with no move announced from the promoted model, which never served, and the batch after its cooldown goes to the promoted model", async () => {
		const promotedUntil = Date.now() + 10 * MINUTE_MS;
		rows.registry.suppressSelector(OPUS_ROUTE, promotedUntil, OUTAGE);
		const { live, requests, calls } = rows.session({
			model: rows.model("openai", "gpt-4o-mini"),
			// The advisor role's chain: its candidates are the requested model, then the role's model and B.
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
		const moves: Array<{ from: string; to: string }> = [];
		live.subscribe(event => {
			if (event.type === "retry_fallback_applied") moves.push({ from: event.from, to: event.to });
		});
		expect(live.setAdvisorEnabled(true)).toBe(true);

		// The batch overflows Opus 4.5, so maintenance promotes the advisor to Opus 5.5, which cools: the batch's
		// route hook passes over it, and over Opus 4.5, whose window the batch does not fit while Gemini's does
		// (round 7, verdict finding S4: no request larger than its route's window).
		await advisorBatch(live, "The first batch, promoted while the promoted model cools");

		expect(advisorRoutes(requests)).toEqual([GEMINI_ROUTE]);
		expect(calls.filter(route => route === OPUS_ROUTE)).toEqual([]);
		let serving = live.getAdvisorStats().model;
		expect(serving && routeOf(serving)).toBe(GEMINI_ROUTE);
		// The one move is the advisor's own, from the route it held to Gemini; none comes from the promoted model.
		expect(moves.map(move => move.to)).toEqual([GEMINI_ROUTE]);
		expect(moves.filter(move => move.from.startsWith(OPUS_ROUTE))).toEqual([]);

		// The promoted model is the requested one: once its cooldown ends, the batch goes to it.
		clockAt(promotedUntil + MINUTE_MS);
		await advisorBatch(live, "The second batch, after the promoted model's cooldown");

		expect(advisorRoutes(requests)).toEqual([GEMINI_ROUTE, OPUS_ROUTE]);
		serving = live.getAdvisorStats().model;
		expect(serving && routeOf(serving)).toBe(OPUS_ROUTE);
		expect(moves.map(move => move.to)).toEqual([GEMINI_ROUTE]);
	});
});
