/**
 * The store's own writes after a lost reply (CHAIN9 design section 9 and 9a): for each kind, the reply of a write
 * that committed is lost, the caller runs it again, and the rows the store holds and the answer the caller sees are
 * asserted. PostgreSQL and MySQL when `OMP_TEST_SQL_POSTGRES_URL` and `OMP_TEST_SQL_MYSQL_URL` name throwaway
 * databases (MariaDB when the MySQL URL names one); SQLite always.
 *
 * SQLite has no committed write with a lost reply (see `sql-lost-reply-fault.ts`): its arm of each blob row takes
 * the failure SQLite does have, a `COMMIT` refused busy, and asserts that state instead. SQLite has no lease table
 * (claims are an in-process lock), so the lease rows run on PostgreSQL and MySQL, and OK0 asserts that SQLite's
 * claim, sweep and release send no lease statement.
 *
 * - OK1 claim: `acquire` answers a handle, not an error; a peer's claim is refused; the first write claims again and
 *   lands; one lease row of this holder.
 * - OK2 beat: the next beats keep the row fresh and the claim held.
 * - OK4 lease sweep (PostgreSQL, MySQL, MariaDB 10.6 or later): a second sweep is a fresh pass; the expired rows
 *   gone, the live rows kept.
 * - OK6 verified-key repair: a second pass leaves the row hashing to its key.
 * - OK7 references under the row-revision gate (CHAIN9 section 9a): a retry at an old revision inserts nothing and
 *   answers stale, after a rewrite and after a title-only update; at the current revision it inserts the reference.
 * - OK7m the completion mark: marked once.
 * - OK9 the orphan check after a delete: the delete stands; gc's sweep removes the blob.
 * - OK0 (SQLite): no lease statement.
 */
import { describe, expect, it } from "bun:test";
import {
	DB_NOW,
	LEASE_BACKENDS,
	type LeaseDb,
	openLeaseDb,
	ROW_LEASE_BACKENDS,
	STILL,
	transcript,
	until,
} from "./sql-session-lease-fixture";
import { lostReplyClient, lostReplyFault, WRITES } from "./sql-lost-reply-fault";

const DAY_MS = 24 * 60 * 60 * 1000;
const REFS_MARK_PATH = "#omp-refs-complete-2";

/** The outcome of `promise`: "ok", or "failed". */
function outcome(promise: Promise<unknown>): Promise<"ok" | "failed"> {
	return promise.then(
		() => "ok" as const,
		() => "failed" as const,
	);
}

/** The `n`th test session id, canonical, and the file named for it. */
function session(n: number): { id: string; file: string } {
	const id = `01a1f600-0000-7000-8000-e${n.toString().padStart(11, "0")}`;
	return { id, file: `/sessions/--kinds--/2026-12-31T00-00-${n.toString().padStart(2, "0")}-000Z_${id}.jsonl` };
}

function sha256(bytes: Uint8Array | string): string {
	return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

/** A lease row of another holder for `sessionId`, its heartbeat `ageMs` old on the database clock. */
async function leaseRow(db: LeaseDb, sessionId: string, ageMs: number): Promise<void> {
	const now = DB_NOW[db.adapter];
	await db.sql(
		`INSERT INTO ${db.leaseTable} (session_id, holder, host, pid, acquired_at, heartbeat_at) ` +
			`VALUES (@1, 'another holder', 'elsewhere', 1, ${now} - @2, ${now} - @3)`,
		[sessionId, ageMs, ageMs],
	);
}

async function leaseIds(db: LeaseDb): Promise<string[]> {
	return (await db.sql(`SELECT session_id FROM ${db.leaseTable}`)).map(row => String(row.session_id)).sort();
}

/** The blob rows of `hash`: how many, and whether the one there hashes to its key. */
async function blobRows(db: LeaseDb, hash: string): Promise<{ count: number; right: boolean }> {
	const rows = await db.sql(`SELECT content FROM ${db.table}_blobs WHERE sha256 = @1`, [hash]);
	const content = rows[0]?.content as Uint8Array | undefined;
	return { count: rows.length, right: content !== undefined && sha256(content) === hash };
}

async function refRows(db: LeaseDb, file: string): Promise<string[]> {
	return (await db.sql(`SELECT sha256 FROM ${db.table}_refs WHERE path = @1`, [file]))
		.map(row => String(row.sha256))
		.sort();
}

/** A session row as a writer from before the reference table left it: the transcript whole in the row, no reference. */
async function unreferencedSession(db: LeaseDb, file: string, text: string): Promise<void> {
	await db.sql(`INSERT INTO ${db.table} (path, content, mtime_ms, byte_len) VALUES (@1, @2, @3, @4)`, [
		file,
		text,
		Date.now(),
		Buffer.byteLength(text),
	]);
}

const leaseWrite = (db: LeaseDb) => (query: string) => WRITES.test(query) && query.includes(db.leaseTable);
const blobDelete = (db: LeaseDb) => (query: string) =>
	/^\s*DELETE\b/i.test(query) && query.includes(`${db.table}_blobs`);

describe("the store's own writes after a lost reply", () => {
	for (const { adapter, url } of ROW_LEASE_BACKENDS) {
		describe.skipIf(!url)(`${adapter} leases`, () => {
			it("OK1: a claim whose reply is lost answers a handle; a peer is refused; the first write claims again and lands", async () => {
				await using db = await openLeaseDb(adapter, url!);
				const s = session(1);
				const writer = await db.open({ claims: false });
				await writer.writeText(s.file, transcript(s.id, "seed"));
				await writer.drain();
				const inlined = `X'${Buffer.from(s.id, "utf8").toString("hex")}'`;
				const fault = lostReplyFault(
					adapter,
					(query, values) => leaseWrite(db)(query) && (values.includes(s.id) || query.includes(inlined)),
				);
				const holder = await db.open({ lease: STILL, wrap: client => lostReplyClient(client, adapter, fault) });
				const peer = await db.open({ lease: STILL });
				fault.armed = true;
				const release = await holder.acquireSessionClaim?.(s.id, s.file);
				const afterLost = await db.leases(s.id);
				const peerRelease = await peer.acquireSessionClaim?.(s.id, s.file);
				try {
					await holder.writeText(s.file, transcript(s.id, "under the claim"));
					await holder.drain();
					const rows = await db.leases(s.id);
					expect({
						lost: fault.lost,
						handle: typeof release,
						rowsAfterLost: afterLost.length,
						peer: peerRelease ? "took it" : "refused",
						rows: rows.length,
						sameHolder: rows[0]?.holder === afterLost[0]?.holder,
						written: (await db.row(s.file))?.content.includes("under the claim"),
						claimLost: holder.sessionClaimLost?.(s.id),
					}).toEqual({
						lost: 1,
						handle: "function",
						rowsAfterLost: 1,
						peer: "refused",
						rows: 1,
						sameHolder: true,
						written: true,
						claimLost: false,
					});
				} finally {
					release?.();
					peerRelease?.();
				}
			}, 60_000);

			it("OK2: a beat whose reply is lost; the next beats keep the row fresh and the claim held", async () => {
				await using db = await openLeaseDb(adapter, url!);
				const s = session(2);
				const writer = await db.open({ claims: false });
				await writer.writeText(s.file, transcript(s.id, "seed"));
				await writer.drain();
				// The beat's update sits inside the one query that carries the whole beat, so this is not anchored.
				const fault = lostReplyFault(adapter, query => /UPDATE \S+ SET heartbeat_at = /.test(query));
				const holder = await db.open({
					lease: { expiryMs: 4000, heartbeatMs: 100 },
					wrap: client => lostReplyClient(client, adapter, fault),
				});
				const release = await holder.acquireSessionClaim?.(s.id, s.file);
				try {
					await until(() => fault.matched > 0, 10_000, { what: "a first beat" });
					fault.armed = true;
					await until(() => fault.lost === 1, 10_000, { what: "a beat whose reply is lost" });
					const beatsThen = fault.matched;
					await until(() => fault.matched >= beatsThen + 3, 10_000, { what: "three more beats" });
					const rows = await db.leases(s.id);
					await holder.writeText(s.file, transcript(s.id, "after the lost beat"));
					await holder.drain();
					expect({
						rows: rows.length,
						fresh: (rows[0]?.ageMs ?? Number.POSITIVE_INFINITY) < 2000,
						claimLost: holder.sessionClaimLost?.(s.id),
						written: (await db.row(s.file))?.content.includes("after the lost beat"),
					}).toEqual({ rows: 1, fresh: true, claimLost: false, written: true });
				} finally {
					release?.();
				}
			}, 60_000);

			it("OK4: a lease sweep whose reply is lost; a second sweep is a fresh pass; expired rows gone, live rows kept", async () => {
				await using db = await openLeaseDb(adapter, url!);
				const s = session(4);
				const writer = await db.open({ claims: false });
				await writer.writeText(s.file, transcript(s.id, "live"));
				await writer.drain();
				const holder = await db.open({ lease: STILL });
				const release = await holder.acquireSessionClaim?.(s.id, s.file);
				try {
					await leaseRow(db, "stale-2d-a", 2 * DAY_MS);
					await leaseRow(db, "stale-2d-b", 2 * DAY_MS);
					await leaseRow(db, "fresh", 0);
					const fault = lostReplyFault(adapter, query => leaseWrite(db)(query));
					const sweeper = await db.open({
						lease: STILL,
						load: false,
						wrap: client => lostReplyClient(client, adapter, fault),
					});
					fault.armed = true;
					const first = await outcome(sweeper.sweepExpiredLeases());
					const second = await outcome(sweeper.sweepExpiredLeases());
					const ids = await leaseIds(db);
					expect({
						lost: fault.lost,
						first,
						second,
						expiredGone: !ids.includes("stale-2d-a") && !ids.includes("stale-2d-b"),
						liveKept: ids.includes(s.id) && ids.includes("fresh"),
						claimLost: holder.sessionClaimLost?.(s.id),
					}).toEqual({
						lost: 1,
						first: "failed",
						second: "ok",
						expiredGone: true,
						liveKept: true,
						claimLost: false,
					});
				} finally {
					release?.();
				}
			}, 60_000);
		});
	}

	for (const { adapter, url } of LEASE_BACKENDS) {
		describe.skipIf(!url)(`${adapter} blobs and references`, () => {
			it("OK6: a verified-key repair whose reply is lost; a second pass leaves the row hashing to its key", async () => {
				await using db = await openLeaseDb(adapter, url!);
				const fault = lostReplyFault(adapter, query => WRITES.test(query) && query.includes(`${db.table}_blobs`));
				// The store makes the blob table when it opens; the wrong row goes in after.
				const store = await db.open({ claims: false, wrap: client => lostReplyClient(client, adapter, fault) });
				const bytes = Buffer.from(`an icon ${Bun.randomUUIDv7()}`);
				const hash = sha256(bytes);
				// Bytes of the right length that do not hash to the key (a row of another length reads as a parted row).
				const wrong = Buffer.from(bytes);
				wrong[0] = (wrong[0] ?? 0) ^ 1;
				await db.sql(
					`INSERT INTO ${db.table}_blobs (sha256, content, byte_len, mime_type, created_ms) VALUES (@1, @2, @3, NULL, 0)`,
					[hash, wrong, bytes.byteLength],
				);
				fault.armed = true;
				const first = await outcome(store.blobTier.repair([hash], async () => bytes));
				const second = await store.blobTier.repair([hash], async () => bytes);
				expect({ lost: fault.lost, first, second, blob: await blobRows(db, hash) }).toEqual({
					lost: 1,
					first: "failed",
					// The repaired count is per pass: a committed first repair leaves nothing for the second.
					second: fault.committed ? 0 : 1,
					blob: { count: 1, right: true },
				});
			}, 60_000);

			it("OK7: a reference retried at an old revision inserts nothing; at the current revision it inserts once", async () => {
				await using db = await openLeaseDb(adapter, url!);
				const bytes = Buffer.from(`a referenced image ${Bun.randomUUIDv7()}`);
				const hash = sha256(bytes);
				const named = (n: number) => session(70 + n);
				const [rewritten, titled, control] = [named(1), named(2), named(3)];
				// A first store makes the tables; the rows go in after; the store under test loads them when it opens.
				await db.open({ claims: false, load: false });
				for (const s of [rewritten, titled, control]) {
					await unreferencedSession(db, s.file, transcript(s.id, `see blob:sha256:${hash}`));
				}
				const fault = lostReplyFault(
					adapter,
					(query, values) =>
						WRITES.test(query) && query.includes(`${db.table}_refs`) && values.includes(rewritten.file),
				);
				const store = await db.open({ claims: false, wrap: client => lostReplyClient(client, adapter, fault) });
				store.blobTier.store(hash, bytes, "image/png");
				await store.blobTier.land([hash]);
				const revisionOf = async (file: string) => {
					const revision = await store.readStoredRevision?.(file);
					if (!revision || revision === "absent") throw new Error(`UNKNOWN: no revision read for ${file}`);
					return revision;
				};
				// Arm 1: the reply is lost, a rewrite drops the blob, the retry carries the old revision.
				const r1 = await revisionOf(rewritten.file);
				fault.armed = true;
				const lostFirst = await outcome(store.blobTier.backfillReferences(rewritten.file, [hash], r1));
				await store.writeText(rewritten.file, transcript(rewritten.id, "no blob any more"));
				await store.drain();
				const afterRewrite = await store.blobTier.backfillReferences(rewritten.file, [hash], r1);
				// Arm 2: a title-only update moves the revision and writes no reference; the old revision is stale, the
				// new one inserts.
				const r2 = await revisionOf(titled.file);
				await store.updateSessionTitle(titled.file, { title: "a title", updatedAt: new Date().toISOString() });
				const r2b = await revisionOf(titled.file);
				if (r2b.tag === r2.tag && r2b.size === r2.size)
					throw new Error("UNKNOWN: the title update left the revision");
				const titledStale = await store.blobTier.backfillReferences(titled.file, [hash], r2);
				const refsWhileStale = await refRows(db, titled.file);
				const titledCurrent = await store.blobTier.backfillReferences(titled.file, [hash], r2b);
				// Control: nothing moved.
				const controlAnswer = await store.blobTier.backfillReferences(
					control.file,
					[hash],
					await revisionOf(control.file),
				);
				expect({
					lost: fault.lost,
					lostFirst,
					afterRewrite,
					rewrittenRefs: await refRows(db, rewritten.file),
					titledStale,
					refsWhileStale,
					titledCurrent,
					titledRefs: await refRows(db, titled.file),
					controlAnswer,
					controlRefs: await refRows(db, control.file),
				}).toEqual({
					lost: 1,
					lostFirst: "failed",
					afterRewrite: false,
					rewrittenRefs: [],
					titledStale: false,
					refsWhileStale: [],
					titledCurrent: true,
					titledRefs: [hash],
					controlAnswer: true,
					controlRefs: [hash],
				});
			}, 60_000);

			it("OK7m: the completion mark whose reply is lost; marking again leaves one mark", async () => {
				await using db = await openLeaseDb(adapter, url!);
				const fault = lostReplyFault(
					adapter,
					(query, values) =>
						WRITES.test(query) && query.includes(`${db.table}_refs`) && values.includes(REFS_MARK_PATH),
				);
				const store = await db.open({ claims: false, wrap: client => lostReplyClient(client, adapter, fault) });
				fault.armed = true;
				const first = await outcome(store.blobTier.markReferencesComplete());
				const second = await outcome(store.blobTier.markReferencesComplete());
				const marks = await db.sql(`SELECT path FROM ${db.table}_refs WHERE path = @1`, [REFS_MARK_PATH]);
				expect({
					lost: fault.lost,
					first,
					second,
					marks: marks.length,
					complete: await store.blobTier.referencesComplete(),
				}).toEqual({ lost: 1, first: "failed", second: "ok", marks: 1, complete: true });
			}, 60_000);

			it("OK9: a delete whose orphan check loses its reply: the delete stands, and gc's sweep removes the blob", async () => {
				await using db = await openLeaseDb(adapter, url!);
				const fault = lostReplyFault(adapter, query => blobDelete(db)(query));
				const store = await db.open({ claims: false, wrap: client => lostReplyClient(client, adapter, fault) });
				const bytes = Buffer.from(`an image of a deleted session ${Bun.randomUUIDv7()}`);
				const hash = sha256(bytes);
				store.blobTier.store(hash, bytes, "image/png");
				await store.blobTier.land([hash]);
				const s = session(9);
				await store.writeText(s.file, transcript(s.id, `see blob:sha256:${hash}`));
				await store.drain();
				// Past the delete's grace (5 min), so the orphan check deletes the blob rather than leaving it to gc.
				await db.sql(`UPDATE ${db.table}_blobs SET created_ms = @1`, [Date.now() - 3 * DAY_MS]);
				fault.armed = true;
				const removed = await outcome(
					(async () => {
						await store.deleteSessionWithArtifacts(s.file);
						await store.drain();
					})(),
				);
				const rowGone = (await db.row(s.file)) === undefined;
				const afterDelete = (await blobRows(db, hash)).count;
				const swept = await store.blobTier.sweep(new Set(), -60_000, true);
				expect({
					lost: fault.lost,
					faulted: fault.lastQuery?.match(/^\s*\w+/)?.[0],
					removed,
					rowGone,
					// Off SQLite the orphan check committed before its reply was lost; on SQLite its COMMIT was refused busy.
					afterDelete,
					swept: swept.deleted,
					blob: (await blobRows(db, hash)).count,
				}).toEqual({
					lost: 1,
					faulted: "DELETE",
					removed: "ok",
					rowGone: true,
					afterDelete: fault.committed ? 0 : 1,
					swept: fault.committed ? 0 : 1,
					blob: 0,
				});
			}, 60_000);
		});
	}

	const sqlite = LEASE_BACKENDS.find(backend => backend.adapter === "sqlite");
	it.skipIf(!sqlite?.url)(
		"OK0: on SQLite a claim, a lease sweep and a release send no lease statement",
		async () => {
			await using db = await openLeaseDb("sqlite", sqlite!.url!);
			const s = session(10);
			const writer = await db.open({ claims: false });
			await writer.writeText(s.file, transcript(s.id, "seed"));
			await writer.drain();
			// Any statement naming a lease table, reads included. No beat is asserted here: the heartbeat timer starts only
			// for the row gate (sql-session-storage.ts, where a claim starts it under `#gate === "row"`), so SQLite has no beat.
			const fault = lostReplyFault("sqlite", query => /lease/i.test(query));
			const holder = await db.open({ lease: STILL, wrap: client => lostReplyClient(client, "sqlite", fault) });
			const release = await holder.acquireSessionClaim?.(s.id, s.file);
			const swept = await holder.sweepExpiredLeases();
			release?.();
			await holder.drain();
			expect({ held: typeof release, swept, leaseStatements: fault.matched }).toEqual({
				held: "function",
				swept: undefined,
				leaseStatements: 0,
			});
		},
		60_000,
	);
});
