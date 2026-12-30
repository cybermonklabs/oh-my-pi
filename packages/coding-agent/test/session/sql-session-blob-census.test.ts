/**
 * The blob sweep's census and claim generation (`omp gc --blobs --apply` on the blob table). A row goes only at a
 * sweep on the machine of an earlier sweep that found it unused, once the grace has passed since that census by the
 * database's clock, the collector's wall clock and the machine's boot clock, all three; a clock that disagrees keeps
 * the row and is counted. Every write that claims a row changes its claim generation and clears its census, and a
 * sweep deletes a row only at the generation it chose it at. SQLite always; PostgreSQL, MySQL and MariaDB when the
 * lease fixture's URLs name throwaway servers.
 */
import { expect, it, vi } from "bun:test";
import type { SessionBlobSweep } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import {
	readCensusClock,
	type SqlSessionStorageClient,
	type SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import {
	afterFirst,
	ageBlobCensus,
	blobLockWaiting,
	DB_NOW,
	databaseNowMs,
	LEASE_BACKENDS,
	type LeaseDb,
	openLeaseDb,
	partedBlobFirst,
	reserveWrapped,
	ripenBlobs,
} from "./sql-session-lease-fixture";

const GRACE_MS = 5 * 60_000;
const STEP_MS = 7 * 60_000;

const digest = (bytes: Uint8Array) => new Bun.SHA256().update(bytes).digest("hex");

interface CensusEntry {
	m: string;
	s: string;
	d: number;
	w: number;
	u: number;
	c: number;
}

/** A blob row as the sweep reads it: its stamp, its claim generation (null reads 0) and its census. */
interface BlobRowRead {
	createdMs: number;
	generation: number;
	census: CensusEntry[];
}

/** The row of `hash`, as the sweep reads it (see {@link BlobRowRead}). */
async function blobRow(db: LeaseDb, hash: string): Promise<BlobRowRead | undefined> {
	const [row] = await db.sql(`SELECT created_ms, claim_gen, census FROM ${db.table}_blobs WHERE sha256 = @1`, [hash]);
	if (!row) return undefined;
	return {
		createdMs: Number(row.created_ms),
		generation: row.claim_gen === null || row.claim_gen === undefined ? 0 : Number(row.claim_gen),
		census: row.census === null || row.census === undefined ? [] : (JSON.parse(String(row.census)) as CensusEntry[]),
	};
}

async function stored(db: LeaseDb, hash: string): Promise<boolean> {
	return (await db.sql(`SELECT sha256 FROM ${db.table}_blobs WHERE sha256 = @1`, [hash])).length === 1;
}

/** Stamp every blob row `stampMs`, and every census entry's record of the stamp with it, as a census at that stamp left them. */
async function restampBlobs(db: LeaseDb, stampMs: number): Promise<void> {
	for (const row of await db.sql(`SELECT sha256, census FROM ${db.table}_blobs`)) {
		const census =
			row.census === null || row.census === undefined
				? null
				: JSON.stringify(
						(JSON.parse(String(row.census)) as CensusEntry[]).map(entry => ({ ...entry, c: stampMs })),
					);
		await db.sql(`UPDATE ${db.table}_blobs SET created_ms = @1, census = @2 WHERE sha256 = @3`, [
			stampMs,
			census,
			row.sha256,
		]);
	}
}

/** The counts of a sweep the cases compare; a count the sweep leaves out reads as undefined. */
interface SweepCounts {
	candidates: number;
	deleted: number;
	marked?: number;
	claimed?: number;
	unaged?: number;
	gone?: number;
}

function counts(sweep: SessionBlobSweep): SweepCounts {
	return {
		candidates: sweep.candidates,
		deleted: sweep.deleted,
		marked: sweep.marked,
		claimed: sweep.claimed,
		unaged: sweep.unaged,
		gone: sweep.gone,
	};
}

/**
 * `client`, whose readings of the database's clock (the sweep's first, and the one beside each locked row's stamp,
 * which PostgreSQL's statement follows with the row's version) read `shift.ms` ahead (behind, below zero), as a
 * database clock set that far reads. Every other statement, the store's stamp of a row among them, reads the clock as
 * it is.
 */
function shiftedClock(
	client: SqlSessionStorageClient,
	adapter: LeaseDb["adapter"],
	shift: { ms: number },
): SqlSessionStorageClient {
	const clock = DB_NOW[adapter];
	const exec = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		unsafe: (query, values) =>
			executor.unsafe(
				shift.ms !== 0 && / AS now_ms(,| FROM|$)/.test(query)
					? query.replace(clock, `(${clock} + ${shift.ms})`)
					: query,
				values,
			),
	});
	return {
		options: client.options,
		unsafe: (query, values) => exec(client).unsafe(query, values),
		transaction: callback => client.transaction(transaction => callback(exec(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, exec),
	};
}

// A row goes at the second sweep, not the first. The first finds an unused row past the grace, deletes nothing,
// records its census in the row and counts it (`marked`); a sweep at once after it leaves the census as it was, so the
// time since it keeps counting; a sweep once the grace has passed since the census by every clock deletes it. A write
// that lands the blob again in between claims the row: its generation goes up and its census is gone, so a sweep
// after that records a census anew and deletes nothing, even with the row's stamp as old as before.
for (const { adapter, url } of LEASE_BACKENDS) {
	for (const between of ["nothing", "a write lands the blob again"] as const) {
		it.skipIf(!url)(
			`a sweep deletes an unused blob only a grace after an earlier sweep recorded it, with ${between} between, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const bytes = Buffer.alloc(2048, 41);
				const hash = digest(bytes);
				const store = await db.open({ claims: false });
				store.blobTier.store(hash, bytes, "image/png");
				await store.drain();
				const old = async () =>
					db.sql(`UPDATE ${db.table}_blobs SET created_ms = @1`, [(await databaseNowMs(db)) - GRACE_MS - 60_000]);
				await old();
				const sweeper = await db.open({ claims: false });
				const first = counts(await sweeper.blobTier.sweep(new Set(), GRACE_MS, true));
				const recorded = await blobRow(db, hash);
				const again = counts(await sweeper.blobTier.sweep(new Set(), GRACE_MS, true));
				const kept = await blobRow(db, hash);
				let claimed: BlobRowRead | undefined;
				if (between === "a write lands the blob again") {
					const writer = await db.open({ claims: false });
					writer.blobTier.store(hash, bytes, "image/png");
					await writer.drain();
					claimed = await blobRow(db, hash);
					// The stamp as old as before: only the claim's generation and the census it cleared tell it apart.
					await old();
				}
				const aged = await ageBlobCensus(db, GRACE_MS + 60_000);
				const last = counts(await sweeper.blobTier.sweep(new Set(), GRACE_MS, true));
				const after = await blobRow(db, hash);
				console.log(
					"CENSUS_TWO_SWEEPS",
					JSON.stringify({
						adapter,
						server: db.server,
						between,
						first,
						recorded,
						again,
						kept,
						claimed,
						last,
						after,
					}),
				);
				expect(first).toEqual({ candidates: 1, deleted: 0, marked: 1 });
				// The census: this machine's, of the database's clock as the first sweep read it, and of the stamp it left.
				expect(recorded?.census.map(entry => entry.m)).toEqual([readCensusClock().machine]);
				expect(recorded?.census.map(entry => entry.c)).toEqual([recorded?.createdMs ?? Number.NaN]);
				// A row this build added starts at a random generation of its own, never 0.
				expect(recorded?.generation).toBeGreaterThan(0);
				expect(again).toEqual({ candidates: 1, deleted: 0, marked: 1 });
				expect(kept?.census).toEqual(recorded?.census);
				if (between === "nothing") {
					expect(aged).toBe(1);
					expect(last).toEqual({ candidates: 1, deleted: 1 });
					expect(after).toBeUndefined();
				} else {
					expect({ generation: claimed?.generation, census: claimed?.census }).toEqual({
						generation: (recorded?.generation ?? Number.NaN) + 1,
						census: [],
					});
					expect(aged).toBe(0);
					expect(last).toEqual({ candidates: 1, deleted: 0, marked: 1 });
					expect(after?.census.map(entry => entry.m)).toEqual([readCensusClock().machine]);
				}
			},
			60_000,
		);
	}
}

// No setting of a clock, forward or back, at either of a sweep's readings or between two sweeps, deletes a blob
// written less than the grace before. A blob stored seconds before; each sweep with a ripe census of an old blob
// beside it, which goes in the first sweep:
// - the database's clock 7 minutes ahead at both of a sweep's readings, as one set forward before the sweep reads:
//   the fresh blob is a candidate and old at both readings, so the first sweep records it, and a second sweep at once
//   finds its census not ripe by any clock (round 12 deleted it in one sweep).
// - the database's clock set 7 minutes further forward between two sweeps: the database's clock puts the grace as
//   passed since the census, the wall clock and the boot clock do not; the row stays and is counted (`unaged`).
// - the collector's wall clock set 7 minutes forward between two sweeps: the same, by the wall clock.
// - both set 7 minutes forward between two sweeps (a host whose clock the database reads too, as SQLite's): only the
//   boot clock, which no setting of the time moves, tells that the grace has not passed.
// - the database's clock set back between two sweeps: it reads less than at the census, which is taken again, and the
//   row is counted (`unaged`).
// - control, no step: the fresh blob is no candidate, and nothing is counted.
for (const { adapter, url } of LEASE_BACKENDS) {
	for (const step of [
		"database ahead at both readings",
		"database forward between sweeps",
		"wall clock forward between sweeps",
		"database and wall clock forward between sweeps",
		"database back between sweeps",
		"no step",
	] as const) {
		it.skipIf(!url)(
			`a sweep keeps a blob stored seconds ago with the ${step}, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const fresh = Buffer.alloc(2048, 43);
				const old = Buffer.alloc(2048, 47);
				const writer = await db.open({ claims: false });
				writer.blobTier.store(digest(old), old, "image/png");
				await writer.drain();
				expect(await ripenBlobs(db, GRACE_MS, [digest(old)])).toBe(1);
				writer.blobTier.store(digest(fresh), fresh, "image/png");
				await writer.drain();
				const shift = { ms: step === "no step" ? 0 : STEP_MS };
				const sweeper = await db.open({ claims: false, wrap: client => shiftedClock(client, adapter, shift) });
				const first = counts(await sweeper.blobTier.sweep(new Set(), GRACE_MS, true));
				const recorded = await blobRow(db, digest(fresh));
				if (
					step === "database forward between sweeps" ||
					step === "database and wall clock forward between sweeps"
				) {
					shift.ms = 2 * STEP_MS;
				}
				if (step === "database back between sweeps") shift.ms = 0;
				const realNow = Date.now;
				const wall =
					step === "wall clock forward between sweeps" || step === "database and wall clock forward between sweeps"
						? vi.spyOn(Date, "now").mockImplementation(() => realNow() + STEP_MS)
						: undefined;
				let second: SweepCounts;
				try {
					second = counts(await sweeper.blobTier.sweep(new Set(), GRACE_MS, true));
				} finally {
					wall?.mockRestore();
				}
				const after = await blobRow(db, digest(fresh));
				console.log(
					"CENSUS_CLOCK_STEP",
					JSON.stringify({ adapter, server: db.server, step, first, recorded, second, after }),
				);
				expect({ fresh: await stored(db, digest(fresh)), old: await stored(db, digest(old)) }).toEqual({
					fresh: true,
					old: false,
				});
				if (step === "no step") {
					expect(first).toEqual({ candidates: 1, deleted: 1 });
					expect(second).toEqual({ candidates: 0, deleted: 0 });
					expect(after?.census).toEqual([]);
					return;
				}
				expect(first).toEqual({ candidates: 2, deleted: 1, marked: 1 });
				expect(recorded?.census).toHaveLength(1);
				if (step === "database ahead at both readings") {
					expect(second).toEqual({ candidates: 1, deleted: 0, marked: 1 });
					expect(after?.census).toEqual(recorded?.census);
				} else if (step === "database back between sweeps") {
					// Read back, the fresh blob is no candidate; its census, of a clock that read ahead, is taken again by no
					// sweep that does not choose it. A sweep that chooses it (the clock ahead once more, by less) retakes it.
					expect(second).toEqual({ candidates: 0, deleted: 0 });
					shift.ms = STEP_MS - 60_000;
					const third = counts(await sweeper.blobTier.sweep(new Set(), GRACE_MS, true));
					const retaken = await blobRow(db, digest(fresh));
					console.log("CENSUS_CLOCK_BACK", JSON.stringify({ adapter, server: db.server, third, retaken }));
					// One row, in one count: the clocks disagree on it (round 13 counted it as marked too).
					expect(third).toEqual({ candidates: 1, deleted: 0, unaged: 1 });
					expect(retaken?.census).toHaveLength(1);
					expect(retaken?.census[0]?.d).toBeLessThan(recorded?.census[0]?.d ?? 0);
					expect(await stored(db, digest(fresh))).toBe(true);
				} else {
					expect(second).toEqual({ candidates: 1, deleted: 0, unaged: 1 });
					expect(after?.census).toEqual(recorded?.census);
				}
			},
			60_000,
		);
	}
}

// A row is past the grace only where both of a sweep's readings of the database's clock put it there, with no grace
// too. A blob stamped a minute ahead of the database's clock (as the clock stamped it while it ran ahead), and an
// orphaned blob stamped 20 minutes ago beside it; a sweep with no grace:
// - the sweep's first reading 7 minutes ahead of its reading beside the rows, as a clock set back between them reads:
//   the first reading puts both blobs in the past, the second only the older one, which goes; the newer one stays and
//   is counted (`unaged`). A sweep that judged the age by the first reading alone deleted it;
// - control, no step: the newer blob is no candidate, and the older one goes.
for (const { adapter, url } of LEASE_BACKENDS) {
	for (const step of ["the clock set back between the readings", "no step"] as const) {
		it.skipIf(!url)(
			`a zero-grace sweep keeps a blob stamped ahead of the database's clock with ${step}, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const ahead = Buffer.alloc(2048, 59);
				const old = Buffer.alloc(2048, 61);
				const writer = await db.open({ claims: false });
				writer.blobTier.store(digest(ahead), ahead, "image/png");
				writer.blobTier.store(digest(old), old, "image/png");
				await writer.drain();
				const nowMs = await databaseNowMs(db);
				const stamp = `UPDATE ${db.table}_blobs SET created_ms = @1 WHERE sha256 = @2`;
				await db.sql(stamp, [nowMs + 60_000, digest(ahead)]);
				await db.sql(stamp, [nowMs - 20 * 60_000, digest(old)]);
				// The first reading, as the sweep starts, is shifted; the one beside the rows, after the candidates, is not.
				const shift = { ms: 0 };
				const sweeper = await db.open({
					claims: false,
					wrap: client =>
						afterFirst(shiftedClock(client, adapter, shift), /\bcreated_ms < /, async () => {
							shift.ms = 0;
						}),
				});
				if (step !== "no step") shift.ms = STEP_MS;
				const result = counts(await sweeper.blobTier.sweep(new Set(), 0, true));
				const left = { ahead: await stored(db, digest(ahead)), old: await stored(db, digest(old)) };
				console.log(
					"SWEEP_START_READING",
					JSON.stringify({ adapter, server: db.server, step, nowMs, result, left }),
				);
				expect(left).toEqual({ ahead: true, old: false });
				expect(result).toEqual(
					step === "no step" ? { candidates: 1, deleted: 1 } : { candidates: 2, deleted: 1, unaged: 1 },
				);
			},
			60_000,
		);
	}
}

// Each machine keeps its own census. A census another machine took (or this one before a reboot), ripe by its own
// clocks, deletes nothing here: this machine cannot read that boot clock. The sweep adds this machine's census beside
// it and counts the row (`marked`). Control: a ripe census of this machine deletes the row.
for (const { adapter, url } of LEASE_BACKENDS) {
	for (const machine of ["another machine", "this machine"] as const) {
		it.skipIf(!url)(
			`a sweep ${machine === "this machine" ? "deletes" : "keeps"} an unused blob whose ripe census is ${machine}'s, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const bytes = Buffer.alloc(2048, 53);
				const hash = digest(bytes);
				const store = await db.open({ claims: false });
				store.blobTier.store(hash, bytes, "image/png");
				await store.drain();
				expect(await ripenBlobs(db, GRACE_MS, [hash])).toBe(1);
				if (machine === "another machine") {
					const [row] = await db.sql(`SELECT census FROM ${db.table}_blobs WHERE sha256 = @1`, [hash]);
					const census = (JSON.parse(String(row?.census)) as CensusEntry[]).map(entry => ({
						...entry,
						m: "boot:00000000-0000-4000-8000-000000000000",
					}));
					await db.sql(`UPDATE ${db.table}_blobs SET census = @1 WHERE sha256 = @2`, [
						JSON.stringify(census),
						hash,
					]);
				}
				const sweeper = await db.open({ claims: false });
				const result = counts(await sweeper.blobTier.sweep(new Set(), GRACE_MS, true));
				const after = await blobRow(db, hash);
				console.log("CENSUS_MACHINE", JSON.stringify({ adapter, server: db.server, machine, result, after }));
				if (machine === "this machine") {
					expect(result).toEqual({ candidates: 1, deleted: 1 });
					expect(after).toBeUndefined();
					return;
				}
				expect(result).toEqual({ candidates: 1, deleted: 0, marked: 1 });
				expect(after?.census.map(entry => entry.m).sort()).toEqual(
					[readCensusClock().machine, "boot:00000000-0000-4000-8000-000000000000"].sort(),
				);
			},
			60_000,
		);
	}
}

// A write that lands a blob claims its row with a conditional UPDATE that copies nothing. On PostgreSQL a claim that
// waited for a sweep's lock while the sweep deleted the row affects no row, and the write stores its own bytes again.
// An orphaned blob stored parted (two parts), its census ripe; a write that stores the same blob whole lands it:
// - while the sweep holds the rows: the write's claim waits for the sweep (its UPDATE, by the server), which deletes
//   the parent and its parts; the write then stores the whole blob. Round 12's claim, an INSERT that copied the row it
//   read before its wait, put back the parted row's part list with no parts, and the blob read back as nothing.
// - after the sweep, the control: the write lands the blob anew.
// In both the table then holds the parent whole, with no part list, and it reads back.
for (const timing of ["while the sweep holds the rows", "after the sweep"] as const) {
	const postgres = LEASE_BACKENDS.find(backend => backend.adapter === "postgres");
	it.skipIf(!postgres?.url)(
		`a write that lands a blob whole ${timing} stores its own bytes, on postgres`,
		async () => {
			await using db = await openLeaseDb("postgres", postgres?.url ?? "");
			const limit = 64 * 1024;
			const { content, parent, parts } = partedBlobFirst(limit);
			const seed = await db.open({ claims: false, maxBlobBytes: limit });
			seed.blobTier.store(parent, content, "image/png");
			await seed.drain();
			expect(await ripenBlobs(db, GRACE_MS)).toBe(3);
			const writer = await db.open({ claims: false, maxBlobBytes: content.length + 1024 });
			const land = async () => {
				writer.blobTier.store(parent, content, "image/png");
				await writer.drain();
			};
			let writing: Promise<void> | undefined;
			let waiting = "";
			const sweeper = await db.open({
				claims: false,
				wrap: client =>
					timing === "after the sweep"
						? client
						: afterFirst(client, /^SELECT sha256 FROM \S*_blobs WHERE .* FOR UPDATE$/, async () => {
								writing = land();
								void writing.catch(() => undefined);
								const deadline = performance.now() + 5000;
								while (!waiting && performance.now() < deadline) {
									const [row] = await db.sql(
										"SELECT query FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE @1 AND pid <> pg_backend_pid()",
										[`%${db.table}_blobs%`],
									);
									waiting = String(row?.query ?? "");
									if (!waiting) await Bun.sleep(40);
								}
							}),
			});
			const result = counts(await sweeper.blobTier.sweep(new Set(), GRACE_MS, true));
			if (writing) await writing;
			else await land();
			const rows = await db.sql(`SELECT sha256, octet_length(content) AS n FROM ${db.table}_blobs ORDER BY sha256`);
			const list = await db.sql(`SELECT sha256 FROM ${db.table}_refs WHERE path = @1`, [`blob:sha256:${parent}`]);
			let readMatches = false;
			await writer.blobTier.read([parent], async (_hash, bytes) => {
				readMatches = Buffer.from(bytes).equals(content);
			});
			const after = { rows: rows.map(row => [String(row.sha256), Number(row.n)]), list: list.length, readMatches };
			console.log("CLAIM_AFTER_WAIT", JSON.stringify({ timing, waiting, result, parent, parts, after }));
			// The premise of the overlap: the write's claim waited for the sweep's lock.
			if (timing === "while the sweep holds the rows") expect(waiting).toMatch(/^UPDATE \S+_blobs SET claim_gen /);
			expect(result).toEqual({ candidates: 1, deleted: 1 });
			expect(after).toEqual({ rows: [[parent, content.length]], list: 0, readMatches: true });
		},
		60_000,
	);
}

// A claim changes the row's claim generation whatever the clocks read, and a sweep deletes a row only at the
// generation it chose it at. On MySQL and MariaDB a write whose clock reads the row's own stamp claims it with an
// equal stamp: the stamp tells the sweep nothing. An orphaned parted blob past the grace, one part's list entry gone
// (so that the write has its part list to write after its claim); the write claims the parent and holds the claim
// while the sweep waits for its lock (by the server), then commits. Legs: with the grace (a ripe census, which the
// claim clears) and with no grace (a waived census: only the generation tells). Round 12 deleted the blob with no
// grace. The sweep counts the parent's claim and the orphaned part the write's list names again by the time the
// sweep holds it (round 13 counted the parent alone). Control: with no write the sweep deletes the parent and the
// orphaned part.
for (const { adapter, url } of LEASE_BACKENDS.filter(backend => backend.adapter === "mysql")) {
	for (const graceMs of [GRACE_MS, 0]) {
		for (const write of ["an equal stamp", "no write"] as const) {
			it.skipIf(!url)(
				`a sweep keeps a blob a write claims with ${write} while the sweep waits, at a grace of ${graceMs / 60_000} minutes, on ${adapter}`,
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const limit = 64 * 1024;
					const { content, parent, parts } = partedBlobFirst(limit);
					const seed = await db.open({ claims: false, maxBlobBytes: limit });
					seed.blobTier.store(parent, content, "image/png");
					await seed.drain();
					expect(await ripenBlobs(db, GRACE_MS)).toBe(3);
					// A stamp of whole seconds, which a session time (`SET SESSION timestamp`) reads exactly; the census
					// records it as the stamp it left.
					const stampS = Math.floor(Number((await blobRow(db, parent))?.createdMs) / 1000);
					await restampBlobs(db, stampS * 1000);
					const before = await Promise.all(
						[parent, ...parts].map(async hash => (await blobRow(db, hash))?.generation),
					);
					const listPath = `blob:sha256:${parent}`;
					await db.sql(`DELETE FROM ${db.table}_refs WHERE path = @1 AND sha256 = @2`, [listPath, parts[0]]);
					const holding = Promise.withResolvers<void>();
					const release = Promise.withResolvers<void>();
					let claimedAt: number | undefined;
					let claims = 0;
					const writer = await db.open({
						claims: false,
						maxBlobBytes: limit,
						wrap: client => {
							const exec = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
								async unsafe(query, values) {
									if (!/^INSERT INTO \S+_blobs .*ON DUPLICATE KEY UPDATE claim_gen/.test(query)) {
										return executor.unsafe(query, values);
									}
									await executor.unsafe(`SET SESSION timestamp = ${stampS}`);
									try {
										const result = await executor.unsafe(query, values);
										if (claims++ === 0) {
											const [clock] = await executor.unsafe(`SELECT ${DB_NOW.mysql} AS now_ms`);
											claimedAt = Number((clock as { now_ms?: unknown } | undefined)?.now_ms);
											holding.resolve();
											await release.promise;
										}
										return result;
									} finally {
										await executor.unsafe("SET SESSION timestamp = DEFAULT");
									}
								},
							});
							return {
								options: client.options,
								unsafe: (query, values) => exec(client).unsafe(query, values),
								transaction: callback => client.transaction(transaction => callback(exec(transaction))),
								end: () => client.end?.() ?? Promise.resolve(),
								...reserveWrapped(client, exec),
							};
						},
					});
					const sweeper = await db.open({ claims: false });
					let writing: Promise<void> | undefined;
					let waited = false;
					let result: SweepCounts;
					if (write === "no write") result = counts(await sweeper.blobTier.sweep(new Set(), graceMs, true));
					else {
						writer.blobTier.store(parent, content, "image/png");
						writing = writer.drain();
						void writing.catch(() => undefined);
						await Promise.race([
							holding.promise,
							writing.then(() => {
								throw new Error("UNKNOWN: the write never claimed the row");
							}),
						]);
						const sweeping = sweeper.blobTier.sweep(new Set(), graceMs, true);
						void sweeping.catch(() => undefined);
						try {
							const deadline = performance.now() + 5000;
							while (!waited && performance.now() < deadline) {
								waited = await blobLockWaiting(db);
								// InnoDB's copy of its transaction list is read again only after an idle gap.
								if (!waited) await Bun.sleep(150);
							}
						} finally {
							release.resolve();
						}
						await writing;
						result = counts(await sweeping);
					}
					const generations = await Promise.all(
						[parent, ...parts].map(async hash => (await blobRow(db, hash))?.generation),
					);
					let readMatches: boolean | undefined;
					if (write !== "no write") {
						await writer.blobTier.read([parent], async (_hash, bytes) => {
							readMatches = Buffer.from(bytes).equals(content);
						});
					}
					const after = {
						rows: (await db.sql(`SELECT sha256 FROM ${db.table}_blobs`)).length,
						list: (await db.sql(`SELECT sha256 FROM ${db.table}_refs WHERE path = @1`, [listPath])).length,
						readMatches,
					};
					console.log(
						"CLAIM_EQUAL_STAMP",
						JSON.stringify({
							adapter,
							server: db.server,
							graceMs,
							write,
							stampS,
							claimedAt,
							waited,
							result,
							generations,
							after,
						}),
					);
					if (write === "no write") {
						expect(result).toEqual({ candidates: 2, deleted: 2 });
						expect(after).toEqual({ rows: 0, list: 0, readMatches: undefined });
						return;
					}
					// The premises: the claim's stamp equals the row's, and the sweep waited for the claim's lock.
					expect(claimedAt).toBe(stampS * 1000);
					expect(waited).toBe(true);
					// The write claimed the parent, and holds the parts the table has by a shared lock (a part there is
					// not claimed, see insertBlob) while it writes the list entry back: the sweep deleted none, and counted
					// the parent's claim and the part the list names again, each once.
					expect(generations).toEqual([(before[0] ?? Number.NaN) + 1, before[1], before[2]]);
					expect(result).toEqual({ candidates: 2, deleted: 0, claimed: 2 });
					expect(after).toEqual({ rows: 3, list: 2, readMatches: true });
				},
				60_000,
			);
		}
	}
}

// A write that claims a part after the sweep chose its parent keeps the part, and the sweep counts it (`claimed`),
// as it counts a candidate a write claimed. An orphaned blob past the grace, its census ripe, stored parted (the
// claimed hash is a part) or whole (the claimed hash is the candidate); a write stores that hash once the sweep has
// read its candidates. Round 12 counted only the candidates it claimed, and reported the claimed part nowhere.
for (const { adapter, url } of LEASE_BACKENDS.filter(backend => backend.adapter !== "sqlite")) {
	for (const claimedRow of ["a part", "a candidate"] as const) {
		it.skipIf(!url)(
			`a sweep counts ${claimedRow} a write claimed after the sweep chose its candidates, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const limit = 64 * 1024;
				const { content, parent, parts } = partedBlobFirst(limit);
				const child = parts[0];
				const childBytes = content.subarray(0, limit);
				const seed = await db.open({ claims: false, maxBlobBytes: limit });
				if (claimedRow === "a part") seed.blobTier.store(parent, content, "image/png");
				else seed.blobTier.store(child, childBytes, "image/png");
				await seed.drain();
				expect(await ripenBlobs(db, GRACE_MS)).toBe(claimedRow === "a part" ? 3 : 1);
				const chosenAt = (await blobRow(db, child))?.generation;
				const writer = await db.open({ claims: false, maxBlobBytes: limit });
				let claim: BlobRowRead | undefined;
				const sweeper = await db.open({
					claims: false,
					wrap: client =>
						afterFirst(client, /\bcreated_ms < /, async () => {
							writer.blobTier.store(child, childBytes, "image/png");
							await writer.drain();
							claim = await blobRow(db, child);
						}),
				});
				const result = counts(await sweeper.blobTier.sweep(new Set(), GRACE_MS, true));
				const left = (await db.sql(`SELECT sha256 FROM ${db.table}_blobs`)).map(row => String(row.sha256));
				console.log(
					"CLAIMED_PART",
					JSON.stringify({ adapter, server: db.server, claimedRow, claim, result, left, child }),
				);
				expect(claim?.generation).toBe((chosenAt ?? Number.NaN) + 1);
				expect(left).toEqual([child]);
				expect(result).toEqual(
					claimedRow === "a part"
						? { candidates: 1, deleted: 1, claimed: 1 }
						: { candidates: 1, deleted: 0, claimed: 1 },
				);
			},
			60_000,
		);
	}
}

/** `client`, whose every statement goes to the server as `change` makes it. */
function rewriting(client: SqlSessionStorageClient, change: (query: string) => string): SqlSessionStorageClient {
	const exec = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		unsafe: (query, values) => executor.unsafe(change(query), values),
	});
	return {
		options: client.options,
		unsafe: (query, values) => exec(client).unsafe(query, values),
		transaction: callback => client.transaction(transaction => callback(exec(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, exec),
	};
}

/** As an older build inserts a blob row: no claim generation, and the stamp `createdMs`. */
async function insertAsOlderBuild(db: LeaseDb, hash: string, bytes: Buffer, createdMs: number): Promise<void> {
	await db.sql(
		`INSERT INTO ${db.table}_blobs (sha256, content, byte_len, mime_type, created_ms) VALUES (@1, @2, @3, @4, @5)`,
		[hash, bytes, bytes.byteLength, "image/png", createdMs],
	);
}

// A sweep deletes only the row it chose, as it chose it. An orphaned blob stamped 20 minutes ago; a sweep with no grace
// (no census: each unused row it holds goes) reads its candidates, and then, before its lock:
// - nothing (control): the sweep deletes the row;
// - another collector deletes the row: the sweep deletes nothing and counts the row (`gone`);
// - another collector deletes the row, and a write of this build lands the blob again, its clock 10 s ahead or 10
//   minutes behind: the new row starts at a random generation of its own, so the sweep keeps it and counts it
//   (`claimed`). Round 13 deleted it on PostgreSQL, MySQL and MariaDB: the new row had the generation of the old;
// - another collector deletes the row, and an older build inserts it again with the very stamp the sweep chose (both
//   rows an older build's, with no generation): only the row's version tells them apart. PostgreSQL deletes by the
//   version the sweep chose (`xmin`) and keeps the row; MySQL, MariaDB and SQLite have no row version, and delete it:
//   the residual case the sweep's documentation states.
// On SQLite every store of this process waits in one queue (#exclusive), which the sweep holds while it reads its
// candidates: no store of this process can write before the sweep's lock, though another process's can. There the
// collector is a statement of its own, and the lands of this build, which need a store, have no row.
for (const { adapter, url } of LEASE_BACKENDS) {
	for (const between of [
		"nothing",
		"another collector deletes it",
		"this build lands it again 10 s ahead",
		"this build lands it again 10 minutes behind",
		"an older build lands it again at its stamp",
	] as const) {
		const residual = between === "an older build lands it again at its stamp" && adapter !== "postgres";
		const storeless = adapter === "sqlite";
		it.skipIf(!url || (storeless && between.startsWith("this build")))(
			`a zero-grace sweep ${between === "nothing" || residual ? "deletes" : "keeps"} the row it chose with ${between} before its lock, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const bytes = Buffer.alloc(2109, 229);
				const hash = digest(bytes);
				const stamp = (await databaseNowMs(db)) - 20 * 60_000;
				const seed = await db.open({ claims: false });
				if (between === "an older build lands it again at its stamp") {
					await insertAsOlderBuild(db, hash, bytes, stamp);
				} else {
					seed.blobTier.store(hash, bytes, "image/png");
					await seed.drain();
					await db.sql(`UPDATE ${db.table}_blobs SET created_ms = @1 WHERE sha256 = @2`, [stamp, hash]);
				}
				const chosen = await blobRow(db, hash);
				const skew =
					between === "this build lands it again 10 s ahead"
						? 10_000
						: between === "this build lands it again 10 minutes behind"
							? -600_000
							: 0;
				const middle = await db.open({ claims: false });
				const replacement = await db.open({
					claims: false,
					wrap: client =>
						rewriting(client, query =>
							skew !== 0 && /^INSERT INTO \S+_blobs /.test(query)
								? query.replaceAll(DB_NOW[adapter], `(${DB_NOW[adapter]} + (${skew}))`)
								: query,
						),
				});
				let middleResult: SweepCounts | undefined;
				let collected: boolean | undefined;
				let landed: BlobRowRead | undefined;
				const sweeper = await db.open({
					claims: false,
					wrap: client =>
						afterFirst(client, /\bcreated_ms < /, async () => {
							if (between === "nothing") return;
							if (storeless) await db.sql(`DELETE FROM ${db.table}_blobs WHERE sha256 = @1`, [hash]);
							else middleResult = counts(await middle.blobTier.sweep(new Set(), 0, true));
							collected = (await blobRow(db, hash)) === undefined;
							if (between.startsWith("this build")) {
								replacement.blobTier.store(hash, bytes, "image/png");
								await replacement.drain();
							}
							if (between === "an older build lands it again at its stamp") {
								await insertAsOlderBuild(db, hash, bytes, stamp);
							}
							landed = await blobRow(db, hash);
						}),
				});
				const result = counts(await sweeper.blobTier.sweep(new Set(), 0, true));
				const after = await blobRow(db, hash);
				console.log(
					"SWEEP_REPLACED_ROW",
					JSON.stringify({
						adapter,
						server: db.server,
						between,
						chosen,
						middleResult,
						collected,
						landed,
						result,
						after,
					}),
				);
				if (between === "nothing") {
					expect(result).toEqual({ candidates: 1, deleted: 1 });
					expect(after).toBeUndefined();
					return;
				}
				// The premise: another collector deleted the row the sweep chose.
				expect(collected).toBe(true);
				if (!storeless) expect(middleResult).toEqual({ candidates: 1, deleted: 1 });
				if (between === "another collector deletes it") {
					expect(result).toEqual({ candidates: 1, deleted: 0, gone: 1 });
					expect(after).toBeUndefined();
					return;
				}
				expect(landed).toBeDefined();
				if (between === "an older build lands it again at its stamp") {
					// The premise: the new row reads as the chosen one by its generation and stamp.
					expect({ generation: landed?.generation, createdMs: landed?.createdMs }).toEqual({
						generation: 0,
						createdMs: chosen?.createdMs,
					});
					if (residual) {
						expect(result).toEqual({ candidates: 1, deleted: 1 });
						expect(after).toBeUndefined();
						return;
					}
				} else {
					expect(landed?.generation).not.toBe(chosen?.generation);
				}
				expect(result).toEqual({ candidates: 1, deleted: 0, claimed: 1 });
				expect(after).toEqual(landed);
			},
			60_000,
		);
	}
}

// An older writer's land of a blob whose row is there claims nothing on MySQL and MariaDB: it stamps the row with the
// later of its stamp and the writer's clock (`GREATEST`). The first census since the row's last write takes 1 ms off
// the stamp and records it, so a land whose clock reads at least the stamp the row had before (the same millisecond
// included) moves it, and the sweep keeps the row and counts it (`claimed`). An orphaned blob stamped 20 minutes ago;
// a first sweep records it; its census is then ripe by every clock; then, before a second sweep:
// - an older writer lands it, its clock reading the row's stamp before the census: the row stays, `claimed` (round 13
//   deleted it: the stamp it found was its own);
// - an older writer lands it, its clock reading 1 s before that stamp: the residual case the documentation states,
//   which nothing in the row tells: the sweep deletes it;
// - a writer of this build lands it at that stamp: its claim clears the census, which the sweep takes again (`marked`);
// - nothing lands (control): the sweep deletes it.
for (const { adapter, url } of LEASE_BACKENDS.filter(backend => backend.adapter === "mysql")) {
	for (const writer of [
		"an older writer at the row's stamp",
		"an older writer 1 s before the row's stamp",
		"this build's writer at the row's stamp",
		"no writer",
	] as const) {
		it.skipIf(!url)(
			`a sweep after ${writer} lands a recorded blob, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const bytes = Buffer.alloc(1024, 199);
				const hash = digest(bytes);
				const seed = await db.open({ claims: false });
				seed.blobTier.store(hash, bytes, "image/png");
				await seed.drain();
				const stamp = (await databaseNowMs(db)) - 20 * 60_000;
				await db.sql(`UPDATE ${db.table}_blobs SET created_ms = @1 WHERE sha256 = @2`, [stamp, hash]);
				const sweeper = await db.open({ claims: false });
				const first = counts(await sweeper.blobTier.sweep(new Set(), GRACE_MS, true));
				const censused = await blobRow(db, hash);
				// The census ripe by every clock: taken the grace and 30 s before, of the row as it is.
				const ripe = (censused?.census ?? []).map(entry => ({
					...entry,
					d: entry.d - GRACE_MS - 30_000,
					w: entry.w - GRACE_MS - 30_000,
					u: entry.u - GRACE_MS - 30_000,
				}));
				await db.sql(`UPDATE ${db.table}_blobs SET census = @1 WHERE sha256 = @2`, [JSON.stringify(ripe), hash]);
				const clock = writer === "an older writer 1 s before the row's stamp" ? stamp - 1000 : stamp;
				let lands = 0;
				if (writer !== "no writer") {
					const landing = await db.open({
						claims: false,
						wrap: client =>
							rewriting(client, query => {
								if (!/^INSERT INTO \S+_blobs .*ON DUPLICATE KEY UPDATE /.test(query)) return query;
								lands++;
								const at = query.replaceAll(DB_NOW.mysql, String(clock));
								return writer === "this build's writer at the row's stamp"
									? at
									: at.replace(/claim_gen = coalesce\(claim_gen, 0\) \+ 1, census = NULL, /, "");
							}),
					});
					landing.blobTier.store(hash, bytes, "image/png");
					await landing.drain();
				}
				const landed = await blobRow(db, hash);
				const result = counts(await sweeper.blobTier.sweep(new Set(), GRACE_MS, true));
				const after = await blobRow(db, hash);
				console.log(
					"SWEEP_OLDER_LAND",
					JSON.stringify({
						adapter,
						server: db.server,
						writer,
						stamp,
						first,
						censused,
						lands,
						landed,
						result,
						after,
					}),
				);
				expect(first).toEqual({ candidates: 1, deleted: 0, marked: 1 });
				expect(lands).toBe(writer === "no writer" ? 0 : 1);
				if (writer === "no writer") {
					expect(result).toEqual({ candidates: 1, deleted: 1 });
					expect(after).toBeUndefined();
					return;
				}
				if (writer === "this build's writer at the row's stamp") {
					expect({ generation: landed?.generation, census: landed?.census }).toEqual({
						generation: (censused?.generation ?? Number.NaN) + 1,
						census: [],
					});
					expect(result).toEqual({ candidates: 1, deleted: 0, marked: 1 });
					expect(after?.census).toHaveLength(1);
					return;
				}
				// The premise: the older writer claimed nothing and left the census, and its clock read as it was set.
				expect({ generation: landed?.generation, census: landed?.census }).toEqual({
					generation: censused?.generation,
					census: ripe,
				});
				if (writer === "an older writer 1 s before the row's stamp") {
					expect(landed?.createdMs).toBe(censused?.createdMs);
					expect(result).toEqual({ candidates: 1, deleted: 1 });
					expect(after).toBeUndefined();
					return;
				}
				expect(landed?.createdMs).toBe(stamp);
				// One row, in one count: claimed (and recorded again, not counted as marked too).
				expect(result).toEqual({ candidates: 1, deleted: 0, claimed: 1 });
				expect(after?.census.map(entry => entry.c)).toEqual([stamp - 1]);
			},
			60_000,
		);
	}
}

// Each row the sweep judges is in one count, and a row it does not judge in none:
// - a parted blob whose parent is past the grace and whose parts were written seconds ago, unchanged since the sweep
//   chose the parent: the parent is recorded (`marked`); the parts are in no count (round 13 counted them as claimed).
//   Control: a sweep with no grace deletes the parent and both parts.
// - a parted blob whose parent and one part are ripe, and whose other part is past the grace with no census: the
//   parent and the ripe part go; the other part stays, recorded for a later sweep, and is counted (`marked`; round 13
//   counted it nowhere).
// - a ripe orphan that a session's reference names by the time the sweep holds it: kept, and counted (`claimed`;
//   round 13 counted it nowhere).
// - an orphan past the grace that another sweep records after this one chose it: a census is no claim, so this sweep
//   counts it as recorded (`marked`), as the other does. Not on SQLite, where every store of this process waits in
//   one queue, which the sweep holds while it reads its candidates (see the zero-grace rows above).
for (const { adapter, url } of LEASE_BACKENDS) {
	for (const shape of [
		"young parts unchanged",
		"an unripe part of a deleted parent",
		"a candidate referenced before the lock",
		"a candidate another sweep records",
	] as const) {
		it.skipIf(!url || (adapter === "sqlite" && shape === "a candidate another sweep records"))(
			`a sweep counts each row it judges once, with ${shape}, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const limit = 64 * 1024;
				const { content, parent, parts } = partedBlobFirst(limit);
				const whole = Buffer.alloc(2048, 61);
				const seed = await db.open({ claims: false, maxBlobBytes: limit });
				const parted = shape === "young parts unchanged" || shape === "an unripe part of a deleted parent";
				const candidate = parted ? parent : digest(whole);
				if (parted) seed.blobTier.store(parent, content, "image/png");
				else seed.blobTier.store(candidate, whole, "image/png");
				await seed.drain();
				const old = (await databaseNowMs(db)) - 20 * 60_000;
				if (shape === "young parts unchanged" || shape === "a candidate another sweep records") {
					await db.sql(`UPDATE ${db.table}_blobs SET created_ms = @1 WHERE sha256 = @2`, [old, candidate]);
				}
				if (shape === "an unripe part of a deleted parent") {
					expect(await ripenBlobs(db, GRACE_MS, [parent, parts[0]])).toBe(2);
					const ripeStamp = (await blobRow(db, parent))?.createdMs;
					await db.sql(`UPDATE ${db.table}_blobs SET created_ms = @1, census = NULL WHERE sha256 = @2`, [
						ripeStamp,
						parts[1],
					]);
				}
				if (shape === "a candidate referenced before the lock") expect(await ripenBlobs(db, GRACE_MS)).toBe(1);
				const file = "/sessions/referencing.jsonl";
				let other: SweepCounts | undefined;
				const sweeper = await db.open({
					claims: false,
					wrap: client =>
						afterFirst(client, /\bcreated_ms < /, async () => {
							if (shape === "a candidate referenced before the lock") {
								const text = `${JSON.stringify({ type: "session", version: 3, id: "r" })}\n`;
								await db.sql(
									`INSERT INTO ${db.table} (path, content, mtime_ms, byte_len) VALUES (@1, @2, @3, @4)`,
									[file, text, Date.now(), Buffer.byteLength(text)],
								);
								await db.sql(`INSERT INTO ${db.table}_refs (path, sha256) VALUES (@1, @2)`, [file, candidate]);
							}
							if (shape === "a candidate another sweep records") {
								other = counts(
									await (await db.open({ claims: false })).blobTier.sweep(new Set(), GRACE_MS, true),
								);
							}
						}),
				});
				const result = counts(await sweeper.blobTier.sweep(new Set(), GRACE_MS, true));
				const left = (await db.sql(`SELECT sha256 FROM ${db.table}_blobs`)).map(row => String(row.sha256)).sort();
				const control =
					shape === "young parts unchanged" ? counts(await sweeper.blobTier.sweep(new Set(), 0, true)) : undefined;
				const leftAfterControl =
					control === undefined ? undefined : (await db.sql(`SELECT sha256 FROM ${db.table}_blobs`)).length;
				console.log(
					"SWEEP_ONE_COUNT",
					JSON.stringify({ adapter, server: db.server, shape, result, left, other, control, leftAfterControl }),
				);
				if (shape === "young parts unchanged") {
					expect(result).toEqual({ candidates: 1, deleted: 0, marked: 1 });
					expect(left).toEqual([parent, ...parts].sort());
					expect(control).toEqual({ candidates: 1, deleted: 1 });
					expect(leftAfterControl).toBe(0);
				} else if (shape === "an unripe part of a deleted parent") {
					expect(result).toEqual({ candidates: 1, deleted: 1, marked: 1 });
					expect(left).toEqual([parts[1]]);
					expect((await blobRow(db, parts[1]))?.census.map(entry => entry.m)).toEqual([readCensusClock().machine]);
				} else if (shape === "a candidate referenced before the lock") {
					expect(result).toEqual({ candidates: 1, deleted: 0, claimed: 1 });
					expect(left).toEqual([candidate]);
				} else {
					expect(other).toEqual({ candidates: 1, deleted: 0, marked: 1 });
					expect(result).toEqual({ candidates: 1, deleted: 0, marked: 1 });
					expect(left).toEqual([candidate]);
				}
			},
			60_000,
		);
	}
}
