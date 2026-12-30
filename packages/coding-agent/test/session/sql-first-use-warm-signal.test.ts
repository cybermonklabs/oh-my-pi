import { expect, it } from "bun:test";
import { LEASE_BACKENDS, openLeaseDb } from "./sql-session-lease-fixture";
import { FILE, ID } from "./sql-lease-commit-gate";

for (const { adapter, url } of LEASE_BACKENDS) {
	it.skipIf(!url)(
		`${adapter}: a signal for first-use opening has no effect once the store is already open`,
		async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const owner = await db.open();
			const control = await owner.acquireSessionClaim?.(ID, FILE);
			if (!control) throw new Error("UNKNOWN: the open store could not claim an unheld session");
			control();
			await owner.drain();
			const asked = await owner
				.acquireSessionClaim?.(ID, FILE, { signal: AbortSignal.abort("cancel opening") })
				.then(
					release => {
						release?.();
						return release ? "claimed" : "refused";
					},
					(error: Error) => error.name,
				);
			await owner.drain();
			expect(asked).toBe("claimed");
		},
	);
}
