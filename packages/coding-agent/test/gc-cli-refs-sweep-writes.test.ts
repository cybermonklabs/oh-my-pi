/**
 * `omp gc`'s marked sweep and the session writes around it: a write open when the sweep starts (it waits for it
 * to end before it lists, and refuses when it does not), a write that comes after its listing (read again before
 * anything is deleted), a MySQL login that cannot see the open transactions (no mark from its backfill, no marked
 * sweep), and a MySQL statement that started just before the backfill read the position but entered InnoDB's
 * transaction list just after it (the clock's allowance covers it). Real time where the database's own waits are
 * the subject: a held transaction's commit, the sweep's bounded wait, a table's read lock.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { SQL } from "bun";
import { collectGcErrors, type GcResult, runGcCommand } from "@oh-my-pi/pi-coding-agent/cli/gc-cli";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import {
	blobPair,
	directSession,
	escapedTranscript,
	heldWrite,
	image,
	KEPT,
	recorded,
	sessionFile,
	type SweepOutcome,
	sweepOutcome,
	useStore,
} from "./helpers/gc-held-writes";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb } from "./session/sql-session-lease-fixture";

let root: string;
let settingsState: SettingsTestState | undefined;
let stdoutSpy: { mockRestore(): void } | undefined;
let resolveSpy: { mockRestore(): void } | undefined;

beforeEach(async () => {
	settingsState = beginSettingsTest();
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gc-sweep-writes-"));
	stdoutSpy = spyOn(process.stdout, "write").mockImplementation(() => true);
});

afterEach(async () => {
	stdoutSpy?.mockRestore();
	stdoutSpy = undefined;
	resolveSpy?.mockRestore();
	resolveSpy = undefined;
	restoreSettingsTestState(settingsState);
	settingsState = undefined;
	AgentStorage.close();
	await fs.rm(root, { recursive: true, force: true });
});

async function backfillMarks(): Promise<GcResult> {
	const backfill = await runGcCommand({ flags: { agentDir: root, backfillRefs: true, apply: true } });
	expect(
		{ errors: collectGcErrors(backfill), marked: backfill.backfillRefs?.marked },
		"premise: the backfill marked the store",
	).toEqual({ errors: [], marked: true });
	return backfill;
}

/** A login of `db`'s server with the store's table rights and ALTER, and no PROCESS; dropped by the returned close. */
async function loginWithoutProcess(db: LeaseDb): Promise<{ dsn: string; close(): Promise<void> }> {
	const [dbRow] = await db.sql("SELECT DATABASE() AS d");
	const [seen] = await db.sql("SELECT SUBSTRING_INDEX(USER(), '@', -1) AS host");
	const user = `omp_noprocess_${process.pid}`;
	const account = `'${user}'@'${String(seen?.host).replaceAll("'", "''")}'`;
	const secret = Bun.randomUUIDv7();
	await db.sql(`DROP USER IF EXISTS ${account}`);
	await db.sql(`CREATE USER ${account} IDENTIFIED BY '${secret}'`);
	await db.sql(`GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER ON \`${String(dbRow?.d)}\`.* TO ${account}`);
	const url = new URL(db.dsn);
	url.username = user;
	url.password = secret;
	return {
		dsn: url.toString(),
		close: async () => {
			await db.sql(`DROP USER IF EXISTS ${account}`);
		},
	};
}

describe("omp gc's marked sweep and the writes around it", () => {
	for (const { adapter, url } of LEASE_BACKENDS) {
		test.skipIf(!url)(
			`waits for a write open at its start to commit, and keeps what it names, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const store = await db.open({ claims: false });
				resolveSpy = useStore(store);
				const label = `open at sweep ${adapter}`;
				const pair = await blobPair(db, root, label);
				await backfillMarks();
				const file = sessionFile(root, "open-at-sweep");
				const held = await heldWrite(
					db,
					root,
					file,
					escapedTranscript(root, "open", image(`blob:sha256:${pair.hash}`)),
				);
				// The sweep starts with the write open; it commits 1.5 s later, long after a sweep that did not wait
				// would have listed and deleted.
				const sweep = runGcCommand({ flags: { agentDir: root, blobs: true, apply: true } });
				await held.commit(1_500);
				expect(await recorded(db, file), "premise: the write committed").toBeDefined();
				expect(await sweepOutcome(db, root, label, pair, sweep), "both copies of the named blob survive").toEqual(
					KEPT,
				);
			},
			120_000,
		);

		test.skipIf(!url)(
			`deletes nothing while a write open at its start stays open past its wait, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const store = await db.open({ claims: false });
				resolveSpy = useStore(store);
				const label = `still open ${adapter}`;
				const pair = await blobPair(db, root, label);
				await backfillMarks();
				const file = sessionFile(root, "still-open");
				const held = await heldWrite(
					db,
					root,
					file,
					escapedTranscript(root, "open", image(`blob:sha256:${pair.hash}`)),
				);
				let out: SweepOutcome;
				try {
					out = await sweepOutcome(db, root, label, pair);
				} finally {
					await held.commit();
				}
				expect(out.errors?.join("\n") ?? "", "the sweep says why it deleted nothing").toMatch(
					adapter === "sqlite"
						? /write lock, which waits for its writers, could not be taken.*no blob was deleted in this run/
						: /still (open|running) after 60000 ms.*no blob was deleted in this run/,
				);
				expect({ ...out, errors: undefined }, "the named blob and the orphan both stay").toEqual({
					...KEPT,
					errors: undefined,
					orphanLocal: true,
					orphanTable: true,
				});
			},
			180_000,
		);

		test.skipIf(!url)(
			`reads again, before it deletes, a transcript an older build wrote after its listing, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const store = await db.open({ claims: false });
				resolveSpy = useStore(store);
				const label = `after listing ${adapter}`;
				const pair = await blobPair(db, root, label);
				await backfillMarks();
				const file = sessionFile(root, "after-listing");
				const tier = store.blobTier;
				const realSince = tier.writtenSince!.bind(tier);
				let wrote = false;
				// The first read of the record comes after the sweep's listing: the write lands just after it.
				const since = spyOn(tier, "writtenSince").mockImplementation(async position => {
					const answer = await realSince(position);
					if (!wrote) {
						wrote = true;
						await directSession(db, file, escapedTranscript(root, "late", image(`blob:sha256:${pair.hash}`)), 0);
					}
					return answer;
				});
				let out: SweepOutcome;
				try {
					out = await sweepOutcome(db, root, label, pair);
				} finally {
					since.mockRestore();
				}
				expect(wrote, "premise: the write came after the sweep listed").toBe(true);
				expect(out, "both copies of the named blob survive").toEqual(KEPT);
			},
			120_000,
		);

		if (adapter !== "mysql") continue;

		test.skipIf(!url)(
			"a MySQL login without PROCESS: its backfill writes no mark and says why, and its marked sweep deletes nothing",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const owner = await db.open({ claims: false });
				const login = await loginWithoutProcess(db);
				try {
					const store = await db.open({ dsn: login.dsn, claims: false });
					resolveSpy = useStore(store);
					const label = "no PROCESS";
					const pair = await blobPair(db, root, label);
					const own = await runGcCommand({ flags: { agentDir: root, backfillRefs: true, apply: true } });
					expect(
						{ errors: collectGcErrors(own), marked: own.backfillRefs?.marked },
						"the login's backfill writes the references and no mark",
					).toEqual({ errors: [], marked: false });
					expect(own.backfillRefs?.unmarked, "and says it needs PROCESS").toMatch(
						/INNODB_TRX needs the PROCESS privilege/,
					);
					// The owner's backfill marks the store; the login's sweep cannot wait for the open writes.
					resolveSpy.mockRestore();
					resolveSpy = useStore(owner);
					await backfillMarks();
					resolveSpy.mockRestore();
					resolveSpy = useStore(store);
					const out = await sweepOutcome(db, root, label, pair);
					expect(out.errors?.join("\n") ?? "", "the sweep says why it deleted nothing").toMatch(
						/INNODB_TRX needs the PROCESS privilege.*no blob was deleted in this run/,
					);
					expect({ ...out, errors: undefined }, "the named blob and the orphan both stay").toEqual({
						...KEPT,
						errors: undefined,
						orphanLocal: true,
						orphanTable: true,
					});
				} finally {
					await login.close();
				}
			},
			120_000,
		);

		test.skipIf(!url)(
			"a MySQL statement that started before the backfill read its position and entered InnoDB after it is recorded after the position",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const store = await db.open({ claims: false });
				resolveSpy = useStore(store);
				const label = "entered InnoDB after the position";
				const pair = await blobPair(db, root, label);
				const file = sessionFile(root, "entered-late");
				const text = escapedTranscript(root, "late", image(`blob:sha256:${pair.hash}`));
				// A read lock on the session table lets the backfill read it and write its mark to the references
				// table, and stops a write to it at its metadata lock, before InnoDB starts the writer's transaction:
				// the writer's statement has its time, and is in no INNODB_TRX row.
				const locker = new SQL(db.dsn, { max: 1 });
				const writer = new SQL(db.dsn, { max: 1 });
				const lock = await locker.reserve();
				try {
					await lock.unsafe(`LOCK TABLES ${db.table} READ`);
					const [{ id }] = (await writer.unsafe("SELECT CONNECTION_ID() AS id")) as Array<{ id: number }>;
					// A Bun.SQL query runs once something awaits it: start it now.
					const insert = Promise.resolve(
						writer.unsafe(`INSERT INTO ${db.table} (path, content, mtime_ms, byte_len) VALUES (?, ?, ?, ?)`, [
							file,
							text,
							Date.now(),
							Buffer.byteLength(text),
						]),
					);
					const waitUntil = Date.now() + 10_000;
					for (;;) {
						const [waiting] = await db.sql(
							"SELECT COALESCE(MAX(state), '') AS state FROM information_schema.PROCESSLIST WHERE id = @1",
							[id],
						);
						if (/metadata lock/.test(String(waiting?.state))) break;
						if (Date.now() > waitUntil) {
							const ended = await Promise.race([
								insert.then(() => "ended", String),
								Bun.sleep(10).then(() => "open"),
							]);
							throw new Error(
								`premise: the writer never waited on the table's lock (state "${waiting?.state}", insert ${ended})`,
							);
						}
						await Bun.sleep(20);
					}
					const [inInnoDb] = await db.sql(
						"SELECT count(*) AS n FROM information_schema.INNODB_TRX WHERE trx_mysql_thread_id = @1",
						[id],
					);
					expect(Number(inInnoDb?.n), "premise: the waiting statement has no InnoDB transaction yet").toBe(0);
					const tier = store.blobTier;
					const realMark = tier.markReferencesComplete!.bind(tier);
					const marking = Promise.withResolvers<void>();
					const markSpy = spyOn(tier, "markReferencesComplete").mockImplementation(async (at, position) => {
						marking.resolve();
						return realMark(at, position);
					});
					// The position is whole seconds: past one, it is after the moment the waiting statement started.
					await Bun.sleep(1_100);
					// The backfill reads the position, lists and writes its mark; then the lock goes.
					const backfill = runGcCommand({ flags: { agentDir: root, backfillRefs: true, apply: true } });
					await Promise.race([
						marking.promise,
						backfill,
						Bun.sleep(30_000).then(() => {
							throw new Error("the backfill neither marked nor ended within 30 s while the table was locked");
						}),
					]);
					await lock.unsafe("UNLOCK TABLES");
					await insert;
					const result = await backfill;
					markSpy.mockRestore();
					expect(collectGcErrors(result), "premise: the backfill ran").toEqual([]);
					const mark = await tier.referencesMark?.();
					const record = (await recorded(db, file))!;
					// The record is the moment the trigger ran, inside the statement's own execution, which a
					// statement held at the table's lock reaches only after the lock goes: at or after the
					// position the backfill read while it waited. The sweep reads that transcript again.
					expect(
						{
							statementAfterPosition: record >= mark!.position,
							withinAllowance: Math.abs(mark!.position - record) < 5 * 60_000,
						},
						`the trigger's record is at or after the position (record ${record}, position ${mark?.position})`,
					).toEqual({ statementAfterPosition: true, withinAllowance: true });
				} finally {
					await lock.unsafe("UNLOCK TABLES").catch(() => undefined);
					lock.release();
					await locker.end();
					await writer.end();
				}
				expect(await sweepOutcome(db, root, label, pair), "both copies of the named blob survive").toEqual(KEPT);
			},
			120_000,
		);

		test.skipIf(!url)(
			"a MySQL client that reads INNODB_TRX every 50 ms through the backfill: its mark is at or before an open write, or it writes none and says why",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const store = await db.open({ claims: false });
				resolveSpy = useStore(store);
				const label = "INNODB_TRX polled";
				const pair = await blobPair(db, root, label);
				const file = sessionFile(root, "polled");
				// InnoDB refreshes its copy of the transaction list only once the copy went unread for 100 ms.
				const poller = new SQL(db.dsn, { max: 1 });
				let polling = true;
				let polls = 0;
				const polled = (async () => {
					while (polling) {
						await poller.unsafe("SELECT COUNT(*) AS n FROM information_schema.INNODB_TRX");
						polls++;
						await Bun.sleep(50);
					}
				})();
				let backfill: GcResult;
				let seenByProbe: number;
				let held: Awaited<ReturnType<typeof heldWrite>> | undefined;
				try {
					await Bun.sleep(300);
					held = await heldWrite(
						db,
						root,
						file,
						escapedTranscript(root, "polled", image(`blob:sha256:${pair.hash}`)),
					);
					// Past one second: a position read from the clock alone is after the open write's record.
					await Bun.sleep(1_200);
					const [probe] = await db.sql("SELECT COUNT(*) AS n FROM information_schema.INNODB_TRX");
					seenByProbe = Number(probe?.n);
					backfill = await runGcCommand({ flags: { agentDir: root, backfillRefs: true, apply: true } });
				} finally {
					polling = false;
					await polled;
					await poller.end();
					await held?.commit();
				}
				const mark = await store.blobTier.referencesMark?.();
				const record = await recorded(db, file);
				console.log(
					`RV7-POLL polls=${polls} probeSaw=${seenByProbe} marked=${backfill.backfillRefs?.marked} position=${mark?.position} record=${record} unmarked=${backfill.backfillRefs?.unmarked}`,
				);
				expect(polls, "premise: the other client read the list through the backfill").toBeGreaterThan(20);
				expect(
					mark
						? record! >= mark.position
						: /did not show the store's own open transaction/.test(backfill.backfillRefs?.unmarked ?? ""),
					`the mark is at or before the open write (record ${record}, position ${mark?.position}), or there is none and the backfill says why`,
				).toBe(true);
				const out = await sweepOutcome(db, root, label, pair);
				expect({ ...out, fromReferences: undefined }, "both copies of the named blob survive").toEqual({
					...KEPT,
					fromReferences: undefined,
				});
			},
			120_000,
		);
	}
});
