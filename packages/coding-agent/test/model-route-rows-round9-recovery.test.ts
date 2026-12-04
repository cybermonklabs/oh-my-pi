/**
 * The rows of LINUX-2309's `c-member-tests` for the ninth review of the member (53d7e365, Kimi K3.1 Pro) that
 * concern the record site after a failure (`TurnRecovery.#routeAfterFailure`): finding 1, a usage limit of a
 * model that has no other candidate. Kimi's row asks for the route to cool and the next prompt to go elsewhere.
 * The other rows show what `sami`'s tip (ba438879) does in the same case, each fact on its own: whether the
 * turn starts a walk to another model (a request to it, a `retry_fallback_applied` event), whether the
 * session's registry records a cooldown of the route (`ModelRegistry.isSelectorSuppressed`, which the tip has
 * too), and whether the next prompt goes to the route.
 */
import { describe, expect, it } from "bun:test";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { clockAt, OK, routesOf, SOL_ROUTE, settle, turn, useRouteRows } from "./helpers/model-route-rows";

const FIVE_MINUTES = 5 * 60_000;

const rows = useRouteRows({ name: "model-route-rows-round9-recovery" });

/** A 429 usage limit that states no reset time. */
const USAGE_LIMIT: MockResponse = {
	stopReason: "error",
	errorMessage: "429 usage_limit_reached: The usage limit has been reached for this account",
};

/** A session on Sol with no fallback and `retry.maxRetries: 0`, after the turn whose one request hit the usage limit (later requests answer). */
async function afterUsageLimit() {
	const session = rows.session({
		model: rows.sol,
		maxRetries: 0,
		answer: (_model, attempt) => (attempt === 1 ? USAGE_LIMIT : OK),
	});
	const fallbacks: unknown[] = [];
	session.live.subscribe(event => {
		if (event.type === "retry_fallback_applied") fallbacks.push(event);
	});
	await turn(session.live, "Hit the usage limit on Sol");
	return { ...session, fallbacks, failedAt: Date.now() };
}

describe("c-member-tests rows: review round 9 of the member (53d7e365), recovery", () => {
	// NOTE, for the architect's decision: sami's tip records Sol's cooldown here (the row below) but holds no request by it, so
	// its next prompt goes to Sol even inside the cooldown (this row fails at ba438879 on that); the head keeps the tip's outcome.
	it.failing("round 9, Kimi finding 1 (cool a route a usage limit leaves when no other candidate exists): a 429 usage limit on Sol with no fallback and retry.maxRetries 0 cools Sol for five minutes, and the next prompt does not go to Sol", async () => {
		const { live, requests, failedAt } = await afterUsageLimit();
		expect(routesOf(requests)).toEqual([SOL_ROUTE]);

		expect(rows.isCooling(SOL_ROUTE)).toBe(true);
		clockAt(failedAt + FIVE_MINUTES - 1_000);
		expect(rows.isCooling(SOL_ROUTE)).toBe(true);
		requests.length = 0;
		await settle(turn(live, "The next prompt, inside the cooldown"));
		expect(routesOf(requests)).toEqual([]);
	});

	it("round 9, Kimi finding 1 (what sami's tip does with a usage limit and no other candidate): the turn starts no walk to another model: its one request goes to Sol and no retry_fallback_applied event is emitted", async () => {
		const { requests, fallbacks } = await afterUsageLimit();

		expect(routesOf(requests)).toEqual([SOL_ROUTE]);
		expect(fallbacks).toEqual([]);
	});

	// NOTE: passes at ba438879 (`noteRetryFallbackCooldown`, read only by other walks and the revert), fails at the head, whose guard
	// would refuse the next prompt to a cooling route (the row after this one, which passes at both).
	it.failing("round 9, Kimi finding 1 (what sami's tip does with a usage limit and no other candidate): the session's registry records a cooldown of Sol", async () => {
		await afterUsageLimit();

		expect(rows.isCooling(SOL_ROUTE)).toBe(true);
	});

	it("round 9, Kimi finding 1 (what sami's tip does with a usage limit and no other candidate): the next prompt goes to Sol at once, and Sol answers it", async () => {
		const { live, requests } = await afterUsageLimit();

		requests.length = 0;
		await turn(live, "The next prompt");

		expect(routesOf(requests)).toEqual([SOL_ROUTE]);
		expect(live.getLastAssistantMessage()?.stopReason).toBe("stop");
	});
});
