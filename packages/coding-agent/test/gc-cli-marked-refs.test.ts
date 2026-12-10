/**
 * `omp gc --blobs` under `session.storage: sql` once a full backfill (`--backfill-refs`) wrote every
 * stored session's blob references and its mark: the sweep takes the blobs stored sessions name from
 * the references table and reads no transcript. It deletes no blob a stored session names (an Oh My Pi
 * transcript's, one whose writer wrote its own reference, as Legion's import does, one of a session
 * another process holds while the backfill runs), keeps a local blob file the blob table does not hold,
 * and otherwise deletes what the reading sweep deletes. Without the mark it reads every transcript, as
 * before. SQLite always; PostgreSQL and MySQL when `OMP_TEST_SQL_POSTGRES_URL` and
 * `OMP_TEST_SQL_MYSQL_URL` name throwaway databases.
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
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb, STILL } from "./session/sql-session-lease-fixture";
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

async function tableHashes(db: LeaseDb): Promise<string[]> {
	return (await db.sql(`SELECT sha256 FROM ${db.table}_blobs`)).map(row => String(row.sha256)).sort();
}

async function referencedBy(db: LeaseDb, file: string): Promise<string[]> {
	return (await db.sql(`SELECT sha256 FROM ${db.table}_refs WHERE path = @1`, [file])).map(row => String(row.sha256));
}

async function present(file: string): Promise<boolean> {
	return Bun.file(file).exists();
}

/**
 * The store gc resolves for `session.storage: sql`, recording its statements in `sent`; with `claims`, one
 * that claims sessions, as the CLI builds it.
 */
async function gcStore(db: LeaseDb, sent: SentStatement[], claims = false): Promise<SqlSessionStorage> {
	const store = await db.open({ claims, wrap: client => recordingClient(client, sent) });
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

		test.skipIf(!url || adapter === "sqlite")(
			`writes the references of a session another process holds, so the marked gc keeps its blob, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				await gcStore(db, [], true);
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
