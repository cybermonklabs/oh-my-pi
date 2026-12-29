/**
 * `omp gc` under `session.storage: sql` and the database's own record of the session writes, whose position the
 * references mark holds. A writer that stores a time from before the mark after the mark (a write queued before the
 * backfill, an older build's), and a session moved while the backfill runs or after it, lose no blob: the marked
 * sweep reads every transcript the record says was written since the mark, and the backfill lists the store again
 * until no new path appears. Under file session storage `--backfill-refs` is refused before any phase runs.
 * SQLite always; PostgreSQL and MySQL when `OMP_TEST_SQL_POSTGRES_URL` and `OMP_TEST_SQL_MYSQL_URL` name throwaway
 * databases.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { collectGcErrors, type GcResult, runGcCommand } from "@oh-my-pi/pi-coding-agent/cli/gc-cli";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import * as sessionStorageConfig from "@oh-my-pi/pi-coding-agent/session/session-storage-config";
import { addStoredHeadBlobRefs } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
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
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gc-write-record-"));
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

/** A blob-table row of `label`, created three days ago. */
async function tableBlob(db: LeaseDb, label: string): Promise<void> {
	await db.sql(
		`INSERT INTO ${db.table}_blobs (sha256, content, byte_len, mime_type, created_ms) VALUES (@1, @2, @3, @4, @5)`,
		[hashFor(label), Buffer.from(label), label.length, "image/png", Date.now() - 3 * DAY_MS],
	);
}

/** A session row as a writer that keeps its rows itself writes it, stored `ageMs` ago, with no reference row. */
async function directSession(db: LeaseDb, file: string, text: string, ageMs: number): Promise<void> {
	await db.sql(`INSERT INTO ${db.table} (path, content, mtime_ms, byte_len) VALUES (@1, @2, @3, @4)`, [
		file,
		text,
		Date.now() - ageMs,
		Buffer.byteLength(text),
	]);
}

async function tableHashes(db: LeaseDb): Promise<string[]> {
	return (await db.sql(`SELECT sha256 FROM ${db.table}_blobs`)).map(row => String(row.sha256)).sort();
}

async function referencedBy(db: LeaseDb, file: string): Promise<string[]> {
	return (await db.sql(`SELECT sha256 FROM ${db.table}_refs WHERE path = @1`, [file]))
		.map(row => String(row.sha256))
		.sort();
}

async function storedMtime(db: LeaseDb, file: string): Promise<number | undefined> {
	const [row] = await db.sql(`SELECT mtime_ms FROM ${db.table} WHERE path = @1`, [file]);
	return row ? Number(row.mtime_ms) : undefined;
}

/** The store gc resolves for `session.storage: sql`, with every row loaded. */
async function gcStore(db: LeaseDb): Promise<SqlSessionStorage> {
	const store = await db.open({ claims: false });
	resolveSpy?.mockRestore();
	resolveSpy = spyOn(sessionStorageConfig, "resolveSessionStorage").mockResolvedValue(store);
	return store;
}

const image = (data: string) => [{ type: "image", data, mimeType: "image/png" }];

/** A blob the table and this machine hold, and an aged orphan no transcript names (the sweep must delete it). */
async function blobPair(db: LeaseDb, label: string): Promise<{ hash: string; local: string; orphan: string }> {
	await tableBlob(db, label);
	await tableBlob(db, `orphan of ${label}`);
	return {
		hash: hashFor(label),
		local: await agedBlob(root, label),
		orphan: await agedBlob(root, `orphan of ${label}`),
	};
}

/** The marked sweep, and what it left of the named blob and of the orphan. */
async function markedSweep(db: LeaseDb, label: string, pair: { local: string; orphan: string }) {
	const sweep = await runGcCommand({ flags: { agentDir: root, blobs: true, apply: true } });
	const held = await tableHashes(db);
	return {
		fromReferences: sweep.blobs?.fromReferences,
		errors: sweep.blobs?.errors,
		namedLocal: await Bun.file(pair.local).exists(),
		namedTable: held.includes(hashFor(label)),
		orphanLocal: await Bun.file(pair.orphan).exists(),
		orphanTable: held.includes(hashFor(`orphan of ${label}`)),
	};
}

const KEPT: Awaited<ReturnType<typeof markedSweep>> = {
	fromReferences: true,
	errors: [],
	namedLocal: true,
	namedTable: true,
	orphanLocal: false,
	orphanTable: false,
};

type MoveAt = "none" | "after-listing" | "before-reference-write";

/**
 * A session another build wrote a day ago with no reference row: `plain` (a build before the reference table) or
 * `escaped` (the E9 head's rule reads no `\u0062lob:`). `omp gc --backfill-refs --apply` runs alone, the mode that
 * runs while sessions write, and another process moves the session at `moveAt`, keeping its stored time. Then the
 * marked sweep runs on a quiet machine.
 */
async function moveDuringBackfill(db: LeaseDb, escaped: boolean, moveAt: MoveAt) {
	const store = await gcStore(db);
	const label = `moved ${escaped ? "escaped" : "plain"} ${moveAt}`;
	const pair = await blobPair(db, label);
	const from = sessionFile(`moved-from-${moveAt}`);
	const to = sessionFile(`moved-to-${moveAt}`);
	await directSession(db, from, transcript("moved", image(`blob:sha256:${pair.hash}`), escaped), DAY_MS);
	const other = await db.open({ claims: false });
	let moved = false;
	const move = async (): Promise<void> => {
		moved = true;
		await other.refresh();
		await other.rename(from, to);
		await other.drain();
	};
	const realRefresh = store.refresh.bind(store);
	const refresh = spyOn(store, "refresh").mockImplementation(async (...args: Parameters<typeof realRefresh>) => {
		const out = await realRefresh(...args);
		if (moveAt === "after-listing" && !moved && args.length === 0) await move();
		return out;
	});
	const tier = store.blobTier;
	const realBackfill = tier.backfillReferences!.bind(tier);
	const writes = spyOn(tier, "backfillReferences").mockImplementation(async (file, hashes) => {
		if (moveAt === "before-reference-write" && !moved && file === from) await move();
		return realBackfill(file, hashes);
	});
	const reads = spyOn(store, "readChunks");
	let backfill: GcResult;
	try {
		backfill = await runGcCommand({ flags: { agentDir: root, backfillRefs: true, apply: true } });
	} finally {
		refresh.mockRestore();
		writes.mockRestore();
	}
	const readPaths = reads.mock.calls.map(call => String(call[0]));
	reads.mockRestore();
	const where = moveAt === "none" ? from : to;
	const premise = {
		moved,
		errors: collectGcErrors(backfill),
		marked: backfill.backfillRefs?.marked,
		readFrom: readPaths.includes(from),
		fromRow: (await db.row(from)) !== undefined,
		toRow: (await db.row(to)) !== undefined,
		storedOlderThanMark: ((await storedMtime(db, where)) ?? Number.POSITIVE_INFINITY) < Date.now() - 6 * 60_000,
	};
	return { premise, refsTo: await referencedBy(db, to), label, pair, from, to, other };
}

describe("omp gc and the store's record of its session writes", () => {
	for (const { adapter, url } of LEASE_BACKENDS) {
		// A write queued before a live backfill that commits after it, with the time it was queued at, and no reference
		// row (an older build's rule reads no escaped spelling). Four minutes is within the stored-time skew; six is not.
		for (const minutes of [4, 6]) {
			test.skipIf(!url)(
				`a transcript stored after the mark with a time ${minutes} minutes before it: the marked sweep keeps its blob, on ${adapter}`,
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					await gcStore(db);
					const label = `queued ${minutes} minutes`;
					const pair = await blobPair(db, label);
					const backfill = await runGcCommand({ flags: { agentDir: root, backfillRefs: true, apply: true } });
					expect(backfill.backfillRefs).toEqual({ sessions: 0, marked: true, errors: [] });
					const file = sessionFile(`queued-${minutes}`);
					await directSession(
						db,
						file,
						transcript("queued", image(`blob:sha256:${pair.hash}`), true),
						minutes * 60_000,
					);
					expect(await referencedBy(db, file), "no reference row").toEqual([]);
					expect(await markedSweep(db, label, pair), "the blob the late transcript names").toEqual(KEPT);
				},
			);
		}

		for (const escaped of [false, true]) {
			test.skipIf(!url)(
				`control, no move, ${escaped ? "escaped" : "plain"}: the backfill references the blob and the marked sweep keeps it, on ${adapter}`,
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const run = await moveDuringBackfill(db, escaped, "none");
					expect(run.premise).toEqual({
						moved: false,
						errors: [],
						marked: true,
						readFrom: true,
						fromRow: true,
						toRow: false,
						storedOlderThanMark: true,
					});
					expect(await referencedBy(db, run.from)).toEqual([run.pair.hash]);
					expect(await markedSweep(db, run.label, run.pair)).toEqual(KEPT);
				},
			);
		}

		// A move after the backfill listed the store and before it read the session: the old name reads as gone.
		test.skipIf(!url)(
			`a session moved after the backfill's listing: the backfill references it under its new name, and the marked sweep keeps its blob, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const run = await moveDuringBackfill(db, false, "after-listing");
				expect(run.premise, "premise").toEqual({
					moved: true,
					errors: [],
					marked: true,
					readFrom: true,
					fromRow: false,
					toRow: true,
					storedOlderThanMark: true,
				});
				expect(run.refsTo, "the backfill lists the store again and reads the new name").toEqual([run.pair.hash]);
				expect(await markedSweep(db, run.label, run.pair), "the blob the moved transcript names").toEqual(KEPT);
			},
		);

		// A move after the backfill read the session and before it wrote its references: they go under the old name,
		// which the sweep's dangling pass drops.
		test.skipIf(!url)(
			`a session moved between the backfill's read and its reference write, escaped: the marked sweep keeps its blob, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const run = await moveDuringBackfill(db, true, "before-reference-write");
				expect(run.premise, "premise").toEqual({
					moved: true,
					errors: [],
					marked: true,
					readFrom: true,
					fromRow: false,
					toRow: true,
					storedOlderThanMark: true,
				});
				expect(await markedSweep(db, run.label, run.pair), "the blob the moved transcript names").toEqual(KEPT);
			},
		);

		// A move after the whole backfill, before the sweep, by a build that leaves the references under the old name
		// (an update of the session row's path alone), which the sweep's dangling pass then drops. The moved row keeps
		// its stored time from a day ago: only the database's record says it changed since the mark.
		test.skipIf(!url)(
			`a session moved after the backfill: the marked sweep reads it by the store's write record and keeps its blob, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const run = await moveDuringBackfill(db, true, "none");
				expect(run.premise.marked).toBe(true);
				expect(await referencedBy(db, run.from)).toEqual([run.pair.hash]);
				await db.sql(`UPDATE ${db.table} SET path = @1 WHERE path = @2`, [run.to, run.from]);
				expect(await referencedBy(db, run.to), "no reference under the new name").toEqual([]);
				expect(await storedMtime(db, run.to), "the move kept the stored time").toBeLessThan(
					Date.now() - 6 * 60_000,
				);
				expect(await markedSweep(db, run.label, run.pair), "the blob the moved transcript names").toEqual(KEPT);
			},
		);

		// The stored head under a title the store keeps beside the transcript: every read lays the title column over the
		// stored title slot, so no read shows the slot's bytes. The backfill and the open count them all the same.
		test.skipIf(!url)(
			`a blob named only in a stored title slot that the title column hides is referenced and kept, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const store = await gcStore(db);
				const label = "hidden title slot";
				const pair = await blobPair(db, label);
				const file = sessionFile("hidden-slot");
				const slot = serializeTitleSlot({ title: `blob:sha256:${pair.hash}`, source: "user", updatedAt: "t1" });
				await directSession(db, file, `${slot}${transcript("hidden", "no image")}`, DAY_MS);
				await db.sql(
					`UPDATE ${db.table} SET title = @1, title_source = @2, title_updated_at = @3 WHERE path = @4`,
					["Shown", "user", "t2", file],
				);
				await store.refresh();
				const shown: Uint8Array[] = [];
				for await (const chunk of store.readChunks(file)) shown.push(chunk);
				expect(Buffer.concat(shown).toString("utf8").includes(pair.hash), "no read shows the slot").toBe(false);
				const named = new Set<string>();
				await addStoredHeadBlobRefs(file, store, named);
				expect([...named], "what the open adds").toEqual([pair.hash]);
				const backfill = await runGcCommand({ flags: { agentDir: root, backfillRefs: true, apply: true } });
				expect({ result: backfill.backfillRefs, refs: await referencedBy(db, file) }).toEqual({
					result: { sessions: 1, marked: true, errors: [] },
					refs: [pair.hash],
				});
				expect(await markedSweep(db, label, pair), "the blob the hidden slot names").toEqual(KEPT);
			},
		);
	}

	test("--backfill-refs --blobs --apply under file session storage is refused before the sweep runs", async () => {
		resolveSpy = spyOn(sessionStorageConfig, "resolveSessionStorage").mockResolvedValue(new FileSessionStorage());
		const orphan = await agedBlob(root, "file storage orphan");
		const refused = await runGcCommand({ flags: { agentDir: root, blobs: true, backfillRefs: true, apply: true } });
		expect({
			refused: refused.refused,
			errors: collectGcErrors(refused),
			blobs: refused.blobs,
			orphan: await Bun.file(orphan).exists(),
		}).toEqual({
			refused: [expect.objectContaining({ phase: "backfill-refs", requested: true })],
			errors: [expect.stringMatching(/^backfill-refs: /)],
			blobs: undefined,
			orphan: true,
		});
		// Control: the sweep alone deletes that orphan, so the refused run is what kept it.
		const swept = await runGcCommand({ flags: { agentDir: root, blobs: true, apply: true } });
		expect({ errors: collectGcErrors(swept), orphan: await Bun.file(orphan).exists() }).toEqual({
			errors: [],
			orphan: false,
		});
	});
});

describe("omp gc's file sweep and a transcript rewritten between its two listings", () => {
	for (const restoreMtime of [false, true]) {
		test(`a same-length rewrite of a transcript stops the sweep, ${restoreMtime ? "its modification time set back" : "its modification time moved"}`, async () => {
			resolveSpy = spyOn(sessionStorageConfig, "resolveSessionStorage").mockResolvedValue(new FileSessionStorage());
			const name = "an older writer publishes an image";
			const local = await agedBlob(root, name);
			const file = sessionFile("same-length");
			const replacement = transcript("same-length", image(`blob:sha256:${hashFor(name)}`));
			// The same length, naming no blob: what the first listing and the reference walk see.
			const beforeText = replacement.replace(hashFor(name), "0".repeat(64));
			await fs.mkdir(path.dirname(file), { recursive: true });
			await fs.writeFile(file, beforeText);
			const oldTime = Math.floor((Date.now() - DAY_MS) / 1000);
			await fs.utimes(file, oldTime, oldTime);
			const before = await fs.stat(file);
			const realReadDir = fs.readdir;
			let observed: { inode: boolean; size: boolean; mtime: boolean; ctime: boolean } | undefined;
			// The blob directory is listed after the transcripts were read and before the second listing.
			const directories = spyOn(fs, "readdir").mockImplementation((async (
				...args: Parameters<typeof realReadDir>
			) => {
				if (String(args[0]) === path.dirname(local) && !observed) {
					// The kernel stamps file times from a coarse clock (a few milliseconds): past one tick of it, the
					// rewrite's change time differs from the first write's.
					await Bun.sleep(25);
					await fs.writeFile(file, replacement);
					if (restoreMtime) await fs.utimes(file, oldTime, oldTime);
					const after = await fs.stat(file);
					observed = {
						inode: before.ino === after.ino,
						size: before.size === after.size,
						mtime: before.mtimeMs === after.mtimeMs,
						ctime: before.ctimeMs < after.ctimeMs,
					};
				}
				return realReadDir(...args);
			}) as typeof fs.readdir);
			let result: GcResult;
			try {
				result = await runGcCommand({ flags: { agentDir: root, blobs: true, apply: true } });
			} finally {
				directories.mockRestore();
			}
			expect(observed, "premise: the same file was rewritten in place after it was read").toEqual({
				inode: true,
				size: true,
				mtime: restoreMtime,
				ctime: true,
			});
			expect(await Bun.file(file).text(), "premise: the transcript now names the blob").toContain(hashFor(name));
			expect(
				{ kept: await Bun.file(local).exists(), errors: collectGcErrors(result) },
				"a transcript that changed while the sweep decided stops it",
			).toEqual({ kept: true, errors: [expect.stringMatching(/changed while the sweep was deciding/)] });
		});
	}
});
