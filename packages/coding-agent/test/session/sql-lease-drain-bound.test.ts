import { expect, it } from "bun:test";
import { ROW_LEASE_BACKENDS, openLeaseDb } from "./sql-session-lease-fixture";
import { FILE, HEADER, ID, gateCommit, mustObserve } from "./sql-lease-commit-gate";

// An abandoned claim attempt whose COMMIT reply never arrives: neither drain() nor the exit release waits for
// it past the release bound (LEASE_RELEASE_BOUND_MS + grace = 2.25 s). A reply that does arrive while a drain
// waits lets the delete run: the drain is held until it is shown to wait, the reply is delivered, and once the
// drain returned the lease row is gone.
const LIMIT_MS = 6_000;

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	for (const leg of ["drain()", "releaseHeldClaims()", "reply arrives"] as const) {
		it.skipIf(!url)(
			leg === "reply arrives"
				? `${adapter}: drain() waits for a reply that arrives within the bound, and the row is deleted`
				: `${adapter}: ${leg} returns with an abandoned attempt that does not end`,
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
				let waited: Promise<unknown> | undefined;
				try {
					await mustObserve(gate.committed.promise, "server COMMIT");
					if ((await db.leases(ID)).length !== 1) throw new Error("UNKNOWN: the initial lease was not visible");
					expect(await write).toContain("did not answer within its bound");
					release();
					const started = performance.now();
					waited =
						leg === "releaseHeldClaims()"
							? Promise.resolve(owner.releaseHeldClaims?.()).catch(() => undefined)
							: owner.drain().catch(() => undefined);
					if (leg === "reply arrives") {
						// The drain waits for the late delete, which waits for the attempt: it has not returned yet.
						const early = await Promise.race([
							waited.then(() => "returned"),
							Bun.sleep(300).then(() => "waiting"),
						]);
						gate.deliver.resolve();
						const outcome = await Promise.race([
							waited.then(() => "returned"),
							Bun.sleep(LIMIT_MS).then(() => `still waiting after ${LIMIT_MS} ms`),
						]);
						const rows = (await db.leases(ID)).length;
						expect({ early, outcome, rows }).toEqual({ early: "waiting", outcome: "returned", rows: 0 });
						return;
					}
					const outcome = await Promise.race([
						waited.then(() => "returned"),
						Bun.sleep(LIMIT_MS).then(() => `still waiting after ${LIMIT_MS} ms`),
					]);
					expect({ outcome, within: outcome === "returned" && performance.now() - started < LIMIT_MS }).toEqual({
						outcome: "returned",
						within: true,
					});
				} finally {
					gate.deliver.resolve();
					release();
					await write;
					await waited;
				}
			},
			40_000,
		);
	}
}
