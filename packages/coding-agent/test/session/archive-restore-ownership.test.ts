/**
 * What an archive restore, and the archive phase's rollback, may publish and may remove in the sessions tree: only
 * files of the session whose writer claim it holds, only where nothing stands yet, and on a failed copy only the file
 * that copy made. Each refusal keeps the archive, so a later restore still has the session to bring back.
 */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { renameSync, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { gzipSync } from "node:zlib";
import { type GcResult, runGcCommand } from "@oh-my-pi/pi-coding-agent/cli/gc-cli";
import { type RestoredSession, restoreArchivedSession } from "@oh-my-pi/pi-coding-agent/session/session-archive";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getAgentDir, getSessionsDir, setAgentDir } from "@oh-my-pi/pi-utils";

const SESSION_ID = "01a18630-42ae-7117-ba7c-029b1eee0f4b";
/** The session of another writer: the one whose file stands, or lands, where this session's belongs. */
const OTHER_ID = "01a18630-42ae-7117-ba7c-029b1eee0f4c";
/** A subagent session inside the archived artifact tree. */
const CHILD_ID = "01a18630-42ae-7117-ba7c-029b1eee0f4d";

let root: string;
let originalAgentDir: string;
/** The live path of the archived session's transcript. */
let sessionFile: string;
let archiveFile: string;
/** The artifact tree beside the archive, and where it lives once restored. */
let archivedArtifacts: string;
let liveArtifacts: string;
let transcript: string;

function body(id: string, prompt: string): string {
	return `${[
		JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-01-01T00:00:00.000Z", cwd: root }),
		JSON.stringify({ type: "message", id: "m1", message: { role: "user", content: prompt } }),
		JSON.stringify({ type: "message", id: "m2", message: { role: "assistant", content: [] } }),
	].join("\n")}\n`;
}

/** The text of `file`, or null when nothing is there. */
async function textOf(file: string): Promise<string | null> {
	return (await Bun.file(file).exists()) ? await Bun.file(file).text() : null;
}

/** The archive `gc --archive` leaves: the transcript gzipped, and `artifacts` (relative path to text) beside it. */
async function seedArchive(artifacts: Record<string, string> = {}): Promise<void> {
	await fs.mkdir(path.dirname(archiveFile), { recursive: true });
	await Bun.write(archiveFile, gzipSync(transcript));
	for (const [name, text] of Object.entries(artifacts)) await Bun.write(path.join(archivedArtifacts, name), text);
}

/** The error a filesystem without hard links gives a `link` (some network and FUSE filesystems). */
function linkRefused(): Error {
	return Object.assign(new Error("operation not permitted"), { code: "EPERM" });
}

beforeEach(async () => {
	originalAgentDir = getAgentDir();
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-archive-ownership-"));
	setAgentDir(root);
	sessionFile = path.join(getSessionsDir(root), "--work--", `2026-01-01T00-00-00-000Z_${SESSION_ID}.jsonl`);
	archiveFile = path.join(root, "archive", "sessions", "--work--", `${path.basename(sessionFile)}.gz`);
	archivedArtifacts = archiveFile.slice(0, -".jsonl.gz".length);
	liveArtifacts = sessionFile.slice(0, -".jsonl".length);
	transcript = body(SESSION_ID, "the archived session");
});

afterEach(async () => {
	setAgentDir(originalAgentDir);
	await fs.rm(root, { recursive: true, force: true });
});

// Without hard links the transcript is published by an exclusive copy. A copy that fails may remove only the file it
// made itself: the name can hold another writer's transcript, which the restore never replaces.

/**
 * Restore with hard links refused at the live path. `onRefused` runs as the link is refused, before the copy that
 * follows it.
 */
async function restoreWithoutLinks(onRefused: (staged: string) => Promise<void>): Promise<unknown> {
	const realLink = fs.link.bind(fs);
	let refusals = 0;
	const link = spyOn(fs, "link").mockImplementation(async (source, destination) => {
		if (String(destination) !== sessionFile) return realLink(source, destination);
		refusals++;
		await onRefused(String(source));
		throw linkRefused();
	});
	try {
		await restoreArchivedSession(archiveFile, root);
	} catch (error) {
		return error;
	} finally {
		link.mockRestore();
		// The control of the spy: the restore did reach the publish, and the link was refused there.
		expect(refusals).toBe(1);
	}
	return undefined;
}

test("a restore without hard links whose staged copy is gone keeps the other writer's transcript there", async () => {
	await seedArchive();
	const theirs = body(OTHER_ID, "another writer's session");

	const error = await restoreWithoutLinks(async staged => {
		// Another writer's transcript lands at the live path, and the staged copy is gone: the copy fails before it
		// makes anything, so there is nothing of its own to remove.
		await Bun.write(sessionFile, theirs);
		await fs.rm(staged, { force: true });
	});

	expect(error).toMatchObject({ code: "ENOENT" });
	expect(await textOf(sessionFile)).toBe(theirs);
	expect(await Bun.file(archiveFile).exists()).toBe(true);
});

test("control: a restore without hard links refused by a transcript at the path keeps that transcript", async () => {
	await seedArchive();
	const theirs = body(OTHER_ID, "another writer's session");

	const error = await restoreWithoutLinks(async () => {
		await Bun.write(sessionFile, theirs);
	});

	expect(String(error)).toContain("different session file");
	expect(await textOf(sessionFile)).toBe(theirs);
	expect(await Bun.file(archiveFile).exists()).toBe(true);
});

/**
 * Restore without hard links, with the exclusive copy failing (a full disk) once it has made the live file. Whichever
 * way the copy writes that file (an exclusive open, or `copyFile` with `COPYFILE_EXCL`), `onMade` runs between the
 * file being made and the failure.
 */
async function restoreWithFailingCopy(onMade: () => Promise<void>): Promise<unknown> {
	const realOpen = fs.open.bind(fs);
	const realCopy = fs.copyFile.bind(fs);
	let failures = 0;
	const open = spyOn(fs, "open").mockImplementation(async (file, flags, mode) => {
		const handle = await realOpen(file, flags, mode);
		if (String(file) !== sessionFile || flags !== "wx") return handle;
		Object.defineProperty(handle, "write", {
			value: async () => {
				failures++;
				await onMade();
				throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
			},
		});
		return handle;
	});
	const copy = spyOn(fs, "copyFile").mockImplementation(async (source, destination, mode) => {
		await realCopy(source, destination, mode);
		if (String(destination) !== sessionFile) return;
		failures++;
		await onMade();
		throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
	});
	try {
		return await restoreWithoutLinks(async () => {});
	} finally {
		open.mockRestore();
		copy.mockRestore();
		// The control of the fault: the copy made the live file and then failed, once.
		expect(failures).toBe(1);
	}
}

test("a restore whose copy fails after making the live file keeps a transcript another writer put there", async () => {
	await seedArchive();
	const theirs = body(OTHER_ID, "another writer's session");

	const error = await restoreWithFailingCopy(async () => {
		// Another writer publishes its transcript over the name the way a writer does, by a rename.
		const staged = path.join(root, "theirs.jsonl");
		await Bun.write(staged, theirs);
		await fs.rename(staged, sessionFile);
	});

	expect(String(error)).toContain("no space left");
	expect(await textOf(sessionFile)).toBe(theirs);
	expect(await Bun.file(archiveFile).exists()).toBe(true);
});

test("control: a restore whose copy fails after making the live file removes that file", async () => {
	await seedArchive();

	const error = await restoreWithFailingCopy(async () => {});

	expect(String(error)).toContain("no space left");
	// No partial transcript at the real path, and no staged copy beside it.
	expect(await fs.readdir(path.dirname(sessionFile))).toEqual([]);
	expect(await Bun.file(archiveFile).exists()).toBe(true);
});

// The restore takes its claim from the archive's head and then reads the archive again to inflate it. What it
// publishes is what it inflated, so the session that names is what must be the claimed one.

/**
 * Restore with the archive replaced by `replacement`'s gzip as soon as the restored session's writer claim is
 * taken, when `replacement` is given. Returns the restore's error, if any.
 */
async function restoreReplacedAfterClaim(replacement: string | undefined): Promise<unknown> {
	const realClaim = FileSessionStorage.prototype.claimSession;
	let claims = 0;
	const claim = spyOn(FileSessionStorage.prototype, "claimSession").mockImplementation(function (
		this: FileSessionStorage,
		...args: Parameters<FileSessionStorage["claimSession"]>
	) {
		const release = realClaim.apply(this, args);
		if (release && args[0] === SESSION_ID && args[1] === sessionFile) {
			claims++;
			if (replacement !== undefined) {
				writeFileSync(`${archiveFile}.new`, gzipSync(replacement));
				renameSync(`${archiveFile}.new`, archiveFile);
			}
		}
		return release;
	});
	try {
		await restoreArchivedSession(archiveFile, root);
	} catch (error) {
		return error;
	} finally {
		claim.mockRestore();
		expect(claims).toBe(1);
	}
	return undefined;
}

test("a restore whose archive is replaced after its claim publishes nothing and keeps the archive", async () => {
	await seedArchive();
	const theirs = body(OTHER_ID, "another session's transcript");

	const error = await restoreReplacedAfterClaim(theirs);

	expect(String(error)).toContain(
		`names session ${OTHER_ID}, but this restore holds the writer claim of session ${SESSION_ID}`,
	);
	expect(await textOf(sessionFile)).toBeNull();
	expect(await fs.readdir(path.dirname(sessionFile))).toEqual([]);
	expect(await Bun.file(archiveFile).exists()).toBe(true);
});

test("control: the same restore with the archive left alone publishes the transcript", async () => {
	await seedArchive();

	expect(await restoreReplacedAfterClaim(undefined)).toBeUndefined();

	expect(await textOf(sessionFile)).toBe(transcript);
	expect(await Bun.file(archiveFile).exists()).toBe(false);
});

/** `gc --archive --apply` with every session old enough to archive. */
async function archiveEverything(): Promise<GcResult> {
	const old = new Date(Date.now() - 30 * 86_400_000);
	const bucket = path.dirname(sessionFile);
	for (const entry of await fs.readdir(bucket, { recursive: true })) {
		await fs.utimes(path.join(bucket, entry), old, old);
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

/**
 * Archive the live session while moving its artifact tree fails, after the transcript is gzipped, so the archive phase
 * rolls the transcript back; with `replacement`, the archive is replaced by its gzip before that rollback.
 */
async function archiveRolledBack(replacement: string | undefined): Promise<GcResult> {
	await Bun.write(sessionFile, transcript);
	await Bun.write(path.join(liveArtifacts, "tool.log"), "tool output");
	const realCp = fs.cp.bind(fs);
	let failures = 0;
	const cp = spyOn(fs, "cp").mockImplementation(async (source, destination, options) => {
		if (String(destination) !== archivedArtifacts) return realCp(source, destination, options);
		failures++;
		// The transcript is gzipped and its live copy gone: the rollback is all that can bring it back.
		expect(await Bun.file(sessionFile).exists()).toBe(false);
		if (replacement !== undefined) {
			await Bun.write(`${archiveFile}.new`, gzipSync(replacement));
			await fs.rename(`${archiveFile}.new`, archiveFile);
		}
		throw Object.assign(new Error("artifact copy failed"), { code: "EIO" });
	});
	try {
		return await archiveEverything();
	} finally {
		cp.mockRestore();
		expect(failures).toBe(1);
	}
}

test("an archive rollback whose archive was replaced publishes nothing and keeps the archive", async () => {
	const theirs = body(OTHER_ID, "another session's transcript");

	const result = await archiveRolledBack(theirs);

	expect(result.archive?.errors.join("\n")).toContain("artifact copy failed");
	expect(await textOf(sessionFile)).toBeNull();
	expect(await Bun.file(archiveFile).exists()).toBe(true);
});

test("control: an archive rollback puts the session's own transcript back and drops the archive", async () => {
	const result = await archiveRolledBack(undefined);

	expect(result.archive?.errors.join("\n")).toContain("artifact copy failed");
	expect(await textOf(sessionFile)).toBe(transcript);
	expect(await Bun.file(archiveFile).exists()).toBe(false);
});

// A transcript in the artifact tree (a subagent's) is a session of its own, published under its own claim.

test("a restore leaves a subagent transcript whose session another process holds in the archive", async () => {
	const child = body(CHILD_ID, "a subagent");
	await seedArchive({ "child.jsonl": child, "tool.log": "tool output" });
	const childLive = path.join(liveArtifacts, "child.jsonl");
	const held = new FileSessionStorage().claimSession(CHILD_ID, childLive, { writer: true });
	expect(held).not.toBeNull();

	let restored: RestoredSession;
	try {
		restored = await restoreArchivedSession(archiveFile, root);
	} finally {
		held?.();
	}

	// The restored session itself is back; the subagent's transcript is the holder's to write, so it is not.
	expect(await textOf(sessionFile)).toBe(transcript);
	expect(await textOf(childLive)).toBeNull();
	expect(restored.artifactsRestored).toBe(false);
	expect(restored.notRestored.join("\n")).toContain(CHILD_ID);
	// The archive keeps the whole tree, and the transcript beside it, for a restore once the holder is gone.
	expect(await textOf(path.join(archivedArtifacts, "child.jsonl"))).toBe(child);
	expect(await textOf(path.join(archivedArtifacts, "tool.log"))).toBe("tool output");
	expect(await Bun.file(archiveFile).exists()).toBe(true);

	const retried = await restoreArchivedSession(archiveFile, root);

	expect(retried.artifactsRestored).toBe(true);
	expect(await textOf(childLive)).toBe(child);
	expect(await Bun.file(archiveFile).exists()).toBe(false);
});

test("control: with nobody holding the subagent's session, its transcript comes back with the tree", async () => {
	const child = body(CHILD_ID, "a subagent");
	await seedArchive({ "child.jsonl": child, "tool.log": "tool output" });

	const restored = await restoreArchivedSession(archiveFile, root);

	expect(restored.artifactsRestored).toBe(true);
	expect(await textOf(path.join(liveArtifacts, "child.jsonl"))).toBe(child);
	expect(await textOf(path.join(liveArtifacts, "tool.log"))).toBe("tool output");
	expect(await Bun.file(archiveFile).exists()).toBe(false);
});

// Every artifact file is published the way the transcript is: never over a file at its name.

test.each([
	{ links: "with hard links", refuseLinks: false },
	{ links: "without hard links", refuseLinks: true },
])("a restore keeps a live artifact file that lands after its existence check, $links", async ({ refuseLinks }) => {
	await seedArchive({ "child.jsonl": body(CHILD_ID, "the archived subagent") });
	const childLive = path.join(liveArtifacts, "child.jsonl");
	const theirs = body(OTHER_ID, "another writer's file");
	const realLink = fs.link.bind(fs);
	const realRename = fs.rename.bind(fs);
	const publishes: string[] = [];
	// The file lands at the name as the restore publishes there, whichever way it publishes.
	const link = spyOn(fs, "link").mockImplementation(async (source, destination) => {
		if (String(destination) !== childLive) return realLink(source, destination);
		publishes.push("link");
		await Bun.write(childLive, theirs);
		if (refuseLinks) throw linkRefused();
		return realLink(source, destination);
	});
	const rename = spyOn(fs, "rename").mockImplementation(async (source, destination) => {
		if (String(destination) !== childLive) return realRename(source, destination);
		publishes.push("rename");
		await Bun.write(childLive, theirs);
		return realRename(source, destination);
	});
	try {
		await restoreArchivedSession(archiveFile, root);
	} finally {
		link.mockRestore();
		rename.mockRestore();
	}

	expect(publishes).toHaveLength(1);
	expect(await textOf(childLive)).toBe(theirs);
	expect(await textOf(sessionFile)).toBe(transcript);
});

test("without hard links, the transcript and its artifact tree both come back and the archive goes", async () => {
	const child = body(CHILD_ID, "a subagent");
	await seedArchive({ "child.jsonl": child, "tool.log": "tool output" });
	let refusals = 0;
	const link = spyOn(fs, "link").mockImplementation(async () => {
		refusals++;
		throw linkRefused();
	});
	let result: GcResult;
	try {
		result = await runGcCommand({ flags: { agentDir: root, restore: archiveFile, apply: true, json: true } });
	} finally {
		link.mockRestore();
	}

	expect(result.restore?.errors).toEqual([]);
	expect(refusals).toBeGreaterThan(0);
	expect(await textOf(sessionFile)).toBe(transcript);
	expect(await textOf(path.join(liveArtifacts, "child.jsonl"))).toBe(child);
	expect(await textOf(path.join(liveArtifacts, "tool.log"))).toBe("tool output");
	expect(await Bun.file(archiveFile).exists()).toBe(false);
	expect((await fs.readdir(liveArtifacts)).filter(name => name.startsWith("."))).toEqual([]);
});
