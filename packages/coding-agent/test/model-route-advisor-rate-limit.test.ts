/**
 * An advisor and the sessions of its process share one record of cooling routes. A route that an advisor's rate limit
 * cools says so, so the turn of a session that limits the sum of its rate-limit waits counts its wait for that route.
 */
import { describe, expect, it } from "bun:test";
import { advisorBatch, OK, SOL_ROUTE, useRouteRows } from "./helpers/model-route-rows";
import { refusedOrAnswered } from "./helpers/rate-limit-refusal";

const rows = useRouteRows({ name: "model-route-advisor-rate-limit" });

const SONNET_ROUTE = "anthropic/claude-sonnet-4-5";

describe("a route an advisor leaves", () => {
	it("cools for a rate limit after an HTTP 429", async () => {
		const { live } = rows.session({
			model: rows.opus,
			chains: { advisor: [SOL_ROUTE] },
			roles: { advisor: SONNET_ROUTE },
			settings: { "advisor.syncBacklog": "1" },
			answer: () => OK,
			advisor: true,
			extra: { advisorStreamFn: model => refusedOrAnswered(model, model.provider === "anthropic" ? 60 : undefined) },
		});
		expect(live.setAdvisorEnabled(true)).toBe(true);

		await advisorBatch(live, "Review this turn");

		expect(rows.registry.selectorSuppression(SONNET_ROUTE)).toMatchObject({
			cause: expect.stringContaining("429"),
			rateLimited: true,
		});
	});
});
