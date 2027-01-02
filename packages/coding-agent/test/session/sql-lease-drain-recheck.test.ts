/**
 * A drain of a session's path waits for the writes of that session it would otherwise miss, in two schedules a
 * drain's checks of the lease work cover. Runs against PostgreSQL and MySQL when `OMP_TEST_SQL_POSTGRES_URL` /
 * `OMP_TEST_SQL_MYSQL_URL` name a database.
 *
 * - A release waiting behind an earlier one: the session's first claim is released while its claim statement's
 *   COMMIT reply is held, so that release waits for the reply; a second claim of the session is released behind it,
 *   with a subagent transcript under the session's artifacts directory queued and held at its image's insert. The
 *   second release waits for that write once it begins, and the write commits under its lease, so a drain of the
 *   session's file waits for the write, past the release bound (2 s and its grace), and not for the first release's
 *   claim reply.
 * - A claim held from before the drain: the drain starts on an empty queue and a write of the claim is queued in the
 *   same turn, held at its statement. The claim was not taken since the drain began, so the write is not a new
 *   claim's, and the drain waits for it.
 */
import * as path from "node:path";
import { expect, it } from "bun:test";
import { gateCommit, mustObserve } from "./sql-lease-commit-gate";
import {
	type GatedClient,
	gatedClient,
	type LeaseDb,
	openLeaseDb,
	ROW_LEASE_BACKENDS,
	STILL,
	transcript,
} from "./sql-session-lease-fixture";

const PARENT = Bun.randomUUIDv7();
const WORKER = Bun.randomUUIDv7();
/** A blob row's insert (not start-up's privilege probe, `INSERT … SELECT … WHERE 1 = 0`). */
const BLOB_INSERT = /^INSERT INTO \S*_blobs \([^)]*\) VALUES/;
/** The claim statement's reply bound gives up 5 s after the attempt started, at the earliest. */
const CLAIM_BOUND_MS = 5_000;

function sessionFile(db: LeaseDb, id: string): string {
	return path.join(db.dir.path(), "sessions", "-project-", `2026-12-31T00-00-00-000Z_${id}.jsonl`);
}

/** A statement on the session table itself, not its `_parts`, `_blobs` or `_leases` tables. */
const sessionTable = (table: string): RegExp => new RegExp(`[\`"]?${table}[\`"]?(?=\\s|\\()`, "i");

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	it.skipIf(!url)(
		`${adapter}: a drain waits for the writes a release queued behind an earlier one of its session will fence`,
		async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const commit = gateCommit(db.leaseTable);
			let blobs: GatedClient | undefined;
			const store = await db.open({
				lease: STILL,
				wrap: client => {
					blobs = gatedClient(commit.wrap(client), BLOB_INSERT);
					return blobs.client;
				},
			});
			if (!blobs) throw new Error("UNKNOWN: the store's client was not gated");
			const gate = blobs;
			const blobTier = store.blobTier;
			if (!blobTier) throw new Error("UNKNOWN: the store has no blob tier");
			const parent = sessionFile(db, PARENT);
			const artifact = path.join(parent.slice(0, -".jsonl".length), "Worker.jsonl");
			const claimStart = performance.now();
			const releaseFirst = store.claimSession?.(PARENT, parent);
			if (typeof releaseFirst !== "function") throw new Error("UNKNOWN: the first claim was not registered");
			let artifactWrite: Promise<string> | undefined;
			let drained: Promise<string> | undefined;
			try {
				await mustObserve(commit.committed.promise, "the first claim's COMMIT on the server");
				// The first release waits for the claim's reply; its body removes the claim at once, as nothing is queued.
				releaseFirst();
				await Bun.sleep(100);
				const releaseSecond = store.claimSession?.(PARENT, parent);
				if (typeof releaseSecond !== "function") throw new Error("UNKNOWN: the second claim was not registered");
				const image = Buffer.from("the worker's image");
				const hash = new Bun.SHA256().update(image).digest("hex");
				gate.close();
				blobTier.store(hash, image, "image/png");
				store.writeTextSync(artifact, transcript(WORKER, `see blob:sha256:${hash}`));
				artifactWrite = store.confirmWrites(artifact).then(
					() => "committed",
					(error: Error) => `refused: ${error.message}`,
				);
				await mustObserve(gate.paused(), "the artifact's write at its image's insert");
				// Queued behind the first release, which still waits for its claim's reply.
				releaseSecond();
				drained = store.drain(parent).then(
					() => "drained",
					(error: Error) => `rejected: ${error.message}`,
				);
				// Past the release bound, and still within the first claim's reply bound.
				const early = await Promise.race([drained, Bun.sleep(3_000).then(() => "pending")]);
				const sinceClaim = performance.now() - claimStart;
				if (early === "pending" || sinceClaim < CLAIM_BOUND_MS) {
					console.info(`DRAIN-RECHECK queued ${adapter} ${JSON.stringify({ early, sinceClaim })}`);
				} else {
					throw new Error(`UNKNOWN: the first claim's reply bound may have ended its release (${sinceClaim} ms)`);
				}
				expect(early).toBe("pending");
			} finally {
				commit.deliver.resolve();
				gate.open();
			}
			expect(await artifactWrite).toBe("committed");
			expect(await drained).toBe("drained");
			await store.drain(parent);
			expect((await db.row(artifact))?.content).toContain("see blob:");
			expect((await db.leases(PARENT)).length).toBe(0);
		},
		30_000,
	);

	it.skipIf(!url)(
		`${adapter}: a drain waits for a write queued in its turn under a claim held from before it`,
		async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			let gate: GatedClient | undefined;
			const store = await db.open({
				lease: STILL,
				wrap: client => {
					gate = gatedClient(client, sessionTable(db.table), "before");
					return gate.client;
				},
			});
			if (!gate) throw new Error("UNKNOWN: the store's client was not gated");
			const writes = gate;
			const parent = sessionFile(db, PARENT);
			const release = await store.acquireSessionClaim?.(PARENT, parent);
			if (typeof release !== "function") throw new Error("UNKNOWN: the claim was not acquired");
			const later = transcript(PARENT, "queued in the drain's turn");
			let drained: Promise<string> | undefined;
			try {
				await store.writeText(parent, transcript(PARENT, "first"));
				await store.drain(parent);
				writes.close();
				drained = store.drain(parent).then(
					() => "drained",
					(error: Error) => `rejected: ${error.message}`,
				);
				store.writeTextSync(parent, later);
				await mustObserve(writes.paused(), "the queued write's statement");
				const early = await Promise.race([drained, Bun.sleep(1_000).then(() => "pending")]);
				const landed = (await db.row(parent))?.content === later;
				console.info(`DRAIN-RECHECK held ${adapter} ${JSON.stringify({ early, landed })}`);
				expect({ early, landed }).toEqual({ early: "pending", landed: false });
			} finally {
				writes.open();
			}
			expect(await drained).toBe("drained");
			expect((await db.row(parent))?.content).toBe(later);
			release();
			await store.drain(parent);
		},
		30_000,
	);
}
