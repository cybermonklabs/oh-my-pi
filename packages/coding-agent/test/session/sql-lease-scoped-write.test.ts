// A drain of one path still waits for a transcript write already queued on it: the lease's own bound may
// not cut short a write the caller asked for.
import { expect, it } from "bun:test";
import { FILE, ID, mustObserve } from "./sql-lease-commit-gate";
import {
	ROW_LEASE_BACKENDS,
	gatedClient,
	openLeaseDb,
	transcript,
	type GatedClient,
} from "./sql-session-lease-fixture";

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	it.skipIf(!url)(
		`${adapter}: an already-queued journal write must commit before a scoped drain returns`,
		async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			let gate: GatedClient | undefined;
			const owner = await db.open({
				wrap(client) {
					gate = gatedClient(client, new RegExp(`^\\s*(?:INSERT INTO|UPDATE)\\s+.*${db.table}[\\x60"\\s(]`, "i"));
					return gate.client;
				},
			});
			if (!gate) throw new Error("UNKNOWN: no gate installed on the write connection");
			const release = await owner.acquireSessionClaim?.(ID, FILE, { waitMs: 500 });
			if (!release) throw new Error("UNKNOWN: no lease for the write");
			const before = transcript(ID, "already durable");
			const after = transcript(ID, "durable reader marker");
			let write: Promise<unknown> | undefined;
			let drain: Promise<void> | undefined;
			try {
				await owner.writeText(FILE, before);
				// Use the independent connection directly, without a second store's cached index.
				expect((await db.row(FILE))?.content, "UNKNOWN: the reader never saw the baseline commit").toBe(before);
				gate.close();
				write = owner.writeText(FILE, after);
				await mustObserve(gate.paused(), "a real transcript statement before COMMIT");
				expect((await db.row(FILE))?.content).toBe(before);
				release();
				drain = owner.drain(FILE);
				// Hold an uncommitted SQL statement past the real 2.25 s lease-release budget.
				const early = await Promise.race([
					drain.then(() => "drained"),
					Bun.sleep(2_800).then(() => "still waiting for write"),
				]);
				gate.open();
				await drain;
				const atDrainReturn = await db.row(FILE);
				await write;
				expect({ early, body: atDrainReturn?.content }).toEqual({ early: "still waiting for write", body: after });
			} finally {
				gate.open();
				await write?.catch(() => undefined);
				await drain?.catch(() => undefined);
				release();
				await owner.drain(FILE);
			}
		},
		35_000,
	);
}
