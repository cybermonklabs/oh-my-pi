/**
 * `omp gc --blobs` under `session.storage: sql` on MySQL and MariaDB: what the database records as the time of a
 * session write, which a marked sweep reads its window against. The record is the pair of triggers the store
 * installs (`BEFORE INSERT` and `BEFORE UPDATE`, each `SET NEW.written_at = SYSDATE(6)`), not the column's own
 * `DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6)`:
 * - a `BEFORE UPDATE` trigger runs for every row an `UPDATE` matches, so a whole rewrite that stores the base row
 *   the table already holds (the body lives in `<table>_parts`) is recorded, which `ON UPDATE CURRENT_TIMESTAMP`
 *   skips, since no value of that row changes;
 * - `SYSDATE(6)` is the server's clock as the statement runs, which `SET SESSION timestamp` does not move, while
 *   `CURRENT_TIMESTAMP` is what it moves;
 * - a table that carries one trigger of the pair carries no record the store trusts: the backfill writes no mark,
 *   and every sweep reads every transcript rather than deleting on a window a write it cannot see falls outside.
 * Each row ends in the sweep's outcome: both copies of the blob the committed transcript names are kept.
 * Runs when `OMP_TEST_SQL_MYSQL_URL` names a throwaway database (MySQL or MariaDB).
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { SQL } from "bun";
import { collectGcErrors, runGcCommand } from "@oh-my-pi/pi-coding-agent/cli/gc-cli";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import {
	ageWriteRecord,
	blobPair,
	escapedTranscript,
	image,
	KEPT,
	recorded,
	referencedBy,
	sessionFile,
	sweepOutcome,
	useStore,
	writeTriggers,
} from "./helpers/gc-held-writes";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";
import { type LeaseDb, openLeaseDb } from "./session/sql-session-lease-fixture";

const url = process.env.OMP_TEST_SQL_MYSQL_URL;
const DAY_MS = 86_400_000;
/** The allowance a marked sweep gives the database's clock (the store's `WRITTEN_AT_ALLOWANCE_MS`). */
const ALLOWANCE_MS = 5 * 60_000;
/** One row's bound: two `omp gc` runs against the database, and no wait of its own. */
const ROW_MS = 120_000;

let root: string;
let settingsState: SettingsTestState | undefined;
let stdoutSpy: { mockRestore(): void } | undefined;
let resolveSpy: { mockRestore(): void } | undefined;

beforeEach(async () => {
	settingsState = beginSettingsTest();
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gc-write-trigger-"));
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

/** The fields of the base session row a whole rewrite stores again; the write record is not one of them. */
async function baseRow(db: LeaseDb, file: string): Promise<Record<string, unknown>> {
	const [row] = await db.sql(`SELECT content, mtime_ms, byte_len, title FROM ${db.table} WHERE path = @1`, [file]);
	return {
		content: String(row?.content),
		mtimeMs: Number(row?.mtime_ms),
		byteLen: Number(row?.byte_len),
		title: row?.title ?? null,
	};
}

/** A session a build that keeps the body out of the base row writes: an empty base row and one part at offset 0. */
async function partsWrite(db: LeaseDb, file: string, text: string, mtimeMs: number): Promise<void> {
	await db.sql(`INSERT INTO ${db.table} (path, content, mtime_ms, byte_len) VALUES (@1, @2, @3, @4)`, [
		file,
		"",
		mtimeMs,
		Buffer.byteLength(text),
	]);
	await db.sql(`INSERT INTO ${db.table}_parts (path, start_offset, content) VALUES (@1, @2, @3)`, [file, 0, text]);
}

/** That build's whole rewrite of `file`: the new body in the part, and the base row stored again with `mtimeMs`. */
async function partsRewrite(db: LeaseDb, file: string, text: string, mtimeMs: number): Promise<void> {
	await db.sql(`UPDATE ${db.table}_parts SET content = @1 WHERE path = @2 AND start_offset = 0`, [text, file]);
	await db.sql(`UPDATE ${db.table} SET content = @1, mtime_ms = @2, byte_len = @3 WHERE path = @4`, [
		"",
		mtimeMs,
		Buffer.byteLength(text),
		file,
	]);
}

/** A transcript naming `hash`, and the same bytes with that reference spelled over, so neither build indexes it. */
function rewritePair(hash: string): { before: string; after: string } {
	const after = escapedTranscript(root, "rewrite", image(`blob:sha256:${hash}`));
	const spelling = `\\u0062lob:sha256:${hash}`;
	return { before: after.replace(spelling, "x".repeat(spelling.length)), after };
}

describe("omp gc and the MySQL-family record of a session write", () => {
	for (const changeMtime of [false, true]) {
		// With the stored mtime moved this row passes at every commit: a column with ON UPDATE CURRENT_TIMESTAMP
		// records a write that changes a value too. It is a check that the row below fails for the reason it names.
		const what = changeMtime ? "moves by 1 ms (a check: passes without the triggers too)" : "stays equal";
		test.skipIf(!url)(
			`a whole rewrite whose base row stays as it was and whose stored mtime ${what} keeps its new blob`,
			async () => {
				await using db = await openLeaseDb("mysql", url ?? "");
				const store = await db.open({ claims: false });
				resolveSpy = useStore(store);
				const label = `rewrite ${changeMtime}`;
				const pair = await blobPair(db, root, label);
				const file = sessionFile(root, `rewrite-${changeMtime}`);
				const { before, after } = rewritePair(pair.hash);
				expect(
					{ changed: before !== after, sameLength: Buffer.byteLength(before) === Buffer.byteLength(after) },
					"premise: the rewrite changes the body and not its length",
				).toEqual({ changed: true, sameLength: true });
				const mtime = Date.now() - DAY_MS;
				await partsWrite(db, file, before, mtime);
				const installed = await writeTriggers(db);
				await ageWriteRecord(db, file, mtime);
				expect(
					await writeTriggers(db),
					"premise: ageing the record left the table's triggers as it found them",
				).toEqual(installed);
				const initial = await recorded(db, file);
				const backfill = await runGcCommand({ flags: { agentDir: root, backfillRefs: true, apply: true } });
				const mark = await store.blobTier.referencesMark?.();
				expect(
					{
						errors: collectGcErrors(backfill),
						marked: backfill.backfillRefs?.marked,
						refs: await referencedBy(db, file),
					},
					"premise: the backfill marked the store and indexed no reference of the escaped spelling",
				).toEqual({ errors: [], marked: true, refs: [] });
				expect(
					mark!.position - initial!,
					`premise: the first write is recorded before the mark by more than the allowance (record ${initial}, position ${mark?.position})`,
				).toBeGreaterThan(ALLOWANCE_MS);
				const stored = await baseRow(db, file);
				await partsRewrite(db, file, after, mtime + Number(changeMtime));
				expect(await baseRow(db, file), "the rewrite stored the base row it found, with that mtime").toEqual({
					...stored,
					mtimeMs: mtime + Number(changeMtime),
				});
				expect((await db.row(file))?.content, "the stored transcript is the rewritten body").toBe(after);
				const record = await recorded(db, file);
				expect(
					record! >= mark!.position,
					`the rewrite is recorded at or after the mark (record ${record}, position ${mark?.position})`,
				).toBe(true);
				expect(
					await sweepOutcome(db, root, label, pair),
					"the quiet marked sweep keeps both copies of the blob the rewritten body names",
				).toEqual(KEPT);
			},
			ROW_MS,
		);
	}

	for (const replay of [true, false]) {
		// Without the session timestamp this row passes at every commit: it is the control that shows an insert
		// whose session does not move its clock is inside the window at both.
		const what = replay ? "an hour behind the mark" : "the server's (a check: passes without SYSDATE too)";
		test.skipIf(!url)(
			`an insert from a session whose statement clock is ${what} keeps the blob it names`,
			async () => {
				await using db = await openLeaseDb("mysql", url ?? "");
				const store = await db.open({ claims: false });
				resolveSpy = useStore(store);
				const writer = new SQL(db.dsn, { max: 1 });
				try {
					const label = `replay ${replay}`;
					const pair = await blobPair(db, root, label);
					const file = sessionFile(root, `replay-${replay}`);
					const text = escapedTranscript(root, "replay", image(`blob:sha256:${pair.hash}`));
					const backfill = await runGcCommand({ flags: { agentDir: root, backfillRefs: true, apply: true } });
					const mark = await store.blobTier.referencesMark?.();
					expect(
						{
							errors: collectGcErrors(backfill),
							marked: backfill.backfillRefs?.marked,
							paths: await db.paths(),
						},
						"premise: the backfill marked an empty store",
					).toEqual({ errors: [], marked: true, paths: [] });
					const hourAgo = Math.floor(mark!.position / 1000) - 3_600;
					if (replay) await writer.unsafe(`SET SESSION timestamp = ${hourAgo}`);
					const [clock] = (await writer.unsafe("SELECT UNIX_TIMESTAMP(CURRENT_TIMESTAMP(6)) AS now")) as Array<{
						now: unknown;
					}>;
					const session = Number(clock?.now) * 1_000;
					expect(
						mark!.position - session > 59 * 60_000,
						`premise: the writing session's statement clock is ${what} (session ${session}, mark ${mark?.position})`,
					).toBe(replay);
					await writer.unsafe(`INSERT INTO ${db.table} (path, content, mtime_ms, byte_len) VALUES (?, ?, ?, ?)`, [
						file,
						text,
						hourAgo * 1_000,
						Buffer.byteLength(text),
					]);
					const record = await recorded(db, file);
					expect(
						{ refs: await referencedBy(db, file), paths: await db.paths() },
						"premise: the insert wrote the session row and no reference of its own",
					).toEqual({ refs: [], paths: [file] });
					expect(
						mark!.position - record!,
						`the insert is recorded inside the mark's allowance (record ${record}, position ${mark?.position})`,
					).toBeLessThan(ALLOWANCE_MS);
					expect(
						await sweepOutcome(db, root, label, pair),
						"the quiet marked sweep keeps both copies of the blob the inserted transcript names",
					).toEqual(KEPT);
				} finally {
					await writer.end();
				}
			},
			ROW_MS,
		);
	}

	test.skipIf(!url)(
		"a session table missing one trigger of the pair carries no record the store trusts: no mark, and the sweep reads every transcript",
		async () => {
			await using db = await openLeaseDb("mysql", url ?? "");
			const store = await db.open({ claims: false });
			resolveSpy = useStore(store);
			const label = "one trigger";
			const pair = await blobPair(db, root, label);
			const file = sessionFile(root, "half-recorded");
			const { before, after } = rewritePair(pair.hash);
			for (const trigger of (await writeTriggers(db)).filter(each => each.event === "UPDATE")) {
				await db.sql(`DROP TRIGGER ${trigger.name}`);
			}
			expect(
				(await writeTriggers(db)).map(trigger => trigger.event),
				"premise: no trigger of the session table records an UPDATE of a session row",
			).not.toContain("UPDATE");
			const mtime = Date.now() - DAY_MS;
			await partsWrite(db, file, before, mtime);
			await ageWriteRecord(db, file, mtime);
			const initial = await recorded(db, file);
			const backfill = await runGcCommand({ flags: { agentDir: root, backfillRefs: true, apply: true } });
			expect(
				{ errors: collectGcErrors(backfill), marked: backfill.backfillRefs?.marked },
				"the backfill writes no mark while a trigger of the pair is missing",
			).toEqual({ errors: [], marked: false });
			expect(backfill.backfillRefs?.unmarked ?? "", "and says why it wrote none").toContain("record of its writes");
			expect(await store.blobTier.referencesMark?.(), "so a sweep finds no mark to read").toBeUndefined();
			await partsRewrite(db, file, after, mtime);
			expect(await recorded(db, file), "premise: nothing recorded the rewrite").toBe(initial!);
			expect(
				await sweepOutcome(db, root, label, pair),
				"the sweep reads every transcript and keeps both copies of the blob the rewritten body names",
			).toEqual({ ...KEPT, fromReferences: undefined });
		},
		ROW_MS,
	);
});
