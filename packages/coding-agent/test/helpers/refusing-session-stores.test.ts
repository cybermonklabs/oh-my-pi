/**
 * `until`, the wait the refused-store cases use for work that finishes off the event loop (a store's query, a send a
 * landed write starts). Its bound is wall-clock time: how many event-loop turns that work spans grows with the
 * machine's load, not with the code under test.
 */
import { describe, expect, it } from "bun:test";
import { until } from "./refusing-session-stores";

describe("until", () => {
	it("waits past thousands of event-loop turns for a condition that holds within its time bound", async () => {
		// If this regresses, a case that waits for a store's work fails on a loaded machine, where that work spans
		// thousands of turns, although it finished within milliseconds.
		const hops = 10_000;
		let ran = 0;
		const hop = () => {
			if (++ran < hops) setImmediate(hop);
		};
		setImmediate(hop);
		await until(() => ran === hops, `${hops} chained event-loop turns`);
		expect(ran).toBe(hops);
	});

	it("fails naming the condition once its time bound passes", async () => {
		// If this regresses, a case whose condition never holds runs to the runner's timeout instead of naming it.
		const started = Date.now();
		await expect(until(() => false, "a condition that never holds", 50)).rejects.toThrow(
			"never happened within 50 ms: a condition that never holds",
		);
		expect(Date.now() - started).toBeGreaterThanOrEqual(50);
	});
});
