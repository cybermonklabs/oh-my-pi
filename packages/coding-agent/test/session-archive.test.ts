import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { gzipSync } from "node:zlib";
import { type GcResult, runGcCommand } from "@oh-my-pi/pi-coding-agent/cli/gc-cli";
import { exportFromFile } from "@oh-my-pi/pi-coding-agent/export/html";
import {
	ARCHIVED_SESSION_SUFFIX,
	getArchivedSessionsDir,
	liveSessionPathForArchive,
	type RestoredSession,
	restoreArchivedSession,
} from "@oh-my-pi/pi-coding-agent/session/session-archive";
import { withGcLock } from "@oh-my-pi/pi-coding-agent/session/gc-lock";
import { resolveResumableSession } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	heldJournalSpend,
	SESSION_STAGING_RE,
	sessionStagingPath,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getAgentDir, getSessionsDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";

const SESSION_ID = "01a18630-42ae-7117-ba7c-029b1eee0f4b";
const PROMPT = "reply with exactly BRIDGE-PROOF-ONE";
let root: string;
let originalAgentDir: string;
let sessionFile: string;
let archiveFile: string;

/** The archive copy `gc --archive --apply` writes for a live transcript. */
function archivePathFor(file: string): string {
	return path.join(root, "archive", "sessions", `${path.relative(getSessionsDir(root), file)}.gz`);
}

function sessionBody(id: string, prompt: string, cwd: string): string {
	return `${[
		JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-01-01T00:00:00.000Z", cwd }),
		JSON.stringify({ type: "message", id: "m1", message: { role: "user", content: prompt } }),
		JSON.stringify({ type: "message", id: "m2", message: { role: "assistant", content: [] } }),
	].join("\n")}\n`;
}

async function writeSession(stamp: string, id: string, prompt = PROMPT): Promise<string> {
	const dir = path.join(getSessionsDir(root), "--work--");
	await fs.mkdir(dir, { recursive: true });
	const file = path.join(dir, `${stamp}_${id}.jsonl`);
	await Bun.write(file, sessionBody(id, prompt, root));
	return file;
}

async function archiveEverything(): Promise<GcResult> {
	// Reading a session can touch its mtime, and gc keeps anything written
	// inside its five-minute write grace — the nested transcripts too.
	const old = new Date(Date.now() - 30 * 86_400_000);
	const bucket = path.join(getSessionsDir(root), "--work--");
	for (const entry of await fs.readdir(bucket, { recursive: true })) {
		await fs.utimes(path.join(bucket, entry), old, old).catch(() => undefined);
	}
	return runGcCommand({
		flags: {
			agentDir: root,
			archive: true,
			apply: true,
			json: true,
			coldArchiveAfterDays: 0,
			retainNewestGlobal: 0,
			retainNewestPerCwd: 0,
		},
	});
}

beforeEach(async () => {
	originalAgentDir = getAgentDir();
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-session-archive-"));
	setAgentDir(root);
	sessionFile = await writeSession("2026-01-01T00-00-00-000Z", SESSION_ID);
	archiveFile = archivePathFor(sessionFile);
});

afterEach(async () => {
	setAgentDir(originalAgentDir);
	await fs.rm(root, { recursive: true, force: true });
});

test("a session archived by gc resumes by id and comes back byte for byte", async () => {
	const original = await fs.readFile(sessionFile);
	expect((await archiveEverything()).archive).toMatchObject({ archived: 1, errors: [] });
	expect(await Bun.file(sessionFile).exists()).toBe(false);
	expect(await Bun.file(archiveFile).exists()).toBe(true);

	const match = await resolveResumableSession(SESSION_ID, root);
	expect(match?.scope).toBe("archive");
	expect(match?.session.id).toBe(SESSION_ID);

	const manager = await SessionManager.open(match?.session.path ?? "", undefined, undefined, {
		suppressBreadcrumb: true,
		throwIfMissing: true,
	});
	try {
		expect(manager.getSessionFile()).toBe(sessionFile);
		expect(await fs.readFile(sessionFile)).toEqual(original);
		// The archive stays until a holder of the session's ownership lease drops it: a restore cannot
		// prove across its own `rm` that the live transcript still holds the archived bytes.
		expect(await Bun.file(archiveFile).exists()).toBe(true);
		const texts = manager
			.getEntries()
			.filter(entry => entry.type === "message")
			.map(entry => JSON.stringify(entry));
		expect(texts.some(text => text.includes(PROMPT))).toBe(true);
	} finally {
		await manager.close();
	}
});

test("exporting an archived session yields the same document as live, subagent transcripts included", async () => {
	const artifacts = sessionFile.slice(0, -".jsonl".length);
	await fs.mkdir(artifacts, { recursive: true });
	await Bun.write(path.join(artifacts, "sub.jsonl"), sessionBody("sub-1", "nested subagent prompt", root));
	const livePath = path.join(root, "live.html");
	await exportFromFile(sessionFile, { outputPath: livePath });
	const live = await Bun.file(livePath).text();
	expect(live).toContain("subSessions");
	await archiveEverything();
	const archivedPath = path.join(root, "archived.html");

	await exportFromFile(archiveFile, { outputPath: archivedPath });

	expect(await Bun.file(archivedPath).text()).toBe(live);
});

test("gc --restore brings an archived session back and names what it cannot restore", async () => {
	await archiveEverything();

	const result = await runGcCommand({ flags: { agentDir: root, restore: SESSION_ID, apply: true, json: true } });

	expect(result.restore?.errors).toEqual([]);
	expect(result.restore?.sessionPath).toBe(sessionFile);
	expect(result.restore?.bytes).toBeGreaterThan(0);
	expect(result.restore?.notRestored.join("\n")).toContain("prompt history");
	expect(await Bun.file(sessionFile).exists()).toBe(true);
	// `gc --restore` deletes no archive either: the lease it could take does not converge on one journal.
	expect(await Bun.file(archiveFile).exists()).toBe(true);
	// A restore runs alone, so nothing else in this agent dir was swept.
	expect(result.archive).toBeUndefined();
});

test("gc --restore reports an unknown session instead of claiming success", async () => {
	await archiveEverything();

	const result = await runGcCommand({ flags: { agentDir: root, restore: "deadbeef", apply: true, json: true } });

	expect(result.restore?.sessionPath).toBeUndefined();
	expect(result.restore?.errors.join("\n")).toContain('no archived session matches "deadbeef"');
	expect(await Bun.file(archiveFile).exists()).toBe(true);
});

test("gc --restore refuses an id prefix that matches two archived sessions", async () => {
	const second = await writeSession(
		"2026-01-02T00-00-00-000Z",
		`${SESSION_ID.slice(0, 8)}-0000-7000-0000-000000000000`,
	);
	await archiveEverything();

	const result = await runGcCommand({
		flags: { agentDir: root, restore: SESSION_ID.slice(0, 8), apply: true, json: true },
	});

	expect(result.restore?.sessionPath).toBeUndefined();
	expect(result.restore?.errors.join("\n")).toContain("matches 2 archived sessions");
	expect(await Bun.file(archiveFile).exists()).toBe(true);
	expect(await Bun.file(archivePathFor(second)).exists()).toBe(true);
});

test("gc --restore dry run reports the refusal instead of promising a restore", async () => {
	await archiveEverything();
	// A live file back under the archived name: --apply would refuse this.
	await Bun.write(sessionFile, sessionBody(SESSION_ID, PROMPT, root));

	const result = await runGcCommand({ flags: { agentDir: root, restore: SESSION_ID, json: true } });

	expect(result.restore?.sessionPath).toBeUndefined();
	expect(result.restore?.errors.join("\n")).toContain("already exists");
});

test("gc --restore refuses to run beside a phase it would silently skip", async () => {
	await archiveEverything();

	await expect(
		runGcCommand({ flags: { agentDir: root, restore: SESSION_ID, archive: true, apply: true, json: true } }),
	).rejects.toThrow("--restore runs alone");
	expect(await Bun.file(archiveFile).exists()).toBe(true);
});

test("gc --restore leaves a .jsonl.gz outside the archive where its owner put it", async () => {
	const foreign = path.join(root, "backups", "mine.jsonl.gz");
	await Bun.write(foreign, gzipSync(Buffer.from(sessionBody(SESSION_ID, PROMPT, root))));

	const result = await runGcCommand({ flags: { agentDir: root, restore: foreign, apply: true, json: true } });

	expect(result.restore?.errors.join("\n")).toContain("gunzip");
	expect(await Bun.file(foreign).exists()).toBe(true);
	expect(await Bun.file(path.join(root, "backups", "mine.jsonl")).exists()).toBe(false);
});

test("a symlinked transcript is archived by content, and the file it points at is left alone", async () => {
	const store = path.join(root, "offload");
	await fs.mkdir(store, { recursive: true });
	const target = path.join(store, "offloaded.jsonl");
	const original = await fs.readFile(sessionFile);
	await fs.rename(sessionFile, target);
	await fs.symlink(target, sessionFile);

	const result = await archiveEverything();

	expect(result.archive).toMatchObject({ archived: 1, errors: [] });
	expect(await Bun.file(sessionFile).exists()).toBe(false);
	expect(Bun.gunzipSync(await fs.readFile(archiveFile))).toEqual(new Uint8Array(original));
	// omp deletes nothing outside its own storage, and says what it left.
	expect(await Bun.file(target).exists()).toBe(true);
	expect(result.archive?.orphanedTargets).toEqual([target]);
});

test("a file a transcript was symlinked to is not deleted when it is shared", async () => {
	const keep = path.join(root, "notes", "keep.jsonl");
	await fs.mkdir(path.dirname(keep), { recursive: true });
	await fs.rename(sessionFile, keep);
	await fs.symlink(keep, sessionFile);
	const second = path.join(path.dirname(sessionFile), `2026-01-02T00-00-00-000Z_${SESSION_ID}.jsonl`);
	await fs.symlink(keep, second);

	await archiveEverything();

	// Archiving one name must not destroy the bytes the other name still reads.
	expect(await Bun.file(keep).exists()).toBe(true);
	expect(await Bun.file(keep).text()).toContain(PROMPT);
});

test("gc --archive finishes a move a killed run left half-done instead of wedging", async () => {
	await archiveEverything();
	// A run killed between the archive landing and the transcript being dropped.
	await Bun.write(sessionFile, Bun.gunzipSync(await fs.readFile(archiveFile)));

	const result = await archiveEverything();

	expect(result.archive).toMatchObject({ archived: 1, errors: [] });
	expect(await Bun.file(sessionFile).exists()).toBe(false);
	expect(await Bun.file(archiveFile).exists()).toBe(true);
});

test("gc --archive refuses an archive destination holding a different session", async () => {
	await Bun.write(archiveFile, gzipSync(Buffer.from(sessionBody("someone-else", "other", root))));

	const result = await archiveEverything();

	expect(result.archive?.archived).toBe(0);
	expect(result.archive?.errors.join("\n")).toContain("holds a different session");
	expect(await Bun.file(sessionFile).exists()).toBe(true);
});

test("gc --archive keeps the session's artifact tree readable from the archive", async () => {
	const artifacts = sessionFile.slice(0, -".jsonl".length);
	const nestedStore = path.join(root, "offload-nested");
	await fs.mkdir(nestedStore, { recursive: true });
	const nestedTarget = path.join(nestedStore, "sub.jsonl");
	await Bun.write(nestedTarget, sessionBody("sub-1", "nested", root));
	await fs.mkdir(artifacts, { recursive: true });
	await fs.symlink(nestedTarget, path.join(artifacts, "sub.jsonl"));

	await archiveEverything();

	// The archive holds the bytes, not a pointer into a tree that may move.
	const archivedNested = path.join(archiveFile.slice(0, -".jsonl.gz".length), "sub.jsonl");
	expect((await fs.lstat(archivedNested)).isSymbolicLink()).toBe(false);
	expect(await Bun.file(archivedNested).text()).toContain("sub-1");
});

test("restoring an archived session waits for a maintenance run instead of failing", async () => {
	await archiveEverything();
	const acquired = Promise.withResolvers<void>();
	const holder = Promise.withResolvers<void>();
	const held = withGcLock(root, async () => {
		acquired.resolve();
		await holder.promise;
	});
	await acquired.promise;

	const restoring = restoreArchivedSession(archiveFile, root);
	// The lock is a file and waiting for it is a real retry loop against the
	// real clock; there is no signal to await for "the restore is queued".
	await Bun.sleep(100);
	holder.resolve();
	await held;

	expect((await restoring).sessionPath).toBe(sessionFile);
	expect(await Bun.file(sessionFile).exists()).toBe(true);
});

test("a symlinked sessions directory is not reported as an orphaned link target", async () => {
	const real = path.join(root, "sessions-elsewhere");
	await fs.rename(getSessionsDir(root), real);
	await fs.symlink(real, getSessionsDir(root));

	const result = await archiveEverything();

	expect(result.archive).toMatchObject({ archived: 1, errors: [] });
	// Only a transcript that is itself a link has a target to report.
	expect(result.archive?.orphanedTargets).toEqual([]);
});

test("a broken link inside an artifact tree is skipped and counted, not left blocking the session", async () => {
	const artifacts = sessionFile.slice(0, -".jsonl".length);
	await fs.mkdir(artifacts, { recursive: true });
	await Bun.write(path.join(artifacts, "kept.txt"), "kept");
	await fs.symlink(path.join(root, "gone.jsonl"), path.join(artifacts, "dangling.jsonl"));

	const result = await archiveEverything();

	expect(result.archive).toMatchObject({ archived: 1, brokenLinks: 1, errors: [] });
	expect(await Bun.file(archiveFile).exists()).toBe(true);
	expect(await Bun.file(path.join(archiveFile.slice(0, -".jsonl.gz".length), "kept.txt")).text()).toBe("kept");
});

test("a damaged archive is reported as unreadable, not as a session that does not exist", async () => {
	await archiveEverything();
	// Truncating the gzip member: trailing bytes after a complete member are
	// tolerated by design, a short member is not.
	const archived = await fs.readFile(archiveFile);
	await Bun.write(archiveFile, archived.subarray(0, archived.length - 8));

	const match = await resolveResumableSession(SESSION_ID, root);
	expect(match?.scope).toBe("archive");
	expect(match?.session.path).toBe(archiveFile);

	await expect(
		SessionManager.open(archiveFile, undefined, undefined, { suppressBreadcrumb: true, throwIfMissing: true }),
	).rejects.toThrow(archiveFile);
	const dryRun = await runGcCommand({ flags: { agentDir: root, restore: SESSION_ID, json: true } });
	expect(dryRun.restore?.sessionPath).toBeUndefined();
	expect(dryRun.restore?.errors.join("\n")).toContain("cannot be read");
});

test("opening an archived session a second time finds the one already restored", async () => {
	await archiveEverything();
	const first = await restoreArchivedSession(archiveFile, root);

	// What a second process that queued for the lock sees: the archive is gone
	// and the live transcript is there, which is what it wanted.
	const second = await restoreArchivedSession(archiveFile, root);

	expect(second.sessionPath).toBe(first.sessionPath);
	expect(await Bun.file(sessionFile).exists()).toBe(true);
});

test("a restore whose artifact tree did not come back can be finished by a retry", async () => {
	const artifacts = sessionFile.slice(0, -".jsonl".length);
	await fs.mkdir(artifacts, { recursive: true });
	await Bun.write(path.join(artifacts, "sub.jsonl"), sessionBody("sub-1", "nested", root));
	await archiveEverything();
	// The shape an interrupted restore leaves: transcript live, tree still in
	// the archive beside the `.gz` the first attempt kept.
	await Bun.write(sessionFile, Bun.gunzipSync(await fs.readFile(archiveFile)));

	const second = await restoreArchivedSession(archiveFile, root);

	expect(second.artifactsRestored).toBe(true);
	expect(await Bun.file(path.join(artifacts, "sub.jsonl")).text()).toContain("sub-1");
	expect(await Bun.file(archiveFile).exists()).toBe(true);
});

test("a restore refuses an archive that is not the session already at that path", async () => {
	await archiveEverything();
	await Bun.write(sessionFile, sessionBody(SESSION_ID, "a different conversation", root));

	await expect(restoreArchivedSession(archiveFile, root)).rejects.toThrow("different session file");
	expect(await Bun.file(archiveFile).exists()).toBe(true);
});

test("a half-restored session that has since been resumed still gets its artifact tree back", async () => {
	const artifacts = sessionFile.slice(0, -".jsonl".length);
	await fs.mkdir(artifacts, { recursive: true });
	await Bun.write(path.join(artifacts, "sub.jsonl"), sessionBody("sub-1", "nested", root));
	await archiveEverything();
	// Transcript back and carried on, artifact tree still in the archive.
	await Bun.write(sessionFile, Bun.gunzipSync(await fs.readFile(archiveFile)));
	await fs.appendFile(
		sessionFile,
		`${JSON.stringify({ type: "message", id: "m3", message: { role: "user", content: "later" } })}\n`,
	);

	const restored = await restoreArchivedSession(archiveFile, root);

	expect(restored.artifactsRestored).toBe(true);
	expect(await Bun.file(path.join(artifacts, "sub.jsonl")).text()).toContain("sub-1");
	expect(await Bun.file(archiveFile).exists()).toBe(true);
	// The turn taken after the restore is still there.
	expect(await Bun.file(sessionFile).text()).toContain("later");
});

test("a restore never overwrites a live artifact file with the archived copy", async () => {
	const artifacts = sessionFile.slice(0, -".jsonl".length);
	await fs.mkdir(artifacts, { recursive: true });
	await Bun.write(path.join(artifacts, "sub.jsonl"), "ARCHIVED\n");
	await archiveEverything();
	await Bun.write(sessionFile, Bun.gunzipSync(await fs.readFile(archiveFile)));
	await Bun.write(path.join(artifacts, "sub.jsonl"), "NEWER-LIVE\n");

	await restoreArchivedSession(archiveFile, root);

	expect(await Bun.file(path.join(artifacts, "sub.jsonl")).text()).toBe("NEWER-LIVE\n");
});

test("a restore interrupted mid-copy leaves no partial file for the retry to mistake for a finished one", async () => {
	const artifacts = sessionFile.slice(0, -".jsonl".length);
	await fs.mkdir(artifacts, { recursive: true });
	await Bun.write(path.join(artifacts, "sub.jsonl"), "COMPLETE-SUBAGENT-TRANSCRIPT\n");
	await archiveEverything();
	await Bun.write(sessionFile, Bun.gunzipSync(await fs.readFile(archiveFile)));
	// What a killed copy used to leave behind: a short file at the real path.
	// A restore must not take it for the finished one and drop the archive's.
	await fs.mkdir(artifacts, { recursive: true });
	await Bun.write(path.join(artifacts, "sub.jsonl.1.2.restore.tmp"), "COMPLETE-SUBAG");

	const restored = await restoreArchivedSession(archiveFile, root);

	expect(restored.artifactsRestored).toBe(true);
	expect(await Bun.file(path.join(artifacts, "sub.jsonl")).text()).toBe("COMPLETE-SUBAGENT-TRANSCRIPT\n");
});

test("a restore reports a live directory standing where an archived artifact file belongs", async () => {
	const artifacts = sessionFile.slice(0, -".jsonl".length);
	await fs.mkdir(artifacts, { recursive: true });
	await Bun.write(path.join(artifacts, "sub.jsonl"), "ARCHIVED\n");
	await archiveEverything();
	await Bun.write(sessionFile, Bun.gunzipSync(await fs.readFile(archiveFile)));
	await fs.mkdir(path.join(artifacts, "sub.jsonl"), { recursive: true });

	const restored = await restoreArchivedSession(archiveFile, root);

	expect(restored.artifactsRestored).toBe(false);
	expect(restored.notRestored.join("\n")).toContain("artifact tree");
	// Nothing archived is dropped while it has nowhere to go.
	expect(await Bun.file(archiveFile).exists()).toBe(true);
	expect(await Bun.file(path.join(archiveFile.slice(0, -".jsonl.gz".length), "sub.jsonl")).text()).toBe("ARCHIVED\n");
});

test("gc reclaims the temps a killed restore leaves behind, transcript or not", async () => {
	const artifacts = sessionFile.slice(0, -".jsonl".length);
	await fs.mkdir(artifacts, { recursive: true });
	// The names `copyEntryDereferenced` publishes through, left by a kill. An
	// artifact tree is mostly not transcripts.
	const old = new Date(Date.now() - 86_400_000);
	const leftovers = [
		path.join(artifacts, ".sub.jsonl.0123456789abcdef.tmp"),
		path.join(artifacts, ".0.bash.log.0123456789abcdee.tmp"),
	];
	for (const leftover of leftovers) {
		await Bun.write(leftover, "half an artifact");
		await fs.utimes(leftover, old, old);
	}

	const result = await runGcCommand({
		flags: { agentDir: root, archive: true, apply: true, json: true, retainNewestGlobal: 99 },
	});

	expect(result.archive?.deletedTemps).toBe(2);
	for (const leftover of leftovers) expect(await Bun.file(leftover).exists()).toBe(false);
});

/** A journal of `id`, long enough that writing a summary beside it would show as corruption of the bytes. */
function raceJournal(id: string): string {
	return `${[
		JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-01-01T00:00:00Z", cwd: "/" }),
		JSON.stringify({
			type: "message",
			id: "m1",
			message: {
				role: "user",
				content: "A body long enough to show whether writing a spend sidecar corrupts the journal.",
			},
		}),
	].join("\n")}\n`;
}

/** An archived root with one archived child journal, and the live paths each belongs at. */
async function seedArchivedSession(dir: string) {
	const storage = new FileSessionStorage();
	const archive = path.join(getArchivedSessionsDir(dir), "project", `root${ARCHIVED_SESSION_SUFFIX}`);
	const live = liveSessionPathForArchive(archive, dir);
	if (!live) throw new Error(`no live path for ${archive}`);
	const source = path.join(archive.slice(0, -ARCHIVED_SESSION_SUFFIX.length), "Worker.jsonl");
	const target = path.join(live.slice(0, -".jsonl".length), "Worker.jsonl");
	await Bun.write(archive, gzipSync(raceJournal("root-aaa")), { createPath: true });
	storage.writeTextSync(source, raceJournal("child-aa"), { spendCost: 2 });
	return { storage, archive, live, source, target };
}

test.each([false, true])(
	"keeps the current child journal and its spend after bind (replacement after stat: %s)",
	async replace => {
		using dir = TempDir.createSync("@archive-race-bind-");
		const { storage, archive, source, target } = await seedArchivedSession(dir.path());
		const realStat = fsSync.statSync;
		let winnerWasValid = false;
		// This seam only controls scheduling. The replacement and both sidecar writes are real.
		const observer = spyOn(fsSync, "statSync").mockImplementation(((name, opts) => {
			const stat = realStat(name, opts);
			if (replace && name === source && fsSync.existsSync(target) && !winnerWasValid) {
				storage.writeTextSync(target, raceJournal("child-zz"), { spendCost: 3 });
				winnerWasValid = heldJournalSpend(target)?.cost === 3;
			}
			return stat;
		}) as typeof realStat);
		try {
			expect(await restoreArchivedSession(archive, dir.path())).toMatchObject({
				artifactsRestored: true,
				notRestored: [],
			});
		} finally {
			observer.mockRestore();
		}

		expect(winnerWasValid).toBe(replace);
		// The winner's bytes stay, and so does the summary it published for them.
		expect(await Bun.file(target).text()).toBe(raceJournal(replace ? "child-zz" : "child-aa"));
		expect((await storage.readSpend([target])).get(target)).toBe(replace ? 3 : 2);
	},
);

test.each(["before", "after"] as const)(
	"preserves the archive when an unrelated live root is published %s the temporary hard link",
	async when => {
		using dir = TempDir.createSync("@archive-race-root-");
		const { storage, archive, live, source, target } = await seedArchivedSession(dir.path());
		const realLink = fs.link;
		let winnerPublished = false;
		const observer = spyOn(fs, "link").mockImplementation(async (from, to) => {
			if (to === live && when === "before") {
				storage.writeTextSync(live, raceJournal("root-zzz"), { spendCost: 3 });
				winnerPublished = true;
			}
			await realLink(from, to);
			if (to === live && when === "after") {
				storage.writeTextSync(live, raceJournal("root-zzz"), { spendCost: 3 });
				winnerPublished = true;
			}
		});
		let error: unknown;
		try {
			await restoreArchivedSession(archive, dir.path());
		} catch (caught) {
			error = caught;
		} finally {
			observer.mockRestore();
		}

		expect(winnerPublished).toBe(true);
		expect(await Bun.file(live).text()).toBe(raceJournal("root-zzz"));
		// The archive is the only copy of the archived session: a link that no longer names what it linked
		// is no reason to drop it, and no reason to hang its children under somebody else's root.
		expect({
			archive: await Bun.file(archive).exists(),
			archivedChild: await Bun.file(source).exists(),
			liveChild: await Bun.file(target).exists(),
		}).toEqual({ archive: true, archivedChild: true, liveChild: false });
		expect(String(error)).toContain("different session file");
	},
);

test("keeps the archive when the live root is replaced while the artifact tree comes home", async () => {
	using dir = TempDir.createSync("@archive-race-late-");
	const { storage, archive, live, target } = await seedArchivedSession(dir.path());
	// The live root already holds what the archive holds, so the restore attaches the tree to the live file.
	storage.writeTextSync(live, raceJournal("root-aaa"), { spendCost: 1 });
	const realLink = fs.link;
	let replaced = false;
	const observer = spyOn(fs, "link").mockImplementation(async (from, to) => {
		await realLink(from, to);
		if (to === target && !replaced) {
			storage.writeTextSync(live, raceJournal("root-zzz"), { spendCost: 3 });
			replaced = true;
		}
	});
	let restored: RestoredSession;
	try {
		restored = await restoreArchivedSession(archive, dir.path());
	} finally {
		observer.mockRestore();
	}

	expect(replaced).toBe(true);
	expect(await Bun.file(live).text()).toBe(raceJournal("root-zzz"));
	// Any reading of the live root is out of date the moment it returns, so the archive is what survives
	// a writer that replaces the file while the restore runs.
	expect(await Bun.file(archive).exists()).toBe(true);
	expect(restored.artifactsRestored).toBe(true);
});

test("reports an artifact whose name was taken and could not be read, and keeps the archive", async () => {
	using dir = TempDir.createSync("@archive-unknown-child-");
	const { storage, archive, source, target } = await seedArchivedSession(dir.path());
	const realLink = fs.link;
	let taken = false;
	const observer = spyOn(fs, "link").mockImplementation(async (from, to) => {
		if (to !== target) return realLink(from, to);
		storage.writeTextSync(target, raceJournal("child-zz"), { spendCost: 3 });
		try {
			await realLink(from, to);
		} catch (error) {
			taken = true;
			// The writer that took the name drops its journal before the restore can look at it.
			await fs.rm(target, { force: true });
			throw error;
		}
	});
	let restored: RestoredSession;
	try {
		restored = await restoreArchivedSession(archive, dir.path());
	} finally {
		observer.mockRestore();
	}

	expect(taken).toBe(true);
	// An absence a restore could not read is unknown, and an unknown is reported, never returned as done.
	expect(restored.artifactsRestored).toBe(false);
	expect(restored.notRestored.join("\n")).toContain("could not be read");
	expect({ archive: await Bun.file(archive).exists(), archivedChild: await Bun.file(source).exists() }).toEqual({
		archive: true,
		archivedChild: true,
	});
});

test("keeps the archive of a restored session, and gc keeps it too", async () => {
	using dir = TempDir.createSync("@archive-owner-keep-");
	const { archive, live, source, target } = await seedArchivedSession(dir.path());

	const restored = await restoreArchivedSession(archive, dir.path());

	expect(restored.artifactsRestored).toBe(true);
	// No reading a restore can take holds across its own `rm`: a writer may truncate or replace the live
	// transcript in that gap, and the archive is the only other copy. So the restore leaves it.
	expect({ archive: await Bun.file(archive).exists(), archivedChild: await Bun.file(source).exists() }).toEqual({
		archive: true,
		archivedChild: true,
	});
	expect(await Bun.file(live).text()).toBe(raceJournal("root-aaa"));
	expect(await Bun.file(target).text()).toBe(raceJournal("child-aa"));

	// Nor does `omp gc --restore`. The writer's ownership lease is keyed by session id under a
	// configurable state root, so two processes on one host can each hold "the" lease of one journal: a
	// delete gated on it has the window the restore no longer has. It says the archive stays.
	const result = await runGcCommand({ flags: { agentDir: dir.path(), restore: "root", apply: true, json: true } });

	expect(result.restore?.errors).toEqual([]);
	expect(result.restore?.notRestored.join("\n")).toContain(archive);
	expect(await Bun.file(archive).exists()).toBe(true);
	expect(await Bun.file(source).exists()).toBe(true);
	expect(await Bun.file(live).text()).toBe(raceJournal("root-aaa"));
});

test("leaves a summary name that is a hard link to a live transcript alone", async () => {
	using dir = TempDir.createSync("@archive-sidecar-name-");
	const { storage, archive, live, target } = await seedArchivedSession(dir.path());
	storage.writeTextSync(live, raceJournal("root-aaa"), { spendCost: 1 });
	await fs.mkdir(path.dirname(target), { recursive: true });
	// The child's summary name is a second link to the live root transcript. No concurrent writer is
	// needed: a summary written into that name is written into the transcript's own first line.
	await fs.link(live, `${target}.spend`);

	const restored = await restoreArchivedSession(archive, dir.path());

	expect(restored.artifactsRestored).toBe(true);
	expect(await Bun.file(`${target}.spend`).text()).toBe(raceJournal("root-aaa"));
	expect(await Bun.file(live).text()).toBe(raceJournal("root-aaa"));
	expect(await Bun.file(archive).exists()).toBe(true);
});

test("carries the archived cost to the live child, and copies no summary of the archive's own", async () => {
	using dir = TempDir.createSync("@archive-sidecar-carry-");
	const { storage, archive, source, target } = await seedArchivedSession(dir.path());
	// A summary in the archive whose journal is not there at all: nothing republishes it, and a copy of it
	// into the live tree would be 118 bytes naming a file that exists nowhere.
	const ghost = path.join(path.dirname(source), "Ghost.jsonl.spend");
	await fs.copyFile(`${source}.spend`, ghost);

	const restored = await restoreArchivedSession(archive, dir.path());

	expect(restored.artifactsRestored).toBe(true);
	expect((await storage.readSpend([target])).get(target)).toBe(2);
	expect(await Bun.file(path.join(path.dirname(target), "Ghost.jsonl.spend")).exists()).toBe(false);
	// The archive keeps its own summaries, which name the archived files and are valid for nothing else.
	expect(await Bun.file(`${source}.spend`).exists()).toBe(true);
	expect(await Bun.file(ghost).exists()).toBe(true);
});

test.each([false, true])(
	"does not truncate a published root through an occupied stage name (collision: %s)",
	async collision => {
		using dir = TempDir.createSync("@archive-race-stage-");
		const archive = path.join(getArchivedSessionsDir(dir.path()), "project", `root${ARCHIVED_SESSION_SUFFIX}`);
		const live = liveSessionPathForArchive(archive, dir.path());
		if (!live) throw new Error(`no live path for ${archive}`);
		const original = "archived journal\n";
		const winner = "foreign journal already published\n";
		await Bun.write(archive, gzipSync(original), { createPath: true });
		const realOpen = fs.open;
		let claimed = false;
		let published = false;
		const observer = spyOn(fs, "open").mockImplementation(async (name, flags, mode) => {
			// A different no-replace publisher got this exact staging name first, and linked it to the root.
			const staging = SESSION_STAGING_RE.exec(path.basename(String(name)))?.[1] === path.basename(live);
			if (collision && staging && !claimed) {
				claimed = true;
				await fs.writeFile(name, winner, { flag: "wx" });
				await fs.link(name, live);
				published = true;
			}
			return realOpen(name, flags, mode);
		});
		try {
			await restoreArchivedSession(archive, dir.path()).catch(error => {
				if (!collision) throw error;
			});
		} finally {
			observer.mockRestore();
		}

		expect(published).toBe(collision);
		// A staging name is a hard link like any other: a restore that writes through one it did not create
		// destroys the live bytes before its no-replace publish is ever reached.
		expect(await Bun.file(live).text()).toBe(collision ? winner : original);
		expect(await Bun.file(archive).exists()).toBe(true);
	},
);

test("gc unlinks an aged staged hard link but leaves the canonical artifact", async () => {
	using dir = TempDir.createSync("@archive-race-sweep-");
	const archive = path.join(getArchivedSessionsDir(dir.path()), "project", `root${ARCHIVED_SESSION_SUFFIX}`);
	const live = liveSessionPathForArchive(archive, dir.path());
	if (!live) throw new Error(`no live path for ${archive}`);
	const canonical = path.join(live.slice(0, -".jsonl".length), "artifact.log");
	const staged = sessionStagingPath(canonical);
	const unrelated = path.join(path.dirname(canonical), ".other-file.tmp");
	const age = new Date(Date.now() - 86_400_000);
	await Bun.write(staged, "artifact\n", { createPath: true });
	await Bun.write(unrelated, "not a staging name\n");
	await fs.utimes(staged, age, age);
	await fs.utimes(unrelated, age, age);
	await fs.link(staged, canonical);
	const before = await fs.stat(canonical, { bigint: true });
	expect(before.nlink).toBe(2n);

	const result = await runGcCommand({ flags: { agentDir: dir.path(), archive: true, apply: true, json: true } });

	// What an exclusive stage left behind by a kill costs: the name, and nothing of the file it published.
	expect(result.archive?.deletedTemps).toBe(1);
	expect(await Bun.file(staged).exists()).toBe(false);
	expect(await Bun.file(unrelated).text()).toBe("not a staging name\n");
	expect(await Bun.file(canonical).text()).toBe("artifact\n");
	const after = await fs.stat(canonical, { bigint: true });
	expect(after.ino).toBe(before.ino);
	expect(after.nlink).toBe(1n);
});

test("a restore sets the mode of the directories it creates and leaves a live one's alone", async () => {
	const artifacts = sessionFile.slice(0, -".jsonl".length);
	const inner = path.join(artifacts, "deep");
	await fs.mkdir(inner, { recursive: true });
	await Bun.write(path.join(inner, "sub.jsonl"), "ARCHIVED\n");
	await fs.chmod(inner, 0o700);
	await fs.chmod(artifacts, 0o755);
	await archiveEverything();
	await Bun.write(sessionFile, Bun.gunzipSync(await fs.readFile(archiveFile)));
	// The live tree holds the artifact root again, with the mode its owner gave it.
	await fs.mkdir(artifacts, { recursive: true });
	await fs.chmod(artifacts, 0o700);

	const restored = await restoreArchivedSession(archiveFile, root);

	expect(restored).toMatchObject({ artifactsRestored: true, notRestored: [] });
	// A directory the restore did not create is not its to change; one it created gets the archived mode,
	// which the umask would otherwise widen.
	expect((await fs.stat(artifacts)).mode & 0o777).toBe(0o700);
	expect((await fs.stat(inner)).mode & 0o777).toBe(0o700);
	expect(await Bun.file(path.join(inner, "sub.jsonl")).text()).toBe("ARCHIVED\n");
});
