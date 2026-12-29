/**
 * `omp gc` under `session.storage: sql` and the time the references mark records. The mark holds the time the
 * backfill started; a marked sweep reads every stored transcript written since (less five minutes of clock skew),
 * so a writer that writes the references its own rule finds, or none (an older build's, a title update), loses no
 * blob, and it keeps every blob row the table took since, whose blob the backfill could not reference.
 * `--backfill-refs` without `--blobs` is a phase of its own that deletes nothing, and a dry run makes no database
 * file, table or row. SQLite always; PostgreSQL and MySQL when `OMP_TEST_SQL_POSTGRES_URL` and
 * `OMP_TEST_SQL_MYSQL_URL` name throwaway databases.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { SQL } from "bun";
import { collectGcErrors, type GcResult, runGcCommand } from "@oh-my-pi/pi-coding-agent/cli/gc-cli";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import * as sessionStorageConfig from "@oh-my-pi/pi-coding-agent/session/session-storage-config";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { getBlobsDir, getSessionsDir } from "@oh-my-pi/pi-utils";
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
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gc-since-mark-"));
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

function transcript(id: string, content: unknown): string {
	return `${[
		JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-12-05T00:00:00.000Z", cwd: root }),
		JSON.stringify({
			type: "message",
			id: "m1",
			parentId: null,
			timestamp: "2026-12-05T00:00:01.000Z",
			message: { role: "user", content, timestamp: 1 },
		}),
	].join("\n")}\n`;
}

/** A blob-table row of `label`, created `ageMs` ago (three days by default). */
async function tableBlob(db: LeaseDb, label: string, ageMs = 3 * DAY_MS): Promise<void> {
	await db.sql(
		`INSERT INTO ${db.table}_blobs (sha256, content, byte_len, mime_type, created_ms) VALUES (@1, @2, @3, @4, @5)`,
		[hashFor(label), Buffer.from(label), label.length, "image/png", Date.now() - ageMs],
	);
}

/**
 * A session row written as a writer that keeps its rows itself writes it, whole in the row, with no part, stored
 * `ageMs` ago, and the references that writer's own rule found (`refs`).
 */
async function directSession(
	db: LeaseDb,
	file: string,
	text: string,
	{ ageMs = 0, refs = [] }: { ageMs?: number; refs?: string[] } = {},
): Promise<void> {
	await db.sql(`INSERT INTO ${db.table} (path, content, mtime_ms, byte_len) VALUES (@1, @2, @3, @4)`, [
		file,
		text,
		Date.now() - ageMs,
		Buffer.byteLength(text),
	]);
	for (const hash of refs) {
		await db.sql(`INSERT INTO ${db.table}_refs (path, sha256) VALUES (@1, @2)`, [file, hash]);
	}
}

/**
 * Set the database's record of when `file` was written to `ageMs` ago: on SQLite and MySQL the `written_at` column
 * (an update that sets the column itself fires neither SQLite's triggers nor MySQL's `ON UPDATE`). PostgreSQL's
 * record is the row version's transaction, which comes before a backfill that starts later: there this does nothing.
 */
async function writtenAgo(db: LeaseDb, file: string, ageMs: number): Promise<void> {
	if (db.adapter === "postgres") return;
	const value = db.adapter === "mysql" ? "FROM_UNIXTIME(@1 / 1000)" : "@1";
	await db.sql(`UPDATE ${db.table} SET written_at = ${value} WHERE path = @2`, [Date.now() - ageMs, file]);
}

async function tableHashes(db: LeaseDb): Promise<string[]> {
	return (await db.sql(`SELECT sha256 FROM ${db.table}_blobs`)).map(row => String(row.sha256)).sort();
}

async function referencedBy(db: LeaseDb, file: string): Promise<string[]> {
	return (await db.sql(`SELECT sha256 FROM ${db.table}_refs WHERE path = @1`, [file]))
		.map(row => String(row.sha256))
		.sort();
}

async function present(file: string): Promise<boolean> {
	return Bun.file(file).exists();
}

/** The store gc resolves for `session.storage: sql`, with every row loaded. */
async function gcStore(db: LeaseDb): Promise<SqlSessionStorage> {
	const store = await db.open({ claims: false });
	resolveSpy?.mockRestore();
	resolveSpy = spyOn(sessionStorageConfig, "resolveSessionStorage").mockResolvedValue(store);
	return store;
}

/** `omp gc --blobs --backfill-refs --apply`, the backfill and the sweep, as both builds take it. */
function backfillApplied(): Promise<GcResult> {
	return runGcCommand({ flags: { agentDir: root, blobs: true, backfillRefs: true, apply: true } });
}

/** A label whose hash ends in `b`, the head of a chained pair: its last digit starts the next reference. */
function chainHead(name: string): string {
	let seed = 0;
	while (!hashFor(`${name} ${seed}`).endsWith("b")) seed++;
	return `${name} ${seed}`;
}

const image = (data: string) => [{ type: "image", data, mimeType: "image/png" }];

describe("omp gc and the time the references mark records", () => {
	for (const { adapter, url } of LEASE_BACKENDS) {
		// A writer that writes the references its own rule finds: one of the build before the shared rule saw no
		// escaped reference and only the head of a chained pair. Its write comes after the mark.
		for (const spelling of ["escaped", "chained"] as const) {
			test.skipIf(!url)(
				`a marked sweep reads a transcript an older writer wrote since the mark, and keeps its ${spelling} blobs, on ${adapter}`,
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const store = await gcStore(db);
					const backfill = await backfillApplied();
					expect(backfill.blobs?.backfill).toEqual({ sessions: 0, marked: true });

					const labels = spelling === "escaped" ? [`${spelling}-only`] : [chainHead("older-head"), "older-next"];
					for (const label of labels) await tableBlob(db, label);
					const local = await Promise.all(labels.map(label => agedBlob(root, label)));
					const file = sessionFile(`older-${spelling}`);
					const [head, next] = labels.map(hashFor);
					const text =
						spelling === "escaped"
							? transcript("older", image(`blob:sha256:${head}`)).replace("blob:sha256:", "\\u0062lob:sha256:")
							: transcript("older", `see blob:sha256:${head!.slice(0, 63)}blob:sha256:${next} end`);
					// The premise: the older writer's references, which miss what the shared rule finds.
					await directSession(db, file, text, { refs: spelling === "escaped" ? [] : [head!] });
					expect(await referencedBy(db, file)).toEqual(spelling === "escaped" ? [] : [head!]);

					const readChunks = spyOn(store, "readChunks");
					const result = await runGcCommand({ flags: { agentDir: root, blobs: true, apply: true } });

					expect(result.blobs).toMatchObject({ fromReferences: true, errors: [] });
					expect(readChunks.mock.calls.map(call => call[0])).toContain(file);
					expect({
						local: await Promise.all(local.map(present)),
						table: await tableHashes(db),
					}).toEqual({ local: labels.map(() => true), table: labels.map(hashFor).sort() });
				},
			);
		}

		// The write record of SQLite and MySQL is the database's clock, which can step back further than its
		// allowance: an older writer's transcript written since the mark then looks older than it to the record, and
		// the writer's stored time still makes the marked sweep read it. PostgreSQL's record is a transaction id.
		test.skipIf(!url || adapter === "postgres")(
			`a transcript an older writer wrote since the mark, recorded by the database's clock before it: the marked sweep reads it by its stored time, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const store = await gcStore(db);
				const backfill = await backfillApplied();
				expect(backfill.blobs?.backfill).toEqual({ sessions: 0, marked: true });
				await tableBlob(db, "stepped");
				const local = await agedBlob(root, "stepped");
				const file = sessionFile("stepped");
				await directSession(db, file, transcript("stepped", image(`blob:sha256:${hashFor("stepped")}`)));
				// The database's clock a day behind at the write: before the mark's position by more than the allowance.
				await writtenAgo(db, file, DAY_MS);

				const readChunks = spyOn(store, "readChunks");
				const result = await runGcCommand({ flags: { agentDir: root, blobs: true, apply: true } });

				expect(result.blobs).toMatchObject({ fromReferences: true, errors: [] });
				expect(readChunks.mock.calls.map(call => call[0])).toContain(file);
				expect({ local: await present(local), table: await tableHashes(db) }).toEqual({
					local: true,
					table: [hashFor("stepped")],
				});
			},
		);

		// The table can take a blob after the backfill read the transcript naming it (a write-back, an import): the
		// backfill wrote no reference for it, and the transcript, older than the mark by its stored time and by the
		// database's record of its write, is not read again.
		test.skipIf(!url)(
			`a marked sweep keeps a blob row the table took since the mark, and its local file, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				await gcStore(db);
				const file = sessionFile("late");
				await directSession(db, file, transcript("late", image(`blob:sha256:${hashFor("late")}`)), {
					ageMs: 4 * DAY_MS,
				});
				await writtenAgo(db, file, 4 * DAY_MS);
				const local = await agedBlob(root, "late");
				await tableBlob(db, "orphan", 3 * DAY_MS);
				const orphan = await agedBlob(root, "orphan");
				// The backfill ran three days ago, while the table lacked the blob: it references nothing.
				const clock = spyOn(Date, "now").mockReturnValue(Date.now() - 3 * DAY_MS);
				let backfill: GcResult;
				try {
					backfill = await backfillApplied();
				} finally {
					clock.mockRestore();
				}
				expect(backfill.blobs?.backfill).toEqual({ sessions: 1, marked: true });
				expect(await referencedBy(db, file)).toEqual([]);
				// A day ago the blob reached the table.
				await db.sql(`DELETE FROM ${db.table}_blobs WHERE sha256 = @1`, [hashFor("orphan")]);
				await tableBlob(db, "orphan", 3 * DAY_MS + 600_000);
				await tableBlob(db, "late", DAY_MS);

				const result = await runGcCommand({ flags: { agentDir: root, blobs: true, apply: true } });

				expect(result.blobs).toMatchObject({ fromReferences: true, errors: [] });
				// The control: a row older than the mark that no reference names goes, with its local file.
				expect({
					local: await present(local),
					orphan: await present(orphan),
					table: await tableHashes(db),
				}).toEqual({ local: true, orphan: false, table: [hashFor("late")] });
			},
		);

		// A title update writes no reference; it sets the row's time, so a marked sweep reads the transcript.
		test.skipIf(!url)(
			`a title set since the mark: the marked and the reading sweep judge its blob alike, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const store = await gcStore(db);
				const file = sessionFile("titled");
				await store.writeText(file, transcript("titled", "no blob"));
				await store.drain();
				const backfill = await backfillApplied();
				expect(backfill.blobs?.backfill).toEqual({ sessions: 0, marked: true });
				await tableBlob(db, "titled");
				const local = await agedBlob(root, "titled");
				await store.updateSessionTitle(file, {
					title: `see blob:sha256:${hashFor("titled")}`,
					source: "user",
					updatedAt: new Date().toISOString(),
				});
				await store.drain();

				const reading = await runGcCommand({ flags: { agentDir: root, blobs: true, backfillRefs: true } });
				const marked = await runGcCommand({ flags: { agentDir: root, blobs: true } });

				const judged = (result: GcResult) => ({
					wouldDelete: result.blobs?.wouldDelete,
					table: result.blobs?.table?.candidates,
				});
				expect(marked.blobs?.fromReferences).toBe(true);
				expect(reading.blobs?.fromReferences).toBeUndefined();
				expect({ reading: judged(reading), local: await present(local) }).toEqual({
					reading: { wouldDelete: 0, table: 0 },
					local: true,
				});
				expect(judged(marked)).toEqual(judged(reading));
			},
		);

		test.skipIf(!url)(
			`--backfill-refs --apply without --blobs writes the references and the mark and deletes nothing, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				await gcStore(db);
				const file = sessionFile("older");
				await tableBlob(db, "older");
				await directSession(db, file, transcript("older", `blob:sha256:${hashFor("older")}`));
				await tableBlob(db, "orphan");
				const orphan = await agedBlob(root, "orphan");

				const result = await runGcCommand({ flags: { agentDir: root, backfillRefs: true, apply: true } });

				expect({
					errors: collectGcErrors(result),
					backfill: result.backfillRefs,
					blobs: result.blobs,
					warnings: result.warnings ?? [],
					references: await referencedBy(db, file),
					marks: (await db.sql(`SELECT sha256 FROM ${db.table}_refs WHERE path = @1`, ["#omp-refs-complete"]))
						.length,
					orphan: await present(orphan),
					table: await tableHashes(db),
				}).toEqual({
					errors: [],
					backfill: { sessions: 1, marked: true, errors: [] },
					blobs: undefined,
					warnings: [],
					references: [hashFor("older")],
					marks: 1,
					orphan: true,
					table: [hashFor("older"), hashFor("orphan")].sort(),
				});
			},
		);

		test.skipIf(!url)(`--backfill-refs --apply with gc.blobs configured runs no sweep, on ${adapter}`, async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			await gcStore(db);
			await Bun.write(path.join(root, "config.yml"), JSON.stringify({ gc: { blobs: true } }));
			const file = sessionFile("older");
			await tableBlob(db, "older");
			await directSession(db, file, transcript("older", `blob:sha256:${hashFor("older")}`));
			await tableBlob(db, "orphan");
			const orphan = await agedBlob(root, "orphan");

			const result = await runGcCommand({ flags: { agentDir: root, backfillRefs: true, apply: true } });

			expect({
				errors: collectGcErrors(result),
				blobs: result.blobs,
				orphan: await present(orphan),
				table: await tableHashes(db),
				references: await referencedBy(db, file),
			}).toEqual({
				errors: [],
				blobs: undefined,
				orphan: true,
				table: [hashFor("older"), hashFor("orphan")].sort(),
				references: [hashFor("older")],
			});
		});

		// A dry run opens the store to make nothing: no SQLite file, no table, so no row and no mark.
		test.skipIf(!url)(
			`a dry run against fresh SQL storage makes no database file or table, on ${adapter}`,
			async () => {
				const database = `omp_gc_dry_${process.pid}_${Date.now() % 100_000}`;
				const sqliteFile = path.join(root, "fresh.db");
				const admin = adapter === "sqlite" ? undefined : new SQL(url!, { max: 1 });
				let createdDb = false;
				const env = ["OMP_SESSION_STORAGE", "OMP_SESSION_SQL_DSN_FILE", "OMP_SESSION_SQL_CREATE_TABLE"] as const;
				const before = env.map(key => process.env[key]);
				try {
					if (admin) {
						await admin.unsafe(`CREATE DATABASE ${database}`);
						createdDb = true;
					}
					const privateUrl = admin ? new URL(url!) : undefined;
					if (privateUrl) privateUrl.pathname = `/${database}`;
					const dsn = privateUrl?.toString() ?? `sqlite://${sqliteFile}`;
					const tables = async (): Promise<string[]> => {
						if (!admin) return (await Bun.file(sqliteFile).exists()) ? ["SQLite database file"] : [];
						const inspect = new SQL(dsn, { max: 1 });
						try {
							const query =
								adapter === "postgres"
									? "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name"
									: "SELECT table_name FROM information_schema.tables WHERE table_schema = DATABASE() ORDER BY table_name";
							return (await inspect.unsafe(query)).map((row: Record<string, unknown>) =>
								String(row.table_name ?? row.TABLE_NAME),
							);
						} finally {
							await inspect.end();
						}
					};
					const dsnFile = path.join(root, "connection-url");
					await Bun.write(dsnFile, dsn);
					expect(await tables()).toEqual([]);
					process.env.OMP_SESSION_STORAGE = "sql";
					process.env.OMP_SESSION_SQL_DSN_FILE = dsnFile;
					delete process.env.OMP_SESSION_SQL_CREATE_TABLE;
					// The premise: the agent directory gc sweeps has a blob directory, as one in use does.
					await fs.mkdir(getBlobsDir(root), { recursive: true });

					const result = await runGcCommand({ flags: { agentDir: root, blobs: true, backfillRefs: true } });

					expect(result.blobs).toMatchObject({
						errors: [],
						backfill: { sessions: 0, marked: false, dryRun: true },
					});
					expect(await tables(), "database state after the dry run").toEqual([]);
				} finally {
					for (const [index, key] of env.entries()) {
						if (before[index] === undefined) delete process.env[key];
						else process.env[key] = before[index];
					}
					if (admin) {
						try {
							if (createdDb) {
								await admin.unsafe(`DROP DATABASE ${database}${adapter === "postgres" ? " WITH (FORCE)" : ""}`);
							}
						} finally {
							await admin.end();
						}
					}
				}
			},
		);
	}

	test("--backfill-refs under file session storage is refused, and the run fails", async () => {
		resolveSpy = spyOn(sessionStorageConfig, "resolveSessionStorage").mockResolvedValue(new FileSessionStorage());
		const result = await runGcCommand({ flags: { agentDir: root, backfillRefs: true, apply: true } });
		expect(result.refused).toEqual([expect.objectContaining({ phase: "backfill-refs", requested: true })]);
		expect(collectGcErrors(result)).toEqual([expect.stringMatching(/^backfill-refs: /)]);
	});
});
