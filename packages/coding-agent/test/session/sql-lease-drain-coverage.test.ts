import { expect, it } from "bun:test";
import { ROW_LEASE_BACKENDS, openLeaseDb } from "./sql-session-lease-fixture";
import { FILE, HEADER, ID, gateCommit, mustObserve } from "./sql-lease-commit-gate";

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	for (const reclaim of [false, true]) {
		it.skipIf(!url)(
			`${adapter}: ${reclaim ? "late delete preserves a re-claim" : "drain already in progress waits for a newly registered release"}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const gate = gateCommit(db.leaseTable);
				const owner = await db.open({ wrap: gate.wrap });
				const release = owner.claimSession?.(ID, FILE);
				if (!release) throw new Error("UNKNOWN: initial optimistic claim did not register");
				const write = owner.writeText(FILE, HEADER).then(
					() => "written",
					(err: Error) => err.message,
				);
				let again: (() => void) | undefined;
				try {
					await mustObserve(gate.committed.promise, "server COMMIT");
					const before = await db.leases(ID);
					if (before.length !== 1) throw new Error("UNKNOWN: the initial lease was not visible");
					const existingDrain = reclaim ? undefined : owner.drain().catch(() => undefined);
					// Register the release in the first reaction to the refused write, while drain is
					// still processing that write's failure.
					const continued = write.then(outcome => {
						release();
						if (reclaim) again = owner.claimSession?.(ID, FILE) ?? undefined;
						return outcome;
					});
					expect(await continued).toContain("did not answer within its bound");
					if (reclaim && !again) throw new Error("UNKNOWN: same-store re-claim did not register");
					const drain = existingDrain ?? owner.drain().catch(() => undefined);
					// A real database has already committed. Hold only its reply to test whether drain returns before it.
					const early = await Promise.race([drain.then(() => true), Bun.sleep(350).then(() => false)]);
					gate.deliver.resolve();
					await drain;
					const after = await db.leases(ID);
					expect({ early, holders: after.map(row => row.holder) }).toEqual({
						early: false,
						holders: reclaim ? [before[0]?.holder] : [],
					});
				} finally {
					gate.deliver.resolve();
					again?.();
					release();
					await write;
				}
			},
			20_000,
		);
	}
}
