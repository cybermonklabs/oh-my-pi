/**
 * `SqlSessionStorage.drain(path)` while another session's image is on its way to the blob table: the drain of one
 * session waits for no blob write, since each write of its path landed the blobs its content names before it
 * committed. Runs against PostgreSQL and MySQL when `OMP_TEST_SQL_POSTGRES_URL` / `OMP_TEST_SQL_MYSQL_URL` name a
 * database.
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

// The wait for the first drain is real: the store talks to a database server, which no fake timer reaches.

const READING = "01a1f000-0000-7000-8000-0000000000d4";
/** A blob row's insert (not start-up's privilege probe, `INSERT … SELECT … WHERE 1 = 0`), whatever the dialect quotes its table name with. */
const BLOB_INSERT = /^INSERT INTO \S*_blobs \([^)]*\) VALUES/;

function sessionFile(db: LeaseDb, id: string): string {
	return path.join(db.dir.path(), "sessions", "-project-", `2026-11-17T00-00-00-000Z_${id}.jsonl`);
}

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	describe.skipIf(!url)(`a drain of one SQL session during another session's image write (${adapter})`, () => {
		it("settles without that write, while a drain of the store waits for it", async () => {
			// If this regresses, a drain of one session waits for every image the other sessions of the store queued.
			// With many sessions writing images to one store, the flush, the open and the read of a session that
			// names no image then wait on writes that are not its own.
			await using db = await openLeaseDb(adapter, url ?? "");
			let gate: GatedClient | undefined;
			const store = await db.open({
				lease: STILL,
				wrap: client => {
					gate = gatedClient(client, BLOB_INSERT);
					return gate.client;
				},
			});
			if (!gate) throw new Error("the store's client was not gated");
			const blobTier = store.blobTier;
			if (!blobTier) throw new Error("the store has no blob tier");
			const reading = sessionFile(db, READING);
			const releaseReading = await store.acquireSessionClaim?.(READING, reading);
			expect(typeof releaseReading).toBe("function");
			await store.writeText(reading, transcript(READING, "reading"));
			await store.drain();

			const image = Buffer.from("an image another session queued");
			const hash = new Bun.SHA256().update(image).digest("hex");
			gate.close();
			blobTier.store(hash, image, "image/png");
			await gate.paused();
			const settled: string[] = [];
			const drains = [
				store.drain().then(() => settled.push("store")),
				store.drain(reading).then(() => settled.push("reading")),
			];
			try {
				await until(() => settled.length > 0, 10_000, { what: "the first drain to settle" });
				expect(settled).toEqual(["reading"]);
			} finally {
				gate.open();
				await Promise.all(drains);
			}
			expect(settled).toEqual(["reading", "store"]);
			// The held insert committed once let go, before the drain of the store settled.
			const blobRows = await db.sql(`SELECT sha256 FROM ${db.table}_blobs`);
			expect(blobRows.map(row => String(row.sha256))).toEqual([hash]);
			releaseReading?.();
		});
	});
}
