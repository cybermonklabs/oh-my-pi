/**
 * `omp gc --blobs` under `session.storage: sql` once a full backfill (`--backfill-refs`) wrote every
 * stored session's blob references and its mark: the sweep takes the blobs stored sessions name from
 * the references table and reads no transcript. It deletes no blob a stored session names (an Oh My Pi
 * transcript's, one whose writer wrote its own reference, as Legion's import does, one of a session
 * another process holds while the backfill runs), keeps a local blob file the blob table does not hold,
 * and otherwise deletes what the reading sweep deletes. Without the mark it reads every transcript, as
 * before. Either way it first loads every stored session's path, size and time once, also into a store
 * that had loaded only one directory, before it judges a blob unused. SQLite always; PostgreSQL and MySQL
 * when `OMP_TEST_SQL_POSTGRES_URL` and `OMP_TEST_SQL_MYSQL_URL` name throwaway databases.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { runGcCommand } from "@oh-my-pi/pi-coding-agent/cli/gc-cli";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import * as sessionStorageConfig from "@oh-my-pi/pi-coding-agent/session/session-storage-config";
import type { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { getSessionsDir } from "@oh-my-pi/pi-utils";
import { agedBlob, hashFor } from "./helpers/gc-blob-fixture";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb, ripenBlobs, STILL } from "./session/sql-session-lease-fixture";
import { recordingClient, type SentStatement } from "./session/sql-statement-recorder";

let root: string;
let settingsState: SettingsTestState | undefined;
let stdoutSpy: { mockRestore(): void } | undefined;
let resolveSpy: { mockRestore(): void } | undefined;

beforeEach(async () => {
	settingsState = beginSettingsTest();
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gc-marked-"));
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

function transcript(id: string, text: string): string {
	return `${[
		JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-12-05T00:00:00.000Z", cwd: root }),
		JSON.stringify({
			type: "message",
			id: "m1",
			parentId: null,
			timestamp: "2026-12-05T00:00:01.000Z",
			message: { role: "user", content: text, timestamp: 1 },
		}),
	].join("\n")}\n`;
}

const localBlob = (label: string): Promise<string> => agedBlob(root, label);

/** A blob-table row of `label`, three days old. */
async function tableBlob(db: LeaseDb, label: string): Promise<void> {
	await db.sql(
		`INSERT INTO ${db.table}_blobs (sha256, content, byte_len, mime_type, created_ms) VALUES (@1, @2, @3, @4, @5)`,
		[hashFor(label), Buffer.from(label), label.length, "image/png", Date.now() - 3 * 86_400_000],
	);
}

/** A session row written as a writer that keeps its rows itself writes it, whole in the row, with no part. */
async function directSession(db: LeaseDb, file: string, text: string): Promise<void> {
	await db.sql(`INSERT INTO ${db.table} (path, content, mtime_ms, byte_len) VALUES (@1, @2, @3, @4)`, [
		file,
		text,
		Date.now(),
		Buffer.byteLength(text),
	]);
}

/** gc's write grace: a blob-table row goes at a run this long after the run that found it unused. */
const GC_GRACE_MS = 5 * 60_000;

async function tableHashes(db: LeaseDb): Promise<string[]> {
	return (await db.sql(`SELECT sha256 FROM ${db.table}_blobs`)).map(row => String(row.sha256)).sort();
}

async function referencedBy(db: LeaseDb, file: string): Promise<string[]> {
	return (await db.sql(`SELECT sha256 FROM ${db.table}_refs WHERE path = @1`, [file])).map(row => String(row.sha256));
}

async function present(file: string): Promise<boolean> {
	return Bun.file(file).exists();
}

/** A store's read of every session row's path, size and time: its whole refresh, which reads no transcript. */
const WHOLE_LOAD = /^SELECT path, mtime_ms, byte_len FROM \S+$/;

/**
 * The store gc resolves for `session.storage: sql`, recording its statements in `sent`; with `claims`, one
 * that claims sessions, as the CLI builds it; with `loaded`, one that has loaded only the sessions under that
 * directory, where it otherwise has loaded every row.
 */
async function gcStore(
	db: LeaseDb,
	sent: SentStatement[],
	{ claims = false, loaded }: { claims?: boolean; loaded?: string } = {},
): Promise<SqlSessionStorage> {
	const store = await db.open({ claims, load: loaded === undefined, wrap: client => recordingClient(client, sent) });
	if (loaded !== undefined) await store.refresh({ dirs: [loaded] });
	resolveSpy?.mockRestore();
	resolveSpy = spyOn(sessionStorageConfig, "resolveSessionStorage").mockResolvedValue(store);
	return store;
}

describe("omp gc --blobs with the references marked complete", () => {
	for (const { adapter, url } of LEASE_BACKENDS) {
		test.skipIf(!url)(
			`after the mark reads no transcript, keeps every blob a stored session names and local files the table lacks, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const sent: SentStatement[] = [];
				const store = await gcStore(db, sent);
				// Before the mark: a session an older build wrote, with no reference of its blob, and one Oh My Pi wrote.
				await tableBlob(db, "older");
				const older = await localBlob("older");
				await directSession(db, sessionFile("older"), transcript("older", `blob:sha256:${hashFor("older")}`));
				store.blobTier.store(hashFor("omp-before"), Buffer.from("omp-before"), "image/png");
				await store.drain();
				await store.writeText(
					sessionFile("omp-before"),
					transcript("omp-before", `blob:sha256:${hashFor("omp-before")}`),
				);
				await store.drain();

				const backfill = await runGcCommand({ flags: { agentDir: root, blobs: true, backfillRefs: true } });
				expect(backfill.blobs?.backfill).toEqual({ sessions: 2, marked: true });
				expect(backfill.blobs?.fromReferences).toBeUndefined();

				// After the mark: a session whose writer wrote its row and reference itself (as Legion's import does),
				await tableBlob(db, "imported");
				const imported = await localBlob("imported");
				await directSession(
					db,
					sessionFile("imported"),
					transcript("imported", `blob:sha256:${hashFor("imported")}`),
				);
				await db.sql(`INSERT INTO ${db.table}_refs (path, sha256) VALUES (@1, @2)`, [
					sessionFile("imported"),
					hashFor("imported"),
				]);
				// one Oh My Pi wrote, one naming a blob held only on this disk,
				store.blobTier.store(hashFor("omp-after"), Buffer.from("omp-after"), "image/png");
				await store.drain();
				const ompAfter = await localBlob("omp-after");
				await store.writeText(
					sessionFile("omp-after"),
					transcript("omp-after", `blob:sha256:${hashFor("omp-after")}`),
				);
				const diskOnly = await localBlob("disk-only");
				await store.writeText(
					sessionFile("disk-only"),
					transcript("disk-only", `blob:sha256:${hashFor("disk-only")}`),
				);
				await store.drain();
				// a local file nothing names that the table does not hold, and a blob nothing names that it does.
				const loose = await localBlob("loose");
				await tableBlob(db, "orphan");
				const orphan = await localBlob("orphan");

				// As a run of gc found every row unused long enough ago, so that this run deletes the unused ones.
				await ripenBlobs(db, GC_GRACE_MS);
				sent.length = 0;
				const readChunks = spyOn(store, "readChunks");
				const readText = spyOn(store, "readText");
				const result = await runGcCommand({ flags: { agentDir: root, blobs: true, apply: true } });

				expect(result.blobs).toMatchObject({ fromReferences: true, errors: [] });
				expect(readChunks).not.toHaveBeenCalled();
				expect(readText).not.toHaveBeenCalled();
				expect(sent.filter(statement => statement.sql.includes(`${db.table}_parts`))).toEqual([]);
				expect({
					older: await present(older),
					imported: await present(imported),
					ompAfter: await present(ompAfter),
					diskOnly: await present(diskOnly),
					loose: await present(loose),
					orphan: await present(orphan),
				}).toEqual({ older: true, imported: true, ompAfter: true, diskOnly: true, loose: true, orphan: false });
				expect(await tableHashes(db)).toEqual(
					[hashFor("older"), hashFor("omp-before"), hashFor("imported"), hashFor("omp-after")].sort(),
				);
			},
		);

		test.skipIf(!url)(`without the mark reads every transcript, as before, on ${adapter}`, async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const sent: SentStatement[] = [];
			const store = await gcStore(db, sent);
			const diskOnly = await localBlob("disk-only");
			await store.writeText(
				sessionFile("disk-only"),
				transcript("disk-only", `blob:sha256:${hashFor("disk-only")}`),
			);
			await store.writeText(sessionFile("plain"), transcript("plain", "no blob"));
			await store.drain();
			const loose = await localBlob("loose");
			await tableBlob(db, "orphan");
			const orphan = await localBlob("orphan");

			await ripenBlobs(db, GC_GRACE_MS);
			const readChunks = spyOn(store, "readChunks");
			const result = await runGcCommand({ flags: { agentDir: root, blobs: true, apply: true } });

			expect(result.blobs?.fromReferences).toBeUndefined();
			expect(result.blobs?.errors).toEqual([]);
			expect(new Set(readChunks.mock.calls.map(call => call[0]))).toEqual(
				new Set([sessionFile("disk-only"), sessionFile("plain")]),
			);
			// The reading sweep keeps what a transcript names, and deletes an unnamed local file the table lacks.
			expect({
				diskOnly: await present(diskOnly),
				loose: await present(loose),
				orphan: await present(orphan),
			}).toEqual({ diskOnly: true, loose: false, orphan: false });
			expect(await tableHashes(db)).toEqual([]);
		});

		// Before the backfill, a stored transcript's text is the only record of the blobs it names, and gc's census
		// reads the references from each line as JSON: JSON may spell any character of a string as a `\u` escape, so a
		// census of the raw text alone missed a reference spelled `\u0062lob:sha256:…`, and the sweep deleted a blob a
		// valid transcript names. A line that is not JSON keeps every blob its text names, spelled or escaped, and is
		// reported (`unparsed`), not counted as naming nothing. Controls: a plain spelling is kept, and a blob nothing
		// names goes, from the table and from this disk.
		test.skipIf(!url)(
			`an unmarked sweep keeps a blob a transcript names through a JSON escape, and reports a line that is not JSON, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				await gcStore(db, []);
				const labels = ["escaped", "plain", "broken", "orphan"] as const;
				const local: Record<string, string> = {};
				for (const label of labels) {
					await tableBlob(db, label);
					local[label] = await localBlob(label);
				}
				const escape = (text: string) => text.replace("blob:sha256:", "\\u0062lob:sha256:");
				const escaped = escape(transcript("escaped", `blob:sha256:${hashFor("escaped")}`));
				const plain = transcript("plain", `blob:sha256:${hashFor("plain")}`);
				const header = transcript("broken", "").split("\n")[0];
				const broken = `${header}\n${escape(`{"type":"message","id":"m1","data":"blob:sha256:${hashFor("broken")}"`)}\n`;
				const files = {
					escaped: sessionFile("escaped"),
					plain: sessionFile("plain"),
					broken: sessionFile("broken"),
				};
				await directSession(db, files.escaped, escaped);
				await directSession(db, files.plain, plain);
				await directSession(db, files.broken, broken);
				// The premise: the escaped line is JSON whose string names the blob, its text does not spell the name,
				// and no reference row records any of the three.
				expect(escaped).not.toContain(`blob:sha256:${hashFor("escaped")}`);
				expect(JSON.parse(escaped.split("\n")[1] ?? "").message.content).toBe(`blob:sha256:${hashFor("escaped")}`);
				expect(await db.sql(`SELECT sha256 FROM ${db.table}_refs`)).toEqual([]);

				await ripenBlobs(db, GC_GRACE_MS);
				const result = await runGcCommand({ flags: { agentDir: root, blobs: true, apply: true } });

				expect(result.blobs?.fromReferences).toBeUndefined();
				expect(result.blobs?.errors).toEqual([]);
				expect(result.blobs?.unparsed).toEqual([
					`${files.broken}: 1 line is not JSON; the blobs their text names are kept`,
				]);
				expect(result.blobs?.table?.deleted).toBe(1);
				expect(await tableHashes(db)).toEqual([hashFor("escaped"), hashFor("plain"), hashFor("broken")].sort());
				const kept: Record<string, boolean> = {};
				for (const label of labels) kept[label] = await present(local[label] ?? "");
				expect(kept).toEqual({ escaped: true, plain: true, broken: true, orphan: false });
				expect({
					escaped: (await db.row(files.escaped))?.content,
					plain: (await db.row(files.plain))?.content,
					broken: (await db.row(files.broken))?.content,
				}).toEqual({ escaped, plain, broken });
			},
		);

		for (const marked of [true, false]) {
			test.skipIf(!url)(
				`${marked ? "a marked" : "an unmarked"} sweep of a store that loaded one directory loads every row first, keeps a blob named outside it and deletes the orphan, on ${adapter}`,
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const seeder = await gcStore(db, []);
					const aDir = path.join(getSessionsDir(root), "--scope-a--");
					const aFile = path.join(aDir, "2026-12-05T00-00-00-000Z_a.jsonl");
					const bFile = path.join(getSessionsDir(root), "--scope-b--", "2026-12-05T00-00-00-000Z_b.jsonl");
					await tableBlob(db, "scope-a");
					await tableBlob(db, "scope-b");
					await tableBlob(db, "orphan");
					const local = {
						a: await localBlob("scope-a"),
						b: await localBlob("scope-b"),
						orphan: await localBlob("orphan"),
					};
					await seeder.writeText(aFile, transcript("a", `blob:sha256:${hashFor("scope-a")}`));
					await seeder.writeText(bFile, transcript("b", `blob:sha256:${hashFor("scope-b")}`));
					await seeder.drain();
					if (marked) {
						const backfill = await runGcCommand({ flags: { agentDir: root, blobs: true, backfillRefs: true } });
						expect(backfill.blobs?.backfill).toEqual({ sessions: 2, marked: true });
					}

					const sent: SentStatement[] = [];
					const store = await gcStore(db, sent, { loaded: aDir });
					// The premise: the store gc receives has loaded directory A and nothing of B.
					expect({ a: store.isLoaded(aFile), b: store.isLoaded(bFile) }).toEqual({ a: true, b: false });
					await ripenBlobs(db, GC_GRACE_MS);
					sent.length = 0;
					const readChunks = spyOn(store, "readChunks");
					const readText = spyOn(store, "readText");
					const result = await runGcCommand({ flags: { agentDir: root, blobs: true, apply: true } });

					expect(result.blobs?.errors).toEqual([]);
					expect(result.blobs?.fromReferences).toBe(marked ? true : undefined);
					// One whole load, before gc's first statement on the blob table or on a transcript's parts.
					const wholeLoads = sent.flatMap((statement, at) => (WHOLE_LOAD.test(statement.sql) ? [at] : []));
					const firstDecision = sent.findIndex(
						({ sql }) => sql.includes(`${db.table}_blobs`) || sql.includes(`${db.table}_parts`),
					);
					expect(wholeLoads).toHaveLength(1);
					expect(firstDecision).toBeGreaterThan(wholeLoads[0]);
					// That load listed B, which the store had not loaded.
					expect(store.listAllSync().sort()).toEqual([aFile, bFile].sort());
					// Marked, gc reads no transcript; unmarked, it reads every stored one, B's too.
					expect({
						transcripts: new Set(readChunks.mock.calls.map(call => call[0])),
						readText: readText.mock.calls.length,
						partReads: sent.some(({ sql }) => sql.includes(`${db.table}_parts`)),
					}).toEqual({ transcripts: new Set(marked ? [] : [aFile, bFile]), readText: 0, partReads: !marked });
					// B's blob stays on disk and in the table; the orphan goes from both.
					expect({
						a: await present(local.a),
						b: await present(local.b),
						orphan: await present(local.orphan),
					}).toEqual({ a: true, b: true, orphan: false });
					expect(await tableHashes(db)).toEqual([hashFor("scope-a"), hashFor("scope-b")].sort());
				},
			);
		}

		test.skipIf(!url || adapter === "sqlite")(
			`writes the references of a session another process holds, so the marked gc keeps its blob, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				await gcStore(db, [], { claims: true });
				// A session an older build wrote, with no reference of its blob, held by a live writer elsewhere.
				const id = "01a1f600-0000-7000-8000-e00000000001";
				const file = sessionFile(id);
				await tableBlob(db, "held");
				const held = await localBlob("held");
				await directSession(db, file, transcript(id, `blob:sha256:${hashFor("held")}`));
				const holder = await db.open({ lease: STILL });
				const release = await holder.acquireSessionClaim?.(id, file);
				expect(release).toBeTruthy();
				try {
					const backfill = await runGcCommand({ flags: { agentDir: root, blobs: true, backfillRefs: true } });
					const result = await runGcCommand({ flags: { agentDir: root, blobs: true, apply: true } });
					expect(result.blobs).toMatchObject({ fromReferences: true, errors: [] });
					expect({
						localFile: await present(held),
						table: await tableHashes(db),
						references: await referencedBy(db, file),
						backfill: backfill.blobs?.backfill,
					}).toEqual({
						localFile: true,
						table: [hashFor("held")],
						references: [hashFor("held")],
						backfill: { sessions: 1, marked: true },
					});
					expect(holder.sessionClaimLost?.(id)).toBe(false);
				} finally {
					release?.();
				}
			},
		);

		test.skipIf(!url)(
			`a marked sweep keeps fresh local blobs without querying their remote size or references, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const store = await gcStore(db, []);
				await tableBlob(db, "old-unreferenced");
				await tableBlob(db, "fresh-unreferenced");
				const old = await localBlob("old-unreferenced");
				const fresh = await localBlob("fresh-unreferenced");
				const future = new Date(Date.now() + 86_400_000);
				await fs.utimes(fresh, future, future);
				const backfill = await runGcCommand({ flags: { agentDir: root, blobs: true, backfillRefs: true } });
				expect(backfill.blobs?.backfill).toEqual({ sessions: 0, marked: true });
				const sizes = spyOn(store.blobTier, "sizes");
				const references = spyOn(store.blobTier, "referenced");
				try {
					const result = await runGcCommand({ flags: { agentDir: root, blobs: true, apply: true } });
					expect(result.blobs).toMatchObject({ fromReferences: true, errors: [] });
					expect({ old: await present(old), fresh: await present(fresh) }).toEqual({ old: false, fresh: true });
					const measured = sizes.mock.calls.flatMap(([hashes]) => [...hashes]);
					const checked = references.mock.calls.flatMap(([hashes]) => [...hashes]);
					expect(measured).toContain(hashFor("old-unreferenced"));
					expect(checked).toContain(hashFor("old-unreferenced"));
					expect(measured).not.toContain(hashFor("fresh-unreferenced"));
					expect(checked).not.toContain(hashFor("fresh-unreferenced"));
				} finally {
					sizes.mockRestore();
					references.mockRestore();
				}
			},
		);

		for (const selection of [
			{
				name: "default phases without blobs",
				configured: false,
				explicitBlobs: false,
				explicitWal: false,
				writes: false,
			},
			{ name: "a configured blob phase", configured: true, explicitBlobs: false, explicitWal: false, writes: true },
			{
				name: "an explicit non-blob phase",
				configured: true,
				explicitBlobs: false,
				explicitWal: true,
				writes: false,
			},
			{ name: "an explicit blob phase", configured: false, explicitBlobs: true, explicitWal: false, writes: true },
		]) {
			test.skipIf(!url)(
				`the dry-run notice follows ${selection.name} without refusing --backfill-refs, on ${adapter}`,
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					await gcStore(db, []);
					// A dry run reads only the main YAML configuration, never the legacy settings.json (JSON is valid YAML).
					await Bun.write(
						path.join(root, "config.yml"),
						JSON.stringify({
							gc: {
								blobs: selection.configured,
								archive: false,
								wal: false,
								stale: false,
								compress: false,
								strip: false,
							},
						}),
					);
					const descriptor = Object.getOwnPropertyDescriptor(process.stderr, "isTTY");
					const messages: string[] = [];
					const stderr = spyOn(process.stderr, "write").mockImplementation(chunk => {
						messages.push(String(chunk));
						return true;
					});
					try {
						Object.defineProperty(process.stderr, "isTTY", { configurable: true, value: true });
						const result = await runGcCommand({
							flags: {
								agentDir: root,
								backfillRefs: true,
								blobs: selection.explicitBlobs,
								wal: selection.explicitWal,
							},
							progress: process.stderr,
						});
						expect(result.blobs?.backfill?.marked === true).toBe(selection.writes);
						expect(messages.join("").includes("--backfill-refs still writes blob references")).toBe(
							selection.writes,
						);
					} finally {
						stderr.mockRestore();
						if (descriptor) Object.defineProperty(process.stderr, "isTTY", descriptor);
						else Reflect.deleteProperty(process.stderr, "isTTY");
					}
				},
			);
		}
	}
});
