/**
 * The base-memory probe's trim witness (test/fixtures/native-trim-witness.ts) against counted native work that keeps
 * the natives trimmer from its five-second quiet period: no trim runs, so the reading must not count as trimmed. And,
 * as the control, a quiet process whose reading must. test/task/native-trim-return.test.ts checks the witness against
 * a trim call that has started and not returned.
 */
import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { htmlToMarkdown } from "@oh-my-pi/pi-natives";
import { NATIVE_TRIM_QUIET_MS, NATIVE_TRIM_STABLE_MS, trimmedReading } from "../fixtures/native-trim-witness";

/** Where the witness can read: Linux's /proc, for the trim thread's context switches. */
const HAS_PROC = existsSync("/proc/self/status") && existsSync("/proc/self/task");
/**
 * Counted native work this often stays inside the quiet period, so the trimmer never trims. Real time on purpose: the
 * quiet period runs on the natives trim thread's own clock (a condvar wait in Rust), which fake timers do not drive.
 */
const BUSY_EVERY_MS = 2_400;

describe("native trim witness", () => {
	it.skipIf(!HAS_PROC)(
		"does not call a reading trimmed while counted native work keeps renewing the quiet period",
		async () => {
			let busy = true;
			const finished: number[] = [];
			const keepBusy = (async () => {
				while (busy) {
					await Bun.sleep(BUSY_EVERY_MS);
					await htmlToMarkdown("<p>keep the trim quiet period from expiring</p>");
					finished.push(performance.now());
				}
			})();
			// Long enough for the quiet period to pass twice if the witness misread renewed work as idle.
			const reading = await trimmedReading(NATIVE_TRIM_STABLE_MS * 2);
			busy = false;
			await keepBusy;
			const evidence = `counted native work at ${finished.length} points, reading ${JSON.stringify(reading)}`;
			expect(finished.length, `UNKNOWN: the counted work did not run\n${evidence}`).toBeGreaterThanOrEqual(2);
			expect(reading.trim, `UNKNOWN: the addon reports no trimmer counts\n${evidence}`).not.toBeNull();
			expect(reading.trimCompleted, evidence).toBe(false);
		},
		60_000,
	);

	it.skipIf(!HAS_PROC)(
		"calls a reading trimmed once the trim thread has trimmed and gone idle",
		async () => {
			const reading = await trimmedReading();
			const evidence = JSON.stringify(reading);
			expect(reading.trimCompleted, evidence).toBe(true);
			expect(reading.trimInProgress, evidence).toBe(false);
			expect(reading.trim?.returned, evidence).toBeGreaterThanOrEqual(1);
			expect(reading.waitedMs, evidence).toBeGreaterThanOrEqual(NATIVE_TRIM_QUIET_MS);
			expect(typeof reading.rssAnon, evidence).toBe("number");
		},
		90_000,
	);
});
