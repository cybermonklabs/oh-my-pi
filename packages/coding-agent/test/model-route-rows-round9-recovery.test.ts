/**
 * The rows of LINUX-2309's `c-member-tests` for the ninth review of the member (53d7e365, Kimi K3.1 Pro) that
 * concern the record site after a failure (`TurnRecovery.#routeAfterFailure`): finding 1, a usage limit of a
 * model that has no other candidate. Kimi's row asked for the route to cool and the next prompt to go elsewhere.
 * The head keeps what `sami`'s tip (ba438879) does in that case instead, each fact in a row of its own: the turn
 * starts no walk to another model (a request to it, a `retry_fallback_applied` event); the session's registry
 * records a cooldown of the route (`ModelRegistry.isSelectorSuppressed`, which the tip has too); the session's own
 * next prompt still goes to the route; and other sessions' walks read the record: a walk to the route as a
 * fallback passes it over, and a session that serves on a fallback of the route does not go back to it.
 */
import { describe, expect, it } from "bun:test";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import {
	clockAt,
	OK,
	OPUS_ROUTE,
	routeOf,
	routesOf,
	SOL_ROUTE,
	settle,
	turn,
	useRouteRows,
} from "./helpers/model-route-rows";

const FIVE_MINUTES = 5 * 60_000;
const SOL_TO_OPUS = { [SOL_ROUTE]: [OPUS_ROUTE] };
const OPUS_TO_SOL = { [OPUS_ROUTE]: [SOL_ROUTE] };

const rows = useRouteRows({ name: "model-route-rows-round9-recovery" });

/** A 429 usage limit that states no reset time. */
const USAGE_LIMIT: MockResponse = {
	stopReason: "error",
	errorMessage: "429 usage_limit_reached: The usage limit has been reached for this account",
};

/** A server error that states no wait and whose text names no known limit: its route cools for five minutes. */
const BAD_GATEWAY: MockResponse = { stopReason: "error", errorMessage: "502 Bad Gateway" };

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
	// Rewritten to what sami's tip does (the root architect's decision on this finding): Kimi's row asked for the next
	// prompt not to go to Sol, which the tip sends, so this row holds the record and the prompt the tip still sends.
	it("round 9, Kimi finding 1 (cool a route a usage limit leaves when no other candidate exists, as sami's tip does): a 429 usage limit on Sol with no fallback and retry.maxRetries 0 records Sol's cooldown for at least five minutes, and the next prompt inside it still goes to Sol, which answers it", async () => {
		const { live, requests, failedAt } = await afterUsageLimit();
		expect(routesOf(requests)).toEqual([SOL_ROUTE]);

		expect(rows.isCooling(SOL_ROUTE)).toBe(true);
		clockAt(failedAt + FIVE_MINUTES - 1_000);
		expect(rows.isCooling(SOL_ROUTE)).toBe(true);
		requests.length = 0;
		await turn(live, "The next prompt, inside the cooldown");
		expect(routesOf(requests)).toEqual([SOL_ROUTE]);
		expect(live.getLastAssistantMessage()?.stopReason).toBe("stop");
	});

	it("round 9, Kimi finding 1 (what sami's tip does with a usage limit and no other candidate): the turn starts no walk to another model: its one request goes to Sol and no retry_fallback_applied event is emitted", async () => {
		const { requests, fallbacks } = await afterUsageLimit();

		expect(routesOf(requests)).toEqual([SOL_ROUTE]);
		expect(fallbacks).toEqual([]);
	});

	it("round 9, Kimi finding 1 (what sami's tip does with a usage limit and no other candidate): the session's registry records a cooldown of Sol", async () => {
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

	it("round 9, Kimi finding 1 (other sessions' walks read the cooldown of a usage limit with no other candidate): inside Sol's cooldown, a second session on Opus whose chain lists Sol sends nothing to Sol when Opus fails", async () => {
		await afterUsageLimit();
		const second = rows.session({
			model: rows.opus,
			chains: OPUS_TO_SOL,
			maxRetries: 0,
			// A turn whose routes all cool past this bound ends: it does not wait for a cooldown.
			settings: { "retry.maxDelayMs": 1_000 },
			answer: model => (routeOf(model) === OPUS_ROUTE ? BAD_GATEWAY : OK),
		});

		await settle(turn(second.live, "Fail on Opus while Sol cools"));

		expect(routesOf(second.requests)).toEqual([OPUS_ROUTE]);
	});

	it("round 9, Kimi finding 1 (other sessions' walks read the cooldown of a usage limit with no other candidate): a session that serves on Opus, the fallback of its requested Sol, does not go back to Sol inside the cooldown another session's usage limit recorded", async () => {
		// Sol fails this session once (a 502: its route cools for five minutes): its turn goes on on Opus, Sol's fallback.
		const serving = rows.session({
			model: rows.sol,
			chains: SOL_TO_OPUS,
			maxRetries: 0,
			answer: (model, attempt) => (routeOf(model) === SOL_ROUTE && attempt === 1 ? BAD_GATEWAY : OK),
		});
		await turn(serving.live, "Fail on Sol, go on on Opus");
		expect(routesOf(serving.requests)).toEqual([SOL_ROUTE, OPUS_ROUTE]);
		// That cooldown has ended when another session's usage limit on Sol records its own.
		clockAt(Date.now() + 2 * FIVE_MINUTES);
		expect(rows.isCooling(SOL_ROUTE)).toBe(false);
		await afterUsageLimit();
		serving.requests.length = 0;

		await turn(serving.live, "The next prompt, inside the usage limit's cooldown");

		expect(routesOf(serving.requests)).toEqual([OPUS_ROUTE]);
	});
});
