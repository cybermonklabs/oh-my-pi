/**
 * The last release of a session's SQL claim while a write the claim's lease fences is still queued on a key the claim
 * does not name: a subagent transcript under the session's artifacts directory, which the write fences with the
 * session's lease by the key alone. The release waits for that write, so the write commits under the lease, and the
 * session's close (its drain) waits with the release. A claim that another store's lease refused fences no such write,
 * so its release, and the acquire that waits for it, do not wait for one. Runs against PostgreSQL and MySQL when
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

/** How long a refused acquire waits for the lease, and what its statements may take past that on a loaded server. */
const WAIT_MS = 400;
const SLACK_MS = 5_000;

/**
 * A store that is refused the parent's lease, which another store holds, while the write of a subagent transcript of
 * its own under that session is held at its image's insert. `answer` is what the acquire returned within its wait.
 */
async function refusedAcquire(db: LeaseDb) {
	const parent = sessionFile(db, PARENT);
	const artifact = path.join(parent.slice(0, -".jsonl".length), "Worker.jsonl");
	const holder = await db.open({ lease: STILL });
	const releaseHolder = await holder.acquireSessionClaim?.(PARENT, parent);
	if (!releaseHolder) throw new Error("the holder could not take its claim");
	let gate: GatedClient | undefined;
	const store = await db.open({
		lease: STILL,
		wrap: client => {
			gate = gatedClient(client, BLOB_INSERT, "before");
			return gate.client;
		},
	});
	if (!gate) throw new Error("the store's client was not gated");
	const image = Buffer.from("the refused store's image");
	const hash = new Bun.SHA256().update(image).digest("hex");
	gate.close();
	store.blobTier.store(hash, image, "image/png");
	const writing = store.writeText(artifact, transcript(WORKER, `see blob:sha256:${hash}`)).then(
		() => "committed",
		(err: unknown) => (err instanceof Error ? err.name : String(err)),
	);
	await gate.paused();
	const acquire = async (waitMs: number) => {
		let answer: (() => void) | null | "none in time" = "none in time";
		void store.acquireSessionClaim?.(PARENT, parent, { waitMs }).then(claim => {
			answer = claim;
		});
		await until(() => answer !== "none in time", waitMs + SLACK_MS).catch(() => undefined);
		return answer as (() => void) | null | "none in time";
	};
	const letGo = async () => {
		releaseHolder();
		await holder.drain(parent);
	};
	return { store, gate, parent, artifact, writing, acquire, letGo, answer: await acquire(WAIT_MS) };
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
		});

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
		});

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
		});
	});

	describe.skipIf(!url)(`a refused acquire while the store has a write queued under that lease (${adapter})`, () => {
		it("returns within its wait, and the write is refused while the other store holds the lease", async () => {
			// If this regresses, a refused acquire waits for a write of its own store that can take minutes, and the
			// session that asked neither opens nor moves off meanwhile.
			await using db = await openLeaseDb(adapter, url ?? "");
			const { gate, artifact, writing, answer } = await refusedAcquire(db);
			gate.open();
			expect({ answer, write: await writing }).toEqual({ answer: null, write: "SessionLeaseLostError" });
			expect(await db.row(artifact)).toBeUndefined();
		});

		it("leaves no claim behind, so the store takes the lease once it is free, and the write commits under it", async () => {
			// If this regresses, the refused claim stays until that write ends and refuses the store's next acquire,
			// though nobody holds the session any more.
			await using db = await openLeaseDb(adapter, url ?? "");
			const { store, gate, parent, artifact, writing, acquire, letGo } = await refusedAcquire(db);
			await letGo();
			const claim = await acquire(WAIT_MS);
			gate.open();
			expect({ claim: typeof claim, write: await writing }).toEqual({ claim: "function", write: "committed" });
			expect((await db.row(artifact))?.content).toContain("see blob:");
			expect((await db.leases(PARENT)).length).toBe(1);
			if (typeof claim === "function") claim();
			await store.drain(parent);
		});
	});
}
