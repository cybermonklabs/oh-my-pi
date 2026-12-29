/**
 * What an archive restore, and the archive phase's rollback, may publish and may remove in the sessions tree: only
 * files of the session whose writer claim it holds, only where nothing stands yet, and on a failed copy only the file
 * that copy made. Each refusal keeps the archive, so a later restore still has the session to bring back.
 */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { renameSync, symlinkSync, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { type GcResult, runGcCommand } from "@oh-my-pi/pi-coding-agent/cli/gc-cli";
import {
	claimRestoreLease,
	type RestoredSession,
	restoreArchivedSession,
} from "@oh-my-pi/pi-coding-agent/session/session-archive";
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

/** Restore the archive the way `omp gc --restore` does: under the session's writer lease, taken for the restore. */
async function restore(): Promise<RestoredSession> {
	const held = await claimRestoreLease(archiveFile, root);
	try {
		return await restoreArchivedSession(held.lease, archiveFile, root);
	} finally {
		held.release();
	}
}

/** What the archive at `file` inflates to, or null when no readable archive is there. */
async function archiveText(file: string): Promise<string | null> {
	try {
		return gunzipSync(await fs.readFile(file)).toString("utf8");
	} catch {
		return null;
	}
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
		await restore();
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
		await restore();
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
		if (String(source) !== liveArtifacts) return realCp(source, destination, options);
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
		restored = await restore();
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

	const retried = await restore();

	expect(retried.artifactsRestored).toBe(true);
	expect(await textOf(childLive)).toBe(child);
	expect(await Bun.file(archiveFile).exists()).toBe(false);
});

test("control: with nobody holding the subagent's session, its transcript comes back with the tree", async () => {
	const child = body(CHILD_ID, "a subagent");
	await seedArchive({ "child.jsonl": child, "tool.log": "tool output" });

	const restored = await restore();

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
		await restore();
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

// Every removal a restore or a rollback makes is of a file it made or read, never of a name: a file another writer
// puts at the name between the check and the removal stays where it was.

test("preserves a foreign file replacing a failed copy after the inode check", async () => {
	const filename = "neutral.jsonl";
	sessionFile = path.join(path.dirname(sessionFile), filename);
	archiveFile = path.join(path.dirname(archiveFile), filename + ".gz");
	await seedArchive();
	const theirs = body(OTHER_ID, "written by another session between lstat and unlink");
	const staged = path.join(root, "their-replacement.jsonl");
	await Bun.write(staged, theirs);
	let cleanupReached = false;
	let releaseOther: (() => void) | null | undefined;
	// The other session publishes at the name as the cleanup removes it, whichever way the cleanup removes it: an
	// unlink of the name, or a rename of the name to a name of its own.
	const land = (target: unknown) => {
		if (cleanupReached || String(target) !== sessionFile) return;
		cleanupReached = true;
		releaseOther = new FileSessionStorage().claimSession(OTHER_ID, sessionFile, { writer: true });
		if (releaseOther) renameSync(staged, sessionFile);
	};
	const unlink = fs.unlink.bind(fs);
	const rename = fs.rename.bind(fs);
	const unlinkWatch = spyOn(fs, "unlink").mockImplementation(async target => {
		land(target);
		return unlink(target);
	});
	const renameWatch = spyOn(fs, "rename").mockImplementation(async (source, destination) => {
		land(source);
		return rename(source, destination);
	});
	try {
		const error = await restoreWithFailingCopy(async () => {});
		expect(String(error)).toContain("no space left");
		expect(cleanupReached).toBe(true);
		expect(typeof releaseOther).toBe("function");
		expect({ live: await textOf(sessionFile), archived: await Bun.file(archiveFile).exists() }).toEqual({
			live: theirs,
			archived: true,
		});
	} finally {
		unlinkWatch.mockRestore();
		renameWatch.mockRestore();
		releaseOther?.();
	}
});

function diskFull(): Error {
	return Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
}

/** Refuse every hard link (a filesystem without them), or hand `inner` each link and the real one to make it. */
function spyLink(
	refuseLinks: boolean,
	inner?: (source: string, destination: string, real: (s: string, d: string) => Promise<void>) => Promise<void>,
): { mockRestore(): void } {
	const realLink = fs.link.bind(fs) as (s: string, d: string) => Promise<void>;
	return spyOn(fs, "link").mockImplementation(async (source, destination) => {
		const s = String(source);
		const d = String(destination);
		if (inner) return inner(s, d, async (a, b) => (refuseLinks ? Promise.reject(linkRefused()) : realLink(a, b)));
		if (refuseLinks) throw linkRefused();
		return realLink(s, d);
	});
}

const LINK_MODES = [
	{ links: "links", refuseLinks: false },
	{ links: "no links", refuseLinks: true },
];

test("a transcript renamed over the live path between the failed copy's identity check and its removal stays", async () => {
	await seedArchive();
	const theirs = body(OTHER_ID, "another writer's session");
	const link = spyLink(true);
	const realOpen = fs.open.bind(fs);
	let faults = 0;
	const open = spyOn(fs, "open").mockImplementation(async (file, flags, mode) => {
		const handle = await realOpen(file, flags, mode);
		if (String(file) !== sessionFile || flags !== "wx") return handle;
		Object.defineProperty(handle, "write", {
			value: async () => {
				faults++;
				throw diskFull();
			},
		});
		return handle;
	});
	const realLstat = fs.lstat.bind(fs);
	let checks = 0;
	const lstat = spyOn(fs, "lstat").mockImplementation((async (file: string, options?: { bigint?: boolean }) => {
		const stats = await realLstat(file, options as never);
		if (String(file) === sessionFile && options?.bigint === true && faults === 1 && checks === 0) {
			checks++;
			const staged = path.join(root, "theirs.jsonl");
			writeFileSync(staged, theirs);
			renameSync(staged, sessionFile);
		}
		return stats;
	}) as never);
	try {
		await restore().catch(() => undefined);
	} finally {
		link.mockRestore();
		open.mockRestore();
		lstat.mockRestore();
	}
	expect(faults).toBe(1);
	expect(checks).toBe(1);
	expect(await textOf(sessionFile)).toBe(theirs);
	expect(await archiveText(archiveFile)).toBe(transcript);
});

// A name the restore needs that holds another file refuses with needs-recovery: both files stay, the archived tree
// and the archive beside it too, and the refusal names both paths.

test.each(LINK_MODES)(
	"an artifact name taken after the existence check keeps the other file and the archived child's bytes ($links)",
	async ({ refuseLinks }) => {
		const archivedChild = body(CHILD_ID, "the archived subagent");
		await seedArchive({ "child.jsonl": archivedChild });
		const childLive = path.join(liveArtifacts, "child.jsonl");
		const theirs = body(OTHER_ID, "another writer's file");
		let hits = 0;
		const land = () => {
			hits++;
			writeFileSync(childLive, theirs);
			writeFileSync(`${childLive}.spend`, "their sidecar");
		};
		const link = spyLink(refuseLinks, async (s, d, real) => {
			if (d === childLive) land();
			return real(s, d);
		});
		// A publish by rename (as member 1 published artifacts before) gets the same file at the name first.
		const realRename = fs.rename.bind(fs);
		const rename = spyOn(fs, "rename").mockImplementation(async (s, d) => {
			if (String(d) === childLive) land();
			return realRename(s, d);
		});
		// The exclusive copy (no links) makes the name with an exclusive open.
		const realOpen = fs.open.bind(fs);
		const open = spyOn(fs, "open").mockImplementation(async (file, flags, mode) => {
			if (String(file) === childLive && flags === "wx" && hits === 0) land();
			return realOpen(file, flags, mode);
		});
		let restored: RestoredSession | undefined;
		try {
			restored = await restore().catch(() => undefined);
		} finally {
			link.mockRestore();
			rename.mockRestore();
			open.mockRestore();
		}
		expect(hits).toBe(1);
		expect(await textOf(childLive)).toBe(theirs);
		expect(await textOf(`${childLive}.spend`)).toBe("their sidecar");
		// The archived child's bytes were not published: they must still be in the archive.
		expect(await textOf(path.join(archivedArtifacts, "child.jsonl"))).toBe(archivedChild);
		expect(await archiveText(archiveFile)).toBe(transcript);
		const refusal = restored?.notRestored.join("\n") ?? "";
		expect([refusal.includes("needs-recovery"), refusal.includes(childLive)]).toEqual([true, true]);
		expect(refusal).toContain(path.join(archivedArtifacts, "child.jsonl"));
	},
);

test("an artifact name that already holds another session's transcript keeps the archived child's bytes", async () => {
	const archivedChild = body(CHILD_ID, "the archived subagent");
	await seedArchive({ "child.jsonl": archivedChild });
	const childLive = path.join(liveArtifacts, "child.jsonl");
	const theirs = body(OTHER_ID, "another session at the child's name");
	await Bun.write(childLive, theirs);

	const restored = await restore().catch(() => undefined);

	expect(await textOf(childLive)).toBe(theirs);
	expect(await textOf(path.join(archivedArtifacts, "child.jsonl"))).toBe(archivedChild);
	expect(await archiveText(archiveFile)).toBe(transcript);
	const refusal = restored?.notRestored.join("\n") ?? "";
	expect([refusal.includes("needs-recovery"), refusal.includes(childLive)]).toEqual([true, true]);
	expect(refusal).toContain(path.join(archivedArtifacts, "child.jsonl"));
});

test("a held subagent whose live transcript is already there keeps its archived copy", async () => {
	const archivedChild = body(CHILD_ID, "the archived subagent");
	await seedArchive({ "child.jsonl": archivedChild, "tool.log": "tool output" });
	const childLive = path.join(liveArtifacts, "child.jsonl");
	const holders = body(CHILD_ID, "the holder's own new turn");
	await Bun.write(childLive, holders);
	const held = new FileSessionStorage().claimSession(CHILD_ID, childLive, { writer: true });
	expect(held).not.toBeNull();
	try {
		await restore().catch(() => undefined);
	} finally {
		held?.();
	}
	expect(await textOf(childLive)).toBe(holders);
	expect(await textOf(path.join(archivedArtifacts, "child.jsonl"))).toBe(archivedChild);
	expect(await archiveText(archiveFile)).toBe(transcript);
});

test("control: a live artifact that carries the archived transcript on is home, and the archive goes", async () => {
	const archivedChild = body(CHILD_ID, "the archived subagent");
	await seedArchive({ "child.jsonl": archivedChild, "tool.log": "tool output" });
	const childLive = path.join(liveArtifacts, "child.jsonl");
	// An earlier restore brought the child home and the subagent went on: the archived bytes are its start.
	const later = JSON.stringify({ type: "message", id: "m3", message: { role: "user", content: "later" } });
	const carriedOn = `${archivedChild}${later}\n`;
	await Bun.write(childLive, carriedOn);

	const restored = await restore();

	expect(restored.artifactsRestored).toBe(true);
	expect(await textOf(childLive)).toBe(carriedOn);
	expect(await textOf(path.join(liveArtifacts, "tool.log"))).toBe("tool output");
	expect(await fs.readdir(path.dirname(archivedArtifacts))).toEqual([]);
});

// The archive is read through one handle and dropped only while its name holds the file that handle read.

test.each(LINK_MODES)(
	"an archive replaced by another session's gzip after the inflate check keeps that gzip ($links)",
	async ({ refuseLinks }) => {
		await seedArchive();
		const theirs = body(OTHER_ID, "another session's archive");
		let swaps = 0;
		const swap = () => {
			swaps++;
			writeFileSync(`${archiveFile}.new`, gzipSync(theirs));
			renameSync(`${archiveFile}.new`, archiveFile);
		};
		const link = spyLink(refuseLinks, async (s, d, real) => {
			if (d !== sessionFile) return real(s, d);
			// The inflated temp is staged and checked; the archive changes now, before its removal.
			if (refuseLinks) {
				swap();
				return real(s, d);
			}
			await real(s, d);
			swap();
		});
		let restored: RestoredSession | undefined;
		try {
			restored = await restore().catch(() => undefined);
		} finally {
			link.mockRestore();
		}
		expect(swaps).toBe(1);
		expect(await textOf(sessionFile)).toBe(transcript);
		expect(await archiveText(archiveFile)).toBe(theirs);
		expect(restored?.notRestored.join("\n")).toContain(`needs-recovery: another file was put at ${archiveFile}`);
	},
);

test("an archive-phase rollback whose archive is replaced after its inflate keeps that gzip", async () => {
	await Bun.write(sessionFile, transcript);
	await Bun.write(path.join(liveArtifacts, "tool.log"), "tool output");
	const theirs = body(OTHER_ID, "another session's archive");
	const realCp = fs.cp.bind(fs);
	let failures = 0;
	const cp = spyOn(fs, "cp").mockImplementation(async (source, destination, options) => {
		if (String(source) !== liveArtifacts) return realCp(source, destination, options);
		failures++;
		throw Object.assign(new Error("artifact copy failed"), { code: "EIO" });
	});
	let swaps = 0;
	const link = spyLink(false, async (s, d, real) => {
		await real(s, d);
		if (d === sessionFile) {
			swaps++;
			writeFileSync(`${archiveFile}.new`, gzipSync(theirs));
			renameSync(`${archiveFile}.new`, archiveFile);
		}
	});
	let result: GcResult;
	try {
		result = await archiveEverything();
	} finally {
		cp.mockRestore();
		link.mockRestore();
	}
	expect(failures).toBe(1);
	expect(swaps).toBe(1);
	expect(result.archive?.errors.join("\n")).toContain("artifact copy failed");
	expect(await textOf(sessionFile)).toBe(transcript);
	expect(await archiveText(archiveFile)).toBe(theirs);
});

test("an archive whose live transcript is replaced after it is read keeps that file and the archive", async () => {
	await Bun.write(sessionFile, transcript);
	const theirs = body(OTHER_ID, "another writer's session");
	const realRename = fs.rename.bind(fs);
	let swaps = 0;
	const rename = spyOn(fs, "rename").mockImplementation(async (source, destination) => {
		await realRename(source, destination);
		// The archive has landed, and the transcript it was written from is to go once it reads back: another
		// writer replaces that transcript first.
		if (String(destination) === archiveFile && swaps++ === 0) {
			writeFileSync(`${sessionFile}.new`, theirs);
			renameSync(`${sessionFile}.new`, sessionFile);
		}
	});
	let result: GcResult;
	try {
		result = await archiveEverything();
	} finally {
		rename.mockRestore();
	}
	expect(swaps).toBe(1);
	const errors = result.archive?.errors.join("\n") ?? "";
	expect(errors).toContain("needs-recovery");
	expect(errors).toContain(sessionFile);
	expect(errors).toContain(archiveFile);
	// The other writer's file stays at the name, and the archive keeps the only copy of the transcript it read.
	expect(await textOf(sessionFile)).toBe(theirs);
	expect(await archiveText(archiveFile)).toBe(transcript);
	expect((await fs.readdir(path.dirname(sessionFile))).filter(name => name.endsWith(".aside"))).toEqual([]);
});

// The archive phase's artifact move removes only what it made in the archive, and drops from the live tree only what
// its archive copy holds.

/**
 * Archive the live session with `afterCopy` run once its artifact tree is copied; with `fail`, the copy then fails, so
 * the archive phase rolls back.
 */
async function archiveWithTreeCopied(afterCopy: () => Promise<void>, fail: boolean): Promise<GcResult> {
	await Bun.write(sessionFile, transcript);
	await Bun.write(path.join(liveArtifacts, "tool.log"), "tool output");
	const realCp = fs.cp.bind(fs);
	let copies = 0;
	const cp = spyOn(fs, "cp").mockImplementation(async (source, destination, options) => {
		await realCp(source, destination, options);
		if (String(source) !== liveArtifacts) return;
		copies++;
		await afterCopy();
		if (fail) throw Object.assign(new Error("artifact copy failed"), { code: "EIO" });
	});
	try {
		return await archiveEverything();
	} finally {
		cp.mockRestore();
		expect(copies).toBe(1);
	}
}

test("a failed artifact copy keeps a file another writer put in the archive tree", async () => {
	const theirs = path.join(archivedArtifacts, "theirs.txt");

	const result = await archiveWithTreeCopied(() => Bun.write(theirs, "another writer's file").then(() => {}), true);

	expect(result.archive?.errors.join("\n")).toContain("artifact copy failed");
	expect(await textOf(theirs)).toBe("another writer's file");
	expect(await textOf(sessionFile)).toBe(transcript);
	expect(await textOf(path.join(liveArtifacts, "tool.log"))).toBe("tool output");
	const archiveDir = await fs.readdir(path.dirname(archivedArtifacts));
	expect(archiveDir.filter(name => name.startsWith(`${path.basename(archivedArtifacts)}.`))).toEqual([]);
});

test("an artifact put in the live tree after its archive copy stays live", async () => {
	const late = path.join(liveArtifacts, "late.log");

	const result = await archiveWithTreeCopied(() => Bun.write(late, "written after the copy").then(() => {}), false);

	expect(await textOf(late)).toBe("written after the copy");
	expect(await textOf(path.join(archivedArtifacts, "tool.log"))).toBe("tool output");
	expect(await textOf(path.join(liveArtifacts, "tool.log"))).toBeNull();
	const errors = result.archive?.errors.join("\n") ?? "";
	expect(errors).toContain("needs-recovery");
	expect(errors).toContain(liveArtifacts);
});

test("an artifact written after its archive copy stays live with its new bytes", async () => {
	const log = path.join(liveArtifacts, "tool.log");

	const result = await archiveWithTreeCopied(() => fs.appendFile(log, " and more"), false);

	expect(await textOf(log)).toBe("tool output and more");
	expect(await textOf(path.join(archivedArtifacts, "tool.log"))).toBe("tool output");
	const errors = result.archive?.errors.join("\n") ?? "";
	expect(errors).toContain("needs-recovery");
	expect(errors).toContain(log);
	expect((await fs.readdir(liveArtifacts)).filter(name => name.endsWith(".aside"))).toEqual([]);
});

// The restored copy is checked where it was published before the archive's copy goes.

test("a transcript replaced at its live path right after the restore publishes it keeps the archive", async () => {
	await seedArchive();
	const theirs = body(OTHER_ID, "another writer's file at the restored path");
	let swaps = 0;
	const link = spyLink(false, async (s, d, real) => {
		await real(s, d);
		if (d !== sessionFile) return;
		swaps++;
		const staged = path.join(root, "theirs.jsonl");
		writeFileSync(staged, theirs);
		renameSync(staged, sessionFile);
	});
	let error: unknown;
	try {
		await restore();
	} catch (caught) {
		error = caught;
	} finally {
		link.mockRestore();
	}
	expect(swaps).toBe(1);
	expect(String(error)).toContain(`needs-recovery: the transcript this restore published at ${sessionFile}`);
	expect(await textOf(sessionFile)).toBe(theirs);
	expect(await archiveText(archiveFile)).toBe(transcript);
});

test("a symlink to an outside directory planted at the tree's live name after its check gets nothing written through it", async () => {
	await seedArchive({ "tool.log": "archived tool output" });
	const outside = path.join(root, "outside");
	await Bun.write(path.join(outside, "keep.txt"), "outside bytes");
	await fs.chmod(outside, 0o700);
	const realMkdir = fs.mkdir.bind(fs);
	let hits = 0;
	const mkdir = spyOn(fs, "mkdir").mockImplementation((async (dir: string, options?: unknown) => {
		if (String(dir) === liveArtifacts && hits === 0) {
			hits++;
			symlinkSync(outside, liveArtifacts);
		}
		return realMkdir(dir, options as never);
	}) as never);
	try {
		await restore().catch(() => undefined);
	} finally {
		mkdir.mockRestore();
	}
	expect(hits).toBe(1);
	expect((await fs.readdir(outside)).sort()).toEqual(["keep.txt"]);
	expect((await fs.stat(outside)).mode & 0o7777).toBe(0o700);
	expect(await textOf(path.join(archivedArtifacts, "tool.log"))).toBe("archived tool output");
	expect(await archiveText(archiveFile)).toBe(transcript);
});
