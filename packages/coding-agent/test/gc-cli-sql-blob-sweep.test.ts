/**
 * `omp gc --blobs` under `session.storage: sql` loads all session metadata before a sweep. Unmarked
 * stores read every transcript; marked stores read references. Both keep every transitive part a named
 * blob's row lists even when part-reference rows are missing, and keep a named part when its parent goes.
 * SQLite always; PostgreSQL and MySQL when `OMP_TEST_SQL_POSTGRES_URL` and `OMP_TEST_SQL_MYSQL_URL`
 * name throwaway databases.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { runGcCommand } from "@oh-my-pi/pi-coding-agent/cli/gc-cli";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import * as sessionStorageConfig from "@oh-my-pi/pi-coding-agent/session/session-storage-config";
import type {
	SqlSessionStorage,
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { getSessionsDir } from "@oh-my-pi/pi-utils";
import { agedBlob, hashFor } from "./helpers/gc-blob-fixture";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb, reserveWrapped } from "./session/sql-session-lease-fixture";
import { recordingClient, type SentStatement } from "./session/sql-statement-recorder";
import { lostReplyClient, lostReplyFault } from "./session/sql-lost-reply-fault";

let root: string;
let settingsState: SettingsTestState | undefined;
let stdoutSpy: { mockRestore(): void } | undefined;
let resolveSpy: { mockRestore(): void } | undefined;

beforeEach(async () => {
	settingsState = beginSettingsTest();
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gc-sql-sweep-"));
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

const THREE_DAYS_AGO = (): number => Date.now() - 3 * 86_400_000;

/** A blob-table row of `label`, three days old. */
async function tableBlob(db: LeaseDb, label: string): Promise<void> {
	await db.sql(
		`INSERT INTO ${db.table}_blobs (sha256, content, byte_len, mime_type, created_ms) VALUES (@1, @2, @3, @4, @5)`,
		[hashFor(label), Buffer.from(label), label.length, "image/png", THREE_DAYS_AGO()],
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

async function tableHashes(db: LeaseDb): Promise<string[]> {
	return (await db.sql(`SELECT sha256 FROM ${db.table}_blobs`)).map(row => String(row.sha256)).sort();
}

async function refRows(db: LeaseDb): Promise<string[]> {
	return (await db.sql(`SELECT path, sha256 FROM ${db.table}_refs`))
		.map(row => `${String(row.path)} ${String(row.sha256)}`)
		.sort();
}

async function present(file: string): Promise<boolean> {
	return Bun.file(file).exists();
}

function sha256Hex(data: Uint8Array): string {
	return createHash("sha256").update(data).digest("hex");
}

/** `length` bytes that differ with `seed`, so no two parts of a fixture share a hash. */
function seededBytes(seed: number, length: number): Buffer {
	const bytes = Buffer.alloc(length);
	let state = (seed * 2_654_435_761) >>> 0 || 1;
	for (let index = 0; index < length; index++) {
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		bytes[index] = state & 0xff;
	}
	return bytes;
}

/** Store `data` through the store's own writer, which parts it when it is larger than the store's `maxBlobBytes`. */
async function writeBlob(store: SqlSessionStorage, data: Buffer): Promise<string> {
	const hash = sha256Hex(data);
	store.blobTier.store(hash, data, "image/png");
	await store.drain();
	return hash;
}

/** Make every blob row three days old, so gc may take any of them. */
async function ageBlobs(db: LeaseDb): Promise<void> {
	await db.sql(`UPDATE ${db.table}_blobs SET created_ms = @1`, [THREE_DAYS_AGO()]);
}

/** The keys the row of the parted blob `hash` lists, in order. */
async function listedParts(db: LeaseDb, hash: string): Promise<string[]> {
	const [row] = await db.sql(`SELECT content FROM ${db.table}_blobs WHERE sha256 = @1`, [hash]);
	return (
		Buffer.from(row?.content as Uint8Array)
			.toString("latin1")
			.match(/[0-9a-f]{64}/g) ?? []
	);
}

/** Drop the parted blob `parent`'s reference to its part `part`, as a row copied in without it lacks it. */
async function dropPartReference(db: LeaseDb, parent: string, part: string): Promise<void> {
	await db.sql(`DELETE FROM ${db.table}_refs WHERE path = @1 AND sha256 = @2`, [`blob:sha256:${parent}`, part]);
}

/** The bytes the store reads back for `hash`, or `undefined` when it holds no row of it. */
async function readBack(store: SqlSessionStorage, hash: string): Promise<Buffer | undefined> {
	let found: Buffer | undefined;
	await store.blobTier.read([hash], async (_hash, data) => {
		found = Buffer.from(data);
	});
	return found;
}

/** A store's read of every session row's path, size and time: its whole refresh, which reads no transcript. */
const WHOLE_LOAD = /^SELECT path, mtime_ms, byte_len FROM \S+$/;

const REFS_MARK = { path: "#omp-refs-complete-2", sha256: "0".repeat(64) };

/**
 * The store gc resolves for `session.storage: sql`, recording its statements in `sent`; with `loaded`, one that
 * has loaded only the sessions under that directory, where it otherwise has loaded every row. `wrap` wraps its
 * client beneath the recording.
 */
async function gcStore(
	db: LeaseDb,
	sent: SentStatement[],
	{ loaded, wrap }: { loaded?: string; wrap?: (client: SqlSessionStorageClient) => SqlSessionStorageClient } = {},
): Promise<SqlSessionStorage> {
	const store = await db.open({
		claims: false,
		load: loaded === undefined,
		wrap: client => recordingClient(wrap ? wrap(client) : client, sent),
	});
	if (loaded !== undefined) await store.refresh({ dirs: [loaded] });
	resolveSpy?.mockRestore();
	resolveSpy = spyOn(sessionStorageConfig, "resolveSessionStorage").mockResolvedValue(store);
	return store;
}

/** A transcript whose user turn's content is the reference to `hash`, written with its first colon escaped (`\u003a`). */
function escapedTranscript(id: string, hash: string): string {
	const text = transcript(id, `blob:sha256:${hash}`);
	return text.replace(`"blob:sha256:${hash}"`, `"blob\\u003asha256:${hash}"`);
}

describe("omp gc --blobs under SQL session storage", () => {
	for (const { adapter, url } of LEASE_BACKENDS) {
		test.skipIf(!url)(`reads every stored transcript, on ${adapter}`, async () => {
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

			expect(result.blobs?.errors).toEqual([]);
			expect(new Set(readChunks.mock.calls.map(call => call[0]))).toEqual(
				new Set([sessionFile("disk-only"), sessionFile("plain")]),
			);
			// The sweep keeps what a transcript names, and deletes an unnamed local file the table lacks.
			expect({
				diskOnly: await present(diskOnly),
				loose: await present(loose),
				orphan: await present(orphan),
			}).toEqual({ diskOnly: true, loose: false, orphan: false });
			expect(await tableHashes(db)).toEqual([]);
		});

		test.skipIf(!url)(
			`a sweep of a store that loaded one directory loads every row first, keeps a blob named outside it and deletes the orphan, on ${adapter}`,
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

				const sent: SentStatement[] = [];
				const store = await gcStore(db, sent, { loaded: aDir });
				// The premise: the store gc receives has loaded directory A and nothing of B.
				expect({ a: store.isLoaded(aFile), b: store.isLoaded(bFile) }).toEqual({ a: true, b: false });
				sent.length = 0;
				const readChunks = spyOn(store, "readChunks");
				const result = await runGcCommand({ flags: { agentDir: root, blobs: true, apply: true } });

				expect(result.blobs?.errors).toEqual([]);
				// One whole load, before gc's first statement on the blob table or on a transcript's parts.
				const wholeLoads = sent.flatMap((statement, at) => (WHOLE_LOAD.test(statement.sql) ? [at] : []));
				const firstDecision = sent.findIndex(
					({ sql }) => sql.includes(`${db.table}_blobs`) || sql.includes(`${db.table}_parts`),
				);
				expect(wholeLoads).toHaveLength(1);
				expect(firstDecision).toBeGreaterThan(wholeLoads[0]);
				// That load listed B, which the store had not loaded, and gc read both transcripts.
				expect(store.listAllSync().sort()).toEqual([aFile, bFile].sort());
				expect(new Set(readChunks.mock.calls.map(call => call[0]))).toEqual(new Set([aFile, bFile]));
				// B's blob stays on disk and in the table; the orphan goes from both.
				expect({
					a: await present(local.a),
					b: await present(local.b),
					orphan: await present(local.orphan),
				}).toEqual({ a: true, b: true, orphan: false });
				expect(await tableHashes(db)).toEqual([hashFor("scope-a"), hashFor("scope-b")].sort());
			},
		);

		test.skipIf(!url)(
			`an explicit backfill rereads transcripts despite an existing mark, and later sweeps retain the mark, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const store = await gcStore(db, []);
				await tableBlob(db, "named");
				await directSession(db, sessionFile("older"), transcript("older", `blob:sha256:${hashFor("named")}`));
				await tableBlob(db, "orphan");
				const orphanFile = await localBlob("orphan");
				await db.sql(`INSERT INTO ${db.table}_refs (path, sha256) VALUES (@1, @2)`, [
					REFS_MARK.path,
					REFS_MARK.sha256,
				]);
				const readChunks = spyOn(store, "readChunks");

				const dry = await runGcCommand({ flags: { agentDir: root, blobs: true, backfillRefs: true } });
				expect(dry.blobs).toMatchObject({ backfill: { sessions: 1, marked: true }, errors: [] });
				expect(await tableHashes(db)).toEqual([hashFor("named"), hashFor("orphan")].sort());
				expect(await refRows(db)).toEqual(
					[`${REFS_MARK.path} ${REFS_MARK.sha256}`, `${sessionFile("older")} ${hashFor("named")}`].sort(),
				);
				expect(readChunks.mock.calls.map(call => call[0])).toContain(sessionFile("older"));

				readChunks.mockClear();
				const result = await runGcCommand({ flags: { agentDir: root, blobs: true, apply: true } });
				expect(result.blobs).toMatchObject({ fromReferences: true, errors: [] });
				expect(readChunks).not.toHaveBeenCalled();
				expect(await tableHashes(db)).toEqual([hashFor("named")]);
				expect(await present(orphanFile)).toBe(false);
				expect(await refRows(db)).toContain(`${REFS_MARK.path} ${REFS_MARK.sha256}`);
				const again = await runGcCommand({ flags: { agentDir: root, blobs: true, apply: true } });
				expect(again.blobs).toMatchObject({ fromReferences: true, errors: [] });
				expect(readChunks).not.toHaveBeenCalled();
			},
		);

		test.skipIf(!url)(
			`a failed reference backfill writes no complete mark and deletes no blob, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const store = await gcStore(db, []);
				await tableBlob(db, "named");
				const file = sessionFile("older");
				await directSession(db, file, transcript("older", `blob:sha256:${hashFor("named")}`));
				const orphan = await localBlob("orphan");
				const failure = spyOn(store.blobTier, "backfillReferences").mockRejectedValue(
					new Error("reference write refused"),
				);
				const result = await runGcCommand({
					flags: { agentDir: root, blobs: true, backfillRefs: true, apply: true },
				});
				failure.mockRestore();
				expect(result.blobs).toMatchObject({ backfill: { sessions: 0, marked: false }, deleted: 0 });
				expect(result.blobs?.errors.join("\n")).toContain("reference write refused");
				expect(await refRows(db)).toEqual([]);
				expect(await present(orphan)).toBe(true);
				const reads = spyOn(store, "readChunks");
				const next = await runGcCommand({ flags: { agentDir: root, blobs: true, apply: true } });
				expect(next.blobs?.fromReferences).toBeUndefined();
				expect(reads.mock.calls.map(call => call[0])).toContain(file);
				expect(await tableHashes(db)).toEqual([hashFor("named")]);
				expect(await present(orphan)).toBe(false);
			},
		);

		test.skipIf(!url).each([false, true])(
			`keeps every part of a parted blob with a missing part reference, marked=%s, on ${adapter}`,
			async marked => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const store = await gcStore(db, []);
				const writer = await db.open({ claims: false, maxBlobBytes: 128 });
				const data = seededBytes(1, 256);
				const hash = await writeBlob(writer, data);
				const parts = await listedParts(db, hash);
				expect(parts).toHaveLength(2);
				await store.writeText(sessionFile("parted"), transcript("parted", `blob:sha256:${hash}`));
				await store.drain();
				await dropPartReference(db, hash, parts[1] ?? "");
				await tableBlob(db, "orphan");
				const orphanFile = await localBlob("orphan");
				await ageBlobs(db);
				if (marked) {
					const backfill = await runGcCommand({ flags: { agentDir: root, blobs: true, backfillRefs: true } });
					expect(backfill.blobs?.backfill).toEqual({ sessions: 1, marked: true });
				}
				const reads = spyOn(store, "readChunks");

				const result = await runGcCommand({ flags: { agentDir: root, blobs: true, apply: true } });

				expect(result.blobs?.errors).toEqual([]);
				expect(result.blobs?.fromReferences).toBe(marked ? true : undefined);
				if (marked) expect(reads).not.toHaveBeenCalled();
				const read = await readBack(store, hash);
				expect({ bytes: read?.byteLength, hash: read && sha256Hex(read) }).toEqual({ bytes: 256, hash });
				expect(await tableHashes(db)).toEqual([hash, ...parts].sort());
				expect(await present(orphanFile)).toBe(false);
			},
		);

		test.skipIf(!url).each([false, true])(
			`keeps every nested part with a missing part reference, marked=%s, on ${adapter}`,
			async marked => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const store = await gcStore(db, []);
				const inner = seededBytes(2, 320);
				const innerHash = await writeBlob(await db.open({ claims: false, maxBlobBytes: 128 }), inner);
				const outer = Buffer.concat([inner, seededBytes(3, 320)]);
				const outerHash = await writeBlob(await db.open({ claims: false, maxBlobBytes: 320 }), outer);
				const outerParts = await listedParts(db, outerHash);
				const innerParts = await listedParts(db, innerHash);
				expect({ first: outerParts[0], outer: outerParts.length, inner: innerParts.length }).toEqual({
					first: innerHash,
					outer: 2,
					inner: 3,
				});
				await store.writeText(sessionFile("nested"), transcript("nested", `blob:sha256:${outerHash}`));
				await store.drain();
				await dropPartReference(db, innerHash, innerParts[1] ?? "");
				await tableBlob(db, "orphan");
				const orphanFile = await localBlob("orphan");
				await ageBlobs(db);
				if (marked) {
					const backfill = await runGcCommand({ flags: { agentDir: root, blobs: true, backfillRefs: true } });
					expect(backfill.blobs?.backfill).toEqual({ sessions: 1, marked: true });
				}
				const reads = spyOn(store, "readChunks");

				const result = await runGcCommand({ flags: { agentDir: root, blobs: true, apply: true } });

				expect(result.blobs?.errors).toEqual([]);
				expect(result.blobs?.fromReferences).toBe(marked ? true : undefined);
				if (marked) expect(reads).not.toHaveBeenCalled();
				expect(await tableHashes(db)).toEqual([outerHash, ...outerParts, ...innerParts].sort());
				expect(await present(orphanFile)).toBe(false);
				const read = await readBack(store, innerHash);
				expect({ bytes: read?.byteLength, hash: read && sha256Hex(read) }).toEqual({ bytes: 320, hash: innerHash });
			},
		);

		test.skipIf(!url).each([false, true])(
			`keeps a named part when its unreferenced parted parent goes, marked=%s, on ${adapter}`,
			async marked => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const store = await gcStore(db, []);
				const writer = await db.open({ claims: false, maxBlobBytes: 128 });
				const data = seededBytes(4, 256);
				const hash = await writeBlob(writer, data);
				const [first, second] = await listedParts(db, hash);
				await directSession(db, sessionFile("part"), transcript("part", `blob:sha256:${first}`));
				await tableBlob(db, "orphan");
				const orphanFile = await localBlob("orphan");
				await ageBlobs(db);
				if (marked) {
					const backfill = await runGcCommand({ flags: { agentDir: root, blobs: true, backfillRefs: true } });
					expect(backfill.blobs?.backfill).toEqual({ sessions: 1, marked: true });
				}
				const reads = spyOn(store, "readChunks");

				const result = await runGcCommand({ flags: { agentDir: root, blobs: true, apply: true } });

				expect(result.blobs?.errors).toEqual([]);
				expect(result.blobs?.fromReferences).toBe(marked ? true : undefined);
				if (marked) expect(reads).not.toHaveBeenCalled();
				expect({ kept: await tableHashes(db), second: second !== undefined }).toEqual({
					kept: [first],
					second: true,
				});
				expect(await present(orphanFile)).toBe(false);
				const read = await readBack(store, first ?? "");
				expect(read && sha256Hex(read)).toBe(first);
				expect(read?.equals(data.subarray(0, 128))).toBe(true);
			},
		);

		test.skipIf(!url)(
			`keeps the only copy of a blob a transcript names with its colon escaped as \\u003a, which the loader resolves, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				await gcStore(db, []);
				// JSON lets a writer escape any character; the loader decodes the line before it reads the reference.
				const imageFile = await localBlob("escaped image");
				await directSession(db, sessionFile("escaped"), escapedTranscript("escaped", hashFor("escaped image")));
				const orphanFile = await localBlob("orphan");

				const result = await runGcCommand({ flags: { agentDir: root, blobs: true, apply: true } });

				expect(result.blobs?.errors).toEqual([]);
				expect({ image: await present(imageFile), orphan: await present(orphanFile) }).toEqual({
					image: true,
					orphan: false,
				});
			},
		);

		test.skipIf(!url)(
			`keeps the valid local copy of a blob a transcript names with an escaped colon, whose table row is corrupt, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				await gcStore(db, []);
				const hash = hashFor("escaped image");
				const imageFile = await localBlob("escaped image");
				const file = sessionFile("escaped");
				await directSession(db, file, escapedTranscript("escaped", hash));
				// The table holds the session's reference and bytes that do not hash to the key.
				await db.sql(
					`INSERT INTO ${db.table}_blobs (sha256, content, byte_len, mime_type, created_ms) VALUES (@1, @2, @3, @4, @5)`,
					[hash, Buffer.from("corrupt bytes"), 13, "image/png", THREE_DAYS_AGO()],
				);
				await db.sql(`INSERT INTO ${db.table}_refs (path, sha256) VALUES (@1, @2)`, [file, hash]);
				const orphanFile = await localBlob("orphan");

				const result = await runGcCommand({ flags: { agentDir: root, blobs: true, apply: true } });

				expect(result.blobs?.errors).toEqual([]);
				expect({
					image: await present(imageFile),
					orphan: await present(orphanFile),
					row: await tableHashes(db),
				}).toEqual({ image: true, orphan: false, row: [hash] });
			},
		);

		// The sweep deletes its orphans 100 to a transaction, each batch's rows by their keys. On MySQL 8.4 and MariaDB
		// 11.8 such a DELETE, planned without a hint, was a scan of the whole blob table once an earlier batch had
		// deleted its rows, and so locked every blob row until its transaction committed: a write that names an
		// unrelated blob, and holds that blob's row shared, waited for it. The second batch's transaction is held right
		// after its DELETE, before its COMMIT, with every lock the DELETE took; the survivor's rewrite must finish
		// meanwhile, and each DELETE, EXPLAINed on its connection just before it runs, must read the blob table by a
		// range or a lookup of its primary key. The rewrite after the sweep is the control.
		test.skipIf(!url || adapter !== "mysql")(
			`gc's sweep deletes its blob rows by their key after its first 100, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				// A DELETE of blob rows by their keys: not the store's privilege probe at its opening (`WHERE 1 = 0`).
				const blobDelete = /^DELETE (?:.* )?FROM \S*_blobs\b.* WHERE sha256 IN \(/;
				let armed = false;
				const deletes: Array<{ keys: number; plan: Array<Record<string, unknown>> }> = [];
				const reached = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const hold = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
					async unsafe(query, values) {
						if (!armed || !blobDelete.test(query)) return executor.unsafe(query, values);
						const plan = (await executor.unsafe(`EXPLAIN ${query}`, values)) as Array<Record<string, unknown>>;
						deletes.push({ keys: values?.length ?? 0, plan });
						const result = await executor.unsafe(query, values);
						if (deletes.length === 2) {
							reached.resolve();
							await release.promise;
						}
						return result;
					},
				});
				await gcStore(db, [], {
					wrap: client => ({
						options: client.options,
						unsafe: (query, values) => hold(client).unsafe(query, values),
						transaction: callback => client.transaction(transaction => callback(hold(transaction))),
						end: () => client.end?.() ?? Promise.resolve(),
						...reserveWrapped(client, hold),
					}),
				});
				// 200 orphans and the survivor's blob, three days old.
				for (const label of [...Array.from({ length: 200 }, (_, index) => `orphan ${index}`), "survivor"])
					await tableBlob(db, label);
				const survivor = hashFor("survivor");
				const rewriter = await db.open({ claims: false });
				let rewrites = 0;
				const rewrite = (): Promise<string> =>
					rewriter
						.writeText(sessionFile("survivor"), transcript("survivor", `blob:sha256:${survivor} ${++rewrites}`))
						.then(
							() => "committed",
							error => String(error).slice(0, 160),
						);
				expect(await rewrite()).toBe("committed");
				await rewriter.drain();
				// A local orphan as well: gc sweeps the table only where it identifies the local blob directory.
				const localOrphan = await localBlob("local orphan");
				await db.sql(`ANALYZE TABLE ${db.table}_blobs`);
				armed = true;
				const sweeping = runGcCommand({ flags: { agentDir: root, blobs: true, apply: true } });
				let held = "";
				let write = "not run";
				let writing: Promise<string> | undefined;
				try {
					held = await Promise.race([reached.promise.then(() => "held"), sweeping.then(() => "finished")]);
					if (held === "held") {
						// Its own blob's row shared, as every write that names a blob holds it: within 3 s, or it waits.
						writing = rewrite();
						write = await Promise.race([writing, Bun.sleep(3000).then(() => "waits")]);
					}
				} finally {
					release.resolve();
				}
				const result = await sweeping;
				armed = false;
				const ended = await writing;
				// The control: the same rewrite once the sweep has committed.
				const after = await rewrite();
				const plans = deletes.map(({ plan }) => plan.map(row => `${row.table}:${row.type}:${row.key}`).join(" "));
				console.log(
					"GC_SWEEP_DELETE",
					JSON.stringify({ held, write, ended, after, keys: deletes.map(({ keys }) => keys), plans }),
				);
				// Each DELETE read the blob table by a range or a lookup of its primary key: two plans, none of a scan.
				const unbounded = deletes.filter(({ plan }) =>
					plan.some(
						row => row.table !== null && (row.key !== "PRIMARY" || ["ALL", "index"].includes(String(row.type))),
					),
				);
				expect(result.blobs?.errors).toEqual([]);
				expect({
					held,
					keys: deletes.map(({ keys }) => keys),
					plans: plans.length,
					unbounded: unbounded.length,
					write,
					after,
				}).toEqual({
					held: "held",
					keys: [100, 100],
					plans: 2,
					unbounded: 0,
					write: "committed",
					after: "committed",
				});
				expect({ table: await tableHashes(db), localOrphan: await present(localOrphan) }).toEqual({
					table: [survivor],
					localOrphan: false,
				});
			},
			60_000,
		);
	}
});

// Garbage collection takes no receipt: after a lost reply, a retry is a fresh pass that reports only its own counts,
// and gc's backfill re-reads a session whose reference answered stale and retries it.
describe("omp gc --blobs after a lost reply", () => {
	for (const { adapter, url } of LEASE_BACKENDS) {
		test.skipIf(!url)(
			`a sweep whose reply is lost reports the table counts unknown; the next run reports its own pass, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const fault = lostReplyFault(
					adapter,
					query => /^\s*DELETE\b/i.test(query) && query.includes(`${db.table}_blobs`),
				);
				const store = await gcStore(db, [], { wrap: client => lostReplyClient(client, adapter, fault) });
				await tableBlob(db, "kept");
				await tableBlob(db, "orphan");
				// gc sweeps the table only where it can identify the local blob directory; a named local copy makes one.
				await localBlob("kept");
				await store.writeText(sessionFile("keeps"), transcript("keeps", `blob:sha256:${hashFor("kept")}`));
				await store.drain();
				fault.armed = true;
				const first = await runGcCommand({ flags: { agentDir: root, blobs: true, apply: true } });
				const afterFirst = await tableHashes(db);
				await gcStore(db, []);
				const second = await runGcCommand({ flags: { agentDir: root, blobs: true, apply: true } });
				expect({
					lost: fault.lost,
					firstUnknown: first.blobs?.tableCountsUnknown,
					firstTable: first.blobs?.table,
					firstErrors: first.blobs?.errors.map(error => error.split(":")[0]),
					// Off SQLite the lost pass committed; on SQLite its COMMIT was refused busy (sql-lost-reply-fault.ts).
					afterFirst,
					secondUnknown: second.blobs?.tableCountsUnknown,
					secondDeleted: second.blobs?.table?.deleted,
					secondErrors: second.blobs?.errors,
					final: await tableHashes(db),
				}).toEqual({
					lost: 1,
					firstUnknown: true,
					firstTable: undefined,
					firstErrors: ["blob table"],
					afterFirst: fault.committed ? [hashFor("kept")] : [hashFor("kept"), hashFor("orphan")].sort(),
					secondUnknown: undefined,
					secondDeleted: fault.committed ? 0 : 1,
					secondErrors: [],
					final: [hashFor("kept")],
				});
			},
		);

		test.skipIf(!url)(
			`gc's backfill re-reads a session whose revision moved under a title-only update and writes its reference, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const store = await gcStore(db, []);
				const file = sessionFile("titled");
				await tableBlob(db, "titled");
				await directSession(db, file, transcript("titled", `blob:sha256:${hashFor("titled")}`));
				// The title-only update lands between gc's read of the session and its first backfill call: that call
				// meets a revision it did not read.
				const backfill = store.blobTier.backfillReferences.bind(store.blobTier);
				const calls: unknown[] = [];
				spyOn(store.blobTier, "backfillReferences").mockImplementation(async (path, hashes, ...rest: unknown[]) => {
					if (calls.length === 0) {
						await store.updateSessionTitle(path, { title: "moved", updatedAt: new Date().toISOString() });
					}
					const answer = await (backfill as (...args: unknown[]) => Promise<unknown>)(path, hashes, ...rest);
					calls.push(answer);
					return answer as never;
				});
				const result = await runGcCommand({
					flags: { agentDir: root, blobs: true, backfillRefs: true, apply: true },
				});
				expect({
					calls,
					backfill: result.blobs?.backfill,
					refs: await refRows(db),
				}).toEqual({
					// Head: stale at the revision gc read, then written after gc read the session again.
					calls: [false, true],
					backfill: { sessions: 1, marked: true },
					refs: [`${REFS_MARK.path} ${REFS_MARK.sha256}`, `${file} ${hashFor("titled")}`].sort(),
				});
			},
		);
	}
});
