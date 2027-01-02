/**
 * CHAIN9 (design r6, sections 3 and 4): a settle answers within its bound. A request whose `COMMIT` answer is lost is
 * settled at once by its id. Here the settle's first statement is held past the bound (LEASE_CLAIM_LOCK_BOUND_MS,
 * 5 s, in sql-session-storage.ts), so the call answers an unknown outcome by the bound and does not wait for the held
 * settle. A settle with no deadline would wait for the hold and answer `replayed` after it.
 */
import { describe, expect, it } from "bun:test";
import { SessionWriteOutcomeUnknownError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { answerOf, faulted, line, seed, session } from "./sql-chain9-fixture";
import { LEASE_BACKENDS, openLeaseDb } from "./sql-session-lease-fixture";

/** The settle's bound, LEASE_CLAIM_LOCK_BOUND_MS. */
const BOUND_MS = 5_000;
/** How long the settle's first statement is held: well past the bound and the margin below. */
const HOLD_MS = 15_000;
/** Time the append's own statements may take beside the bound on a loaded server. */
const MARGIN_MS = 5_000;

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`CHAIN9 settle deadline (${adapter})`, () => {
		it("A settle held past its bound answers unknown by the bound: the append whose COMMIT answer is lost answers SessionWriteOutcomeUnknownError within the bound, not replayed after the hold", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const s = session(37);
			await seed(db, s.file, s.id);
			const { store, fault } = await faulted(db, adapter, s.file);
			const writer = store.openWriter(s.file);
			let held = 0;
			fault.holdSettle = async () => {
				held++;
				await Bun.sleep(HOLD_MS);
			};
			fault.armed = true;
			const started = performance.now();
			const first = await answerOf(writer.append(line("settle-bound-x", "the append whose answer is lost")));
			const elapsed = performance.now() - started;
			fault.holdSettle = undefined;
			await writer.close().catch(() => undefined);
			if (fault.lost !== 1 || held === 0) {
				throw new Error(
					`UNKNOWN: the append's answer was not lost once with its settle held (lost ${fault.lost}, held ${held})`,
				);
			}
			expect({ answer: first.answer, byTheBound: elapsed < BOUND_MS + MARGIN_MS }).toEqual({
				answer: SessionWriteOutcomeUnknownError.name,
				byTheBound: true,
			});
		}, 60_000);
	});
}
