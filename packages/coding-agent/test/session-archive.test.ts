import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { pipeline } from "node:stream/promises";
import { createGunzip, gzipSync } from "node:zlib";
import { type GcResult, runGcCommand } from "@oh-my-pi/pi-coding-agent/cli/gc-cli";
import { exportFromFile } from "@oh-my-pi/pi-coding-agent/export/html";
import {
	claimRestoreLease,
	type RestoredSession,
	restoreArchivedSession,
} from "@oh-my-pi/pi-coding-agent/session/session-archive";
import { withGcLock } from "@oh-my-pi/pi-coding-agent/session/gc-lock";
import { SESSION_TITLE_SLOT_BYTES } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { resolveResumableSession } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { getAgentDir, getSessionsDir, setAgentDir } from "@oh-my-pi/pi-utils";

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

/** Restore `archive` the way `omp gc --restore` does: under the session's writer lease, taken for the restore. */
async function restore(archive: string): Promise<RestoredSession> {
	const held = await claimRestoreLease(archive, root);
	try {
		return await restoreArchivedSession(held.lease, archive, root);
	} finally {
		held.release();
	}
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

	const restoring = restore(archiveFile);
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
	const first = await restore(archiveFile);

	// What a second process that queued for the lock sees: the archive is gone
	// and the live transcript is there, which is what it wanted.
	const second = await restore(archiveFile);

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

	const second = await restore(archiveFile);

	expect(second.artifactsRestored).toBe(true);
	expect(await Bun.file(path.join(artifacts, "sub.jsonl")).text()).toContain("sub-1");
	expect(await Bun.file(archiveFile).exists()).toBe(false);
});

test("a restore refuses an archive that is not the session already at that path", async () => {
	await archiveEverything();
	await Bun.write(sessionFile, sessionBody(SESSION_ID, "a different conversation", root));

	await expect(restore(archiveFile)).rejects.toThrow("different session file");
	expect(await Bun.file(archiveFile).exists()).toBe(true);
});

test("a restore on a filesystem without hard links publishes the transcript through an exclusive copy", async () => {
	await archiveEverything();
	const original = new Uint8Array(Bun.gunzipSync(await fs.readFile(archiveFile)));
	const realLink = fs.link.bind(fs);
	let refused = false;
	// The sessions tree refuses hard links (EPERM), as some network and FUSE filesystems do.
	const link = spyOn(fs, "link").mockImplementation(async (source, destination) => {
		if (String(destination) === sessionFile) {
			refused = true;
			throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
		}
		await realLink(source, destination);
	});
	let sessionPath: string;
	try {
		({ sessionPath } = await restore(archiveFile));
	} finally {
		link.mockRestore();
	}
	// A control: the refusal fired, so the transcript did not arrive by a link.
	expect(refused).toBe(true);
	expect(sessionPath).toBe(sessionFile);
	expect(new Uint8Array(await fs.readFile(sessionFile))).toEqual(original);
	expect(await Bun.file(archiveFile).exists()).toBe(false);
	expect((await fs.readdir(path.dirname(sessionFile))).filter(name => name.startsWith("."))).toEqual([]);
});

test("a restore never replaces a session another process started at the path while the archive inflated", async () => {
	await archiveEverything();
	// Another process switches to the missing path while the transcript inflates: it starts a session of its own
	// there and takes its writer lease, after the restore found the path absent and before it publishes.
	const otherId = "01a18630-42ae-7117-ba7c-029b1eee0f4c";
	const liveBody = sessionBody(otherId, "started meanwhile", root);
	const staging = `.${path.basename(sessionFile)}.`;
	const other: { release?: (() => void) | null } = {};
	const realStat = fs.stat.bind(fs);
	const stat = spyOn(fs, "stat").mockImplementation((async (target: string) => {
		if (!("release" in other) && path.basename(String(target)).startsWith(staging)) {
			await Bun.write(sessionFile, liveBody);
			other.release = new FileSessionStorage().claimSession(otherId, sessionFile, { writer: true });
		}
		return realStat(target);
	}) as typeof fs.stat);
	try {
		await expect(restore(archiveFile)).rejects.toThrow("different session file");
	} finally {
		stat.mockRestore();
		other.release?.();
	}
	expect("release" in other).toBe(true);
	expect(await Bun.file(sessionFile).text()).toBe(liveBody);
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

	const restored = await restore(archiveFile);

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

	await restore(archiveFile);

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

	const restored = await restore(archiveFile);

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

	const restored = await restore(archiveFile);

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

/** The session id of the hand-named archive below, which its name does not carry. */
const SPANNING_ID = "01a18630-42ae-7117-ba7c-029b1eee0f4c";

/**
 * A session header line of `roots` workspace roots. At 400 it is long enough that the inflate's first chunk
 * (16 KiB, node's zlib default) ends inside it and short enough to fit the header prefix read (64 KiB); at
 * 4,096 it is past that read, as a large checkout's really is.
 */
function spanningHeaderLine(id: string, cwd: string, roots = 400): string {
	const directories = Array.from({ length: roots }, (_, index) =>
		path.join(cwd, "roots", `workspace-root-${String(index).padStart(4, "0")}`),
	);
	return JSON.stringify({
		type: "session",
		version: 3,
		id,
		timestamp: "2026-01-01T00:00:00.000Z",
		cwd,
		additionalDirectories: directories,
	});
}

/**
 * An archive whose name carries no session id, so the id comes from the archived bytes alone, and whose first
 * line is a title slot with the session header on the second line. Returns the archive, its live path, and the
 * byte the header line ends at.
 */
async function titledSpanningArchive(roots?: number): Promise<{ archive: string; live: string; headerEnd: number }> {
	const header = spanningHeaderLine(SPANNING_ID, root, roots);
	const slot = serializeTitleSlot({ title: "A titled session", updatedAt: "2026-01-01T00:00:00.000Z" });
	const body = `${slot}${header}\n${JSON.stringify({ type: "message", id: "m1", message: { role: "user", content: PROMPT } })}\n`;
	const archive = path.join(root, "archive", "sessions", "--work--", "handwritten-archive.jsonl.gz");
	await Bun.write(archive, gzipSync(Buffer.from(body)));
	return {
		archive,
		live: path.join(getSessionsDir(root), "--work--", "handwritten-archive.jsonl"),
		headerEnd: SESSION_TITLE_SLOT_BYTES + Buffer.byteLength(header) + 1,
	};
}

/** The sizes of the chunks `createGunzip` yields for `archive`, in order. */
async function inflateChunkSizes(archive: string): Promise<number[]> {
	const sizes: number[] = [];
	await pipeline(Bun.file(archive).stream(), createGunzip(), async (source: NodeJS.ReadableStream) => {
		for await (const chunk of source as AsyncIterable<Uint8Array>) sizes.push(chunk.byteLength);
	});
	return sizes;
}

test("a restore of a title-prefixed archive refuses while another writer holds the session, chunk boundaries aside", async () => {
	const { archive, live, headerEnd } = await titledSpanningArchive();
	// The fixture really is the case this is about: the first inflate chunk ends past the title slot's newline
	// and before the end of the header line, so a read that stops at the first newline sees no complete header.
	const sizes = await inflateChunkSizes(archive);
	expect({ first: sizes[0] > SESSION_TITLE_SLOT_BYTES && sizes[0] < headerEnd, chunks: sizes.length > 1 }).toEqual({
		first: true,
		chunks: true,
	});

	const held = new FileSessionStorage().claimSession(SPANNING_ID, live, { writer: true });
	expect(held).not.toBeNull();
	try {
		await expect(restore(archive)).rejects.toThrow("another omp process holds it");
	} finally {
		held?.();
	}
	// Nothing was published under the other writer, and the archive copy is still the only one.
	expect(await Bun.file(live).exists()).toBe(false);
	expect(await Bun.file(archive).exists()).toBe(true);
});

test("the same title-prefixed archive restores when nobody holds the session", async () => {
	const { archive, live } = await titledSpanningArchive();

	const restored = await restore(archive);

	expect(restored.sessionPath).toBe(live);
	expect(await Bun.file(live).exists()).toBe(true);
	expect(await Bun.file(archive).exists()).toBe(false);
});

test("a restore refuses a held session whose header is past the header prefix read", async () => {
	// A header of a large checkout's workspace roots: valid, and far beyond SESSION_HEADER_PREFIX_BYTES, so a
	// search that gives up at that bound finds no id and would take no lease at all.
	const { archive, live, headerEnd } = await titledSpanningArchive(4096);
	expect(headerEnd).toBeGreaterThan(200_000);

	const held = new FileSessionStorage().claimSession(SPANNING_ID, live, { writer: true });
	expect(held).not.toBeNull();
	try {
		await expect(restore(archive)).rejects.toThrow("another omp process holds it");
	} finally {
		held?.();
	}
	expect(await Bun.file(live).exists()).toBe(false);
	expect(await Bun.file(archive).exists()).toBe(true);

	// The control: with nobody holding it, the same oversized archive restores, so the refusal above is the
	// holder's and not the size's.
	const restored = await restore(archive);
	expect(restored.sessionPath).toBe(live);
});

test("a restore refuses an archive whose session id cannot be read at all, rather than publishing over it", async () => {
	// A hand-named archive whose head names no session: nothing tells this process whether a writer holds the
	// path it would land at, so the restore must end rather than publish.
	const archive = path.join(root, "archive", "sessions", "--work--", "no-header.jsonl.gz");
	const live = path.join(getSessionsDir(root), "--work--", "no-header.jsonl");
	await Bun.write(archive, gzipSync(Buffer.from(`${JSON.stringify({ type: "message", id: "m1" })}\n`)));

	await expect(restore(archive)).rejects.toThrow("names no session");

	expect(await Bun.file(live).exists()).toBe(false);
	expect(await Bun.file(archive).exists()).toBe(true);
});

/** The two ids of the archive below: the one its name carries, and the one its own header names. */
const NAME_ID = "01a18630-42ae-7117-ba7c-029b1eee0f4e";
const HEADER_ID = "01a18630-42ae-7117-ba7c-029b1eee0f4d";

/**
 * An archive `gc --archive` itself wrote, whose stamped name carries one session id while the transcript's
 * header names another. Returns the archive and the live path it would be restored to.
 */
async function mismatchedIdArchive(): Promise<{ archive: string; live: string }> {
	const live = await writeSession("2026-02-02T00-00-00-000Z", NAME_ID);
	// The name keeps its id; the bytes name another session, which is the one a restore would publish.
	await Bun.write(live, sessionBody(HEADER_ID, PROMPT, root));
	await archiveEverything();
	const archive = archivePathFor(live);
	expect(await Bun.file(archive).exists()).toBe(true);
	return { archive, live };
}

test("a restore refuses an archive whose name and header name different sessions, and reports both", async () => {
	const { archive, live } = await mismatchedIdArchive();
	// A writer holds the session the header names, which is the one the restore would publish: a claim keyed to
	// the name's id would be taken freely and guard nothing.
	const held = new FileSessionStorage().claimSession(HEADER_ID, live, { writer: true });
	expect(held).not.toBeNull();
	try {
		await expect(restore(archive)).rejects.toThrow(
			`its name says session ${NAME_ID} and the header of its transcript says session ${HEADER_ID}`,
		);
	} finally {
		held?.();
	}
	// Nothing was published over the writer, and the archive copy is still the only one.
	expect(await Bun.file(live).exists()).toBe(false);
	expect(await Bun.file(archive).exists()).toBe(true);
});

test("the gc --restore dry run reports the identity the apply refuses, instead of promising a restore", async () => {
	const { archive } = await mismatchedIdArchive();

	const dry = await runGcCommand({ flags: { agentDir: root, restore: archive, json: true } });

	expect(dry.restore?.sessionPath).toBeUndefined();
	expect(dry.restore?.errors.join("\n")).toContain(
		`its name says session ${NAME_ID} and the header of its transcript says session ${HEADER_ID}`,
	);
	// The control: the apply says the same thing, which is what makes the dry run's report true.
	const applied = await runGcCommand({ flags: { agentDir: root, restore: archive, apply: true, json: true } });
	expect(applied.restore?.sessionPath).toBeUndefined();
	expect(applied.restore?.errors.join("\n")).toContain(
		`its name says session ${NAME_ID} and the header of its transcript says session ${HEADER_ID}`,
	);
	expect(await Bun.file(archive).exists()).toBe(true);
});
