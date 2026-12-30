/**
 * A zero retry base must stay zero at every attempt.
 *
 * `0 * 2 ** 1024` is `NaN`, not 0: past attempt 1025 the backoff poisoned every figure derived from it — the
 * provider's own header bump, and the accumulated wait a turn is bounded by — so the router and the policy read
 * different numbers and disagreed about the same route (OpenAI-family review of the stacked retry commit, P3).
 */
import { describe, expect, it } from "bun:test";
import {
	calculateFullJitterRetryDelayMs,
	calculateRetryBackoffDelayMs,
} from "@oh-my-pi/pi-coding-agent/session/retry-fallback-chains";

describe("retry backoff with a zero base", () => {
	it.each([1, 2, 1_024, 1_025, 1_026, 4_096])("is 0 at attempt %i, never NaN", attempt => {
		expect(calculateRetryBackoffDelayMs(0, attempt)).toBe(0);
		expect(calculateFullJitterRetryDelayMs(0, attempt)).toBe(0);
	});

	it("still grows from a positive base and stays capped", () => {
		expect(calculateRetryBackoffDelayMs(500, 1)).toBeGreaterThan(0);
		expect(calculateRetryBackoffDelayMs(500, 1_025)).toBeLessThanOrEqual(8_000);
		expect(Number.isNaN(calculateRetryBackoffDelayMs(500, 1_025))).toBe(false);
	});
});
