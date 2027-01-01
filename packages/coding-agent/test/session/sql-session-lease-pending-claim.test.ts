/**
 * A write under a claim whose statement is still running when the write comes: the statement waits behind another
 * transaction's lock of the session's lease row, up to the claim's own bound. The write waits for that statement no
 * longer than the write's own bound (the one `boundLeaseWait` sets), and is then refused as a lease check that timed
 * out; the statement goes on within its own bound, and a later write runs once it answers. A statement that answers
 * within the write's bound is waited for, and the write runs.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { SessionLeaseFenceTimeoutError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { openLeaseDb, ROW_LEASE_BACKENDS, STILL, transcript } from "./sql-session-lease-fixture";

// How much longer than its own bound a refused write may take on a loaded machine: well under the claim statement's
// own bound (5 s, the store's default), which a write that joins the statement without a bound waits for.
const SLACK_MS = 1_500;
// How long the control's lock keeps the claim statement waiting: well within the control write's bound.
const HOLD_MS = 500;

const CASES = [
	{ name: "is refused at once when its own bound has passed", boundMs: 0, holdMs: undefined },
	{ name: "is refused once its own bound of 1000 ms passes", boundMs: 1_000, holdMs: undefined },
	{ name: "control: waits for a statement that answers within its bound, and runs", boundMs: 3_000, holdMs: HOLD_MS },
] as const;

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	describe.skipIf(!url)(`a write under a claim whose statement waits for a lock (${adapter})`, () => {
		for (const { name, boundMs, holdMs } of CASES) {
			it(name, async () => {
				// If this regresses, a write joins the statement that the claim started and waits until that statement's
				// own bound ends, past the bound its session set for the write's lease wait.
				await using db = await openLeaseDb(adapter, url ?? "");
				const id = crypto.randomUUID();
				const session = path.join(db.dir.path(), "sessions", "-project-", `2026-11-17T00-00-00-000Z_${id}.jsonl`);
				// Another store held the session, and its lease row went stale.
				const former = await db.open({ lease: STILL });
				expect(await former.acquireSessionClaim?.(id, session)).toBeFunction();
				await former.writeText(session, transcript(id, "former"));
				await former.drain();
				await db.ageLease(id, STILL.expiryMs * 2);
				const store = await db.open({ lease: STILL });
				// A transaction of another connection locks the stale row, so the claim statement waits for it.
				let unlock: (() => Promise<void>) | undefined = await db.lockLeaseRow(id, 5_000);
				const unlockOnce = (): Promise<void> => {
					const held = unlock;
					unlock = undefined;
					return held?.() ?? Promise.resolve();
				};
				let release: (() => void) | null | undefined;
				let unlocking: Promise<void> | undefined;
				try {
					// The claim starts its statement now.
					release = store.claimSession?.(id, session);
					expect(release).toBeFunction();
					const startedAt = performance.now();
					if (holdMs !== undefined) unlocking = Bun.sleep(holdMs).then(unlockOnce);
					store.boundLeaseWait?.(session, startedAt + boundMs);
					const outcome = await store.writeText(session, transcript(id, "write")).then(
						() => undefined,
						(err: unknown) => err,
					);
					const waitedMs = performance.now() - startedAt;
					if (holdMs !== undefined) {
						expect({
							refused: outcome instanceof Error ? outcome.name : outcome,
							waitedForStatement: waitedMs >= holdMs - 50 && waitedMs < boundMs,
							content: (await db.row(session))?.content,
						}).toEqual({ refused: undefined, waitedForStatement: true, content: transcript(id, "write") });
						return;
					}
					expect({
						refused: outcome instanceof Error ? outcome.name : outcome,
						inBound: waitedMs >= boundMs - 50 && waitedMs < boundMs + SLACK_MS,
					}).toEqual({ refused: SessionLeaseFenceTimeoutError.name, inBound: true });
					// The statement goes on: once the lock ends, it takes the stale row, and the next write runs.
					await unlockOnce();
					store.boundLeaseWait?.(session, undefined);
					await store.writeText(session, transcript(id, "after"));
					await store.drain();
					expect((await db.row(session))?.content).toBe(transcript(id, "after"));
				} finally {
					await unlocking;
					await unlockOnce();
					release?.();
				}
			}, 60_000);
		}
	});
}
