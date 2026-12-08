import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { appendFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { gzipSync } from "node:zlib";
import { type GcResult, runGcCommand } from "@oh-my-pi/pi-coding-agent/cli/gc-cli";
import { exportFromFile } from "@oh-my-pi/pi-coding-agent/export/html";
import {
	archiveRestoreCommand,
	getArchivedSessionsDir,
	restoreArchivedSession,
	restoreArchivedSessionLocked,
} from "@oh-my-pi/pi-coding-agent/session/session-archive";
import { withGcLock } from "@oh-my-pi/pi-coding-agent/session/gc-lock";
import { resolveResumableSession } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager, type SessionStorageNotice } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { registerRpcPersistenceSurface } from "../src/modes/rpc/rpc-mode";
import { planStrip } from "../src/cli/gc-strip";
import * as fsPublication from "@oh-my-pi/pi-natives/fs-publication";
import { __saveDirsForTests, getBlobsDir, getSessionsDir, logger, setAgentDir } from "@oh-my-pi/pi-utils";

const SESSION_ID = "01a18630-42ae-7117-ba7c-029b1eee0f4b";
const PROMPT = "reply with exactly BRIDGE-PROOF-ONE";
let root: string;
let restoreDirs: () => void;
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

/** Kill this owned consumer at a real filesystem boundary, or after a native exclusive publish completes. */
async function killRestoreAtBoundary(
	trigger: string,
	boundary?: "copy" | "recovery-open" | "transcript-publish" | "archive-cleanup",
): Promise<string>;
async function killRestoreAtBoundary(
	trigger: string,
	boundary: "directory-mkdir" | "directory-before-mkdir",
	forceUnsupported: boolean,
): Promise<string | undefined>;
async function killRestoreAtBoundary(
	trigger: string,
	boundary:
		| "copy"
		| "recovery-open"
		| "transcript-publish"
		| "archive-cleanup"
		| "directory-mkdir"
		| "directory-before-mkdir" = "copy",
	forceUnsupported = false,
): Promise<string | undefined> {
	const blocked = Promise.withResolvers<{ pid: number; destination: string } | { pid: number; completed: true }>();
	const child = Bun.spawn(
		[
			process.execPath,
			path.join(import.meta.dir, "fixtures", "archive-restore-crash.ts"),
			archiveFile,
			root,
			trigger,
			boundary,
			forceUnsupported ? "unsupported" : "native",
		],
		{
			stdin: "ignore",
			stdout: "ignore",
			stderr: "pipe",
			ipc(message: unknown) {
				if (!message || typeof message !== "object" || !("pid" in message) || typeof message.pid !== "number") {
					return;
				}
				if ("destination" in message && typeof message.destination === "string") {
					blocked.resolve({ pid: message.pid, destination: message.destination });
				} else if ("completed" in message && message.completed === true) {
					blocked.resolve({ pid: message.pid, completed: true });
				}
			},
		},
	);
	const stderr = new Response(child.stderr).text();
	try {
		const reached = await Promise.race([
			blocked.promise,
			child.exited.then(async code => {
				throw new Error(`Restore consumer exited before its filesystem barrier (${code}): ${await stderr}`);
			}),
		]);
		expect(reached.pid).toBe(child.pid);
		child.kill("SIGKILL");
		await child.exited;
		expect(child.signalCode).toBe("SIGKILL");
		expect(await stderr).toBe("");
		if ("completed" in reached) {
			expect(boundary === "directory-mkdir" || boundary === "directory-before-mkdir").toBe(true);
			expect(forceUnsupported).toBe(false);
			return undefined;
		}
		return reached.destination;
	} finally {
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		await child.exited;
	}
}

beforeEach(async () => {
	restoreDirs = __saveDirsForTests();
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-session-archive-"));
	setAgentDir(root);
	sessionFile = await writeSession("2026-01-01T00-00-00-000Z", SESSION_ID);
	archiveFile = archivePathFor(sessionFile);
});

afterEach(async () => {
	restoreDirs();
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
		// One copy only: a session left in both places is archived again next run.
		expect(await Bun.file(archiveFile).exists()).toBe(false);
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
	expect(await Bun.file(archiveFile).exists()).toBe(false);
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

test.each(["archive", "strip"] as const)("gc --restore refuses to silently skip --%s", async phase => {
	await archiveEverything();
	const archived = await fs.readFile(archiveFile);
	const entriesBefore = (await fs.readdir(root)).sort();

	await expect(
		runGcCommand({ flags: { agentDir: root, restore: SESSION_ID, [phase]: true, apply: true, json: true } }),
	).rejects.toThrow("--restore runs alone");
	expect(await fs.readFile(archiveFile)).toEqual(archived);
	expect(await Bun.file(sessionFile).exists()).toBe(false);
	expect((await fs.readdir(root)).sort()).toEqual(entriesBefore);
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

test("an archive resume queued behind maintenance loads turns appended before the lock is released", async () => {
	await archiveEverything();
	const queued = Promise.withResolvers<void>();
	const realOpen = fs.open.bind(fs);
	const lockPath = path.join(root, "gc.lock");
	const openSpy = spyOn(fs, "open").mockImplementation(async (file, flags, mode) => {
		try {
			return await realOpen(file, flags, mode);
		} catch (error) {
			if (String(file) === lockPath && flags === "wx") queued.resolve();
			throw error;
		}
	});
	// Whatever the resume opened is closed below, however the test ends.
	const resume: { opening?: Promise<SessionManager> } = {};
	try {
		const queuedResume = await withGcLock(root, async () => {
			const opening = SessionManager.open(archiveFile, undefined, undefined, {
				suppressBreadcrumb: true,
				throwIfMissing: true,
			});
			resume.opening = opening;
			// Signal on the real failed lock acquisition, after open's archive
			// reads. No clock delay decides which snapshot the reader sees. A
			// resume that settles first never queued, so fail instead of
			// holding the lock for a signal that cannot come.
			const early = await Promise.race([
				queued.promise.then(() => undefined),
				opening.then(
					() => new Error("resume finished without queueing for gc.lock"),
					(error: unknown) => new Error("resume failed before queueing for gc.lock", { cause: error }),
				),
			]);
			if (early) throw early;
			await restoreArchivedSessionLocked(archiveFile, root);
			await fs.appendFile(
				sessionFile,
				`${JSON.stringify({
					type: "message",
					id: "m3",
					parentId: "m2",
					message: { role: "user", content: "appended while the resume waited" },
				})}\n`,
			);
			// Wrapped: returning the promise itself would make the lock wait
			// for a resume that is waiting for the lock.
			return { opening };
		});
		const manager = await queuedResume.opening;
		expect(manager.getEntries().some(entry => entry.id === "m3")).toBe(true);
		await manager.rewriteEntries();
		expect(manager.getSessionFile()).toBe(sessionFile);
		expect(manager.getSessionId()).toBe(SESSION_ID);
		expect(await Bun.file(sessionFile).text()).toContain("appended while the resume waited");
	} finally {
		try {
			// The lock is released here, so a pending resume can settle.
			const manager = await resume.opening?.catch(() => undefined);
			await manager?.close();
		} finally {
			openSpy.mockRestore();
		}
	}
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
	expect(await Bun.file(archiveFile).exists()).toBe(false);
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
	expect(await Bun.file(archiveFile).exists()).toBe(false);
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

// Another opener can see the restored transcript and create its artifact directory outside gc.lock.
// Created empty, an ordinary rename of the finished stage would replace it; holding a file, the
// rename would fail and leave the session without its artifacts.
test.each([
	["empty", false],
	["with a newer file", true],
] as const)(
	"a restore merges into an artifact directory another opener creates %s mid-restore, never replacing it",
	async (_label, withNewer) => {
		const artifacts = sessionFile.slice(0, -".jsonl".length);
		await Bun.write(path.join(artifacts, "top.txt"), "ARCHIVED-TOP\n");
		await Bun.write(path.join(artifacts, "nested", "sub.jsonl"), "ARCHIVED-NESTED\n");
		await archiveEverything();
		const archivedArtifacts = archiveFile.slice(0, -".jsonl.gz".length);
		await fs.chmod(archivedArtifacts, 0o755);
		const renameNoReplace = fsPublication.renameNoReplace;
		let arrived: { dev: number; ino: number; uid: number; gid: number } | undefined;
		let stage: string | undefined;
		const publishSpy = spyOn(fsPublication, "renameNoReplace").mockImplementation(async (source, destination) => {
			// Inject at the publication boundary, after any caller-side checks.
			// Still call the real addon/syscall; no success or collision is mocked.
			if (!arrived && destination === artifacts) {
				stage = source;
				await fs.mkdir(artifacts);
				await fs.chmod(artifacts, 0o750);
				if (withNewer) await Bun.write(path.join(artifacts, "top.txt"), "NEWER-LIVE\n");
				const { dev, ino, uid, gid } = await fs.stat(artifacts);
				arrived = { dev, ino, uid, gid };
			}
			return renameNoReplace(source, destination);
		});
		try {
			const restored = await restoreArchivedSession(archiveFile, root);

			expect(arrived).toBeDefined();
			expect(stage).not.toBe(artifacts);
			expect(restored.artifactsRestored).toBe(true);
			expect(restored.notRestored).toEqual([]);
			const after = await fs.stat(artifacts);
			expect({ dev: after.dev, ino: after.ino, uid: after.uid, gid: after.gid }).toEqual(arrived!);
			if (process.platform !== "win32") expect(after.mode & 0o7777).toBe(0o750);
			const top = await Bun.file(path.join(artifacts, "top.txt")).text();
			expect(top).toBe(withNewer ? "NEWER-LIVE\n" : "ARCHIVED-TOP\n");
			expect(await Bun.file(path.join(artifacts, "nested", "sub.jsonl")).text()).toBe("ARCHIVED-NESTED\n");
			// The abandoned stage and its recovery record are gone, and so is the archive copy.
			expect(await fs.lstat(stage!).catch(() => undefined)).toBeUndefined();
			const bucket = await fs.readdir(path.dirname(sessionFile));
			expect(bucket.filter(name => name.startsWith(`${path.basename(sessionFile)}.restore-`))).toEqual([]);
			expect(await Bun.file(archiveFile).exists()).toBe(false);
		} finally {
			publishSpy.mockRestore();
		}
	},
);

test.each([
	["absent", false],
	["arriving", true],
] as const)(
	"unsupported directory publication merges without replacing entries (arriving directory: %s)",
	async (_label, arriving) => {
		const artifacts = sessionFile.slice(0, -".jsonl".length);
		await Bun.write(path.join(artifacts, "one", "file.txt"), "ARCHIVED-ONE\n");
		await Bun.write(path.join(artifacts, "two", "file.txt"), "ARCHIVED-TWO\n");
		await archiveEverything();
		const archivedArtifacts = archiveFile.slice(0, -".jsonl.gz".length);
		const one = path.join(artifacts, "one");
		const two = path.join(artifacts, "two");
		await fs.chmod(path.join(archivedArtifacts, "one"), 0o555);
		await fs.chmod(path.join(archivedArtifacts, "two"), 0o777);
		await fs.mkdir(artifacts);
		const stages: string[] = [];
		let occupant: { dev: number; ino: number; uid: number; gid: number } | undefined;
		// Exercise the unsupported branch on every host; the other collision rows use the real addon.
		const publishSpy = spyOn(fsPublication, "renameNoReplace").mockImplementation(async source => {
			stages.push(source);
			return { outcome: "unsupported" };
		});
		const mkdir = fs.mkdir.bind(fs);
		const mkdirSpy = spyOn(fs, "mkdir").mockImplementation(async (directory, options): Promise<undefined> => {
			if (arriving && String(directory) === one) {
				// Arrive after the durable creation intent, immediately before
				// the real mkdir returns EEXIST. No replacing rename may follow.
				await mkdir(one);
				await fs.chmod(one, 0o750);
				await Bun.write(path.join(one, "file.txt"), "NEWER-LIVE\n");
				const { dev, ino, uid, gid } = await fs.stat(one);
				occupant = { dev, ino, uid, gid };
			}
			await mkdir(directory, options);
			return undefined;
		});
		try {
			const restored = await restoreArchivedSession(archiveFile, root);

			expect(restored.artifactsRestored).toBe(true);
			expect(restored.notRestored).toEqual([]);
			expect(await Bun.file(path.join(one, "file.txt")).text()).toBe(arriving ? "NEWER-LIVE\n" : "ARCHIVED-ONE\n");
			expect(await Bun.file(path.join(two, "file.txt")).text()).toBe("ARCHIVED-TWO\n");
			if (process.platform !== "win32") {
				expect((await fs.stat(one)).mode & 0o7777).toBe(arriving ? 0o750 : 0o555);
				expect((await fs.stat(two)).mode & 0o7777).toBe(0o777);
			}
			if (arriving) {
				const { dev, ino, uid, gid } = await fs.stat(one);
				expect({ dev, ino, uid, gid }).toEqual(occupant!);
			}
			for (const stage of stages) expect(await fs.lstat(stage).catch(() => undefined)).toBeUndefined();
			const bucket = await fs.readdir(path.dirname(sessionFile));
			expect(bucket.filter(name => name.startsWith(`${path.basename(sessionFile)}.restore-`))).toEqual([]);
			expect(await Bun.file(archiveFile).exists()).toBe(false);
		} finally {
			publishSpy.mockRestore();
			mkdirSpy.mockRestore();
			for (const dir of [one, two, path.join(archivedArtifacts, "one"), path.join(archivedArtifacts, "two")]) {
				await fs.chmod(dir, 0o700).catch(() => undefined);
			}
		}
	},
);

test.skipIf(process.platform === "win32" || process.getuid?.() === 0).each([
	["native publication", false],
	["forced unsupported publication", true],
] as const)(
	"a new directory recovers its archived mode after mkdir or completes by exclusive rename (%s)",
	async (_label, forceUnsupported) => {
		await archiveEverything();
		const artifacts = sessionFile.slice(0, -".jsonl".length);
		const archivedArtifacts = archiveFile.slice(0, -".jsonl.gz".length);
		await Bun.write(path.join(archivedArtifacts, "missing.txt"), "COMPLETE-ARCHIVED-ARTIFACT\n");
		await fs.mkdir(path.join(archivedArtifacts, "shared"), { mode: 0o755 });
		await fs.chmod(path.join(archivedArtifacts, "shared"), 0o755);
		await fs.chmod(archivedArtifacts, 0o500);
		const archived = await fs.readFile(archiveFile);
		try {
			const interrupted = await killRestoreAtBoundary(artifacts, "directory-mkdir", forceUnsupported);
			const created = interrupted === undefined ? undefined : await fs.stat(artifacts);
			if (created) {
				expect(interrupted).toBe(artifacts);
				expect(created.mode & 0o7777).toBe(0o700);
				expect(await fs.readdir(artifacts)).toEqual([]);
				expect(await fs.readFile(archiveFile)).toEqual(archived);
				const records = (await fs.readdir(path.dirname(sessionFile))).filter(name =>
					name.startsWith(`${path.basename(sessionFile)}.restore-create-`),
				);
				expect(records).toHaveLength(1);
			} else {
				// Only a real successful exclusive rename may finish instead of
				// reaching mkdir. Forced unsupported publication must be killed.
				expect(forceUnsupported).toBe(false);
				expect((await fs.stat(artifacts)).mode & 0o7777).toBe(0o500);
				expect(await Bun.file(archiveFile).exists()).toBe(false);
			}

			const restored = await restoreArchivedSession(archiveFile, root);

			expect(restored.artifactsRestored).toBe(true);
			expect(restored.notRestored).toEqual([]);
			expect(await Bun.file(path.join(artifacts, "missing.txt")).text()).toBe("COMPLETE-ARCHIVED-ARTIFACT\n");
			const after = await fs.stat(artifacts);
			expect(after.mode & 0o7777).toBe(0o500);
			if (created) expect({ dev: after.dev, ino: after.ino }).toEqual({ dev: created.dev, ino: created.ino });
			expect((await fs.stat(path.join(artifacts, "shared"))).mode & 0o7777).toBe(0o755);
			const bucket = await fs.readdir(path.dirname(sessionFile));
			expect(bucket.filter(name => name.startsWith(`${path.basename(sessionFile)}.restore-`))).toEqual([]);
			expect(await Bun.file(archiveFile).exists()).toBe(false);
		} finally {
			await fs.chmod(artifacts, 0o700).catch(() => undefined);
			await fs.chmod(archivedArtifacts, 0o700).catch(() => undefined);
		}
	},
);

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
	"creation intent recovers the archived mode on a directory arriving after a crash before mkdir",
	async () => {
		await archiveEverything();
		const artifacts = sessionFile.slice(0, -".jsonl".length);
		const archivedArtifacts = archiveFile.slice(0, -".jsonl.gz".length);
		await Bun.write(path.join(archivedArtifacts, "newer.txt"), "ARCHIVED\n");
		await Bun.write(path.join(archivedArtifacts, "missing.txt"), "MISSING-ARTIFACT\n");
		await fs.chmod(archivedArtifacts, 0o500);
		try {
			expect(await killRestoreAtBoundary(artifacts, "directory-before-mkdir", true)).toBe(artifacts);
			expect(await fs.lstat(artifacts).catch(() => undefined)).toBeUndefined();
			await fs.mkdir(artifacts, { mode: 0o750 });
			await fs.chmod(artifacts, 0o750);
			await Bun.write(path.join(artifacts, "newer.txt"), "NEWER-LIVE\n");
			const arrived = await fs.stat(artifacts);

			const restored = await restoreArchivedSession(archiveFile, root);

			expect(restored.artifactsRestored).toBe(true);
			expect(restored.notRestored).toEqual([]);
			const after = await fs.stat(artifacts);
			expect(after.mode & 0o7777).toBe(0o500);
			expect({ dev: after.dev, ino: after.ino, uid: after.uid, gid: after.gid }).toEqual({
				dev: arrived.dev,
				ino: arrived.ino,
				uid: arrived.uid,
				gid: arrived.gid,
			});
			expect(await Bun.file(path.join(artifacts, "newer.txt")).text()).toBe("NEWER-LIVE\n");
			expect(await Bun.file(path.join(artifacts, "missing.txt")).text()).toBe("MISSING-ARTIFACT\n");
			const bucket = await fs.readdir(path.dirname(sessionFile));
			expect(bucket.filter(name => name.startsWith(`${path.basename(sessionFile)}.restore-`))).toEqual([]);
			expect(await Bun.file(archiveFile).exists()).toBe(false);
		} finally {
			await fs.chmod(artifacts, 0o700).catch(() => undefined);
			await fs.chmod(archivedArtifacts, 0o700).catch(() => undefined);
		}
	},
);

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
	"a restore populates read-only archived directories before restoring their restrictive modes",
	async () => {
		await archiveEverything();
		const artifacts = sessionFile.slice(0, -".jsonl".length);
		const archivedArtifacts = archiveFile.slice(0, -".jsonl.gz".length);
		const nested = path.join(artifacts, "nested");
		const archivedNested = path.join(archivedArtifacts, "nested");
		await Bun.write(path.join(archivedNested, "sub.jsonl"), "READ-ONLY-ARCHIVED-CONTENT\n");
		await fs.chmod(archivedNested, 0o500);
		await fs.chmod(archivedArtifacts, 0o555);
		try {
			const restored = await restoreArchivedSession(archiveFile, root);

			expect(restored.artifactsRestored).toBe(true);
			expect(restored.notRestored).toEqual([]);
			expect(await Bun.file(path.join(nested, "sub.jsonl")).text()).toBe("READ-ONLY-ARCHIVED-CONTENT\n");
			expect((await fs.stat(artifacts)).mode & 0o7777).toBe(0o555);
			expect((await fs.stat(nested)).mode & 0o7777).toBe(0o500);
			expect(await Bun.file(archiveFile).exists()).toBe(false);
			expect(await fs.stat(archivedArtifacts).catch(() => undefined)).toBeUndefined();
		} finally {
			for (const dir of [artifacts, nested, archivedArtifacts, archivedNested]) {
				await fs.chmod(dir, 0o700).catch(() => undefined);
			}
		}
	},
);

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
	"a restore completes a read-only live artifact directory without replacing its mode or newer files",
	async () => {
		const artifacts = sessionFile.slice(0, -".jsonl".length);
		await Bun.write(path.join(artifacts, "sub.jsonl"), "ARCHIVED\n");
		await Bun.write(path.join(artifacts, "missing.txt"), "MISSING-ARTIFACT\n");
		await archiveEverything();
		const archivedArtifacts = archiveFile.slice(0, -".jsonl.gz".length);
		await fs.chmod(archivedArtifacts, 0o777);
		await Bun.write(path.join(artifacts, "sub.jsonl"), "NEWER-LIVE\n");
		await fs.chmod(artifacts, 0o500);
		const before = await fs.stat(artifacts);
		try {
			const restored = await restoreArchivedSession(archiveFile, root);

			expect(restored.artifactsRestored).toBe(true);
			expect(restored.notRestored).toEqual([]);
			expect(await Bun.file(path.join(artifacts, "sub.jsonl")).text()).toBe("NEWER-LIVE\n");
			expect(await Bun.file(path.join(artifacts, "missing.txt")).text()).toBe("MISSING-ARTIFACT\n");
			const after = await fs.stat(artifacts);
			expect(after.mode & 0o7777).toBe(0o500);
			expect(after.uid).toBe(before.uid);
			expect(after.gid).toBe(before.gid);
			expect(await Bun.file(archiveFile).exists()).toBe(false);
		} finally {
			await fs.chmod(artifacts, 0o700);
		}
	},
);

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
	"a killed restore retries a new read-only directory without publishing temporary permissions",
	async () => {
		await archiveEverything();
		const artifacts = sessionFile.slice(0, -".jsonl".length);
		const archivedArtifacts = archiveFile.slice(0, -".jsonl.gz".length);
		await Bun.write(path.join(archivedArtifacts, "crash-target.txt"), "COMPLETE-ARCHIVED-ARTIFACT\n");
		await fs.mkdir(path.join(archivedArtifacts, "shared"), { mode: 0o755 });
		await fs.chmod(path.join(archivedArtifacts, "shared"), 0o755);
		await fs.chmod(archivedArtifacts, 0o500);
		try {
			const interruptedDestination = await killRestoreAtBoundary(path.join(archivedArtifacts, "crash-target.txt"));
			expect(await fs.lstat(artifacts).catch(() => undefined)).toBeUndefined();
			expect(await Bun.file(archiveFile).exists()).toBe(true);
			expect(await Bun.file(path.join(archivedArtifacts, "crash-target.txt")).text()).toBe(
				"COMPLETE-ARCHIVED-ARTIFACT\n",
			);

			const restored = await restoreArchivedSession(archiveFile, root);

			expect(restored.artifactsRestored).toBe(true);
			expect(restored.notRestored).toEqual([]);
			expect(await Bun.file(path.join(artifacts, "crash-target.txt")).text()).toBe("COMPLETE-ARCHIVED-ARTIFACT\n");
			expect((await fs.stat(artifacts)).mode & 0o7777).toBe(0o500);
			expect((await fs.stat(path.join(artifacts, "shared"))).mode & 0o7777).toBe(0o755);
			expect(await fs.lstat(path.dirname(interruptedDestination)).catch(() => undefined)).toBeUndefined();
			expect(await Bun.file(archiveFile).exists()).toBe(false);
			expect((await fs.readdir(artifacts)).sort()).toEqual(["crash-target.txt", "shared"]);
		} finally {
			await fs.chmod(artifacts, 0o700).catch(() => undefined);
			await fs.chmod(archivedArtifacts, 0o700).catch(() => undefined);
		}
	},
);

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
	"gc reclaims an interrupted recovery-record write before live directory permissions are lifted",
	async () => {
		const artifacts = sessionFile.slice(0, -".jsonl".length);
		await Bun.write(path.join(artifacts, "newer.txt"), "ARCHIVED\n");
		await Bun.write(path.join(artifacts, "missing.txt"), "MISSING-ARTIFACT\n");
		await archiveEverything();
		const archivedArtifacts = archiveFile.slice(0, -".jsonl.gz".length);
		const archived = await fs.readFile(archiveFile);
		await Bun.write(path.join(artifacts, "newer.txt"), "NEWER-LIVE\n");
		await fs.chmod(artifacts, 0o500);
		const before = await fs.stat(artifacts);
		try {
			const prefix = path.join(path.dirname(sessionFile), `.${path.basename(sessionFile)}.restore-mode-`);
			const temp = await killRestoreAtBoundary(prefix, "recovery-open");
			expect((await fs.stat(artifacts)).mode & 0o7777).toBe(0o500);
			expect(await Bun.file(path.join(artifacts, "missing.txt")).exists()).toBe(false);
			expect(await fs.readFile(archiveFile)).toEqual(archived);
			const old = new Date(Date.now() - 86_400_000);
			await fs.utimes(temp, old, old);

			const collected = await runGcCommand({
				flags: { agentDir: root, archive: true, apply: true, json: true, retainNewestGlobal: 99 },
			});

			expect(collected.archive?.errors).toEqual([]);
			expect(collected.archive?.deletedTemps).toBe(1);
			expect(await fs.lstat(temp).catch(() => undefined)).toBeUndefined();
			expect(await fs.readFile(archiveFile)).toEqual(archived);
			expect(await Bun.file(path.join(archivedArtifacts, "missing.txt")).text()).toBe("MISSING-ARTIFACT\n");
			const restored = await restoreArchivedSession(archiveFile, root);
			expect(restored.artifactsRestored).toBe(true);
			expect(restored.notRestored).toEqual([]);
			expect(await Bun.file(path.join(artifacts, "newer.txt")).text()).toBe("NEWER-LIVE\n");
			expect(await Bun.file(path.join(artifacts, "missing.txt")).text()).toBe("MISSING-ARTIFACT\n");
			const after = await fs.stat(artifacts);
			expect(after.mode & 0o7777).toBe(0o500);
			expect({ dev: after.dev, ino: after.ino, uid: after.uid, gid: after.gid }).toEqual({
				dev: before.dev,
				ino: before.ino,
				uid: before.uid,
				gid: before.gid,
			});
			const bucket = await fs.readdir(path.dirname(sessionFile));
			expect(bucket.filter(name => name.startsWith(`${path.basename(sessionFile)}.restore-`))).toEqual([]);
			expect(await Bun.file(archiveFile).exists()).toBe(false);
		} finally {
			await fs.chmod(artifacts, 0o700).catch(() => undefined);
		}
	},
);

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
	"a killed restore recovers the same live read-only inode, not a replacement or its symlink target",
	async () => {
		const artifacts = sessionFile.slice(0, -".jsonl".length);
		await Bun.write(path.join(artifacts, "newer.txt"), "ARCHIVED\n");
		await Bun.write(path.join(artifacts, "crash-target.txt"), "MISSING-ARTIFACT\n");
		await archiveEverything();
		const archivedArtifacts = archiveFile.slice(0, -".jsonl.gz".length);
		await fs.chmod(archivedArtifacts, 0o777);
		await Bun.write(path.join(artifacts, "newer.txt"), "NEWER-LIVE\n");
		await fs.chmod(artifacts, 0o500);
		const before = await fs.stat(artifacts);
		const moved = `${artifacts}.original`;
		const victim = path.join(root, "not-a-restore-directory");
		try {
			await killRestoreAtBoundary(path.join(archivedArtifacts, "crash-target.txt"));
			expect((await fs.stat(artifacts)).mode & 0o7777).toBe(0o700);
			expect(await Bun.file(`${sessionFile}.restore-pending.json`).exists()).toBe(true);
			const recoveryNames = (await fs.readdir(path.dirname(sessionFile))).filter(name =>
				name.startsWith(`${path.basename(sessionFile)}.restore-mode-`),
			);
			expect(recoveryNames).toHaveLength(1);
			const recoveryFile = path.join(path.dirname(sessionFile), recoveryNames[0]);
			const recoveryBytes = await Bun.file(recoveryFile).text();
			// Simulate an older interrupted restore with only its real inode record.
			await fs.unlink(`${sessionFile}.restore-pending.json`);
			const archiveMode = (await fs.stat(archiveFile)).mode & 0o7777;
			await fs.chmod(archiveFile, 0o000);
			try {
				await expect(
					SessionManager.open(sessionFile, undefined, undefined, {
						suppressBreadcrumb: true,
						throwIfMissing: true,
					}),
				).rejects.toThrow(archiveRestoreCommand(archiveFile));
				expect(await Bun.file(recoveryFile).text()).toBe(recoveryBytes);
			} finally {
				await fs.chmod(archiveFile, archiveMode);
			}

			// This is recovery state, not an expendable writer temp.
			const old = new Date(Date.now() - 86_400_000);
			await fs.utimes(recoveryFile, old, old);
			await runGcCommand({
				flags: { agentDir: root, archive: true, apply: true, json: true, retainNewestGlobal: 99 },
			});
			expect(await Bun.file(recoveryFile).text()).toBe(recoveryBytes);
			await Bun.write(recoveryFile, "A PRE-EXISTING FILE, NOT RESTORE STATE\n");
			const occupied = await restoreArchivedSession(archiveFile, root);
			expect(occupied.artifactsRestored).toBe(false);
			expect(occupied.notRestored).toHaveLength(1);
			expect(await Bun.file(recoveryFile).text()).toBe("A PRE-EXISTING FILE, NOT RESTORE STATE\n");
			expect(await Bun.file(archiveFile).exists()).toBe(true);
			await Bun.write(recoveryFile, recoveryBytes);

			// Recovery must not apply the original inode's mode to a new
			// directory at the same path, or follow a replacement symlink.
			await fs.rename(artifacts, moved);
			// Absence does not prove the original inode's temporary mode was
			// repaired: it is still writable at its moved location.
			const absent = await restoreArchivedSession(archiveFile, root);
			expect(absent.artifactsRestored).toBe(false);
			expect(absent.notRestored).toHaveLength(1);
			expect(await fs.lstat(artifacts).catch(() => undefined)).toBeUndefined();
			expect((await fs.stat(moved)).mode & 0o7777).toBe(0o700);
			expect(await Bun.file(recoveryFile).text()).toBe(recoveryBytes);
			expect(await Bun.file(path.join(archivedArtifacts, "crash-target.txt")).text()).toBe("MISSING-ARTIFACT\n");
			const incomplete = await SessionManager.open(archiveFile, undefined, undefined, {
				suppressBreadcrumb: true,
				throwIfMissing: true,
			});
			try {
				const notices: SessionStorageNotice[] = [];
				incomplete.onPersistenceNotice(notice => notices.push(notice), { includeArchive: true });
				expect(notices).toMatchObject([{ reason: "archive-recovery", archiveFile }]);
			} finally {
				await incomplete.close();
			}
			expect(await Bun.file(recoveryFile).text()).toBe(recoveryBytes);
			expect(await Bun.file(archiveFile).exists()).toBe(true);
			await fs.mkdir(artifacts, { mode: 0o755 });
			await fs.chmod(artifacts, 0o755);
			const replacement = await restoreArchivedSession(archiveFile, root);
			expect(replacement.artifactsRestored).toBe(false);
			expect(replacement.notRestored.join("\n")).toContain("identity changed");
			expect((await fs.stat(artifacts)).mode & 0o7777).toBe(0o755);
			await fs.rmdir(artifacts);
			await fs.mkdir(victim, { mode: 0o755 });
			await fs.chmod(victim, 0o755);
			await fs.symlink(victim, artifacts, "dir");
			const symlink = await restoreArchivedSession(archiveFile, root);
			expect(symlink.artifactsRestored).toBe(false);
			expect(symlink.notRestored).toHaveLength(1);
			expect((await fs.stat(victim)).mode & 0o7777).toBe(0o755);
			expect(await Bun.file(recoveryFile).text()).toBe(recoveryBytes);
			expect(await Bun.file(archiveFile).exists()).toBe(true);
			await fs.unlink(artifacts);
			await fs.rename(moved, artifacts);

			const restored = await restoreArchivedSession(archiveFile, root);

			expect(restored.artifactsRestored).toBe(true);
			expect(restored.notRestored).toEqual([]);
			expect(await Bun.file(path.join(artifacts, "newer.txt")).text()).toBe("NEWER-LIVE\n");
			expect(await Bun.file(path.join(artifacts, "crash-target.txt")).text()).toBe("MISSING-ARTIFACT\n");
			const after = await fs.stat(artifacts);
			expect(after.mode & 0o7777).toBe(0o500);
			expect(after.dev).toBe(before.dev);
			expect(after.ino).toBe(before.ino);
			expect(after.uid).toBe(before.uid);
			expect(after.gid).toBe(before.gid);
			expect(await Bun.file(recoveryFile).exists()).toBe(false);
			expect(await Bun.file(archiveFile).exists()).toBe(false);
		} finally {
			// A failed assertion may leave the replacement link in place.
			if ((await fs.lstat(artifacts).catch(() => undefined))?.isSymbolicLink()) await fs.unlink(artifacts);
			await fs.chmod(artifacts, 0o700).catch(() => undefined);
			await fs.chmod(moved, 0o700).catch(() => undefined);
		}
	},
);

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

test("incomplete restoration opens with notice and log, protects GC sources, then clears after repair", async () => {
	const artifacts = sessionFile.slice(0, -".jsonl".length);
	const conflict = path.join(artifacts, "sub.jsonl");
	await Bun.write(conflict, "ARCHIVED-SUBAGENT\n");
	await fs.appendFile(
		sessionFile,
		`${[
			{
				type: "message",
				id: "replay",
				parentId: "m2",
				message: { role: "assistant", content: [], providerPayload: { type: "geminiNativeContent", content: [] } },
			},
			{ type: "message", id: "boundary", parentId: "replay", message: { role: "user", content: "next" } },
			{ type: "message", id: "latest", parentId: "boundary", message: { role: "assistant", content: [] } },
		]
			.map(entry => JSON.stringify(entry))
			.join("\n")}\n`,
	);
	await archiveEverything();
	const archived = await fs.readFile(archiveFile);
	const archivedArtifact = path.join(archiveFile.slice(0, -".jsonl.gz".length), "sub.jsonl");
	await fs.mkdir(conflict, { recursive: true });
	const currentId = "01a18630-42ae-7117-ba7c-029b1eee0f4c";
	const currentFile = await writeSession("2026-01-02T00-00-00-000Z", currentId, "CURRENT-SESSION\n");
	const currentBytes = await fs.readFile(currentFile);
	const current = await SessionManager.open(currentFile, undefined, undefined, {
		suppressBreadcrumb: true,
		throwIfMissing: true,
	});
	const warnings = spyOn(logger, "warn").mockImplementation(() => {});
	const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
	let unsubscribeRpc: (() => void) | undefined;
	try {
		await current.setSessionFile(archiveFile);
		expect(current.getSessionFile()).toBe(sessionFile);
		expect(current.getSessionId()).toBe(SESSION_ID);
		expect(await fs.readFile(currentFile)).toEqual(currentBytes);
		const notices: SessionStorageNotice[] = [];
		current.onPersistenceNotice(notice => notices.push(notice), { includeArchive: true });
		expect(notices).toMatchObject([
			{
				reason: "archive-recovery",
				sessionFile,
				archiveFile,
				unrestoredArtifacts: [archivedArtifact],
				restoreCommand: archiveRestoreCommand(archiveFile),
			},
		]);
		expect(warnings.mock.calls).toHaveLength(1);
		expect(warnings.mock.calls[0][0]).toContain(archivedArtifact);
		expect(warnings.mock.calls[0][0]).toContain(archiveRestoreCommand(archiveFile));
		const moveNotices: SessionStorageNotice[] = [];
		current.onPersistenceNotice(notice => moveNotices.push(notice));
		expect(moveNotices).toEqual([]);
		const frames: object[] = [];
		unsubscribeRpc = registerRpcPersistenceSurface({ sessionManager: current }, frame => frames.push(frame));
		expect(frames).toMatchObject([{ type: "notice", level: "warning", source: "session-archive" }]);
		expect(JSON.stringify(frames)).toContain(archivedArtifact);
		expect(JSON.stringify(frames)).toContain("omp gc --restore");
		const fromArchive = await SessionManager.open(archiveFile, undefined, undefined, {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		try {
			await fromArchive.newSession();
			const fresh: SessionStorageNotice[] = [];
			fromArchive.onPersistenceNotice(notice => fresh.push(notice), { includeArchive: true });
			expect(fresh).toEqual([]);
			expect(await Bun.file(`${sessionFile}.restore-pending.json`).exists()).toBe(true);
		} finally {
			await fromArchive.close();
		}
		expect(await Bun.file(sessionFile).exists()).toBe(true);
		const match = await resolveResumableSession(SESSION_ID, root, path.dirname(sessionFile));
		expect(match?.session.path).toBe(sessionFile);
		const fromId = await SessionManager.open(match?.session.path ?? "", undefined, undefined, {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		await fromId.close();
		const warningCount = warnings.mock.calls.length;
		await current.setSessionFile(sessionFile);
		expect(notices).toHaveLength(1);
		expect(frames).toHaveLength(1);
		expect(warnings.mock.calls).toHaveLength(warningCount);
		expect(await fs.readFile(currentFile)).toEqual(currentBytes);
		const pendingFile = `${sessionFile}.restore-pending.json`;
		const pending = await fs.readFile(pendingFile);
		const old = new Date(Date.now() - 30 * 86_400_000);
		for (const file of [sessionFile, archiveFile, archivedArtifact, pendingFile]) await fs.utimes(file, old, old);
		expect((await planStrip(archiveFile, Date.now()))?.records).toBeGreaterThan(0);
		const gc = await runGcCommand({
			flags: {
				agentDir: root,
				archive: true,
				strip: true,
				blobs: true,
				compress: true,
				apply: true,
				json: true,
				coldArchiveAfterDays: 0,
				retainNewestGlobal: 0,
				retainNewestPerCwd: 0,
				stripAfterDays: 0,
				compressAfterDays: 0,
			},
		});
		expect(gc.archive?.archived).toBe(0);
		expect(gc.archive?.skippedActive).toBeGreaterThan(0);
		expect(gc.strip?.stripped).toBe(0);
		expect(gc.strip?.skippedLive).toBeGreaterThan(0);
		expect(gc.blobs?.deleted).toBe(0);
		expect(gc.blobs?.errors.join("\n")).toContain("Incomplete archive restore");
		expect(await fs.readFile(pendingFile)).toEqual(pending);
		// A missing archive mount must not make unseen blob references look
		// reclaimable. Its local pending record is still available to GC.
		const blobBytes = "UNRESTORED-BLOB-SOURCE\n";
		const hash = new Bun.CryptoHasher("sha256").update(blobBytes).digest("hex");
		const blob = path.join(getBlobsDir(root), hash);
		await Bun.write(blob, blobBytes);
		await fs.utimes(blob, old, old);
		const archiveRoot = getArchivedSessionsDir(root);
		const offline = `${archiveRoot}.offline`;
		await fs.rename(archiveRoot, offline);
		try {
			const missingMountGc = await runGcCommand({ flags: { agentDir: root, blobs: true, apply: true, json: true } });
			expect(missingMountGc.blobs?.deleted).toBe(0);
			expect(missingMountGc.blobs?.errors.join("\n")).toContain("Incomplete archive restore");
			expect(await Bun.file(blob).text()).toBe(blobBytes);
			expect(await fs.readFile(pendingFile)).toEqual(pending);
		} finally {
			await fs.rename(offline, archiveRoot);
		}
		// Another backend can hold these same keys without referring to the
		// filesystem archive or inheriting its incomplete restore.
		const memory = new MemorySessionStorage();
		memory.writeTextSync(sessionFile, sessionBody(currentId, "NON-FILE-SESSION\n", root));
		memory.writeTextSync(archiveFile, sessionBody(currentId, "ANOTHER-BACKEND-KEY\n", root));
		for (const [file, prompt] of [
			[sessionFile, "NON-FILE-SESSION"],
			[archiveFile, "ANOTHER-BACKEND-KEY"],
		] as const) {
			const nonFile = await SessionManager.open(file, undefined, memory, {
				suppressBreadcrumb: true,
				throwIfMissing: true,
			});
			try {
				expect(nonFile.getSessionId()).toBe(currentId);
				expect(nonFile.getEntries().some(entry => JSON.stringify(entry).includes(prompt))).toBe(true);
			} finally {
				await nonFile.close();
			}
		}
		expect(await fs.readFile(archiveFile)).toEqual(archived);
		expect(await Bun.file(archivedArtifact).text()).toBe("ARCHIVED-SUBAGENT\n");
		expect((await fs.stat(conflict)).isDirectory()).toBe(true);
		await fs.rmdir(conflict);

		await current.setSessionFile(sessionFile);
		const replayed: SessionStorageNotice[] = [];
		current.onPersistenceNotice(notice => replayed.push(notice), { includeArchive: true });
		expect(replayed).toEqual([]);
		expect(notices).toHaveLength(1);
		expect(frames).toHaveLength(1);
		expect(await Bun.file(`${sessionFile}.restore-pending.json`).exists()).toBe(false);
		const resumed = await SessionManager.open(sessionFile, undefined, undefined, {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		try {
			expect(resumed.getSessionFile()).toBe(sessionFile);
			expect(resumed.getSessionId()).toBe(SESSION_ID);
			expect(await Bun.file(conflict).text()).toBe("ARCHIVED-SUBAGENT\n");
			expect(await Bun.file(archiveFile).exists()).toBe(false);
			expect(await fs.lstat(archivedArtifact).catch(() => undefined)).toBeUndefined();
		} finally {
			await resumed.close();
		}
	} finally {
		unsubscribeRpc?.();
		stderr.mockRestore();
		warnings.mockRestore();
		await current.close();
	}
});

test.skipIf(process.platform === "win32")(
	"GC protects a nested pre-publication crash record and its containing session, then permits retry",
	async () => {
		const nestedFile = path.join(sessionFile.slice(0, -".jsonl".length), "nested.jsonl");
		const nestedArchive = path.join(
			getArchivedSessionsDir(root),
			`${path.relative(getSessionsDir(root), nestedFile)}.gz`,
		);
		const source = path.join(nestedArchive.slice(0, -".jsonl.gz".length), "blocked.txt");
		const destination = path.join(nestedFile.slice(0, -".jsonl".length), "blocked.txt");
		await Bun.write(nestedArchive, gzipSync(Buffer.from(sessionBody("nested-source", "NESTED\n", root))));
		await Bun.write(source, "NESTED-ARCHIVE-SOURCE\n");
		await fs.mkdir(destination, { recursive: true });
		archiveFile = nestedArchive;
		expect(await killRestoreAtBoundary(nestedFile, "transcript-publish")).toBe(nestedFile);
		expect(await Bun.file(nestedFile).exists()).toBe(false);
		const archived = await fs.readFile(nestedArchive);
		const parent = await fs.readFile(sessionFile);
		const pendingFile = `${nestedFile}.restore-pending.json`;
		const pending = await fs.readFile(pendingFile);
		const old = new Date(Date.now() - 30 * 86_400_000);
		for (const file of [sessionFile, nestedArchive, source, destination, pendingFile]) {
			await fs.utimes(file, old, old);
		}
		const result = await runGcCommand({
			flags: {
				agentDir: root,
				archive: true,
				strip: true,
				blobs: true,
				apply: true,
				json: true,
				coldArchiveAfterDays: 0,
				retainNewestGlobal: 0,
				retainNewestPerCwd: 0,
				stripAfterDays: 0,
			},
		});
		expect(result.archive?.archived).toBe(0);
		expect(result.archive?.skippedActive).toBeGreaterThan(0);
		expect(result.strip?.stripped).toBe(0);
		expect(result.blobs?.deleted).toBe(0);
		expect(result.blobs?.errors.join("\n")).toContain("Incomplete archive restore");
		expect(await fs.readFile(sessionFile)).toEqual(parent);
		expect(await fs.readFile(nestedArchive)).toEqual(archived);
		expect(await Bun.file(source).text()).toBe("NESTED-ARCHIVE-SOURCE\n");
		expect(await fs.readFile(pendingFile)).toEqual(pending);
		expect((await fs.stat(destination)).isDirectory()).toBe(true);
		const manager = await SessionManager.open(nestedArchive, undefined, undefined, {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		try {
			expect(manager.getSessionFile()).toBe(nestedFile);
			expect(manager.getSessionId()).toBe("nested-source");
			const notices: SessionStorageNotice[] = [];
			manager.onPersistenceNotice(notice => notices.push(notice), { includeArchive: true });
			expect(notices).toMatchObject([{ reason: "archive-recovery", archiveFile: nestedArchive }]);
			expect(await fs.readFile(nestedArchive)).toEqual(archived);
		} finally {
			await manager.close();
		}
	},
);

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
	"a readable live session refreshes through an execute-only parent without recovery records or an archive",
	async () => {
		const original = await fs.readFile(sessionFile);
		const bucket = path.dirname(sessionFile);
		const mode = (await fs.stat(bucket)).mode & 0o7777;
		const pendingFile = `${sessionFile}.restore-pending.json`;
		const prompt = "APPENDED-AFTER-RECOVERY-INSPECTION";
		const appended = `${JSON.stringify({
			type: "message",
			id: "after-inspection",
			parentId: "m2",
			message: { role: "user", content: prompt },
		})}\n`;
		await expect(fs.lstat(archiveFile)).rejects.toMatchObject({ code: "ENOENT" });
		await fs.chmod(bucket, 0o100);
		const warnings = spyOn(logger, "warn").mockImplementation(() => {
			appendFileSync(sessionFile, appended);
		});
		try {
			await expect(fs.readdir(bucket)).rejects.toMatchObject({ code: "EACCES" });
			await expect(fs.lstat(pendingFile)).rejects.toMatchObject({ code: "ENOENT" });
			expect(await fs.readFile(sessionFile)).toEqual(original);
			const manager = await SessionManager.open(sessionFile, undefined, undefined, {
				suppressBreadcrumb: true,
				throwIfMissing: true,
			});
			try {
				expect(manager.getSessionFile()).toBe(sessionFile);
				expect(manager.getSessionId()).toBe(SESSION_ID);
				expect(JSON.stringify(manager.getEntries())).toContain(prompt);
				const notices: SessionStorageNotice[] = [];
				manager.onPersistenceNotice(notice => notices.push(notice), { includeArchive: true });
				expect(notices).toEqual([]);
				expect(warnings.mock.calls).toHaveLength(1);
				expect(warnings.mock.calls[0][1]?.path).toBe(bucket);
				expect(warnings.mock.calls[0][1]?.error).toMatchObject({ code: "EACCES", path: bucket });
				expect(await fs.readFile(sessionFile)).toEqual(Buffer.concat([original, Buffer.from(appended)]));
				expect((await fs.stat(bucket)).mode & 0o7777).toBe(0o100);
				await expect(fs.lstat(pendingFile)).rejects.toMatchObject({ code: "ENOENT" });
				await expect(fs.lstat(archiveFile)).rejects.toMatchObject({ code: "ENOENT" });
			} finally {
				await manager.close();
			}
		} finally {
			warnings.mockRestore();
			await fs.chmod(bucket, mode);
		}
	},
);

test.skipIf(process.platform === "win32" || process.getuid?.() === 0).each([
	["valid pending", true],
	["invalid pending", false],
] as const)(
	"an execute-only live parent still holds %s recovery evidence when its archive is missing",
	async (_label, valid) => {
		const original = await fs.readFile(sessionFile);
		const bucket = path.dirname(sessionFile);
		const mode = (await fs.stat(bucket)).mode & 0o7777;
		const pendingFile = `${sessionFile}.restore-pending.json`;
		const record = valid
			? JSON.stringify({ version: 1, archive: path.relative(getArchivedSessionsDir(root), archiveFile) })
			: "INVALID PENDING RECOVERY RECORD\n";
		await Bun.write(pendingFile, record);
		await fs.chmod(bucket, 0o100);
		const warnings = spyOn(logger, "warn").mockImplementation(() => {});
		try {
			await expect(fs.readdir(bucket)).rejects.toMatchObject({ code: "EACCES" });
			expect((await fs.lstat(pendingFile)).isFile()).toBe(true);
			await expect(
				SessionManager.open(sessionFile, undefined, undefined, { suppressBreadcrumb: true, throwIfMissing: true }),
			).rejects.toThrow(archiveRestoreCommand(archiveFile));
			expect(warnings.mock.calls).toHaveLength(0);
			expect(await fs.readFile(sessionFile)).toEqual(original);
			expect(await fs.readFile(pendingFile, "utf8")).toBe(record);
			expect((await fs.stat(bucket)).mode & 0o7777).toBe(0o100);
			await expect(fs.lstat(archiveFile)).rejects.toMatchObject({ code: "ENOENT" });
		} finally {
			warnings.mockRestore();
			await fs.chmod(bucket, mode);
		}
	},
);

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
	"an ordinary readable live session opens with one original-error warning through an inaccessible archive mount",
	async () => {
		const original = await fs.readFile(sessionFile);
		const bucket = path.dirname(archiveFile);
		await fs.mkdir(bucket, { recursive: true });
		await fs.chmod(bucket, 0o000);
		const warnings = spyOn(logger, "warn").mockImplementation(() => {});
		try {
			await expect(fs.access(archiveFile)).rejects.toMatchObject({ code: "EACCES" });
			const manager = await SessionManager.open(sessionFile, undefined, undefined, {
				suppressBreadcrumb: true,
				throwIfMissing: true,
			});
			try {
				expect(manager.getSessionFile()).toBe(sessionFile);
				expect(manager.getSessionId()).toBe(SESSION_ID);
				const notices: SessionStorageNotice[] = [];
				manager.onPersistenceNotice(notice => notices.push(notice), { includeArchive: true });
				expect(notices).toEqual([]);
				expect(warnings.mock.calls).toHaveLength(1);
				expect(warnings.mock.calls[0][1]?.path).toBe(archiveFile);
				expect(String(warnings.mock.calls[0][1]?.error)).toContain("EACCES");
				expect(await fs.readFile(sessionFile)).toEqual(original);
				expect(await Bun.file(`${sessionFile}.restore-pending.json`).exists()).toBe(false);
			} finally {
				await manager.close();
			}
		} finally {
			warnings.mockRestore();
			await fs.chmod(bucket, 0o700);
		}
	},
);

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
	"a durable incomplete restore holds an unreadable or damaged archive open and preserves a failed switch",
	async () => {
		const artifacts = sessionFile.slice(0, -".jsonl".length);
		await Bun.write(path.join(artifacts, "sub.jsonl"), "ARCHIVED\n");
		await archiveEverything();
		await fs.mkdir(path.join(artifacts, "sub.jsonl"), { recursive: true });
		const partial = await SessionManager.open(archiveFile, undefined, undefined, {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		await partial.close();
		const pendingFile = `${sessionFile}.restore-pending.json`;
		const pending = await fs.readFile(pendingFile);
		const archived = await fs.readFile(archiveFile);
		const currentId = "01a18630-42ae-7117-ba7c-029b1eee0f4c";
		const currentFile = await writeSession("2026-01-02T00-00-00-000Z", currentId);
		const bytes = await fs.readFile(currentFile);
		const current = await SessionManager.open(currentFile, undefined, undefined, {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		try {
			await fs.chmod(archiveFile, 0o000);
			await expect(
				SessionManager.open(sessionFile, undefined, undefined, { suppressBreadcrumb: true, throwIfMissing: true }),
			).rejects.toThrow(archiveRestoreCommand(archiveFile));
			await expect(
				SessionManager.open(archiveFile, undefined, undefined, { suppressBreadcrumb: true, throwIfMissing: true }),
			).rejects.toThrow(archiveRestoreCommand(archiveFile));
			await expect(current.setSessionFile(sessionFile)).rejects.toThrow("EACCES");
			expect(current.getSessionFile()).toBe(currentFile);
			expect(current.getSessionId()).toBe(currentId);
			expect(await fs.readFile(currentFile)).toEqual(bytes);
			expect(await fs.readFile(pendingFile)).toEqual(pending);
			await fs.chmod(archiveFile, 0o600);
			await Bun.write(archiveFile, "DAMAGED GZIP\n");
			await expect(
				SessionManager.open(sessionFile, undefined, undefined, { suppressBreadcrumb: true, throwIfMissing: true }),
			).rejects.toThrow("damaged");
			expect(await fs.readFile(pendingFile)).toEqual(pending);
			expect((await fs.stat(path.join(artifacts, "sub.jsonl"))).isDirectory()).toBe(true);
			await Bun.write(archiveFile, archived);
			const source = archiveFile.slice(0, -".jsonl.gz".length);
			const offline = `${source}.offline`;
			await fs.rename(source, offline);
			try {
				const readable = await SessionManager.open(sessionFile, undefined, undefined, {
					suppressBreadcrumb: true,
					throwIfMissing: true,
				});
				try {
					const notices: SessionStorageNotice[] = [];
					readable.onPersistenceNotice(notice => notices.push(notice), { includeArchive: true });
					expect(notices).toMatchObject([
						{
							reason: "archive-recovery",
							unrestoredArtifacts: [source],
						},
					]);
					expect(await fs.readFile(pendingFile)).toEqual(pending);
					expect(await fs.readFile(archiveFile)).toEqual(archived);
					expect(await Bun.file(path.join(offline, "sub.jsonl")).text()).toBe("ARCHIVED\n");
				} finally {
					await readable.close();
				}
			} finally {
				await fs.rename(offline, source);
			}
		} finally {
			await fs.chmod(archiveFile, 0o600);
			await Bun.write(archiveFile, archived);
			await current.close();
		}
	},
);

test.skipIf(process.platform === "win32")(
	"a killed pending-record write publishes no transcript and GC reclaims only its expendable files",
	async () => {
		await archiveEverything();
		await Bun.write(path.join(archiveFile.slice(0, -".jsonl.gz".length), "kept.txt"), "PENDING-WRITE-ARTIFACT\n");
		const archived = await fs.readFile(archiveFile);
		const prefix = path.join(path.dirname(sessionFile), `.${path.basename(sessionFile)}.restore-pending.json.`);
		const temp = await killRestoreAtBoundary(prefix, "recovery-open");
		expect(await Bun.file(sessionFile).exists()).toBe(false);
		expect(await Bun.file(`${sessionFile}.restore-pending.json`).exists()).toBe(false);
		const old = new Date(Date.now() - 86_400_000);
		const temps = (await fs.readdir(path.dirname(sessionFile))).filter(name => name.endsWith(".tmp"));
		expect(temps).toContain(path.basename(temp));
		for (const name of temps) await fs.utimes(path.join(path.dirname(sessionFile), name), old, old);
		const result = await runGcCommand({
			flags: { agentDir: root, archive: true, apply: true, json: true, retainNewestGlobal: 99 },
		});
		expect(result.archive?.deletedTemps).toBe(temps.length);
		for (const name of temps) {
			expect(await fs.lstat(path.join(path.dirname(sessionFile), name)).catch(() => undefined)).toBeUndefined();
		}
		expect(await fs.readFile(archiveFile)).toEqual(archived);
		const restored = await restoreArchivedSession(archiveFile, root);
		expect(restored.notRestored).toEqual([]);
		expect(await Bun.file(sessionFile).text()).toContain(PROMPT);
		expect(await Bun.file(`${sessionFile}.restore-pending.json`).exists()).toBe(false);
		expect(await Bun.file(archiveFile).exists()).toBe(false);
	},
);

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

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
	"a kill after durable completion leaves exact live modes and safe archive duplicates for retry",
	async () => {
		await archiveEverything();
		const artifacts = sessionFile.slice(0, -".jsonl".length);
		const archivedArtifacts = archiveFile.slice(0, -".jsonl.gz".length);
		await Bun.write(path.join(archivedArtifacts, "kept.txt"), "COMPLETE-ARTIFACT\n");
		await fs.chmod(archivedArtifacts, 0o500);
		const archived = await fs.readFile(archiveFile);
		try {
			expect(await killRestoreAtBoundary(archivedArtifacts, "archive-cleanup")).toBe(archivedArtifacts);
			expect(await Bun.file(`${sessionFile}.restore-pending.json`).exists()).toBe(false);
			expect(await fs.readFile(archiveFile)).toEqual(archived);
			expect(await Bun.file(path.join(archivedArtifacts, "kept.txt")).text()).toBe("COMPLETE-ARTIFACT\n");
			expect(await Bun.file(path.join(artifacts, "kept.txt")).text()).toBe("COMPLETE-ARTIFACT\n");
			expect((await fs.stat(artifacts)).mode & 0o7777).toBe(0o500);
			const manager = await SessionManager.open(sessionFile, undefined, undefined, {
				suppressBreadcrumb: true,
				throwIfMissing: true,
			});
			try {
				const notices: SessionStorageNotice[] = [];
				manager.onPersistenceNotice(notice => notices.push(notice), { includeArchive: true });
				expect(notices).toEqual([]);
				expect((await fs.stat(artifacts)).mode & 0o7777).toBe(0o500);
				expect(await Bun.file(path.join(artifacts, "kept.txt")).text()).toBe("COMPLETE-ARTIFACT\n");
				expect(await Bun.file(archiveFile).exists()).toBe(false);
				expect(await fs.lstat(archivedArtifacts).catch(() => undefined)).toBeUndefined();
			} finally {
				await manager.close();
			}
		} finally {
			await fs.chmod(artifacts, 0o700).catch(() => undefined);
			await fs.chmod(archivedArtifacts, 0o700).catch(() => undefined);
		}
	},
);

test.skipIf(process.platform === "win32" || process.getuid?.() === 0).each([
	["without artifact recovery work", false],
	["with artifact recovery work", true],
] as const)("a readonly readable transcript directory is respected %s", async (_label, withArtifacts) => {
	await archiveEverything();
	const archived = await fs.readFile(archiveFile);
	const source = path.join(archiveFile.slice(0, -".jsonl.gz".length), "missing.txt");
	if (withArtifacts) await Bun.write(source, "READONLY-ARCHIVE-SOURCE\n");
	await Bun.write(sessionFile, Bun.gunzipSync(archived));
	const live = await fs.readFile(sessionFile);
	const bucket = path.dirname(sessionFile);
	await fs.chmod(sessionFile, 0o400);
	await fs.chmod(bucket, 0o500);
	try {
		if (withArtifacts) {
			await expect(
				SessionManager.open(sessionFile, undefined, undefined, {
					suppressBreadcrumb: true,
					throwIfMissing: true,
				}),
			).rejects.toThrow("Cannot durably record archive recovery");
			expect(await fs.readFile(archiveFile)).toEqual(archived);
			expect(await Bun.file(source).text()).toBe("READONLY-ARCHIVE-SOURCE\n");
			expect(await Bun.file(`${sessionFile}.restore-pending.json`).exists()).toBe(false);
		} else {
			const manager = await SessionManager.open(sessionFile, undefined, undefined, {
				suppressBreadcrumb: true,
				throwIfMissing: true,
			});
			try {
				expect(manager.getSessionId()).toBe(SESSION_ID);
				expect(await Bun.file(archiveFile).exists()).toBe(false);
			} finally {
				await manager.close();
			}
		}
		expect(await fs.readFile(sessionFile)).toEqual(live);
		expect((await fs.stat(sessionFile)).mode & 0o7777).toBe(0o400);
		expect((await fs.stat(bucket)).mode & 0o7777).toBe(0o500);
	} finally {
		await fs.chmod(bucket, 0o700);
		await fs.chmod(sessionFile, 0o600);
	}
});

test.skipIf(process.platform === "win32")(
	"a legacy archive hidden behind an unavailable configured symlink cannot make its blobs reclaimable",
	async () => {
		const bytes = "LEGACY-ARCHIVE-ONLY-BLOB\n";
		const hash = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
		const blob = path.join(getBlobsDir(root), hash);
		await Bun.write(blob, bytes);
		const store = path.join(root, "archive-store");
		const offline = `${store}.offline`;
		await fs.mkdir(store);
		await fs.symlink(store, path.join(root, "archive"), "dir");
		await Bun.write(archiveFile, gzipSync(await fs.readFile(sessionFile)));
		const archivedArtifact = path.join(archiveFile.slice(0, -".jsonl.gz".length), "sub.jsonl");
		await Bun.write(archivedArtifact, sessionBody("legacy-subagent", `blob:sha256:${hash}`, root));
		const old = new Date(Date.now() - 30 * 86_400_000);
		await fs.utimes(blob, old, old);
		await fs.rename(store, offline);
		try {
			expect(await Bun.file(`${sessionFile}.restore-pending.json`).exists()).toBe(false);
			const manager = await SessionManager.open(sessionFile, undefined, undefined, {
				suppressBreadcrumb: true,
				throwIfMissing: true,
			});
			try {
				expect(manager.getSessionId()).toBe(SESSION_ID);
			} finally {
				await manager.close();
			}
			const result = await runGcCommand({ flags: { agentDir: root, blobs: true, apply: true, json: true } });
			expect(result.blobs?.deleted).toBe(0);
			expect(result.blobs?.errors.join("\n")).toContain(path.join(root, "archive"));
			expect(await Bun.file(blob).text()).toBe(bytes);
		} finally {
			await fs.rename(offline, store);
		}
		const recovered = await SessionManager.open(sessionFile, undefined, undefined, {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		try {
			const restoredArtifact = path.join(sessionFile.slice(0, -".jsonl".length), "sub.jsonl");
			expect(await Bun.file(restoredArtifact).text()).toContain(`blob:sha256:${hash}`);
			expect(await Bun.file(blob).text()).toBe(bytes);
			expect(await Bun.file(archiveFile).exists()).toBe(false);
		} finally {
			await recovered.close();
		}
	},
);
