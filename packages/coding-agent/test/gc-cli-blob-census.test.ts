/**
 * `omp gc --blobs --apply` on the blob table of `session.storage: sql`. The rows the sweep keeps reach gc's caller in
 * the result, the `--json` output and the text output: the rows it recorded unused for a later run (`marked`), the
 * rows a write claimed meanwhile (`claimed`, a part among them) and the rows whose age the clocks disagree on
 * (`unaged`). A references mark an older build wrote, whose index did not decode the JSON escapes a transcript may
 * spell a reference with, reads as no mark, and the next backfill writes the escaped references and this build's mark.
 * SQLite always; PostgreSQL, MySQL and MariaDB when the lease fixture's URLs name throwaway servers.
 */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { runGcCommand } from "@oh-my-pi/pi-coding-agent/cli/gc-cli";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import * as sessionStorageConfig from "@oh-my-pi/pi-coding-agent/session/session-storage-config";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { getBlobsDir, getSessionsDir } from "@oh-my-pi/pi-utils";
import { hashFor } from "./helpers/gc-blob-fixture";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";
import {
	afterFirst,
	ageBlobCensus,
	DB_NOW,
	LEASE_BACKENDS,
	type LeaseDb,
	openLeaseDb,
	partedBlobFirst,
	reserveWrapped,
	ripenBlobs,
} from "./session/sql-session-lease-fixture";

/** gc's write grace: a blob-table row goes at a run this long after the run that found it unused. */
const GC_GRACE_MS = 5 * 60_000;
const REFS_MARK_PATH = "#omp-refs-complete";
/** The mark an older build's backfill wrote, before its reference index decoded JSON escapes. */
const OLDER_MARK = "0".repeat(64);

let root: string;
let settingsState: SettingsTestState | undefined;
let stdout: string[] = [];
let stdoutSpy: { mockRestore(): void } | undefined;
let resolveSpy: { mockRestore(): void } | undefined;

beforeEach(async () => {
	settingsState = beginSettingsTest();
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gc-census-"));
	// A machine that stored an image has a blob directory; a blob phase that cannot identify one deletes nothing.
	await fs.mkdir(getBlobsDir(root), { recursive: true });
	stdout = [];
	stdoutSpy = spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
		stdout.push(String(chunk));
		return true;
	});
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

const sessionFile = (name: string) =>
	path.join(getSessionsDir(root), "--project--", `2026-12-05T00-00-00-000Z_${name}.jsonl`);

const header = (id: string) =>
	JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-12-05T00:00:00.000Z", cwd: root });

const userLine = (content: string) =>
	`{"type":"message","id":"m1","parentId":null,"timestamp":"2026-12-05T00:00:01.000Z","message":{"role":"user","content":"${content}","timestamp":1}}`;

/** A blob-table row of `label`, stamped `createdMs` (three days ago unless given). */
async function tableBlob(db: LeaseDb, label: string, createdMs = Date.now() - 3 * 86_400_000): Promise<void> {
	await db.sql(
		`INSERT INTO ${db.table}_blobs (sha256, content, byte_len, mime_type, created_ms) VALUES (@1, @2, @3, @4, @5)`,
		[hashFor(label), Buffer.from(label), label.length, "image/png", createdMs],
	);
}

/** A session row written as a writer that keeps its rows itself writes it, whole in the row, with no reference. */
async function directSession(db: LeaseDb, file: string, text: string): Promise<void> {
	await db.sql(`INSERT INTO ${db.table} (path, content, mtime_ms, byte_len) VALUES (@1, @2, @3, @4)`, [
		file,
		text,
		Date.now(),
		Buffer.byteLength(text),
	]);
}

const tableHashes = async (db: LeaseDb) =>
	(await db.sql(`SELECT sha256 FROM ${db.table}_blobs`)).map(row => String(row.sha256)).sort();

function useStore(store: unknown): void {
	resolveSpy?.mockRestore();
	resolveSpy = spyOn(sessionStorageConfig, "resolveSessionStorage").mockResolvedValue(store as never);
}

/** `client`, whose first reading of the database's clock in a sweep reads `shiftMs` ahead (see the sweep's two readings). */
function startReadingAhead(
	client: SqlSessionStorageClient,
	adapter: LeaseDb["adapter"],
	shiftMs: number,
): SqlSessionStorageClient {
	const clock = DB_NOW[adapter];
	const start = `SELECT ${clock} AS now_ms`;
	const exec = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		unsafe: (query, values) =>
			executor.unsafe(query === start ? `SELECT (${clock} + ${shiftMs}) AS now_ms` : query, values),
	});
	return {
		options: client.options,
		unsafe: (query, values) => exec(client).unsafe(query, values),
		transaction: callback => client.transaction(transaction => callback(exec(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, exec),
	};
}

const TEXT_LINES = {
	marked: `blob table kept, recorded unused for a run 5 minutes or more later to delete: 1 rows`,
	claimed: "blob table kept, claimed by a write meanwhile: 1 rows",
	unaged: "blob table kept, age not established by the clocks: 1 rows",
	gone: "blob table, deleted by another collector after this run chose them: 1 rows",
} as const;

// Each count of the rows the sweep did not delete reaches gc's caller, in `--json` and in text:
// - `marked`: an unused row past the grace that no earlier run recorded: the run records it and deletes nothing;
// - `claimed`: a part of an orphaned parted blob that a write stores again after the sweep chose the parent; the parent
//   goes, the part stays (round 12 counted only the candidates a write claimed);
// - `unaged`: a row stamped now, which the sweep's first reading of the database's clock, set 7 minutes ahead, chose,
//   and the reading beside its row keeps;
// - `gone`: an unused row past the grace that another collector deletes after the sweep chose it (round 13 reported
//   it nowhere).
// The text of each count is its own line; the others are absent.
for (const { adapter, url } of LEASE_BACKENDS) {
	for (const kind of ["marked", "claimed", "unaged", "gone"] as const) {
		for (const output of ["json", "text"] as const) {
			test.skipIf(!url || (kind === "claimed" && adapter === "sqlite"))(
				`gc reports a blob-table row the sweep did not delete as ${kind}, in ${output}, on ${adapter}`,
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const limit = 64 * 1024;
					const parted = partedBlobFirst(limit);
					const child = parted.parts[0];
					const writer = await db.open({ claims: false, maxBlobBytes: limit });
					const store = await db.open({
						claims: false,
						wrap: client =>
							kind === "unaged"
								? startReadingAhead(client, adapter, 7 * 60_000)
								: kind === "claimed"
									? afterFirst(client, /\bcreated_ms < /, async () => {
											writer.blobTier.store(child, parted.content.subarray(0, limit), "image/png");
											await writer.drain();
										})
									: kind === "gone"
										? afterFirst(client, /\bcreated_ms < /, async () => {
												await db.sql(`DELETE FROM ${db.table}_blobs WHERE sha256 = @1`, [
													hashFor("orphan"),
												]);
											})
										: client,
					});
					useStore(store);
					await directSession(db, sessionFile("plain"), `${header("plain")}\n${userLine("no blob")}\n`);
					if (kind === "marked" || kind === "gone") await tableBlob(db, "orphan");
					if (kind === "unaged") {
						const [clock] = await db.sql(`SELECT ${DB_NOW[adapter]} AS now_ms`);
						await tableBlob(db, "fresh", Number(clock?.now_ms));
					}
					if (kind === "claimed") {
						writer.blobTier.store(parted.parent, parted.content, "image/png");
						await writer.drain();
						expect(await ripenBlobs(db, GC_GRACE_MS)).toBe(3);
					}
					const result = await runGcCommand({
						flags: { agentDir: root, blobs: true, apply: true, json: output === "json" },
					});
					const printed = stdout.join("");
					const table = result.blobs?.table;
					console.log(
						"GC_CENSUS_REPORT",
						JSON.stringify({ adapter, server: db.server, kind, output, table, printed }),
					);
					const none = { marked: undefined, claimed: undefined, unaged: undefined, gone: undefined };
					expect(result.blobs?.errors).toEqual([]);
					expect({
						marked: table?.marked,
						claimed: table?.claimed,
						unaged: table?.unaged,
						gone: table?.gone,
					}).toEqual({ ...none, [kind]: 1 });
					if (kind === "claimed") expect(await tableHashes(db)).toEqual([child]);
					else if (kind === "gone") expect(await tableHashes(db)).toEqual([]);
					else expect(await tableHashes(db)).toEqual([hashFor(kind === "marked" ? "orphan" : "fresh")]);
					if (output === "json") {
						const report = JSON.parse(printed) as { blobs?: { table?: Record<string, unknown> } };
						expect({
							marked: report.blobs?.table?.marked,
							claimed: report.blobs?.table?.claimed,
							unaged: report.blobs?.table?.unaged,
							gone: report.blobs?.table?.gone,
						}).toEqual({ ...none, [kind]: 1 });
					} else {
						const lines = printed.split("\n").filter(line => /^blob table(?: kept|, deleted)/.test(line));
						expect(lines).toEqual([TEXT_LINES[kind]]);
					}
				},
				60_000,
			);
		}
	}
}

// gc deletes an unused blob-table row at a run 5 minutes or more after the run that recorded it, and not before:
// a run at once after the first keeps it and reports it again.
for (const { adapter, url } of LEASE_BACKENDS) {
	test.skipIf(!url)(
		`gc deletes an unused blob-table row at a run the grace after the one that recorded it, on ${adapter}`,
		async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			useStore(await db.open({ claims: false }));
			await directSession(db, sessionFile("plain"), `${header("plain")}\n${userLine("no blob")}\n`);
			await tableBlob(db, "orphan");
			const run = async () =>
				(await runGcCommand({ flags: { agentDir: root, blobs: true, apply: true } })).blobs?.table;
			const first = await run();
			const second = await run();
			const left = await tableHashes(db);
			const aged = await ageBlobCensus(db, GC_GRACE_MS + 60_000);
			const third = await run();
			console.log(
				"GC_CENSUS_RUNS",
				JSON.stringify({ adapter, server: db.server, first, second, left, aged, third }),
			);
			expect(first).toEqual({ candidates: 1, deleted: 0, bytes: 0, marked: 1 });
			expect(second).toEqual({ candidates: 1, deleted: 0, bytes: 0, marked: 1 });
			expect(left).toEqual([hashFor("orphan")]);
			expect(aged).toBe(1);
			expect(third).toEqual({ candidates: 1, deleted: 1, bytes: "orphan".length });
			expect(await tableHashes(db)).toEqual([]);
		},
	);
}

// The references mark is versioned. An older build's backfill marked the references complete before its index decoded
// the JSON escapes a transcript may spell a reference with, so its references lack one spelled `\u0062lob:sha256:…`.
// This build reads that mark as no mark: gc reads the transcripts, and keeps the blob. The next backfill writes the
// escaped reference and this build's mark in place of the older one, and gc then trusts the references and keeps the
// blob still. Control: this build's own backfill, then the marked sweep. In each, the blob nothing names goes.
for (const { adapter, url } of LEASE_BACKENDS) {
	for (const leg of ["an older build's mark", "this build's backfill"] as const) {
		test.skipIf(!url)(
			`gc keeps a blob a transcript names through an escape after ${leg}, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				useStore(await db.open({ claims: false }));
				for (const label of ["escaped", "plain", "orphan"]) await tableBlob(db, label);
				const escapedLine = userLine(`\\u0062lob:sha256:${hashFor("escaped")}`);
				expect(JSON.parse(escapedLine).message.content).toBe(`blob:sha256:${hashFor("escaped")}`);
				await directSession(db, sessionFile("escaped"), `${header("escaped")}\n${escapedLine}\n`);
				await directSession(
					db,
					sessionFile("plain"),
					`${header("plain")}\n${userLine(`blob:sha256:${hashFor("plain")}`)}\n`,
				);
				const marks = async () =>
					(await db.sql(`SELECT sha256 FROM ${db.table}_refs WHERE path = @1`, [REFS_MARK_PATH])).map(row =>
						String(row.sha256),
					);
				const refsOf = async (name: string) =>
					(await db.sql(`SELECT sha256 FROM ${db.table}_refs WHERE path = @1`, [sessionFile(name)])).map(row =>
						String(row.sha256),
					);
				const backfill = async () =>
					(await runGcCommand({ flags: { agentDir: root, blobs: true, backfillRefs: true } })).blobs?.backfill;
				const sweep = async () => {
					await ripenBlobs(db, GC_GRACE_MS);
					return (await runGcCommand({ flags: { agentDir: root, blobs: true, apply: true } })).blobs;
				};
				let unmarked: Awaited<ReturnType<typeof sweep>>;
				if (leg === "an older build's mark") {
					// As that build's backfill left the table: the plain reference, none for the escaped one, and its mark.
					await db.sql(`INSERT INTO ${db.table}_refs (path, sha256) VALUES (@1, @2)`, [
						sessionFile("plain"),
						hashFor("plain"),
					]);
					await db.sql(`INSERT INTO ${db.table}_refs (path, sha256) VALUES (@1, @2)`, [
						REFS_MARK_PATH,
						OLDER_MARK,
					]);
					unmarked = await sweep();
					expect(unmarked?.fromReferences).toBeUndefined();
					expect(await tableHashes(db)).toEqual([hashFor("escaped"), hashFor("plain")].sort());
				}
				const filled = await backfill();
				const after = { marks: await marks(), escaped: await refsOf("escaped"), plain: await refsOf("plain") };
				const marked = await sweep();
				const left = await tableHashes(db);
				console.log(
					"GC_REFS_MARK",
					JSON.stringify({ adapter, server: db.server, leg, unmarked, filled, after, marked, left }),
				);
				expect(filled).toEqual({ sessions: 2, marked: true });
				expect(after).toEqual({
					marks: [`${"0".repeat(62)}v2`],
					escaped: [hashFor("escaped")],
					plain: [hashFor("plain")],
				});
				expect(marked?.fromReferences).toBe(true);
				expect(marked?.errors).toEqual([]);
				expect(left).toEqual([hashFor("escaped"), hashFor("plain")].sort());
			},
		);
	}
}
