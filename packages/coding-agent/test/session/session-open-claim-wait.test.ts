/**
 * `OMP_SESSION_CLAIM_WAIT_MS`, the test hook for how long opening a session another process holds waits for
 * its lease before it moves off or stops: a whole number of milliseconds from 1 up, else one lease expiry and 5 s.
 */
import { describe, expect, it } from "bun:test";
import { sessionOpenClaimWaitMs } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";

describe("sessionOpenClaimWaitMs", () => {
	it("waits one lease expiry and 5 s when OMP_SESSION_CLAIM_WAIT_MS is unset", () => {
		expect(sessionOpenClaimWaitMs({})).toBe(35_000);
	});

	it.each(["", " ", "abc", "0", "-5", "0.5", "2.5"])("keeps 35 s for OMP_SESSION_CLAIM_WAIT_MS=%p", value => {
		expect(sessionOpenClaimWaitMs({ OMP_SESSION_CLAIM_WAIT_MS: value })).toBe(35_000);
	});

	it.each([
		["3000", 3000],
		["1", 1],
	])("waits OMP_SESSION_CLAIM_WAIT_MS=%p milliseconds", (value, ms) => {
		expect(sessionOpenClaimWaitMs({ OMP_SESSION_CLAIM_WAIT_MS: value })).toBe(ms);
	});
});
