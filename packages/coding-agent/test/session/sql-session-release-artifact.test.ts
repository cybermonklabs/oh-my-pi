/**
 * The last release of a session's SQL claim while a write the claim's lease fences is still queued on a key the claim
 * does not name: a subagent transcript under the session's artifacts directory, which the write fences with the
 * session's lease by the key alone. The release waits for that write, so the write commits under the lease, and the
 * session's close (its drain) waits with the release, and another store that asks for the lease meanwhile gets it
 * only after that write committed. A claim whose own statement was refused held no lease, so its release waits for
 * no such write, and the refused acquire returns within its wait whatever write the store has queued. Runs against
 * PostgreSQL and MySQL (or MariaDB) when `OMP_TEST_SQL_POSTGRES_URL` / `OMP_TEST_SQL_MYSQL_URL` name a database.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import type { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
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
/** A session the refused contender's write is filed under, whose lease nobody claims. */
const OTHER = "01a1f000-0000-7000-8000-0000000000d8";
/** How long a refused contender waits for the lease. */
const WAIT_MS = 400;
/**
 * What a refusal may take past its wait: the claim statement and the holder's probe, a round trip each, on a test
 * server under load. A refusal that waits for the contender's held write returns only once the case opens the gate,
 * which it does after this bound.
 */
const REFUSAL_SLACK_MS = 2_000;
/** A blob row's insert (not start-up's privilege probe, `INSERT … SELECT … WHERE 1 = 0`), whatever the dialect quotes its table name with. */
const BLOB_INSERT = /^INSERT INTO \S*_blobs \([^)]*\) VALUES/;

function sessionFile(db: LeaseDb, id: string): string {
	return path.join(db.dir.path(), "sessions", "-project-", `2026-11-17T00-00-00-000Z_${id}.jsonl`);
}

/** A parent session's claim, with a transcript under its artifacts directory queued and held at its image's insert. */
interface HeldArtifact {
	store: SqlSessionStorage;
	gate: GatedClient;
	parent: string;
	artifact: string;
	releaseParent: (() => void) | null | undefined;
	/** The artifact's queued write, confirmed. */
	artifactWrite: Promise<void>;
}

async function heldArtifact(db: LeaseDb): Promise<HeldArtifact> {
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
	// Settled either way here, so a rejection is read by the case and never goes unhandled first.
	artifactWrite.catch(() => undefined);
	await gate.paused();
	return { store, gate, parent, artifact, releaseParent, artifactWrite };
}

async function artifactPaths(db: LeaseDb, artifact: string): Promise<string[]> {
	const rows = await db.sql(`SELECT path FROM ${db.table} WHERE path = @1`, [artifact]);
	return rows.map(row => String(row.path));
}

/** Where a refused contender's held write goes: under the lease it asks for, under another lease, or the leased file. */
type HeldAt = "artifact" | "unrelated artifact" | "parent";

/** A store that asks for the parent's lease, which another store holds, with one write of its own held at its image's insert. */
interface RefusedContender {
	holder: SqlSessionStorage;
	releaseHolder: () => void;
	contender: SqlSessionStorage;
	gate: GatedClient;
	parent: string;
	written: string;
	/** The held write's outcome: "committed", or the name of the error it failed with. */
	writing: Promise<string>;
}

async function refusedContender(db: LeaseDb, at: HeldAt): Promise<RefusedContender> {
	const parent = sessionFile(db, PARENT);
	const holder = await db.open({ lease: STILL });
	const releaseHolder = await holder.acquireSessionClaim?.(PARENT, parent);
	if (!releaseHolder) throw new Error("the holder could not take its claim");
	let gate: GatedClient | undefined;
	const contender = await db.open({
		lease: STILL,
		wrap: client => {
			gate = gatedClient(client, BLOB_INSERT, "before");
			return gate.client;
		},
	});
	if (!gate) throw new Error("the contender's client was not gated");
	const under = at === "unrelated artifact" ? OTHER : PARENT;
	const written =
		at === "parent" ? parent : path.join(sessionFile(db, under).slice(0, -".jsonl".length), "Worker.jsonl");
	const image = Buffer.from(`the contender's image, ${at}`);
	const hash = new Bun.SHA256().update(image).digest("hex");
	gate.close();
	contender.blobTier.store(hash, image, "image/png", written);
	const id = at === "parent" ? PARENT : WORKER;
	const writing = contender.writeText(written, transcript(id, `see blob:sha256:${hash}`)).then(
		() => "committed",
		(err: unknown) => (err instanceof Error ? err.name : String(err)),
	);
	await gate.paused();
	return { holder, releaseHolder, contender, gate, parent, written, writing };
}

/**
 * The contender's acquire of the parent's lease for {@link WAIT_MS} while its write is held, and whether it answered
 * within that wait and {@link REFUSAL_SLACK_MS}. The gate opens after, unless `keepHeld` and the refusal came in time:
 * a refusal that waits for the held write comes only once the write goes on.
 */
async function refusal(
	{ contender, gate, parent }: RefusedContender,
	keepHeld = false,
): Promise<{ claim: unknown; withinWait: boolean }> {
	let answered = false;
	const claiming = contender.acquireSessionClaim?.(PARENT, parent, { waitMs: WAIT_MS }).finally(() => {
		answered = true;
	});
	if (!claiming) throw new Error("the contender's store takes no claims");
	let withinWait = false;
	try {
		withinWait = await until(() => answered, WAIT_MS + REFUSAL_SLACK_MS).then(
			() => true,
			() => false,
		);
	} finally {
		if (!withinWait || !keepHeld) gate.open();
	}
	return { claim: await claiming, withinWait };
}

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	describe.skipIf(!url)(`the last release of a SQL claim with a write queued on its artifacts (${adapter})`, () => {
		it("waits for that write, which commits under the lease, and the close waits with it", async () => {
			// If this regresses, a session's close gives its lease row up while a subagent transcript it fences is
			// still queued; another store can then take the lease, and the transcript's write fails with
			// SessionLeaseLostError and is lost.
			await using db = await openLeaseDb(adapter, url ?? "");
			const { store, gate, parent, artifact, releaseParent, artifactWrite } = await heldArtifact(db);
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
			expect(await artifactPaths(db, artifact)).toEqual([artifact]);
			// The lease row goes once the write it fenced committed.
			expect((await db.leases(PARENT)).length).toBe(0);
		});

		it("keeps the lease from a second store until that write commits, so the write is not lost", async () => {
			// If this regresses, the lease row goes before the artifact's write reaches its fence: a second store
			// takes the lease, the write fails with SessionLeaseLostError, and the artifact has no row.
			await using db = await openLeaseDb(adapter, url ?? "");
			const { store, gate, parent, artifact, releaseParent, artifactWrite } = await heldArtifact(db);
			const second = await db.open({ lease: STILL });
			releaseParent?.();
			const close = store.drain(parent);
			let taken = false;
			const taking = second.acquireSessionClaim?.(PARENT, parent, { waitMs: 30_000 }).then(release => {
				taken = true;
				return release;
			});
			let takenWhileHeld = true;
			try {
				await until(() => taken, 3_000, {
					what: "the second store's claim while the artifact's write is held",
				}).catch(() => undefined);
				takenWhileHeld = taken;
			} finally {
				gate.open();
			}
			const outcome = await artifactWrite.then(
				() => "committed",
				(err: unknown) => (err instanceof Error ? `${err.name}: ${err.message}` : String(err)),
			);
			expect(outcome).toBe("committed");
			expect(await artifactPaths(db, artifact)).toEqual([artifact]);
			expect(takenWhileHeld).toBe(false);
			await close;
			const releaseSecond = await taking;
			expect(typeof releaseSecond).toBe("function");
			expect((await db.leases(PARENT)).length).toBe(1);
			releaseSecond?.();
		}, 60_000);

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

		it("makes a drain of an artifact key wait for the release of the lease that fences it by name", async () => {
			// If this regresses, a drain of a subagent transcript under the session's artifacts directory returns while
			// the parent's lease release is still in flight, so a caller that drained it finds the lease row still there.
			await using db = await openLeaseDb(adapter, url ?? "");
			const store = await db.open({ lease: STILL });
			const parent = sessionFile(db, PARENT);
			const artifact = path.join(parent.slice(0, -".jsonl".length), "Worker.jsonl");
			const releaseParent = await store.acquireSessionClaim?.(PARENT, parent);
			expect(typeof releaseParent).toBe("function");
			await store.writeText(parent, transcript(PARENT, "parent"));
			await store.drain();
			// Another connection locks the lease row, so the release's delete waits (within its own bound of seconds).
			const unlock = await db.lockLeaseRow(PARENT);
			let drained = false;
			let drain: Promise<void> | undefined;
			try {
				releaseParent?.();
				drain = store.drain(artifact).then(() => {
					drained = true;
				});
				await until(() => drained, 1_000, { what: "the artifact's drain while the lease row is locked" }).catch(
					() => undefined,
				);
				expect(drained).toBe(false);
			} finally {
				await unlock();
			}
			await drain;
			expect((await db.leases(PARENT)).length).toBe(0);
		});
	});

	describe.skipIf(!url)(`a refused acquire with a write of its store held (${adapter})`, () => {
		for (const at of ["artifact", "unrelated artifact"] as const) {
			const lease = at === "artifact" ? "the refused lease" : "another lease";
			it(`returns within its wait while the store's write under ${lease} is held`, async () => {
				// If this regresses, a refused acquire waits for the release of the claim it never got, and that release
				// waits for every write queued under the lease's name: a store whose subagent transcript is held at its
				// image's insert cannot be told no until that write ends.
				await using db = await openLeaseDb(adapter, url ?? "");
				const contending = await refusedContender(db, at);
				const answer = await refusal(contending);
				// While the holder still holds the lease, the write under it, which meets no claim of its store's, is
				// fenced as a write of a session another process holds; the write under another lease commits.
				const write = await contending.writing;
				contending.releaseHolder();
				await contending.holder.drain(contending.parent);
				expect({ ...answer, write }).toEqual({
					claim: null,
					withinWait: true,
					write: at === "artifact" ? "SessionLeaseLostError" : "committed",
				});
			});
		}

		it("returns within its wait while the store's own write of the leased file is held", async () => {
			// If this regresses, a refused acquire waits for the release of the claim it never got, and that release
			// waits for the store's queued write of the very file it asked for, so the refusal comes only once that
			// write ends.
			await using db = await openLeaseDb(adapter, url ?? "");
			const contending = await refusedContender(db, "parent");
			const answer = await refusal(contending);
			const write = await contending.writing;
			contending.releaseHolder();
			await contending.holder.drain(contending.parent);
			expect({ ...answer, write }).toEqual({ claim: null, withinWait: true, write: "SessionLeaseLostError" });
		});

		it("leaves no claim behind: the store takes the lease the holder let go while its write under it is still held", async () => {
			// If this regresses, the refused claim stays registered until every write queued under the lease's name
			// ends, and the store's next acquire takes that lost claim up again: the store cannot claim the session the
			// holder let go for as long as its own subagent transcript is held.
			await using db = await openLeaseDb(adapter, url ?? "");
			const contending = await refusedContender(db, "artifact");
			const { holder, releaseHolder, contender, gate, parent, written, writing } = contending;
			const refused = await refusal(contending, true);
			let taken: (() => void) | null | undefined;
			let answered = false;
			let taking: Promise<(() => void) | null> | undefined;
			try {
				releaseHolder();
				await holder.drain(parent);
				taking = contender.acquireSessionClaim?.(PARENT, parent, { waitMs: 5_000 }).then(release => {
					taken = release;
					answered = true;
					return release;
				});
				await until(() => answered, 3_000, { what: "the store's claim once the holder let the lease go" }).catch(
					() => undefined,
				);
			} finally {
				gate.open();
			}
			const takenWhileHeld = typeof taken === "function";
			const release = await taking;
			const write = await writing;
			const rows = await artifactPaths(db, written);
			const leases = (await db.leases(PARENT)).length;
			release?.();
			await contender.drain(parent);
			// Once the store holds the lease, its write under the lease's name commits under it.
			expect({ refused, takenWhileHeld, write, rows, leases }).toEqual({
				refused: { claim: null, withinWait: true },
				takenWhileHeld: true,
				write: "committed",
				rows: [written],
				leases: 1,
			});
		}, 30_000);
	});
}
