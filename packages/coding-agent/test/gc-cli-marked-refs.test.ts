/**
 * `omp gc --blobs` under `session.storage: sql` once a full backfill (`--backfill-refs`) wrote every
 * stored session's blob references and its mark: the sweep takes the blobs stored sessions name from
 * the references table and reads no transcript. It deletes no blob a stored session names (an Oh My Pi
 * transcript's, one whose writer wrote its own reference, as an external importer does, one of a session
 * another process holds while the backfill runs, one the table did not hold yet when a transcript named
 * it), keeps a local blob file the blob table does not hold, and otherwise deletes what the reading
 * sweep deletes. Without the mark it reads every transcript, as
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
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as sessionStorageConfig from "@oh-my-pi/pi-coding-agent/session/session-storage-config";
import type { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { getSessionsDir } from "@oh-my-pi/pi-utils";
import { agedBlob, hashFor } from "./helpers/gc-blob-fixture";
import {
	beginSettingsTest,
	restoreSettingsTestState,
	type SettingsTestState,
	useAgentDir,
} from "./helpers/settings-test-state";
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

				// After the mark: a session whose writer wrote its row and reference itself (as an external importer does),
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

		test.skipIf(!url)(`an earlier completion mark cannot hide a later-uploaded image, on ${adapter}`, async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const sent: SentStatement[] = [];
			const store = await gcStore(db, sent);
			const file = sessionFile("legacy-mark");
			await directSession(db, file, transcript("legacy-mark", `blob:sha256:${hashFor("late-image")}`));
			await db.sql(`INSERT INTO ${db.table}_refs (path, sha256) VALUES (@1, @2)`, [
				"#omp-refs-complete",
				"0".repeat(64),
			]);
			expect(await referencedBy(db, file)).toEqual([]);
			await tableBlob(db, "late-image");
			const image = await localBlob("late-image");
			await tableBlob(db, "orphan");
			const orphan = await localBlob("orphan");
			const readChunks = spyOn(store, "readChunks");

			const result = await runGcCommand({ flags: { agentDir: root, blobs: true, apply: true } });

			expect({
				named: (await db.row(file))?.content.includes(hashFor("late-image")),
				image: await present(image),
				table: await tableHashes(db),
				orphan: await present(orphan),
			}).toEqual({ named: true, image: true, table: [hashFor("late-image")], orphan: false });
			expect(result.blobs?.fromReferences).toBeUndefined();
			expect(result.blobs?.errors).toEqual([]);
			expect(new Set(readChunks.mock.calls.map(call => call[0]))).toEqual(new Set([file]));
		});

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

		// The first reference's last hex digit is the `b` that starts the second one: the transcript names both blobs.
		// Control: the same two references apart (`plain`), which every rule finds.
		for (const marked of [true, false]) {
			for (const shape of ["chained", "plain"] as const) {
				test.skipIf(!url)(
					`${marked ? "a marked" : "an unmarked"} sweep keeps both blobs of a ${shape === "chained" ? "chained pair of references" : "pair of references apart"}, in a session an older build wrote and in one Oh My Pi wrote, on ${adapter}`,
					async () => {
						await using db = await openLeaseDb(adapter, url ?? "");
						const store = await gcStore(db, []);
						const headOf = (name: string): string => {
							let seed = 0;
							while (!hashFor(`${name} ${seed}`).endsWith("b")) seed++;
							return `${name} ${seed}`;
						};
						const labels = {
							olderHead: headOf("older-head"),
							olderNext: "older-next",
							ompHead: headOf("omp-head"),
							ompNext: "omp-next",
						};
						const pairText = (head: string, next: string): string =>
							shape === "chained"
								? `see blob:sha256:${hashFor(head).slice(0, 63)}blob:sha256:${hashFor(next)} end`
								: `see blob:sha256:${hashFor(head)} and blob:sha256:${hashFor(next)} end`;
						// An older build's session: its row, and no reference of its blobs.
						await tableBlob(db, labels.olderHead);
						await tableBlob(db, labels.olderNext);
						await directSession(
							db,
							sessionFile("older"),
							transcript("older", pairText(labels.olderHead, labels.olderNext)),
						);
						if (marked) {
							// The backfill writes the older session's references from its transcript. It sweeps too, so the
							// blobs below, which no session names yet, come after it.
							const backfill = await runGcCommand({
								flags: { agentDir: root, blobs: true, backfillRefs: true, apply: true },
							});
							expect(backfill.blobs?.backfill?.marked).toBe(true);
						}
						for (const label of [labels.ompHead, labels.ompNext]) {
							store.blobTier.store(hashFor(label), Buffer.from(label), "image/png");
						}
						await store.drain();
						const local = {
							olderHead: await localBlob(labels.olderHead),
							olderNext: await localBlob(labels.olderNext),
							ompHead: await localBlob(labels.ompHead),
							ompNext: await localBlob(labels.ompNext),
						};
						await tableBlob(db, "orphan");
						const orphan = await localBlob("orphan");
						// Oh My Pi's session, written after the mark where there is one: only its writer references its blobs.
						await store.writeText(
							sessionFile("omp"),
							transcript("omp", pairText(labels.ompHead, labels.ompNext)),
						);
						await store.drain();

						const result = await runGcCommand({ flags: { agentDir: root, blobs: true, apply: true } });

						expect(result.blobs?.errors).toEqual([]);
						expect(result.blobs?.fromReferences).toBe(marked ? true : undefined);
						const pair = (head: string, next: string): string[] => [hashFor(head), hashFor(next)].sort();
						expect({
							older: (await referencedBy(db, sessionFile("older"))).sort(),
							omp: (await referencedBy(db, sessionFile("omp"))).sort(),
						}).toEqual({
							older: marked ? pair(labels.olderHead, labels.olderNext) : [],
							omp: pair(labels.ompHead, labels.ompNext),
						});
						expect({
							olderHead: await present(local.olderHead),
							olderNext: await present(local.olderNext),
							ompHead: await present(local.ompHead),
							ompNext: await present(local.ompNext),
							orphan: await present(orphan),
						}).toEqual({ olderHead: true, olderNext: true, ompHead: true, ompNext: true, orphan: false });
						expect(await tableHashes(db)).toEqual(
							[...pair(labels.olderHead, labels.olderNext), ...pair(labels.ompHead, labels.ompNext)].sort(),
						);
					},
				);
			}
		}

		// The mark the build before this rule wrote, `#omp-refs-complete-2`, came from a scan that missed both references
		// of a chained pair: its table can lack them. A sweep reads every transcript until a backfill under this rule marks
		// the table again.
		test.skipIf(!url)(
			`a sweep does not trust a mark an older build wrote, which misses the second of a chained pair, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				await gcStore(db, []);
				let seed = 0;
				while (!hashFor(`old-mark-head ${seed}`).endsWith("b")) seed++;
				const labels = { head: `old-mark-head ${seed}`, next: "old-mark-next" };
				for (const label of [labels.head, labels.next, "orphan"]) await tableBlob(db, label);
				const local = {
					head: await localBlob(labels.head),
					next: await localBlob(labels.next),
					orphan: await localBlob("orphan"),
				};
				const file = sessionFile("older");
				const chain = `blob:sha256:${hashFor(labels.head).slice(0, 63)}blob:sha256:${hashFor(labels.next)}`;
				await directSession(db, file, transcript("older", `see ${chain} end`));
				// As the older build's writer left the table: the head's reference alone, and its backfill's mark.
				const oldMark = ["#omp-refs-complete-2", "0".repeat(64)];
				await db.sql(`INSERT INTO ${db.table}_refs (path, sha256) VALUES (@1, @2)`, [file, hashFor(labels.head)]);
				await db.sql(`INSERT INTO ${db.table}_refs (path, sha256) VALUES (@1, @2)`, oldMark);
				const pair = [hashFor(labels.head), hashFor(labels.next)].sort();
				const state = async () => ({
					head: await present(local.head),
					next: await present(local.next),
					orphan: await present(local.orphan),
					table: await tableHashes(db),
				});

				const result = await runGcCommand({ flags: { agentDir: root, blobs: true, apply: true } });

				expect(result.blobs?.errors).toEqual([]);
				expect(result.blobs?.fromReferences).toBeUndefined();
				expect(await state()).toEqual({ head: true, next: true, orphan: false, table: pair });

				// Control: a backfill under this rule writes the second's reference and a mark that a sweep takes.
				const backfill = await runGcCommand({
					flags: { agentDir: root, blobs: true, backfillRefs: true, apply: true },
				});
				expect(backfill.blobs?.backfill).toEqual({ sessions: 1, marked: true });
				expect((await referencedBy(db, file)).sort()).toEqual(pair);
				const marked = await runGcCommand({ flags: { agentDir: root, blobs: true, apply: true } });
				expect(marked.blobs).toMatchObject({ fromReferences: true, errors: [] });
				expect(await state()).toEqual({ head: true, next: true, orphan: false, table: pair });
			},
		);

		// A load reads a reference after JSON decoding (`\u0062lob:sha256:…`), and a literal backslash before `u0062`
		// (`\\u0062` in the JSON) names no blob. The backfill, its reading sweep and the marked sweep read the same.
		test.skipIf(!url)(
			`the backfill and both sweeps keep a blob a JSON escape spells, and none a literal backslash seems to name, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				await gcStore(db, []);
				for (const label of ["escaped", "literal", "orphan"]) await tableBlob(db, label);
				const local = {
					escaped: await localBlob("escaped"),
					literal: await localBlob("literal"),
					orphan: await localBlob("orphan"),
				};
				const file = sessionFile("older");
				const text = transcript("older", "see @escaped@, not @literal@")
					.replace("@escaped@", `\\u0062lob:sha256:${hashFor("escaped")}`)
					.replace("@literal@", `\\\\u0062lob:sha256:${hashFor("literal")}`);
				// The premise: a load reads the escaped reference, and a literal backslash before the other.
				expect(JSON.parse(text.split("\n")[1] ?? "").message.content).toBe(
					`see blob:sha256:${hashFor("escaped")}, not \\u0062lob:sha256:${hashFor("literal")}`,
				);
				expect(text).not.toContain(`blob:sha256:${hashFor("escaped")}`);
				await directSession(db, file, text);
				const state = async () => ({
					escaped: await present(local.escaped),
					literal: await present(local.literal),
					orphan: await present(local.orphan),
					table: await tableHashes(db),
				});

				const kept = { escaped: true, literal: false, orphan: false, table: [hashFor("escaped")] };

				const backfill = await runGcCommand({
					flags: { agentDir: root, blobs: true, backfillRefs: true, apply: true },
				});

				expect(backfill.blobs?.errors).toEqual([]);
				expect(backfill.blobs?.backfill).toEqual({ sessions: 1, marked: true });
				expect(await referencedBy(db, file)).toEqual([hashFor("escaped")]);
				expect(await state()).toEqual(kept);
				// The marked sweep takes the escaped blob from its reference.
				const marked = await runGcCommand({ flags: { agentDir: root, blobs: true, apply: true } });
				expect(marked.blobs).toMatchObject({ fromReferences: true, errors: [] });
				expect(await state()).toEqual(kept);
			},
		);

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

		// If this regresses, gc deletes both copies of an image that a stored session still names.
		for (const recorded of ["the backfill", "a full write", "an append"] as const) {
			test.skipIf(!url)(
				`keeps an image named only on this disk when ${recorded} read it, after an open uploads it and fails to reference it, on ${adapter}`,
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					await using cleanup = new AsyncDisposableStack();
					// Opening the session below looks for its images in the current agent directory.
					useAgentDir(cleanup, root);
					cleanup.defer(closeSessionIndex);
					const id = "01a1f600-0000-7000-8000-e00000000002";
					const file = sessionFile(id);
					const hash = hashFor("local only");
					const image = await localBlob("local only");
					const content = [
						{ type: "text", text: "look" },
						{ type: "image", data: `blob:sha256:${hash}`, mimeType: "image/png" },
					];
					const whole = transcript(id, "IMAGE").replace('"IMAGE"', JSON.stringify(content));
					const [header = "", turn = ""] = whole.split(/(?<=\n)/);
					const store = await gcStore(db, []);
					if (recorded === "the backfill") await directSession(db, file, whole);
					const backfill = await runGcCommand({ flags: { agentDir: root, blobs: true, backfillRefs: true } });
					expect(backfill.blobs?.backfill?.marked).toBe(true);
					if (recorded === "a full write") await store.writeText(file, whole);
					if (recorded === "an append") {
						await store.writeText(file, header);
						const writer = store.openWriter(file);
						await writer.append(turn);
						await writer.close();
					}
					await store.drain();
					expect(await tableHashes(db)).toEqual([]);

					let failures = 0;
					const opener = await db.open({
						wrap: client =>
							recordingClient(client, ({ sql, values }) => {
								if (!/^INSERT INTO \S*_refs\b/.test(sql) || !values.includes(file) || !values.includes(hash)) {
									return;
								}
								failures++;
								throw new Error("the reference write fails");
							}),
					});
					const manager = await SessionManager.open(file, path.dirname(file), opener, {
						suppressBreadcrumb: true,
					});
					await manager.claimOpenedSession();
					await manager.close();
					await opener.drain();
					expect({ failures, table: await tableHashes(db) }).toEqual({ failures: 1, table: [hash] });

					await tableBlob(db, "orphan");
					const orphan = await localBlob("orphan");
					// Past the write grace, as gc finds them on a later day.
					const old = new Date(Date.now() - 86_400_000);
					await db.sql(`UPDATE ${db.table}_blobs SET created_ms = @1`, [old.getTime()]);
					const blobDir = path.dirname(image);
					for (const name of await fs.readdir(blobDir)) await fs.utimes(path.join(blobDir, name), old, old);
					await gcStore(db, []);
					const result = await runGcCommand({ flags: { agentDir: root, blobs: true, apply: true } });

					expect(result.blobs).toMatchObject({ fromReferences: true, errors: [] });
					expect({
						named: (await db.row(file))?.content.includes(hash),
						image: await present(image),
						table: await tableHashes(db),
						orphan: await present(orphan),
					}).toEqual({ named: true, image: true, table: [hash], orphan: false });
				},
			);
		}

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
