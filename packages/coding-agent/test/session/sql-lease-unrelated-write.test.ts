/**
 * A session's close while another session of the same store has a transcript write queued behind that session's
 * claim, whose reply is held: the close drains its own path, so it waits neither for the other session's write nor
 * for its lease. The control delivers the claim's reply at once.
 */
import * as path from "node:path";
import { expect, it } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FILE, gateCommit, HEADER, ID, mustObserve } from "./sql-lease-commit-gate";
import { openLeaseDb, ROW_LEASE_BACKENDS, transcript } from "./sql-session-lease-fixture";

const otherId = "0196f0d2-6b1e-7c4a-9f3e-2d5a8b7c6e77";
const otherFile = `/sessions/probe/2026-01-01T00-00-00-000Z_${otherId}.jsonl`;

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	for (const hold of [true, false]) {
		it.skipIf(!url)(
			`${adapter}: ${hold ? "an unrelated close does not wait for another session's write behind its held claim reply" : "control: the same close and write with the claim reply delivered"}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const gate = gateCommit(db.leaseTable, hold);
				let armed = false;
				const owner = await db.open({
					wrap(client) {
						const intercepted = gate.wrap(client);
						return {
							...intercepted,
							transaction: work => (armed ? intercepted.transaction(work) : client.transaction(work)),
							reserve: () => (armed ? intercepted.reserve!() : client.reserve!()),
						};
					},
				});
				await owner.writeText(otherFile, transcript(otherId, "already persisted"));
				const unrelated = await SessionManager.open(otherFile, path.dirname(otherFile), owner, {
					suppressBreadcrumb: true,
				});
				armed = true;
				const release = owner.claimSession?.(ID, FILE);
				if (!release) throw new Error("UNKNOWN: the optimistic claim did not start");
				let close: Promise<string> | undefined;
				let queued: Promise<string> | undefined;
				try {
					await mustObserve(gate.committed.promise, "real server COMMIT");
					// The other session writes its transcript; the write waits for that session's claim.
					queued = owner.writeText(FILE, HEADER).then(
						() => "written",
						(error: Error) => error.message,
					);
					const write = await Promise.race([queued, Bun.sleep(100).then(() => "pending")]);
					if (hold && write !== "pending") throw new Error(`UNKNOWN: the queued write did not wait: ${write}`);
					const started = performance.now();
					close = unrelated.close().then(
						() => "closed",
						(error: unknown) => String(error),
					);
					const early = await Promise.race([close, Bun.sleep(1_500).then(() => "waiting")]);
					const elapsed = Math.round(performance.now() - started);
					const outcome = await close;
					console.log("UNRELATED-WRITE", JSON.stringify({ adapter, hold, early, outcome, elapsed, write }));
					expect({ early, outcome }, "an unrelated close must not wait for another session's lease").toEqual({
						early: "closed",
						outcome: "closed",
					});
				} finally {
					gate.deliver.resolve();
					release();
					await close;
					await queued;
					await owner.drain().catch(() => undefined);
				}
			},
			40_000,
		);
	}
}
