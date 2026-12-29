/**
 * `omp gc` where the session table carries no write record that the database sets (`written_at` and, on SQLite, its
 * two triggers): with a references mark, the sweep refuses and deletes nothing; with no record at the backfill, the
 * backfill writes the references and no mark, and every sweep reads every transcript. MySQL also: a login with no
 * ALTER on a table an earlier build made, and a login with ALTER only through a role (the store does not see a
 * role's grant, adds no record, and so trusts no mark).
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { SQL } from "bun";
import { collectGcErrors, runGcCommand } from "@oh-my-pi/pi-coding-agent/cli/gc-cli";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import * as sessionStorageConfig from "@oh-my-pi/pi-coding-agent/session/session-storage-config";
import type { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { getSessionsDir } from "@oh-my-pi/pi-utils";
import { agedBlob, hashFor } from "./helpers/gc-blob-fixture";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb } from "./session/sql-session-lease-fixture";

const DAY_MS = 86_400_000;

let root: string;
let settingsState: SettingsTestState | undefined;
let stdoutSpy: { mockRestore(): void } | undefined;
let resolveSpy: { mockRestore(): void } | undefined;

beforeEach(async () => {
	settingsState = beginSettingsTest();
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gc-record-absent-"));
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

function sessionFile(name: string): string {
	return path.join(getSessionsDir(root), "--project--", `2026-12-05T00-00-00-000Z_${name}.jsonl`);
}

/** A transcript whose user message is `content`; `escaped` spells its references `\u0062lob:sha256:`. */
function transcript(id: string, content: unknown, escaped = false): string {
	const text = `${[
		JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-12-05T00:00:00.000Z", cwd: root }),
		JSON.stringify({
			type: "message",
			id: "m1",
			parentId: null,
			timestamp: "2026-12-05T00:00:01.000Z",
			message: { role: "user", content, timestamp: 1 },
		}),
	].join("\n")}\n`;
	return escaped ? text.replaceAll("blob:sha256:", "\\u0062lob:sha256:") : text;
}

const image = (data: string) => [{ type: "image", data, mimeType: "image/png" }];

async function tableBlob(db: LeaseDb, label: string): Promise<void> {
	await db.sql(
		`INSERT INTO ${db.table}_blobs (sha256, content, byte_len, mime_type, created_ms) VALUES (@1, @2, @3, @4, @5)`,
		[hashFor(label), Buffer.from(label), label.length, "image/png", Date.now() - 3 * DAY_MS],
	);
}

/** A session row as an older build writes it (no reference row), stored `ageMs` ago. */
async function directSession(db: LeaseDb, file: string, text: string, ageMs: number): Promise<void> {
	await db.sql(`INSERT INTO ${db.table} (path, content, mtime_ms, byte_len) VALUES (@1, @2, @3, @4)`, [
		file,
		text,
		Date.now() - ageMs,
		Buffer.byteLength(text),
	]);
}

async function referencedBy(db: LeaseDb, file: string): Promise<string[]> {
	return (await db.sql(`SELECT sha256 FROM ${db.table}_refs WHERE path = @1`, [file]))
		.map(row => String(row.sha256))
		.sort();
}

async function blobPair(db: LeaseDb, label: string) {
	await tableBlob(db, label);
	await tableBlob(db, `orphan of ${label}`);
	return {
		hash: hashFor(label),
		local: await agedBlob(root, label),
		orphan: await agedBlob(root, `orphan of ${label}`),
	};
}

async function sweep(db: LeaseDb, label: string, pair: { local: string; orphan: string }) {
	const result = await runGcCommand({ flags: { agentDir: root, blobs: true, apply: true } });
	const held = (await db.sql(`SELECT sha256 FROM ${db.table}_blobs`)).map(row => String(row.sha256));
	return {
		fromReferences: result.blobs?.fromReferences,
		errors: result.blobs?.errors,
		namedLocal: await Bun.file(pair.local).exists(),
		namedTable: held.includes(hashFor(label)),
		orphanLocal: await Bun.file(pair.orphan).exists(),
		orphanTable: held.includes(hashFor(`orphan of ${label}`)),
	};
}

function useStore(store: SqlSessionStorage): void {
	resolveSpy?.mockRestore();
	resolveSpy = spyOn(sessionStorageConfig, "resolveSessionStorage").mockResolvedValue(store);
}

/** Whether the session table carries the record: the column and both triggers, on MySQL as on SQLite. */
async function recordPresent(db: LeaseDb): Promise<{ column: boolean; triggers: number }> {
	if (db.adapter === "mysql") {
		const [row] = await db.sql(
			"SELECT count(*) AS n FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = @1 AND column_name = 'written_at'",
			[db.table],
		);
		const [trg] = await db.sql(
			"SELECT count(*) AS n FROM information_schema.triggers WHERE trigger_schema = DATABASE() AND event_object_table = @1",
			[db.table],
		);
		return { column: Number(row?.n) > 0, triggers: Number(trg?.n) };
	}
	const [col] = await db.sql("SELECT count(*) AS n FROM pragma_table_info(@1) WHERE name = 'written_at'", [db.table]);
	const [trg] = await db.sql("SELECT count(*) AS n FROM sqlite_master WHERE type = 'trigger' AND tbl_name = @1", [
		db.table,
	]);
	return { column: Number(col?.n) > 0, triggers: Number(trg?.n) };
}

/**
 * Take the record away as an E9-head table lacks it: the triggers first, then the column on MySQL. A table
 * that keeps the triggers without the column takes no write at all, since the trigger body names
 * `NEW.written_at`; the rollback in docs/session.md drops them in this order for the same reason.
 */
async function dropRecord(db: LeaseDb): Promise<void> {
	if (db.adapter === "mysql") {
		const triggers = await db.sql(
			"SELECT trigger_name AS name FROM information_schema.triggers WHERE trigger_schema = DATABASE() AND event_object_table = @1",
			[db.table],
		);
		for (const row of triggers) await db.sql(`DROP TRIGGER IF EXISTS ${String(row.name)}`);
		await db.sql(`ALTER TABLE ${db.table} DROP COLUMN written_at`);
		return;
	}
	const triggers = await db.sql("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = @1", [db.table]);
	for (const row of triggers) await db.sql(`DROP TRIGGER ${String(row.name)}`);
}

describe("omp gc where the session table carries no write record", () => {
	for (const { adapter, url } of LEASE_BACKENDS) {
		if (adapter === "postgres") continue;

		for (const drop of [false, true]) {
			test.skipIf(!url)(
				`${drop ? "record removed after the mark" : "control, record kept"}: a transcript stored after the mark with a time 6 minutes before it, on ${adapter}`,
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const store = await db.open({ claims: false });
					useStore(store);
					const label = `record ${drop ? "dropped" : "kept"} ${adapter}`;
					const pair = await blobPair(db, label);
					const backfill = await runGcCommand({ flags: { agentDir: root, backfillRefs: true, apply: true } });
					expect(backfill.backfillRefs, "premise: the backfill marked the store").toEqual({
						sessions: 0,
						marked: true,
						errors: [],
					});
					if (drop) await dropRecord(db);
					const file = sessionFile(`late-${drop}`);
					await directSession(db, file, transcript("late", image(`blob:sha256:${pair.hash}`), true), 6 * 60_000);
					const facts = { record: await recordPresent(db), refs: await referencedBy(db, file) };
					const out = await sweep(db, label, pair);
					expect(facts.refs, "premise: no reference row").toEqual([]);
					if (!drop) {
						expect(out).toEqual({
							fromReferences: true,
							errors: [],
							namedLocal: true,
							namedTable: true,
							orphanLocal: false,
							orphanTable: false,
						});
						return;
					}
					expect(facts.record.column && facts.record.triggers === 2, "premise: the record is gone").toBe(false);
					expect(out.errors?.join("\n") ?? "", "the sweep names why it deleted nothing").toMatch(
						/references are marked complete, but .*no written_at column.*no blob was deleted in this run/,
					);
					expect(
						{ ...out, errors: undefined },
						"the sweep deletes nothing, the named blob nor the orphan",
					).toEqual({
						fromReferences: true,
						errors: undefined,
						namedLocal: true,
						namedTable: true,
						orphanLocal: true,
						orphanTable: true,
					});
				},
				60_000,
			);
		}

		test.skipIf(!url)(
			`record removed before the backfill: the backfill writes references and no mark, and the sweep reads every transcript, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const store = await db.open({ claims: false });
				useStore(store);
				await dropRecord(db);
				const label = `record absent at backfill ${adapter}`;
				const pair = await blobPair(db, label);
				const early = sessionFile("early");
				await directSession(db, early, transcript("early", "no image"), DAY_MS);
				const backfill = await runGcCommand({ flags: { agentDir: root, backfillRefs: true, apply: true } });
				const late = sessionFile("late");
				await directSession(db, late, transcript("late", image(`blob:sha256:${pair.hash}`), true), 6 * 60_000);
				const out = await sweep(db, label, pair);
				expect(
					{
						errors: collectGcErrors(backfill),
						marked: backfill.backfillRefs?.marked,
						unmarked: typeof (backfill.backfillRefs as { unmarked?: unknown } | undefined)?.unmarked,
					},
					"premise: the backfill wrote no mark",
				).toEqual({ errors: [], marked: false, unmarked: "string" });
				expect(out, "the unmarked sweep reads the late transcript and keeps its blob").toEqual({
					fromReferences: undefined,
					errors: [],
					namedLocal: true,
					namedTable: true,
					orphanLocal: false,
					orphanTable: false,
				});
			},
			60_000,
		);

		if (adapter !== "mysql") continue;

		for (const via of ["none", "role"] as const) {
			test.skipIf(!url)(
				`a MySQL login with ${via === "none" ? "no ALTER" : "ALTER only through a role"} on an E9-shaped table: no mark, and the sweep reads every transcript`,
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					// The owner makes the tables (the tip's store), then takes the record away: the E9 head's shape.
					await db.open({ claims: false });
					await dropRecord(db);
					const [version] = await db.sql("SELECT VERSION() AS v");
					const maria = String(version?.v).includes("MariaDB");
					const [dbRow] = await db.sql("SELECT DATABASE() AS d");
					const database = String(dbRow?.d);
					const [seen] = await db.sql("SELECT SUBSTRING_INDEX(USER(), '@', -1) AS host");
					const user = `omp_noalter_${process.pid}_${via}`;
					const account = `'${user}'@'${String(seen?.host).replaceAll("'", "''")}'`;
					const role = `omp_alter_role_${process.pid}`;
					const roleName = maria ? role : `'${role}'`;
					const secret = Bun.randomUUIDv7();
					const scratch = `${db.table}_scratch`;
					await db.sql(`DROP USER IF EXISTS ${account}`);
					if (via === "role") await db.sql(`DROP ROLE IF EXISTS ${roleName}`);
					await db.sql(`CREATE USER ${account} IDENTIFIED BY '${secret}'`);
					const agentUrl = new URL(db.dsn);
					agentUrl.username = user;
					agentUrl.password = secret;
					let probeClient: SQL | undefined;
					try {
						await db.sql(`GRANT SELECT, INSERT, UPDATE, DELETE, CREATE ON \`${database}\`.* TO ${account}`);
						if (via === "role") {
							await db.sql(`CREATE ROLE ${roleName}`);
							await db.sql(`GRANT ALTER ON \`${database}\`.* TO ${roleName}`);
							await db.sql(`GRANT ${roleName} TO ${account}`);
							await db.sql(
								maria
									? `SET DEFAULT ROLE ${role} FOR ${account}`
									: `SET DEFAULT ROLE ${roleName} TO ${account}`,
							);
						}
						await db.sql(`CREATE TABLE ${scratch} (id INT PRIMARY KEY)`);
						// Premise: the login's ALTER works exactly as the grant says, on a table that is not the store's.
						probeClient = new SQL(agentUrl.toString(), { max: 1 });
						const alterWorks = await probeClient
							.unsafe(`ALTER TABLE ${scratch} ADD COLUMN probe_x INT`)
							.then(() => true)
							.catch(() => false);
						expect(alterWorks, "premise: the login may ALTER exactly when the role grants it").toBe(
							via === "role",
						);

						const store = await db.open({ dsn: agentUrl.toString(), claims: false });
						useStore(store);
						const afterOpen = await recordPresent(db);
						const label = `mysql login ${via}`;
						const pair = await blobPair(db, label);
						const early = sessionFile(`early-${via}`);
						await directSession(db, early, transcript("early", "no image"), DAY_MS);
						const backfill = await runGcCommand({ flags: { agentDir: root, backfillRefs: true, apply: true } });
						const late = sessionFile(`late-${via}`);
						await directSession(
							db,
							late,
							transcript("late", image(`blob:sha256:${pair.hash}`), true),
							6 * 60_000,
						);
						const out = await sweep(db, label, pair);
						expect(collectGcErrors(backfill), "premise: the backfill ran").toEqual([]);
						expect(
							{ column: afterOpen.column, marked: backfill.backfillRefs?.marked },
							"the store added no record and the backfill wrote no mark",
						).toEqual({ column: false, marked: false });
						expect(out, "the sweep reads the late transcript and keeps its blob").toEqual({
							fromReferences: undefined,
							errors: [],
							namedLocal: true,
							namedTable: true,
							orphanLocal: false,
							orphanTable: false,
						});
					} finally {
						await probeClient?.end();
						await db.sql(`DROP TABLE IF EXISTS ${scratch}`);
						await db.sql(`DROP USER IF EXISTS ${account}`);
						if (via === "role") await db.sql(`DROP ROLE IF EXISTS ${roleName}`);
					}
				},
				60_000,
			);
		}
	}
});

describe("a MySQL-family start that adds written_at while another client holds a transaction on the table", () => {
	/** How long the rows let the start and another client's read take before they count as waiting on the lock. */
	const WAIT_MS = 8_000;

	async function within<T>(promise: Promise<T>, ms: number): Promise<{ done: boolean; value?: T; error?: string }> {
		const settled = promise.then(
			value => ({ done: true, value }),
			(error: unknown) => ({ done: true, error: String(error) }),
		);
		return await Promise.race([settled, Bun.sleep(ms).then(() => ({ done: false }))]);
	}

	const mysql = LEASE_BACKENDS.find(backend => backend.adapter === "mysql");
	for (const columnPresent of [false, true]) {
		test.skipIf(!mysql?.url)(
			`${columnPresent ? "control, the column is there" : "the column is missing (an earlier build's table)"}: neither the start nor another client's read waits on the transaction`,
			async () => {
				await using db = await openLeaseDb("mysql", mysql?.url ?? "");
				await db.open({ claims: false });
				if (!columnPresent) await dropRecord(db);
				await db.sql(`INSERT INTO ${db.table} (path, content, mtime_ms, byte_len) VALUES (@1, @2, @3, @4)`, [
					"/s/a.jsonl",
					"x\n",
					Date.now(),
					2,
				]);
				// A client of any build with a transaction open on the table: a slow write, a client stalled mid-transaction.
				const holder = new SQL(db.dsn, { max: 1 });
				const opened = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const holding = holder.begin(async tx => {
					await tx.unsafe(`SELECT path FROM ${db.table} LIMIT 1`);
					opened.resolve();
					await release.promise;
				});
				holding.catch((error: unknown) => opened.reject(error));
				await opened.promise;
				const other = new SQL(db.dsn, { max: 1 });
				let started: { done: boolean; value?: SqlSessionStorage; error?: string };
				let otherRead: { done: boolean };
				try {
					started = await within(db.open({ claims: false }), WAIT_MS);
					otherRead = await within(other.unsafe(`SELECT count(*) AS n FROM ${db.table}`), WAIT_MS);
				} finally {
					release.resolve();
					await holding;
					await holder.end();
					await other.end();
				}
				expect(
					{ startWaited: !started.done, startError: started.error, otherReadWaited: !otherRead.done },
					"neither the start nor another client's read waits on the open transaction",
				).toEqual({ startWaited: false, startError: undefined, otherReadWaited: false });
				// Where the start could not add the record in its bound, it runs without it: no write position, so
				// no backfill marks the store.
				expect(
					{
						column: (await recordPresent(db)).column,
						position: await started.value?.blobTier.writePosition?.(),
					},
					"the start that met the lock runs without the record",
				).toEqual(
					columnPresent ? { column: true, position: expect.any(Number) } : { column: false, position: undefined },
				);
				// The next start, with no transaction holding the table, adds it.
				await db.open({ claims: false });
				expect((await recordPresent(db)).column, "a later start adds the record").toBe(true);
			},
			120_000,
		);
	}
});
