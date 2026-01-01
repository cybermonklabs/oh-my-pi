/**
 * `SqlSessionStorage.drain(path)` while another session's image is on its way to the blob table: the drain of one
 * session waits for no blob write, since each write of its path landed the blobs its content names before it
 * committed, and a write that names the session's own image lands it behind that session's earlier images only.
 * One session's image writes still go one at a time. Runs against PostgreSQL and MySQL (or MariaDB) when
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

// The wait for the first drain is real: the store talks to a database server, which no fake timer reaches.

const READING = "01a1f000-0000-7000-8000-0000000000d4";
const WRITING = "01a1f000-0000-7000-8000-0000000000d8";
const HOLDING = "01a1f000-0000-7000-8000-0000000000d9";
/** A blob row's insert (not start-up's privilege probe, `INSERT … SELECT … WHERE 1 = 0`), whatever the dialect quotes its table name with. */
const BLOB_INSERT = /^INSERT INTO \S*_blobs \([^)]*\) VALUES/;

function sessionFile(db: LeaseDb, id: string): string {
	return path.join(db.dir.path(), "sessions", "-project-", `2026-11-17T00-00-00-000Z_${id}.jsonl`);
}

function sha256(data: Buffer): string {
	return new Bun.SHA256().update(data).digest("hex");
}

async function blobHashes(db: LeaseDb): Promise<string[]> {
	return (await db.sql(`SELECT sha256 FROM ${db.table}_blobs`)).map(row => String(row.sha256)).sort();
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

		it("lands a session's own image while another session's image is held, and its drain settles", async () => {
			// If this regresses, a write that names the session's own image waits behind every image the store
			// queued before it, another session's too, so that session's flush, close and compaction wait on image
			// writes that are not its own.
			await using db = await openLeaseDb(adapter, url ?? "");
			const other = Buffer.from("an image the holding session queued");
			const otherHash = sha256(other);
			let gate: GatedClient | undefined;
			const store = await db.open({
				lease: STILL,
				// Only the other session's image is held: its insert, by the hash it binds.
				wrap: client => {
					gate = gatedClient(
						client,
						(query, values) => BLOB_INSERT.test(query) && (values ?? []).includes(otherHash),
					);
					return gate.client;
				},
			});
			if (!gate) throw new Error("the store's client was not gated");
			const blobTier = store.blobTier;
			if (!blobTier) throw new Error("the store has no blob tier");
			const writing = sessionFile(db, WRITING);
			const holding = sessionFile(db, HOLDING);
			const releaseWriting = await store.acquireSessionClaim?.(WRITING, writing);
			const releaseHolding = await store.acquireSessionClaim?.(HOLDING, holding);
			expect([typeof releaseWriting, typeof releaseHolding]).toEqual(["function", "function"]);
			await store.writeText(writing, transcript(WRITING, "writing"));
			await store.writeText(holding, transcript(HOLDING, "holding"));
			await store.drain();

			gate.close();
			blobTier.store(otherHash, other, "image/png", holding);
			store.writeTextSync(holding, transcript(HOLDING, `see blob:sha256:${otherHash}`));
			await gate.paused();
			// Queued after the held image, by the session that writes next.
			const own = Buffer.from("the writing session's own image");
			const ownHash = sha256(own);
			blobTier.store(ownHash, own, "image/png", writing);
			store.writeTextSync(writing, transcript(WRITING, `see blob:sha256:${ownHash}`));
			const settled: string[] = [];
			const drains = [
				store.drain(holding).then(() => settled.push("holding")),
				store.drain(writing).then(() => settled.push("writing")),
			];
			try {
				await until(() => settled.length > 0, 10_000, { what: "the first drain to settle" });
				expect(settled).toEqual(["writing"]);
				// The writing session's image and its transcript committed while the other image is held.
				expect(await blobHashes(db)).toEqual([ownHash]);
				expect((await db.row(writing))?.content).toContain(`blob:sha256:${ownHash}`);
			} finally {
				gate.open();
				await Promise.all(drains);
			}
			expect(settled).toEqual(["writing", "holding"]);
			expect(await blobHashes(db)).toEqual([ownHash, otherHash].sort());
			expect((await db.row(holding))?.content).toContain(`blob:sha256:${otherHash}`);
			releaseWriting?.();
			releaseHolding?.();
		});

		it("writes one session's images one at a time: its write's land waits for the land store() started", async () => {
			// If this regresses, the land store() starts for a session's image and the land of the session's transcript
			// write that names the next image run at once, so one session's burst of images holds two connections,
			// and the close bound of a land on repairless PostgreSQL connections no longer holds.
			await using db = await openLeaseDb(adapter, url ?? "");
			const first = Buffer.from("the session's first image");
			const second = Buffer.from("the session's second image");
			const [firstHash, secondHash] = [sha256(first), sha256(second)];
			// Each image insert the store starts while the gate is closed, by the hash it binds.
			const inserts: string[] = [];
			let gate: GatedClient | undefined;
			const store = await db.open({
				lease: STILL,
				// The first image's insert is held before it runs.
				wrap: client => {
					gate = gatedClient(
						client,
						(query, values) => {
							if (!BLOB_INSERT.test(query)) return false;
							const bound = values ?? [];
							inserts.push(
								bound.includes(firstHash) ? firstHash : bound.includes(secondHash) ? secondHash : "?",
							);
							return bound.includes(firstHash);
						},
						"before",
					);
					return gate.client;
				},
			});
			if (!gate) throw new Error("the store's client was not gated");
			const blobTier = store.blobTier;
			if (!blobTier) throw new Error("the store has no blob tier");
			const writing = sessionFile(db, WRITING);
			const releaseWriting = await store.acquireSessionClaim?.(WRITING, writing);
			expect(typeof releaseWriting).toBe("function");
			await store.writeText(writing, transcript(WRITING, "writing"));
			await store.drain();

			gate.close();
			blobTier.store(firstHash, first, "image/png", writing);
			await gate.paused();
			// The session's next image, and its transcript write naming it, while the first image's insert is held.
			blobTier.store(secondHash, second, "image/png", writing);
			store.writeTextSync(writing, transcript(WRITING, `see blob:sha256:${secondHash}`));
			const drained = store.drain(writing);
			try {
				// A second insert now is a second image write of the session's at once. It starts within milliseconds
				// when the lands run at once, so a wait this long that sees none says they do not.
				const overlap = await until(() => inserts.length > 1, 1_500).then(
					() => "a second insert started",
					() => "none",
				);
				expect({ overlap, inserts }).toEqual({ overlap: "none", inserts: [firstHash] });
			} finally {
				gate.open();
				await drained;
			}
			expect(await blobHashes(db)).toEqual([firstHash, secondHash].sort());
			expect((await db.row(writing))?.content).toContain(`blob:sha256:${secondHash}`);
			releaseWriting?.();
		});
	});
}
