/**
 * `SqlSessionStorage.drain(path)` while another session's lease release is in flight: the drain of one session waits
 * for the releases of the claims that fenced its path, not for every release of the store. Runs against PostgreSQL
 * and MySQL when `OMP_TEST_SQL_POSTGRES_URL` / `OMP_TEST_SQL_MYSQL_URL` name a database.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import {
	type GatedClient,
	gatedClient,
	type LeaseDb,
	openLeaseDb,
	ROW_LEASE_BACKENDS,
	STILL,
	transcript,
	until,
} from "./sql-session-lease-fixture";

// The wait for the first drain is real: the store talks to a database server, which no fake timer reaches. The
// held delete is let go as soon as the case has read which drain settled, well inside the store's release bound.

const CLOSING = "01a1f000-0000-7000-8000-0000000000d1";
const READING = "01a1f000-0000-7000-8000-0000000000d2";

function sessionFile(db: LeaseDb, id: string): string {
	return path.join(db.dir.path(), "sessions", "-project-", `2026-11-17T00-00-00-000Z_${id}.jsonl`);
}

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	describe.skipIf(!url)(`a drain of one SQL session during another session's lease release (${adapter})`, () => {
		it("settles without that release, while the closing session's drain and a drain of the store wait for it", async () => {
			// If this regresses, a drain of one session waits for every lease release of the store. A session that
			// closes while its lease row's delete waits on the server then holds the flush, the open and the read of
			// every other session of the store, and with sessions closing one after another that wait need not end.
			await using db = await openLeaseDb(adapter, url ?? "");
			let gate: GatedClient | undefined;
			const leaseDelete = new RegExp(
				`^DELETE FROM (?:"[^"]+"\\.)?${db.leaseTable} WHERE session_id = .* AND holder = `,
			);
			const store = await db.open({
				lease: STILL,
				wrap: client => {
					gate = gatedClient(client, leaseDelete, "before");
					return gate.client;
				},
			});
			if (!gate) throw new Error("the store's client was not gated");
			const closing = sessionFile(db, CLOSING);
			const reading = sessionFile(db, READING);
			const releaseClosing = await store.acquireSessionClaim?.(CLOSING, closing);
			const releaseReading = await store.acquireSessionClaim?.(READING, reading);
			expect([typeof releaseClosing, typeof releaseReading]).toEqual(["function", "function"]);
			await store.writeText(closing, transcript(CLOSING, "closing"));
			await store.writeText(reading, transcript(READING, "reading"));
			await store.drain();

			gate.close();
			releaseClosing?.();
			await gate.paused();
			// Started in this order, so a drain that waits for the closing session's release settles after the
			// closing session's own drain, never before it.
			const settled: string[] = [];
			const drains = [
				store.drain(closing).then(() => settled.push("closing")),
				store.drain(reading).then(() => settled.push("reading")),
				store.drain().then(() => settled.push("store")),
			];
			try {
				await until(() => settled.length > 0, 10_000, { what: "the first drain to settle" });
				expect(settled).toEqual(["reading"]);
			} finally {
				gate.open();
				await Promise.all(drains);
			}
			expect(settled.slice(1).sort()).toEqual(["closing", "store"]);
			// The held delete ran once let go: the closing session's lease row is gone, the reading session's kept.
			expect([(await db.leases(CLOSING)).length, (await db.leases(READING)).length]).toEqual([0, 1]);
			releaseReading?.();
		});
	});
}
