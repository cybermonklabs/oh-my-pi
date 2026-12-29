/**
 * The last release of a session's SQL claim while a write the claim's lease fences is still queued on a key the claim
 * does not name: a subagent transcript under the session's artifacts directory, which the write fences with the
 * session's lease by the key alone. The release waits for that write, so the write commits under the lease, and the
 * session's close (its drain) waits with the release. Runs against PostgreSQL and MySQL when
 * `OMP_TEST_SQL_POSTGRES_URL` / `OMP_TEST_SQL_MYSQL_URL` name a database.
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

// The waits are real: the store talks to a database server, which no fake timer reaches. The close is given a few
// seconds to finish while the artifact's write is held; a close that does not wait for that write finishes at once.

const PARENT = "01a1f000-0000-7000-8000-0000000000d6";
const WORKER = "01a1f000-0000-7000-8000-0000000000d7";
/** A blob row's insert (not start-up's privilege probe, `INSERT … SELECT … WHERE 1 = 0`), whatever the dialect quotes its table name with. */
const BLOB_INSERT = /^INSERT INTO \S*_blobs \([^)]*\) VALUES/;

function sessionFile(db: LeaseDb, id: string): string {
	return path.join(db.dir.path(), "sessions", "-project-", `2026-11-17T00-00-00-000Z_${id}.jsonl`);
}

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	describe.skipIf(!url)(`the last release of a SQL claim with a write queued on its artifacts (${adapter})`, () => {
		it("waits for that write, which commits under the lease, and the close waits with it", async () => {
			// If this regresses, a session's close gives its lease row up while a subagent transcript it fences is
			// still queued; another store can then take the lease, and the transcript's write fails with
			// SessionLeaseLostError and is lost.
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
			const parent = sessionFile(db, PARENT);
			const artifact = path.join(parent.slice(0, -".jsonl".length), "Worker.jsonl");
			const releaseParent = await store.acquireSessionClaim?.(PARENT, parent);
			expect(typeof releaseParent).toBe("function");
			await store.writeText(parent, transcript(PARENT, "parent"));
			await store.drain();

			// The worker's transcript names an image, so its write lands that blob first and meets the fence after.
			const image = Buffer.from("the worker's image");
			const hash = new Bun.SHA256().update(image).digest("hex");
			gate.close();
			blobTier.store(hash, image, "image/png");
			store.writeTextSync(artifact, transcript(WORKER, `see blob:sha256:${hash}`));
			const artifactWrite = store.confirmWrites(artifact);
			await gate.paused();

			releaseParent?.();
			let closed = false;
			const close = store.drain(parent).then(() => {
				closed = true;
			});
			try {
				await until(() => closed, 3_000, { what: "the parent's close while its artifact's write is held" }).catch(
					() => undefined,
				);
				expect(closed).toBe(false);
				expect((await db.leases(PARENT)).length).toBe(1);
			} finally {
				gate.open();
			}
			await expect(artifactWrite).resolves.toBeUndefined();
			await close;
			const rows = await db.sql(`SELECT path FROM ${db.table} WHERE path = '${artifact}'`);
			expect(rows.map(row => String(row.path))).toEqual([artifact]);
			// The lease row goes once the write it fenced committed.
			expect((await db.leases(PARENT)).length).toBe(0);
			// 30 s, not the 5 s default, for this case alone: the dwell at the `until` above is deliberate, 3,000 ms
			// spent proving the close does NOT finish, so the case costs that much before any load. Measured over 8
			// paired rounds at load average 177-359: mysql median 3,621-3,662 ms, max 5,135 ms; postgres median
			// 3,310-3,386 ms. This box runs at 500-2,600, which ate the rest of a 5 s budget and failed the case on
			// both this tree and the one the change comes from. The assertions above still require the artifact row and
			// the released lease, so a write that never commits fails the case rather than passing; what the longer
			// limit costs is the wait for that failure, now up to 30 s.
		}, 30_000);

		it("stops waiting once the same store claims the session again, and keeps the lease row", async () => {
			// If this regresses, a release whose claim the same store took again keeps waiting for the writes of the new
			// claim, so the old holder's close waits on work that is no longer its own.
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
			const parent = sessionFile(db, PARENT);
			const artifact = path.join(parent.slice(0, -".jsonl".length), "Worker.jsonl");
			const releaseParent = await store.acquireSessionClaim?.(PARENT, parent);
			expect(typeof releaseParent).toBe("function");
			await store.writeText(parent, transcript(PARENT, "parent"));
			await store.drain();

			releaseParent?.();
			const revived = store.claimSession?.(PARENT, parent);
			if (!revived) throw new Error("the store refused its own claim");
			const image = Buffer.from("the worker's image");
			const hash = new Bun.SHA256().update(image).digest("hex");
			gate.close();
			blobTier.store(hash, image, "image/png");
			store.writeTextSync(artifact, transcript(WORKER, `see blob:sha256:${hash}`));
			const artifactWrite = store.confirmWrites(artifact);
			let closed = false;
			const close = store.drain(parent).then(() => {
				closed = true;
			});
			try {
				await gate.paused();
				await until(() => closed, 3_000, {
					what: "the old holder's drain while the revived claim's write is held",
				});
				expect((await db.leases(PARENT)).length).toBe(1);
			} finally {
				gate.open();
			}
			await expect(artifactWrite).resolves.toBeUndefined();
			await close;
			revived();
			await store.drain(parent);
			// 20 s, not the 5 s default, for this case alone: it waits on a real drain and a real reclaim against a
			// database server, so its cost follows the box's load. Measured over 8 paired rounds at load average
			// 177-359: mysql median 590 ms, max 4,146 ms; postgres median 263 ms, max 435 ms. That maximum left 854 ms
			// under the 5 s default, and the case timed out at load 1,659.
		}, 20_000);

		it("stops waiting when the same store claims the session again in the release's turn and writes its own file", async () => {
			// If this regresses, the release waits for what is queued on the session's own file before it checks whether
			// the claim was taken again, so the old holder's drain waits on the new holder's write.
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
			const parent = sessionFile(db, PARENT);
			const releaseParent = await store.acquireSessionClaim?.(PARENT, parent);
			expect(typeof releaseParent).toBe("function");
			await store.writeText(parent, transcript(PARENT, "parent"));
			await store.drain();

			const image = Buffer.from("the new holder's image");
			const hash = new Bun.SHA256().update(image).digest("hex");
			gate.close();
			releaseParent?.();
			let closed = false;
			const close = store.drain(parent).then(() => {
				closed = true;
			});
			const revived = store.claimSession?.(PARENT, parent);
			if (!revived) throw new Error("the store refused its own claim");
			blobTier.store(hash, image, "image/png");
			store.writeTextSync(parent, transcript(PARENT, `parent, again, see blob:sha256:${hash}`));
			const parentWrite = store.confirmWrites(parent);
			try {
				await gate.paused();
				await until(() => closed, 3_000, { what: "the old holder's drain while the new holder's write is held" });
				expect((await db.leases(PARENT)).length).toBe(1);
			} finally {
				gate.open();
			}
			await expect(parentWrite).resolves.toBeUndefined();
			await close;
			revived();
			await store.drain(parent);
			// 20 s, as for the case above and for the same reason: a real drain and a real reclaim, measured mysql
			// median 593 ms, max 1,175 ms, postgres median 279 ms, max 434 ms over 8 paired rounds at load 177-359.
		}, 20_000);
	});
}
