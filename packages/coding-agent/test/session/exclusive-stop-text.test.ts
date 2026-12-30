/**
 * The cause an `OMP_SESSION_EXCLUSIVE=1` stop prints. A lease row's holder whose heartbeat expired is never
 * called one that holds the lease, and lock contention on a refused claim's final attempt is reported whatever
 * the lease row says, a missing row included.
 */
import { describe, expect, it } from "bun:test";
import { exclusiveStopText } from "@oh-my-pi/pi-coding-agent/session/session-manager";

const HELD = "another omp process holds its lease";
const live = { host: "box", pid: 7 };
const expired = { host: "box", pid: 7, expired: true as const };

describe("exclusiveStopText", () => {
	it("names a live holder of a refused claim as the one that holds the lease", () => {
		expect(exclusiveStopText(HELD, live, { refusedClaim: { lockedOut: false } })).toBe(`${HELD} (host box, pid 7)`);
	});

	it("reports lock contention on the final attempt, with the row's holder and its expired heartbeat", () => {
		expect(exclusiveStopText(HELD, expired, { refusedClaim: { lockedOut: true } })).toBe(
			"database lock contention blocked its final claim attempt; its lease row names host box, pid 7, whose heartbeat has expired",
		);
	});

	it("reports lock contention on the final attempt when the holder's lease is live", () => {
		expect(exclusiveStopText(HELD, live, { refusedClaim: { lockedOut: true } })).toBe(
			"database lock contention blocked its final claim attempt; its lease row names host box, pid 7",
		);
	});

	it("reports lock contention on the final attempt when the stop could not name its lease's holder", () => {
		expect(exclusiveStopText(HELD, undefined, { refusedClaim: { lockedOut: true } })).toBe(
			"database lock contention blocked its final claim attempt; the stop could not name its lease's holder",
		);
	});

	it("does not say an expired holder holds the lease when the refusal was not a lock-out", () => {
		expect(exclusiveStopText(HELD, expired, { refusedClaim: { lockedOut: false } })).toBe(
			"its claim was refused; its lease row names host box, pid 7, whose heartbeat has expired",
		);
		expect(exclusiveStopText(HELD, undefined, { refusedClaim: { lockedOut: false } })).toBe(
			"its claim was refused; the stop could not name its lease's holder",
		);
	});

	it("marks a holder the wait heard, when the stop could not read the row, as last seen", () => {
		expect(exclusiveStopText(HELD, live, { refusedClaim: { lockedOut: false }, lastSeen: true })).toBe(
			`${HELD} (host box, pid 7, as last seen while waiting)`,
		);
	});

	it("keeps the reason of a stop that no claim refused, and says when its holder's heartbeat expired", () => {
		const why = "another omp process took its lease over";
		expect(exclusiveStopText(why, live)).toBe(`${why} (host box, pid 7)`);
		expect(exclusiveStopText(why, expired)).toBe(`${why} (host box, pid 7, whose heartbeat has expired)`);
		expect(exclusiveStopText(why, undefined)).toBe(why);
	});

	it("gives an expired holder a neutral reason when the reason is its default wording, which claims a live holder", () => {
		const held = "another omp process holds it";
		expect(exclusiveStopText(held, expired, { defaultWhy: true })).toBe(
			"this process does not hold its lease (host box, pid 7, whose heartbeat has expired)",
		);
		expect(exclusiveStopText(held, live, { defaultWhy: true })).toBe(`${held} (host box, pid 7)`);
		expect(exclusiveStopText("another omp process took its lease over", expired, { defaultWhy: false })).toBe(
			"another omp process took its lease over (host box, pid 7, whose heartbeat has expired)",
		);
	});
});
