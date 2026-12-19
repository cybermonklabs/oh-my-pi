/**
 * The rows of LINUX-2309's `c-member-tests` for the eighth review of the member (87d725fd, Kimi K3.1 Pro) that
 * concern the record site after a failure (`TurnRecovery.#routeAfterFailure`): finding 2 (each failure that
 * starts a walk cools the failed route for a fixed time: one with no other route, one whose walk finds no route,
 * and a classifier refusal) and finding 3 (the first run after the requested model's cooldown ends goes back to
 * it, also inside the retry saga that walked away from it). Each row drives an AgentSession and asserts which
 * route received which request and how long a route cools (`ModelRegistry.isSelectorSuppressed`, which the
 * member's base has too).
 *
 * Finding 2's third case, the `same` outcome, starts no walk: it is `sami`'s same-model retry, which comes first
 * and which a cooldown would refuse; nothing cools while it is served (row (i) of `model-route-rows.test.ts`
 * holds an error that starts no walk).
 */
import { describe, expect, it } from "bun:test";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import {
	clockAt,
	OK,
	OPUS_ROUTE,
	OVERLOADED,
	routeOf,
	routesOf,
	SOL_ROUTE,
	turn,
	useRouteRows,
} from "./helpers/model-route-rows";

const FIVE_MINUTES = 5 * 60_000;
const SOL_TO_OPUS = { [SOL_ROUTE]: [OPUS_ROUTE] };
const OPUS_TO_SOL = { [OPUS_ROUTE]: [SOL_ROUTE] };

const rows = useRouteRows({ name: "model-route-rows-round8-recovery" });

/**
 * A server error that states no wait and whose text names no known limit: its route cools for five minutes. (A
 * 503 "overloaded" reads as a capacity limit, 45 to 75 s.)
 */
const BAD_GATEWAY: MockResponse = { stopReason: "error", errorMessage: "502 Bad Gateway" };

/** A 503 whose response asked for a wait of `ms`: its route cools for that long. */
const overloadedFor = (ms: number): MockResponse => ({
	stopReason: "error",
	errorMessage: `${OVERLOADED.errorMessage} retry-after-ms=${ms}`,
});

/** A classifier refusal before any output (Anthropic's `stop_details`), not OpenAI's `cyber_policy`. */
const REFUSAL: MockResponse = {
	content: [],
	stopReason: "error",
	stopDetails: { type: "refusal", category: "reasoning_extraction", explanation: "Classifier declined the reply." },
	errorMessage: "Refusal (reasoning_extraction): Classifier declined.",
};

/**
 * `route` cools for five minutes from a failure recorded between `from` and `to`: it cools now and at
 * `from + 5 min - 1 s`, and no longer at `to + 5 min + 1 s`.
 */
function expectFiveMinuteCooldown(route: string, from: number, to: number): void {
	expect(rows.isCooling(route)).toBe(true);
	clockAt(from + FIVE_MINUTES - 1_000);
	expect(rows.isCooling(route)).toBe(true);
	clockAt(to + FIVE_MINUTES + 1_000);
	expect(rows.isCooling(route)).toBe(false);
}

describe("c-member-tests rows: review round 8 of the member (87d725fd), recovery", () => {
	it("round 8, Kimi finding 2 (cool the failed route when no other route exists): a 502 on Sol with no fallback and retry.maxRetries 0 ends the turn after its one request, and Sol cools for five minutes", async () => {
		const { live, requests } = rows.session({ model: rows.sol, maxRetries: 0, answer: () => BAD_GATEWAY });

		const before = Date.now();
		await turn(live, "Fail on Sol with no route to walk to");
		const after = Date.now();

		expect(routesOf(requests)).toEqual([SOL_ROUTE]);
		expect(live.getLastAssistantMessage()?.errorMessage).toContain("502 Bad Gateway");
		expectFiveMinuteCooldown(SOL_ROUTE, before, after);
	});

	it("round 8, Kimi finding 2 (cool the failed route when the walk finds no route): Opus refuses, the turn goes on on Sol, Sol fails with a 502 and its walk finds no route (Opus refused in the turn); the turn ends and Sol cools for five minutes", async () => {
		const { live, requests } = rows.session({
			model: rows.opus,
			chains: OPUS_TO_SOL,
			maxRetries: 0,
			answer: model => (routeOf(model) === OPUS_ROUTE ? REFUSAL : BAD_GATEWAY),
		});

		const before = Date.now();
		await turn(live, "Refused on Opus, then a 502 on Sol");
		const after = Date.now();

		expect(routesOf(requests)).toEqual([OPUS_ROUTE, SOL_ROUTE]);
		expect(live.getLastAssistantMessage()?.errorMessage).toContain("502 Bad Gateway");
		expectFiveMinuteCooldown(SOL_ROUTE, before, after);
	});

	it("round 8, Kimi finding 2 (cool a route a classifier refusal walks away from): Opus refuses its request and both same-model retries, the turn goes on on Sol, and Opus cools for five minutes", async () => {
		const { live, requests } = rows.session({
			model: rows.opus,
			chains: OPUS_TO_SOL,
			answer: model => (routeOf(model) === OPUS_ROUTE ? REFUSAL : OK),
		});

		const before = Date.now();
		await turn(live, "Refused on Opus");
		const after = Date.now();

		expect(routesOf(requests)).toEqual([OPUS_ROUTE, OPUS_ROUTE, OPUS_ROUTE, SOL_ROUTE]);
		expect(live.getLastAssistantMessage()?.stopReason).toBe("stop");
		expectFiveMinuteCooldown(OPUS_ROUTE, before, after);
	});

	it("round 8, Kimi finding 2 (cool a route a classifier refusal walks away from): outcome: once Opus has refused and Sol took the turn, the next prompt goes to Sol and sends nothing to Opus", async () => {
		const { live, requests } = rows.session({
			model: rows.opus,
			chains: OPUS_TO_SOL,
			answer: model => (routeOf(model) === OPUS_ROUTE ? REFUSAL : OK),
		});
		await turn(live, "Refused on Opus");
		expect(routesOf(requests).at(-1)).toBe(SOL_ROUTE);
		expect(live.getLastAssistantMessage()?.stopReason).toBe("stop");

		requests.length = 0;
		await turn(live, "The next prompt");

		expect(routesOf(requests)).toEqual([SOL_ROUTE]);
	});

	it("round 8, Kimi finding 3 (go back to the requested model inside the saga once its cooldown ends): Sol fails with a 200 ms cooldown, the turn goes on on Opus, Opus fails 300 ms later, and the next run goes to Sol, which answers", async () => {
		const { live, requests } = rows.session({
			model: rows.sol,
			chains: SOL_TO_OPUS,
			maxRetries: 0,
			answer: (model, attempt) =>
				routeOf(model) === OPUS_ROUTE ? { ...OVERLOADED, delayMs: 300 } : attempt === 1 ? overloadedFor(200) : OK,
		});

		await turn(live, "Fail on Sol, then on Opus");

		expect(routesOf(requests)).toEqual([SOL_ROUTE, OPUS_ROUTE, SOL_ROUTE]);
		expect(live.getLastAssistantMessage()?.stopReason).toBe("stop");
	});

	it("round 8, Kimi finding 3 (go back to the requested model inside the saga once its cooldown ends): Sol fails with a 400 ms cooldown and Opus fails at once; the next run waits for Sol's cooldown and goes to Sol at its end, not before", async () => {
		const { live, requests } = rows.session({
			model: rows.sol,
			chains: SOL_TO_OPUS,
			maxRetries: 0,
			answer: (model, attempt) =>
				routeOf(model) === OPUS_ROUTE ? OVERLOADED : attempt === 1 ? overloadedFor(400) : OK,
		});

		await turn(live, "Fail on Sol, then at once on Opus");

		expect(routesOf(requests)).toEqual([SOL_ROUTE, OPUS_ROUTE, SOL_ROUTE]);
		expect(requests[2]!.at).toBeGreaterThanOrEqual(requests[0]!.at + 400);
		expect(live.getLastAssistantMessage()?.stopReason).toBe("stop");
	});
});
