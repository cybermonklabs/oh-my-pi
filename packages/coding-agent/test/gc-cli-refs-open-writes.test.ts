/**
 * `omp gc`'s marked sweep against the writes a MySQL or MariaDB server has taken but `information_schema.INNODB_TRX`
 * cannot show: a statement held before it enters InnoDB (one waiting for the table's metadata lock), and a freshness
 * proof a stale copy of InnoDB's transaction list could pass. Each row ends in the sweep keeping both copies of the
 * blob the committed transcript names, or in a refusal that keeps them.
 *
 * These rows drive a real server's clock: `PROCESSLIST.TIME` counts whole seconds, InnoDB refreshes its transaction
 * list only once it went unread for 100 ms, and the sweep's own wait is bounded in real time. No fake timer reaches
 * any of that, so the waits here are real.
 */
import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { SQL } from "bun";
import { collectGcErrors, runGcCommand } from "@oh-my-pi/pi-coding-agent/cli/gc-cli";
import {
	blobPair,
	escapedTranscript,
	heldWrite,
	type HeldWrite,
	image,
	KEPT,
	recorded,
	referencedBy,
	sessionFile,
	sweepOutcome,
	useStore,
} from "./helpers/gc-held-writes";
import { beginSettingsTest, restoreSettingsTestState } from "./helpers/settings-test-state";
import { type LeaseDb, openLeaseDb } from "./session/sql-session-lease-fixture";

const url = process.env.OMP_TEST_SQL_MYSQL_URL;
/** {@link WRITTEN_AT_ALLOWANCE_MS}: what the sweep reads before the mark's position for clock skew and rounding. */
const allowance = 300_000;

async function withSettings(work: (root: string) => Promise<void>): Promise<void> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-ref-scan-open-writes-"));
	const settings = beginSettingsTest();
	try {
		await work(root);
	} finally {
		restoreSettingsTestState(settings);
		await fs.rm(root, { recursive: true, force: true });
	}
}

/** Wait until the server shows connection `id` held at a metadata lock. */
async function waitForMetadataLock(db: LeaseDb, id: number, within = 10_000): Promise<void> {
	const deadline = Date.now() + within;
	for (;;) {
		const [seen] = await db.sql("SELECT state FROM information_schema.PROCESSLIST WHERE id = @1", [id]);
		if (/metadata lock/i.test(String(seen?.state))) return;
		if (Date.now() >= deadline) throw new Error(`the write never waited for the metadata lock: ${seen?.state}`);
		await Bun.sleep(25);
	}
}

// A write held at a metadata lock is in no INNODB_TRX row, whatever its age, so the backfill's position has to come
// back to where that statement began. The short hold and the long one fall on opposite sides of the five-minute
// allowance: only the clamp, not the allowance, can carry the long one.
for (const holdMs of [1_200, 310_000]) {
	test.skipIf(!url)(
		`marks before an insert that waited ${holdMs} ms at the metadata lock, and keeps the blob it names`,
		async () => {
			await withSettings(async root => {
				await using db = await openLeaseDb("mysql", url!);
				const store = await db.open({ claims: false });
				const use = useStore(store);
				const locker = new SQL(db.dsn, { max: 1 });
				const writer = new SQL(db.dsn, { max: 1 });
				const lock = await locker.reserve();
				let insert: Promise<unknown> | undefined;
				try {
					const label = `metadata lock ${holdMs}`;
					const pair = await blobPair(db, root, label);
					const file = sessionFile(root, `metadata-lock-${holdMs}`);
					const text = escapedTranscript(root, "older-writer", image(`blob:sha256:${pair.hash}`));
					await lock.unsafe(`LOCK TABLES ${db.table} READ`);
					const [{ id }] = await writer.unsafe("SELECT CONNECTION_ID() AS id");
					insert = Promise.resolve(
						writer.unsafe(`INSERT INTO ${db.table} (path, content, mtime_ms, byte_len) VALUES (?, ?, ?, ?)`, [
							file,
							text,
							Date.now() - 86_400_000,
							Buffer.byteLength(text),
						]),
					);
					void insert.catch(() => undefined);
					await waitForMetadataLock(db, Number(id));
					// The server itself timestamps the statement, so this row must age the lock wait in real time.
					await Bun.sleep(holdMs);
					const [waiting] = await db.sql("SELECT state FROM information_schema.PROCESSLIST WHERE id = @1", [id]);
					const [seen] = await db.sql(
						"SELECT COUNT(*) AS n FROM information_schema.INNODB_TRX WHERE trx_mysql_thread_id = @1",
						[id],
					);
					expect(String(waiting?.state), "the insert still waits at the metadata lock").toMatch(/metadata lock/i);
					expect(Number(seen?.n), "InnoDB cannot see the blocked insert").toBe(0);
					const backfill = await runGcCommand({ flags: { agentDir: root, backfillRefs: true, apply: true } });
					expect(collectGcErrors(backfill), "backfill completed while the insert was blocked").toEqual([]);
					const mark = await store.blobTier.referencesMark!();
					expect(mark, "the backfill wrote a mark, with no transcript to index").toBeDefined();
					expect(await db.paths()).toEqual([]);
					await lock.unsafe("UNLOCK TABLES");
					await insert;
					expect(await referencedBy(db, file), "the prior writer did not index the escaped reference").toEqual([]);
					const written = await recorded(db, file);
					expect(typeof written, "the insert landed, with the server's own write record").toBe("number");
					// The record is the time the trigger ran, after the lock went; the mark must not be later than it.
					const back = written! - mark!.position;
					console.log("REFSCAN-LOCK", JSON.stringify({ holdMs, back, position: mark!.position, written }));
					expect(back, "the mark is at or before the blocked write's record").toBeGreaterThanOrEqual(0);
					expect(
						back >= allowance,
						"the mark came back to where the blocked statement began, past the allowance for the long hold",
					).toBe(holdMs > allowance);
					const out = await sweepOutcome(db, root, label, pair);
					expect(out, "the quiet marked sweep keeps the local and database copies the transcript names").toEqual(
						KEPT,
					);
				} finally {
					await lock.unsafe("UNLOCK TABLES").catch(() => undefined);
					await insert?.catch(() => undefined);
					lock.release();
					await locker.end();
					await writer.end();
					use.mockRestore();
				}
			});
		},
		450_000,
	);
}

// The sweep's settle wait covers the same statements: one that began before the sweep and is still held past the
// wait's bound makes the sweep refuse, so it deletes neither copy.
test.skipIf(!url)(
	"refuses the sweep while a write that began before it is held at the metadata lock, and deletes nothing",
	async () => {
		await withSettings(async root => {
			await using db = await openLeaseDb("mysql", url!);
			const store = await db.open({ claims: false });
			const use = useStore(store);
			const locker = new SQL(db.dsn, { max: 1 });
			const writer = new SQL(db.dsn, { max: 1 });
			const lock = await locker.reserve();
			let insert: Promise<unknown> | undefined;
			try {
				const label = "settle at the metadata lock";
				const pair = await blobPair(db, root, label);
				const file = sessionFile(root, "settle-metadata-lock");
				const text = escapedTranscript(root, "blocked-writer", image(`blob:sha256:${pair.hash}`));
				const backfill = await runGcCommand({ flags: { agentDir: root, backfillRefs: true, apply: true } });
				expect(collectGcErrors(backfill), "the backfill marked the store before the lock").toEqual([]);
				expect(await store.blobTier.referencesMark!(), "the store carries a mark").toBeDefined();
				await lock.unsafe(`LOCK TABLES ${db.table} READ`);
				const [{ id }] = await writer.unsafe("SELECT CONNECTION_ID() AS id");
				insert = Promise.resolve(
					writer.unsafe(`INSERT INTO ${db.table} (path, content, mtime_ms, byte_len) VALUES (?, ?, ?, ?)`, [
						file,
						text,
						Date.now() - 86_400_000,
						Buffer.byteLength(text),
					]),
				);
				void insert.catch(() => undefined);
				await waitForMetadataLock(db, Number(id));
				// The sweep's wait is bounded at 60 s, so the hold outlasts it only in real time.
				const out = await sweepOutcome(db, root, label, pair);
				console.log("REFSCAN-SETTLE", JSON.stringify(out));
				expect(
					out.errors?.filter(error => /still running after/.test(error)),
					"the sweep says a write statement on the store's tables outlasted its wait",
				).toHaveLength(1);
				expect(
					{
						namedLocal: out.namedLocal,
						namedTable: out.namedTable,
						orphanLocal: out.orphanLocal,
						orphanTable: out.orphanTable,
					},
					"a refused sweep deletes nothing, so both copies the blocked transcript names stay",
				).toEqual({ namedLocal: true, namedTable: true, orphanLocal: true, orphanTable: true });
			} finally {
				await lock.unsafe("UNLOCK TABLES").catch(() => undefined);
				await insert?.catch(() => undefined);
				lock.release();
				await locker.end();
				await writer.end();
				use.mockRestore();
			}
		});
	},
	180_000,
);

// InnoDB answers INNODB_TRX from a copy it refreshes only once the copy went unread for 100 ms. A client polling it
// every 15 ms keeps that copy from ever refreshing, and the copy still holds the store's own previous transaction,
// which one pooled connection makes its own: the proof of a fresh read must be something only this read can put
// there.
for (const poll of [false, true]) {
	test.skipIf(!url)(
		`writes a mark no older than an open write while another client polls INNODB_TRX, polling=${poll}`,
		async () => {
			await withSettings(async root => {
				await using db = await openLeaseDb("mysql", url!);
				// One physical connection for every call, so a cached row of this connection is its earlier transaction.
				const store = await db.open({ claims: false, poolMax: 1 });
				const use = useStore(store);
				const tier = store.blobTier;
				const label = `cache polling ${poll}`;
				const file = sessionFile(root, `after-cache-snapshot-${poll}`);
				const poller = new SQL(db.dsn, { max: 1 });
				const read = (): Promise<Array<{ id: unknown }>> =>
					poller.unsafe(
						"SELECT trx_mysql_thread_id AS id FROM information_schema.INNODB_TRX ORDER BY 1",
					) as Promise<Array<{ id: unknown }>>;
				const [connection] = await poller.unsafe("SELECT CONNECTION_ID() AS id");
				let polling = poll;
				let held: HeldWrite | undefined;
				let visits = 0;
				let cached: Array<{ id: unknown }> | undefined;
				let polled: Promise<void> | undefined;
				try {
					const pair = await blobPair(db, root, label);
					const text = escapedTranscript(root, "cached", image(`blob:sha256:${pair.hash}`));
					// No other row uses this server at the same time. Seed a copy that holds the store's transaction.
					const seeded = await tier.writePosition!();
					expect(typeof seeded, "the store's first write-position read succeeded").toBe("number");
					if (poll) {
						cached = await read();
						expect(cached, "the copy retains the store's now-ended read transaction").toHaveLength(1);
						expect(Number(cached[0]!.id)).not.toBe(Number(connection.id));
						polled = (async () => {
							while (polling) {
								await read();
								visits++;
								await Bun.sleep(15);
							}
						})();
					}
					held = await heldWrite(db, root, file, text);
					await Bun.sleep(1_250);
					const seen = await read();
					if (poll) {
						expect(visits).toBeGreaterThan(20);
						expect(seen, "the poller still sees the cached store connection and misses the open writer").toEqual(
							cached!,
						);
					} else {
						expect(seen, "without polling a fresh copy holds the open writer").toHaveLength(1);
					}
					await runGcCommand({ flags: { agentDir: root, backfillRefs: true, apply: true } });
					const mark = await tier.referencesMark!();
					polling = false;
					await polled;
					polled = undefined;
					await held.commit();
					held = undefined;
					const written = await recorded(db, file);
					expect(typeof written, "the held write committed, with the database's time").toBe("number");
					console.log("REFSCAN-CACHE", JSON.stringify({ poll, visits, position: mark?.position, written }));
					if (poll) {
						// A copy older than this read can carry no proof of it, so the backfill writes no mark at all.
						expect(mark, "a read that cannot prove its own freshness writes no mark").toBeUndefined();
					} else {
						expect(mark, "a fresh copy writes a mark").toBeDefined();
						expect(mark!.position, "the mark is no later than the open write's record").toBeLessThanOrEqual(
							written!,
						);
					}
					const out = await sweepOutcome(db, root, label, pair);
					expect(
						{ ...out, fromReferences: undefined },
						"the sweep keeps both copies the committed transcript names",
					).toEqual({ ...KEPT, fromReferences: undefined });
				} finally {
					polling = false;
					await polled;
					await held?.commit();
					await poller.end();
					use.mockRestore();
				}
			});
		},
		60_000,
	);
}
