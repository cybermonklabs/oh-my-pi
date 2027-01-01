import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { gzipSync } from "node:zlib";
import { type GcResult, runGcCommand } from "@oh-my-pi/pi-coding-agent/cli/gc-cli";
import * as gcCompress from "@oh-my-pi/pi-coding-agent/cli/gc-compress";
import { planStrip } from "@oh-my-pi/pi-coding-agent/cli/gc-strip";
import { exportFromFile } from "@oh-my-pi/pi-coding-agent/export/html";
import { registerRpcPersistenceSurface } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { BlobStore } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import { isColdEntry } from "@oh-my-pi/pi-coding-agent/session/cold-entries";
import { ColdEntryStore } from "@oh-my-pi/pi-coding-agent/session/cold-entry-store";
import * as sessionArchive from "@oh-my-pi/pi-coding-agent/session/session-archive";
import {
	archiveRestoreCommand,
	findArchivedSessionFiles,
	getArchivedSessionsDir,
	inflateArchivedTranscript,
	restoreArchivedSession,
	restoreArchivedSessionLocked,
	sessionRestoreKey,
	sessionRestoreGenerationKey,
} from "@oh-my-pi/pi-coding-agent/session/session-archive";
import { withGcLock } from "@oh-my-pi/pi-coding-agent/session/gc-lock";
import * as gcLock from "@oh-my-pi/pi-coding-agent/session/gc-lock";
import { resolveResumableSession } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager, type SessionStorageNotice } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	MemorySessionStorage,
	SessionReadConflictError,
	sessionStagingPath,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { __saveDirsForTests, getBlobsDir, getSessionsDir, logger, readJsonl, setAgentDir } from "@oh-my-pi/pi-utils";
import { makeAssistantMessage } from "./session-manager/helpers";

const SESSION_ID = "01a18630-42ae-7117-ba7c-029b1eee0f4b";
const PROMPT = "reply with exactly BRIDGE-PROOF-ONE";
let root: string;
let restoreDirs: () => void;
let sessionFile: string;
let archiveFile: string;
const MiB = 1024 * 1024;

/** The archive copy `gc --archive --apply` writes for a live transcript. */
function archivePathFor(file: string): string {
	return path.join(root, "archive", "sessions", `${path.relative(getSessionsDir(root), file)}.gz`);
}

function sessionBody(id: string, prompt: string, cwd: string): string {
	// Loading a stored assistant message without its model or usage logs a warning, which cases here count.
	const { model, usage } = makeAssistantMessage();
	return `${[
		JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-01-01T00:00:00.000Z", cwd }),
		JSON.stringify({ type: "message", id: "m1", message: { role: "user", content: prompt } }),
		JSON.stringify({
			type: "message",
			id: "m2",
			message: { role: "assistant", content: [], model, usage },
		}),
	].join("\n")}\n`;
}

function openSession(file: string): Promise<SessionManager> {
	return SessionManager.open(file, undefined, undefined, { suppressBreadcrumb: true, throwIfMissing: true });
}

type LiveSessionRoute = "required open" | "plain open" | "switch";

async function openLiveSessionRoute(
	route: LiveSessionRoute,
	file: string,
	previous: SessionManager,
): Promise<SessionManager> {
	if (route === "switch") {
		await previous.setSessionFile(file);
		return previous;
	}
	return SessionManager.open(file, undefined, undefined, {
		suppressBreadcrumb: true,
		throwIfMissing: route === "required open",
	});
}

/** Collect the current archive notice and later notices without copying the live array. */
function archiveNotices(manager: SessionManager): SessionStorageNotice[] {
	const notices: SessionStorageNotice[] = [];
	manager.onPersistenceNotice(notice => notices.push(notice), { includeArchive: true });
	return notices;
}

function recoveryKey(id = SESSION_ID): string {
	return sessionRestoreKey(id, root);
}

function pendingPath(id = SESSION_ID): string {
	return `${recoveryKey(id)}.restore-pending.json`;
}

function generationId(id = SESSION_ID): string {
	const pending: unknown = JSON.parse(fsSync.readFileSync(pendingPath(id), "utf8"));
	if (!pending || typeof pending !== "object" || !("restoreId" in pending) || typeof pending.restoreId !== "string") {
		throw new Error("Fixture has no published restore generation");
	}
	return pending.restoreId;
}

function generationKey(id = SESSION_ID): string {
	return sessionRestoreGenerationKey(recoveryKey(id), generationId(id));
}

async function writeSession(stamp: string, id: string, prompt = PROMPT): Promise<string> {
	const dir = path.join(getSessionsDir(root), "--work--");
	await fs.mkdir(dir, { recursive: true });
	const file = path.join(dir, `${stamp}_${id}.jsonl`);
	await Bun.write(file, sessionBody(id, prompt, root));
	return file;
}

/**
 * Layout from `COMPACTED_BODY` in `test/session/session-manager-read-race-retry.test.ts`:
 * an early cut, then a record larger than the streaming threshold.
 */
async function writeLargeCompactedSession(): Promise<void> {
	const timestamp = "2026-01-01T00:00:00.000Z";
	const entries = [
		{ type: "session", version: 3, id: SESSION_ID, timestamp, cwd: root },
		{
			type: "message",
			id: "older",
			parentId: null,
			timestamp,
			message: { role: "user", content: "older ".repeat(200), timestamp: 1 },
		},
		{
			type: "message",
			id: "kept",
			parentId: "older",
			timestamp,
			message: { role: "user", content: "kept", timestamp: 2 },
		},
		{
			type: "compaction",
			id: "cut",
			parentId: "kept",
			timestamp,
			summary: "summary",
			firstKeptEntryId: "kept",
			tokensBefore: 1000,
		},
		{ type: "custom", id: "pad", parentId: "cut", timestamp, customType: "pad", data: "x".repeat(9 * MiB) },
		{ type: "message", id: "after", parentId: "pad", timestamp, message: makeAssistantMessage() },
	];
	await Bun.write(sessionFile, entries.map(entry => `${JSON.stringify(entry)}\n`).join(""));
}

/** Observe actual record bytes leaving the transcript before EOF, not loader calls or process heap estimates. */
function watchColdSpooling(storage: FileSessionStorage, beforeChunk?: (offset: number) => void) {
	const stores: ColdEntryStore[] = [];
	let spooledBeforeEof = 0;
	const open = ColdEntryStore.open;
	const opening = spyOn(ColdEntryStore, "open").mockImplementation(blobs => {
		const store = open(blobs);
		stores.push(store);
		return store;
	});
	const readChunks = storage.readChunks.bind(storage);
	const reading = spyOn(storage, "readChunks").mockImplementation(async function* (file, fromByte = 0) {
		let offset = fromByte;
		for await (const chunk of readChunks(file, fromByte)) {
			// Bound the test's chunks too: the first compaction must be consumed before the last record arrives.
			for (let at = 0; at < chunk.byteLength; at += MiB) {
				if (file === sessionFile) {
					if (offset > 0) {
						for (const store of stores) spooledBeforeEof = Math.max(spooledBeforeEof, store.bytes);
					}
					beforeChunk?.(offset);
				}
				const part = chunk.subarray(at, at + MiB);
				yield part;
				offset += part.byteLength;
			}
		}
	});
	return {
		stores,
		spooledBeforeEof: () => spooledBeforeEof,
		restore: () => {
			reading.mockRestore();
			opening.mockRestore();
		},
	};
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

type LineageCrashBoundary =
	| "pending-link"
	| "pending-linked"
	| "pending-unlinked"
	| "rewrite-link"
	| "rewrite-linked"
	| "rewrite-publish"
	| "location-link"
	| "location-linked"
	| "move-transcript"
	| "move-artifacts"
	| "move-header"
	| "complete-link"
	| "complete-linked";

/** Kill this owned consumer at a real filesystem boundary. */
async function killRestoreAtBoundary(
	trigger: string,
	boundary:
		| "copy"
		| "recovery-open"
		| "transcript-publish"
		| "archive-cleanup"
		| LineageCrashBoundary
		| "directory-mkdir"
		| "directory-before-mkdir" = "copy",
): Promise<string> {
	const blocked = Promise.withResolvers<{ pid: number; destination: string }>();
	const receive = (message: unknown): void => {
		if (!message || typeof message !== "object" || !("pid" in message) || typeof message.pid !== "number") return;
		if ("destination" in message && typeof message.destination === "string") {
			blocked.resolve({ pid: message.pid, destination: message.destination });
		}
	};
	const fixture = /^(rewrite|move|location)-/.test(boundary) ? "archive-mutation-crash.ts" : "archive-restore-crash.ts";
	const child = Bun.spawn(
		[
			process.execPath,
			path.join(import.meta.dir, "fixtures", fixture),
			archiveFile,
			root,
			trigger,
			boundary,
		],
		{
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			ipc: receive,
		},
	);
	const stderr = new Response(child.stderr).text();
	const signalReader = (async () => {
		for await (const message of readJsonl<unknown>(child.stdout)) receive(message);
	})().catch(error => blocked.reject(error));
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
		return reached.destination;
	} finally {
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		await child.exited;
		await signalReader;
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

	const manager = await openSession(match?.session.path ?? "");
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

test("an exact archive lookup finds only the session whose id is the whole argument", async () => {
	// If this regresses, an id typed in full also matches every archived session whose id it begins.
	const longer = path.join(path.dirname(sessionFile), `2026-01-02T00-00-00-000Z_${SESSION_ID}-2.jsonl`);
	for (const file of [sessionFile, longer]) {
		await Bun.write(archivePathFor(file), gzipSync(Buffer.from(sessionBody(SESSION_ID, PROMPT, root))));
	}

	const exact = await findArchivedSessionFiles(SESSION_ID, root, true);
	const prefix = await findArchivedSessionFiles(SESSION_ID, root);

	expect(exact).toEqual([archiveFile]);
	expect(prefix).toEqual([archivePathFor(longer), archiveFile]);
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

	await expect(openSession(archiveFile)).rejects.toThrow(archiveFile);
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
			const opening = openSession(archiveFile);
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

test("a same-id content mismatch remains readable but never completes or clears its archived source", async () => {
	await archiveEverything();
	const archived = await fs.readFile(archiveFile);
	const changed = sessionBody(SESSION_ID, "a different conversation", root);
	await Bun.write(sessionFile, changed);

	const result = await restoreArchivedSession(archiveFile, root);
	expect(result.artifactsRestored).toBe(false);
	expect(result.notRestored.join("\n")).toContain("verified snapshot");
	expect(await Bun.file(archiveFile).exists()).toBe(true);
	expect(await fs.readFile(archiveFile)).toEqual(archived);
	expect(await Bun.file(sessionFile).text()).toBe(changed);
	expect(await Bun.file(pendingPath()).exists()).toBe(true);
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
// A mkdir that accepts an existing directory would then give it the archived mode.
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
		const mkdir = fs.mkdir.bind(fs);
		let arrived: { dev: number; ino: number; uid: number; gid: number } | undefined;
		const mkdirSpy = spyOn(fs, "mkdir").mockImplementation(async (directory, options): Promise<undefined> => {
			// Inject after any caller-side check; the real mkdir still answers.
			if (!arrived && String(directory) === artifacts) {
				await mkdir(artifacts);
				await fs.chmod(artifacts, 0o750);
				if (withNewer) await Bun.write(path.join(artifacts, "top.txt"), "NEWER-LIVE\n");
				const { dev, ino, uid, gid } = await fs.stat(artifacts);
				arrived = { dev, ino, uid, gid };
			}
			await mkdir(directory, options);
			return undefined;
		});
		try {
			const restored = await restoreArchivedSession(archiveFile, root);

			expect(arrived).toBeDefined();
			expect(restored.artifactsRestored).toBe(true);
			expect(restored.notRestored).toEqual([]);
			const after = await fs.stat(artifacts);
			expect({ dev: after.dev, ino: after.ino, uid: after.uid, gid: after.gid }).toEqual(arrived!);
			if (process.platform !== "win32") expect(after.mode & 0o7777).toBe(0o750);
			const top = await Bun.file(path.join(artifacts, "top.txt")).text();
			expect(top).toBe(withNewer ? "NEWER-LIVE\n" : "ARCHIVED-TOP\n");
			expect(await Bun.file(path.join(artifacts, "nested", "sub.jsonl")).text()).toBe("ARCHIVED-NESTED\n");
			// The creation record is gone, and so is the archive copy.
			const bucket = await fs.readdir(path.dirname(sessionFile));
			expect(bucket.filter(name => name.startsWith(`${path.basename(sessionFile)}.restore-`))).toEqual([]);
			expect(await Bun.file(archiveFile).exists()).toBe(false);
		} finally {
			mkdirSpy.mockRestore();
		}
	},
);

test.each([
	["absent", false],
	["arriving", true],
] as const)(
	"a restore creates a missing artifact directory without replacing entries (arriving directory: %s)",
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
		let occupant: { dev: number; ino: number; uid: number; gid: number } | undefined;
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
			const bucket = await fs.readdir(path.dirname(sessionFile));
			expect(bucket.filter(name => name.startsWith(`${path.basename(sessionFile)}.restore-`))).toEqual([]);
			expect(await Bun.file(archiveFile).exists()).toBe(false);
		} finally {
			mkdirSpy.mockRestore();
			for (const dir of [one, two, path.join(archivedArtifacts, "one"), path.join(archivedArtifacts, "two")]) {
				await fs.chmod(dir, 0o700).catch(() => undefined);
			}
		}
	},
);

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
	"a new directory recovers its archived mode after a kill between mkdir and its first entry",
	async () => {
		await archiveEverything();
		const artifacts = sessionFile.slice(0, -".jsonl".length);
		const archivedArtifacts = archiveFile.slice(0, -".jsonl.gz".length);
		await Bun.write(path.join(archivedArtifacts, "missing.txt"), "COMPLETE-ARCHIVED-ARTIFACT\n");
		await fs.mkdir(path.join(archivedArtifacts, "shared"), { mode: 0o755 });
		await fs.chmod(path.join(archivedArtifacts, "shared"), 0o755);
		await fs.chmod(archivedArtifacts, 0o500);
		const archived = await fs.readFile(archiveFile);
		try {
			expect(await killRestoreAtBoundary(artifacts, "directory-mkdir")).toBe(artifacts);
			const created = await fs.stat(artifacts);
			expect(created.mode & 0o7777).toBe(0o700);
			expect(await fs.readdir(artifacts)).toEqual([]);
			expect(await fs.readFile(archiveFile)).toEqual(archived);
			const records = (await fs.readdir(path.dirname(recoveryKey()))).filter(name =>
				name.startsWith(`${path.basename(recoveryKey())}.restore-create-`),
			);
			expect(records).toHaveLength(1);

			const restored = await restoreArchivedSession(archiveFile, root);

			expect(restored.artifactsRestored).toBe(true);
			expect(restored.notRestored).toEqual([]);
			expect(await Bun.file(path.join(artifacts, "missing.txt")).text()).toBe("COMPLETE-ARCHIVED-ARTIFACT\n");
			const after = await fs.stat(artifacts);
			expect(after.mode & 0o7777).toBe(0o500);
			expect({ dev: after.dev, ino: after.ino }).toEqual({ dev: created.dev, ino: created.ino });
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
			expect(await killRestoreAtBoundary(artifacts, "directory-before-mkdir")).toBe(artifacts);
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
	"a killed restore of a new read-only directory is finished on retry with its archived mode",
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
			expect((await fs.stat(artifacts)).mode & 0o7777).toBe(0o700);
			expect(await Bun.file(path.join(artifacts, "crash-target.txt")).exists()).toBe(false);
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
			expect(await Bun.file(archiveFile).exists()).toBe(false);
			// The retry makes its own temp, so the killed copy's stays under a name no artifact has.
			expect((await fs.readdir(artifacts)).sort()).toEqual([
				path.basename(interruptedDestination),
				"crash-target.txt",
				"shared",
			]);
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
			const prefix = path.join(path.dirname(recoveryKey()), `.${path.basename(recoveryKey())}.restore-mode-`);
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
			expect(await Bun.file(pendingPath()).exists()).toBe(true);
			const recoveryNames = (await fs.readdir(path.dirname(recoveryKey()))).filter(name =>
				name.startsWith(`${path.basename(recoveryKey())}.restore-mode-`),
			);
			expect(recoveryNames).toHaveLength(1);
			const recoveryFile = path.join(path.dirname(recoveryKey()), recoveryNames[0]);
			const recoveryBytes = await Bun.file(recoveryFile).text();
			// A surviving inode journal is still protection even without pending intent.
			await fs.unlink(pendingPath());
			const archiveMode = (await fs.stat(archiveFile)).mode & 0o7777;
			await fs.chmod(archiveFile, 0o000);
			try {
				await expect(openSession(sessionFile)).rejects.toThrow(archiveRestoreCommand(archiveFile));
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
			const incomplete = await openSession(archiveFile);
			try {
				const notices = archiveNotices(incomplete);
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
				message: {
					role: "assistant",
					content: [],
					model: makeAssistantMessage().model,
					usage: makeAssistantMessage().usage,
					providerPayload: { type: "geminiNativeContent", content: [] },
				},
			},
			{ type: "message", id: "boundary", parentId: "replay", message: { role: "user", content: "next" } },
			{
				type: "message",
				id: "latest",
				parentId: "boundary",
				message: {
					role: "assistant",
					content: [],
					model: makeAssistantMessage().model,
					usage: makeAssistantMessage().usage,
				},
			},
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
	const current = await openSession(currentFile);
	const warnings = spyOn(logger, "warn").mockImplementation(() => {});
	const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
	let unsubscribeRpc: (() => void) | undefined;
	try {
		await current.setSessionFile(archiveFile);
		expect(current.getSessionFile()).toBe(sessionFile);
		expect(current.getSessionId()).toBe(SESSION_ID);
		expect(await fs.readFile(currentFile)).toEqual(currentBytes);
		const notices = archiveNotices(current);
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
		const fromArchive = await openSession(archiveFile);
		try {
			await fromArchive.newSession();
			const fresh = archiveNotices(fromArchive);
			expect(fresh).toEqual([]);
			expect(await Bun.file(pendingPath()).exists()).toBe(true);
		} finally {
			await fromArchive.close();
		}
		expect(await Bun.file(sessionFile).exists()).toBe(true);
		const match = await resolveResumableSession(SESSION_ID, root, path.dirname(sessionFile));
		expect(match?.session.path).toBe(sessionFile);
		const fromId = await openSession(match?.session.path ?? "");
		await fromId.close();
		const warningCount = warnings.mock.calls.length;
		await current.setSessionFile(sessionFile);
		expect(notices).toHaveLength(1);
		expect(frames).toHaveLength(1);
		expect(warnings.mock.calls).toHaveLength(warningCount);
		expect(await fs.readFile(currentFile)).toEqual(currentBytes);
		const pendingFile = pendingPath();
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
		const { path: blob } = await new BlobStore(getBlobsDir(root)).put(Buffer.from(blobBytes));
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
		const replayed = archiveNotices(current);
		expect(replayed).toEqual([]);
		expect(notices).toHaveLength(1);
		expect(frames).toHaveLength(1);
		expect(await Bun.file(pendingPath()).exists()).toBe(false);
		const resumed = await openSession(sessionFile);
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
		const pendingFile = pendingPath("nested-source");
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
		const manager = await openSession(nestedArchive);
		try {
			expect(manager.getSessionFile()).toBe(nestedFile);
			expect(manager.getSessionId()).toBe("nested-source");
			const notices = archiveNotices(manager);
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
		const pendingFile = pendingPath();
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
			fsSync.appendFileSync(sessionFile, appended);
		});
		try {
			await expect(fs.readdir(bucket)).rejects.toMatchObject({ code: "EACCES" });
			await expect(fs.lstat(pendingFile)).rejects.toMatchObject({ code: "ENOENT" });
			expect(await fs.readFile(sessionFile)).toEqual(original);
			const manager = await openSession(sessionFile);
			try {
				expect(manager.getSessionFile()).toBe(sessionFile);
				expect(manager.getSessionId()).toBe(SESSION_ID);
				expect(JSON.stringify(manager.getEntries())).toContain(prompt);
				const notices = archiveNotices(manager);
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
			await expect(openSession(sessionFile)).rejects.toThrow(archiveRestoreCommand(archiveFile));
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
			const manager = await openSession(sessionFile);
			try {
				expect(manager.getSessionFile()).toBe(sessionFile);
				expect(manager.getSessionId()).toBe(SESSION_ID);
				const notices = archiveNotices(manager);
				expect(notices).toEqual([]);
				expect(warnings.mock.calls).toHaveLength(1);
				expect(warnings.mock.calls[0][1]?.path).toBe(archiveFile);
				expect(String(warnings.mock.calls[0][1]?.error)).toContain("EACCES");
				expect(await fs.readFile(sessionFile)).toEqual(original);
				expect(await Bun.file(pendingPath()).exists()).toBe(false);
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
	"a readable matching session remains available with notice through unreadable or damaged archive sources",
	async () => {
		const artifacts = sessionFile.slice(0, -".jsonl".length);
		await Bun.write(path.join(artifacts, "sub.jsonl"), "ARCHIVED\n");
		await archiveEverything();
		await fs.mkdir(path.join(artifacts, "sub.jsonl"), { recursive: true });
		const partial = await openSession(archiveFile);
		await partial.close();
		const pendingFile = pendingPath();
		const pending = await fs.readFile(pendingFile);
		const archived = await fs.readFile(archiveFile);
		const currentId = "01a18630-42ae-7117-ba7c-029b1eee0f4c";
		const currentFile = await writeSession("2026-01-02T00-00-00-000Z", currentId);
		const bytes = await fs.readFile(currentFile);
		const current = await openSession(currentFile);
		try {
			await fs.chmod(archiveFile, 0o000);
			for (const file of [sessionFile, archiveFile]) {
				const readable = await openSession(file);
				try {
					expect(readable.getSessionId()).toBe(SESSION_ID);
					expect(archiveNotices(readable)).toMatchObject([{ reason: "archive-recovery", archiveFile }]);
				} finally {
					await readable.close();
				}
			}
			await current.setSessionFile(sessionFile);
			expect(current.getSessionFile()).toBe(sessionFile);
			expect(current.getSessionId()).toBe(SESSION_ID);
			expect(archiveNotices(current)).toMatchObject([{ reason: "archive-recovery", archiveFile }]);
			expect(await fs.readFile(currentFile)).toEqual(bytes);
			expect(await fs.readFile(pendingFile)).toEqual(pending);
			await fs.chmod(archiveFile, 0o600);
			await Bun.write(archiveFile, "DAMAGED GZIP\n");
			const damaged = await openSession(sessionFile);
			try {
				expect(damaged.getSessionId()).toBe(SESSION_ID);
				expect(JSON.stringify(archiveNotices(damaged))).toContain("damaged");
			} finally {
				await damaged.close();
			}
			expect(await fs.readFile(pendingFile)).toEqual(pending);
			expect((await fs.stat(path.join(artifacts, "sub.jsonl"))).isDirectory()).toBe(true);
			await Bun.write(archiveFile, archived);
			const source = archiveFile.slice(0, -".jsonl.gz".length);
			const offline = `${source}.offline`;
			await fs.rename(source, offline);
			try {
				const readable = await openSession(sessionFile);
				try {
					const notices = archiveNotices(readable);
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
		const prefix = path.join(path.dirname(recoveryKey()), `.${path.basename(recoveryKey())}.restore-pending.json.`);
		const temp = await killRestoreAtBoundary(prefix, "recovery-open");
		expect(await Bun.file(sessionFile).exists()).toBe(false);
		expect(await Bun.file(pendingPath()).exists()).toBe(false);
		const old = new Date(Date.now() - 86_400_000);
		const temps: string[] = [];
		for (const directory of [path.dirname(sessionFile), path.dirname(recoveryKey())]) {
			for (const name of await fs.readdir(directory)) {
				if (name.endsWith(".tmp")) temps.push(path.join(directory, name));
			}
		}
		expect(temps).toContain(temp);
		for (const file of temps) await fs.utimes(file, old, old);
		const result = await runGcCommand({
			flags: { agentDir: root, archive: true, apply: true, json: true, retainNewestGlobal: 99 },
		});
		expect(result.archive?.deletedTemps).toBe(temps.length);
		for (const file of temps) {
			expect(await fs.lstat(file).catch(() => undefined)).toBeUndefined();
		}
		expect(await fs.readFile(archiveFile)).toEqual(archived);
		const restored = await restoreArchivedSession(archiveFile, root);
		expect(restored.notRestored).toEqual([]);
		expect(await Bun.file(sessionFile).text()).toContain(PROMPT);
		expect(await Bun.file(pendingPath()).exists()).toBe(false);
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
			expect(await Bun.file(pendingPath()).exists()).toBe(true);
			expect(await Bun.file(`${generationKey()}.restore-complete.json`).exists()).toBe(true);
			expect(await fs.readFile(archiveFile)).toEqual(archived);
			expect(await Bun.file(path.join(archivedArtifacts, "kept.txt")).text()).toBe("COMPLETE-ARTIFACT\n");
			expect(await Bun.file(path.join(artifacts, "kept.txt")).text()).toBe("COMPLETE-ARTIFACT\n");
			expect((await fs.stat(artifacts)).mode & 0o7777).toBe(0o500);
			const manager = await openSession(sessionFile);
			try {
				const notices = archiveNotices(manager);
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
	if (withArtifacts) {
		await fs.mkdir(path.dirname(recoveryKey()), { recursive: true, mode: 0o500 });
		await fs.chmod(path.dirname(recoveryKey()), 0o500);
	}
	await fs.chmod(sessionFile, 0o400);
	await fs.chmod(bucket, 0o500);
	const warnings = spyOn(logger, "warn").mockImplementation(() => {});
	try {
		if (withArtifacts) {
			const manager = await openSession(sessionFile);
			try {
				expect(manager.getSessionId()).toBe(SESSION_ID);
				expect(archiveNotices(manager)).toEqual([]);
				expect(warnings.mock.calls).toHaveLength(1);
				expect(warnings.mock.calls[0][1]?.path).toBe(archiveFile);
				expect(warnings.mock.calls[0][1]?.error).toMatchObject({
					name: "ArchiveRestoreStateError",
					cause: { code: "EACCES" },
				});
			} finally {
				await manager.close();
			}
			// An explicit archive request still requires durable intent before
			// starting any artifact recovery, even without an existing record.
			await expect(openSession(archiveFile)).rejects.toThrow("Cannot durably record archive recovery");
			expect(await fs.readFile(archiveFile)).toEqual(archived);
			expect(await Bun.file(source).text()).toBe("READONLY-ARCHIVE-SOURCE\n");
			expect(await Bun.file(pendingPath()).exists()).toBe(false);
		} else {
			const manager = await openSession(sessionFile);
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
		warnings.mockRestore();
		if (withArtifacts) await fs.chmod(path.dirname(recoveryKey()), 0o700);
		await fs.chmod(bucket, 0o700);
		await fs.chmod(sessionFile, 0o600);
	}
});

test.skipIf(process.platform === "win32")(
	"a legacy archive hidden behind an unavailable configured symlink cannot make its blobs reclaimable",
	async () => {
		const bytes = "LEGACY-ARCHIVE-ONLY-BLOB\n";
		const { path: blob, ref } = await new BlobStore(getBlobsDir(root)).put(Buffer.from(bytes));
		const store = path.join(root, "archive-store");
		const offline = `${store}.offline`;
		await fs.mkdir(store);
		await fs.symlink(store, path.join(root, "archive"), "dir");
		await Bun.write(archiveFile, gzipSync(await fs.readFile(sessionFile)));
		const archivedArtifact = path.join(archiveFile.slice(0, -".jsonl.gz".length), "sub.jsonl");
		await Bun.write(archivedArtifact, sessionBody("legacy-subagent", ref, root));
		const old = new Date(Date.now() - 30 * 86_400_000);
		await fs.utimes(blob, old, old);
		await fs.rename(store, offline);
		try {
			expect(await Bun.file(pendingPath()).exists()).toBe(false);
			const manager = await openSession(sessionFile);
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
		const recovered = await openSession(sessionFile);
		try {
			const restoredArtifact = path.join(sessionFile.slice(0, -".jsonl".length), "sub.jsonl");
			expect(await Bun.file(restoredArtifact).text()).toContain(ref);
			expect(await Bun.file(blob).text()).toBe(bytes);
			expect(await Bun.file(archiveFile).exists()).toBe(false);
		} finally {
			await recovered.close();
		}
	},
);

test("compress-only GC preserves incomplete restore sources and APFS scratch while processing idle sessions", async () => {
	const filler = "COMPRESSIBLE-SESSION-DATA\n".repeat(4096);
	await Bun.write(sessionFile, sessionBody(SESSION_ID, filler, root));
	let artifacts = sessionFile.slice(0, -".jsonl".length);
	let conflict = path.join(artifacts, "blocked.txt");
	await Bun.write(conflict, filler);
	await archiveEverything();
	await fs.mkdir(conflict, { recursive: true });
	const partial = await restoreArchivedSession(archiveFile, root);
	expect(partial.artifactsRestored).toBe(false);
	expect(partial.unrestoredArtifacts).toContain(path.join(archiveFile.slice(0, -".jsonl.gz".length), "blocked.txt"));
	const mover = await openSession(sessionFile);
	try {
		await mover.moveTo(root, path.join(getSessionsDir(root), "--compress-moved--"));
		sessionFile = mover.getSessionFile()!;
		artifacts = sessionFile.slice(0, -".jsonl".length);
		conflict = path.join(artifacts, "blocked.txt");
	} finally {
		await mover.close();
	}
	const newer = path.join(artifacts, "newer.txt");
	await Bun.write(newer, filler);
	const scratchFiles: string[] = [];
	for (const tree of [artifacts, archiveFile.slice(0, -".jsonl.gz".length)]) {
		const scratch = path.join(tree, ".omp-gc-compress-retained");
		await Bun.write(path.join(scratch, ".omp-gc-compress-owner"), "");
		const file = path.join(scratch, "kept.txt");
		await Bun.write(file, "UNFINISHED-RESTORE-SCRATCH\n");
		scratchFiles.push(file);
	}
	const control = await writeSession("2026-01-02T00-00-00-000Z", "01a18630-42ae-7117-ba7c-029b1eee0f4c", filler);
	const protectedFiles = [
		sessionFile,
		newer,
		archiveFile,
		path.join(archiveFile.slice(0, -".jsonl.gz".length), "blocked.txt"),
		pendingPath(),
		...scratchFiles,
	];
	const old = new Date(Date.now() - 30 * 86_400_000);
	for (const file of [...protectedFiles, control]) await fs.utimes(file, old, old);
	// Both transcripts are real idle candidates: the unfinished restore, not
	// size, allocation, recency or a live writer, must exclude the first one.
	expect(await gcCompress.compressCandidate(sessionFile)).toBeDefined();
	expect(await gcCompress.compressCandidate(control)).toBeDefined();
	const before = await Promise.all(
		protectedFiles.map(async file => ({
			file,
			bytes: await fs.readFile(file),
			stat: await fs.stat(file, { bigint: true }),
		})),
	);
	const controlBefore = await fs.stat(control, { bigint: true });
	const method = spyOn(gcCompress, "compressMethod").mockResolvedValue("apfs");
	const probe = spyOn(gcCompress, "compressionWorks").mockResolvedValue(true);
	// Exercise GC's real selection and leases on Linux too. The backend
	// physically replaces selected inodes, like APFS copy-and-swap, without
	// requiring an APFS tool. No assertion relies on its returned file count.
	const backend = spyOn(gcCompress, "compressFilesInPlace").mockImplementation(async candidates => {
		for (const candidate of candidates) {
			const temp = sessionStagingPath(candidate.path);
			try {
				await fs.copyFile(candidate.path, temp);
				await fs.utimes(temp, candidate.mtimeMs / 1000, candidate.mtimeMs / 1000);
				await fs.rename(temp, candidate.path);
			} finally {
				await fs.rm(temp, { force: true });
			}
		}
		return { compressed: candidates.length, allocatedAfter: 0, errors: [] };
	});
	try {
		const result = await runGcCommand({
			flags: { agentDir: root, compress: true, compressAfterDays: 0, apply: true, json: true },
		});
		expect(result.compress).toMatchObject({
			supported: true,
			method: "apfs",
			skippedLive: 1,
			leftoverScratchDirs: 0,
			errors: [],
		});
		expect((await fs.stat(control, { bigint: true })).ino).not.toBe(controlBefore.ino);
		expect(await Bun.file(control).text()).toBe(sessionBody("01a18630-42ae-7117-ba7c-029b1eee0f4c", filler, root));
		for (const { file, bytes, stat } of before) {
			expect(await fs.readFile(file)).toEqual(bytes);
			expect(await fs.stat(file, { bigint: true })).toMatchObject({
				dev: stat.dev,
				ino: stat.ino,
				mode: stat.mode,
				uid: stat.uid,
				gid: stat.gid,
				size: stat.size,
				mtimeNs: stat.mtimeNs,
			});
		}
		expect((await fs.stat(conflict)).isDirectory()).toBe(true);
	} finally {
		backend.mockRestore();
		probe.mockRestore();
		method.mockRestore();
	}
});

async function openIncompleteArchive(): Promise<{
	manager: SessionManager;
	conflict: string;
	source: string;
	archived: Buffer<ArrayBuffer>;
}> {
	const conflict = path.join(sessionFile.slice(0, -".jsonl".length), "blocked.txt");
	await Bun.write(conflict, "EXACT-ARCHIVED-ARTIFACT\n");
	await archiveEverything();
	const archived = await fs.readFile(archiveFile);
	const source = path.join(archiveFile.slice(0, -".jsonl.gz".length), "blocked.txt");
	await fs.mkdir(conflict, { recursive: true });
	return { manager: await openSession(archiveFile), conflict, source, archived };
}

test("title rewrites and slot updates survive reopen and artifact retry", async () => {
	const { manager, conflict, source, archived } = await openIncompleteArchive();
	const pending = await fs.readFile(pendingPath());
	try {
		expect(await manager.setSessionName("first title", "user")).toBe(true);
		expect(await manager.setSessionName("final title", "user")).toBe(true);
		expect(manager.getSessionFile()).toBe(sessionFile);
		expect(manager.getSessionId()).toBe(SESSION_ID);
		expect(await fs.readFile(pendingPath())).toEqual(pending);
		expect(await fs.readFile(archiveFile)).toEqual(archived);
		expect(await Bun.file(source).text()).toBe("EXACT-ARCHIVED-ARTIFACT\n");
	} finally {
		await manager.close();
	}
	const reopened = await openSession(sessionFile);
	try {
		expect(reopened.getSessionName()).toBe("final title");
		expect(archiveNotices(reopened)).toMatchObject([{ reason: "archive-recovery", sessionFile, archiveFile }]);
		const defaultNotices: SessionStorageNotice[] = [];
		reopened.onPersistenceNotice(notice => defaultNotices.push(notice));
		expect(defaultNotices).toEqual([]);
		expect(JSON.stringify(reopened.getEntries())).toContain(PROMPT);
	} finally {
		await reopened.close();
	}
	await fs.rmdir(conflict);
	const result = await runGcCommand({ flags: { agentDir: root, restore: archiveFile, apply: true, json: true } });
	expect(result.restore).toMatchObject({ sessionPath: sessionFile, artifactsRestored: true, errors: [] });
	const complete = await openSession(sessionFile);
	try {
		expect(complete.getSessionName()).toBe("final title");
		expect(archiveNotices(complete)).toEqual([]);
		expect(await Bun.file(conflict).text()).toBe("EXACT-ARCHIVED-ARTIFACT\n");
		expect(await Bun.file(archiveFile).exists()).toBe(false);
		expect(await Bun.file(pendingPath()).exists()).toBe(false);
	} finally {
		await complete.close();
	}
});

test("moved incomplete sessions retain notices and GC sources; retry uses the new path", async () => {
	const { manager, source, archived } = await openIncompleteArchive();
	const original = sessionFile;
	const target = path.join(getSessionsDir(root), "--moved--");
	const cwd = path.join(root, "moved-project");
	await fs.mkdir(cwd);
	try {
		await manager.setSessionName("moved title", "user");
		await manager.moveTo(cwd, target);
		sessionFile = path.join(target, path.basename(original));
		expect(manager.getSessionFile()).toBe(sessionFile);
		expect(archiveNotices(manager)).toMatchObject([{ reason: "archive-recovery", sessionFile, archiveFile }]);
	} finally {
		await manager.close();
	}
	expect(await Bun.file(original).exists()).toBe(false);
	const conflict = path.join(sessionFile.slice(0, -".jsonl".length), "blocked.txt");
	const temp = sessionStagingPath(path.join(path.dirname(conflict), "unfinished.log"));
	await Bun.write(temp, "PROTECTED-REWRITE-TEMP\n");
	const pending = await fs.readFile(pendingPath());
	const live = await fs.readFile(sessionFile);
	const { path: blob } = await new BlobStore(getBlobsDir(root)).put(Buffer.from("UNFINISHED-RESTORE-BLOB\n"));
	const old = new Date(Date.now() - 30 * 86_400_000);
	for (const file of [sessionFile, archiveFile, source, pendingPath(), temp, blob]) await fs.utimes(file, old, old);
	for (const requested of [sessionFile, archiveFile]) {
		const reopened = await openSession(requested);
		try {
			expect(reopened.getSessionFile()).toBe(sessionFile);
			expect(reopened.getSessionName()).toBe("moved title");
			expect(archiveNotices(reopened)).toMatchObject([{ reason: "archive-recovery", sessionFile, archiveFile }]);
		} finally {
			await reopened.close();
		}
	}
	const gc = await runGcCommand({
		flags: {
			agentDir: root,
			archive: true,
			strip: true,
			compress: true,
			blobs: true,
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
	expect(await fs.readFile(sessionFile)).toEqual(live);
	expect(await fs.readFile(archiveFile)).toEqual(archived);
	expect(await fs.readFile(pendingPath())).toEqual(pending);
	expect(await Bun.file(temp).text()).toBe("PROTECTED-REWRITE-TEMP\n");
	expect(await Bun.file(blob).text()).toBe("UNFINISHED-RESTORE-BLOB\n");
	expect(await Bun.file(source).text()).toBe("EXACT-ARCHIVED-ARTIFACT\n");
	await fs.rmdir(conflict);
	const retried = await restoreArchivedSession(archiveFile, root);
	expect(retried).toMatchObject({ sessionPath: sessionFile, artifactsRestored: true, notRestored: [] });
	expect(await Bun.file(conflict).text()).toBe("EXACT-ARCHIVED-ARTIFACT\n");
	expect(await Bun.file(original).exists()).toBe(false);
	expect(await Bun.file(pendingPath()).exists()).toBe(false);
	expect(await Bun.file(archiveFile).exists()).toBe(false);
});

test("explicit archived A refuses conflicting B while direct B opens without A's notice or lineage", async () => {
	const { manager, source, archived } = await openIncompleteArchive();
	await manager.close();
	const pending = await fs.readFile(pendingPath());
	const bId = "different-session-B";
	const b = sessionBody(bId, "B-MUST-NOT-BE-REPLACED\n", root);
	await Bun.write(sessionFile, b);
	const direct = await openSession(sessionFile);
	try {
		expect(direct.getSessionId()).toBe(bId);
		expect(archiveNotices(direct)).toEqual([]);
		expect(JSON.stringify(direct.getEntries())).toContain("B-MUST-NOT-BE-REPLACED");
		await expect(direct.setSessionFile(archiveFile)).rejects.toThrow("identity conflict");
		expect(direct.getSessionFile()).toBe(sessionFile);
		expect(direct.getSessionId()).toBe(bId);
		expect(archiveNotices(direct)).toEqual([]);
	} finally {
		await direct.close();
	}
	await expect(openSession(archiveFile)).rejects.toThrow("identity conflict");
	const result = await runGcCommand({ flags: { agentDir: root, restore: archiveFile, apply: true, json: true } });
	expect(result.restore?.errors.join("\n")).toContain("identity conflict");
	expect(await Bun.file(sessionFile).text()).toBe(b);
	expect(await fs.readFile(pendingPath())).toEqual(pending);
	expect(await fs.readFile(archiveFile)).toEqual(archived);
	expect(await Bun.file(source).text()).toBe("EXACT-ARCHIVED-ARTIFACT\n");
});

test.each(["user", "tool", "header", "beyond-truncation-boundary"] as const)(
	"same entry ids never verify changed %s contents or let a later title rewrite certify them",
	async kind => {
		const marker = kind === "beyond-truncation-boundary" ? `${"x".repeat(500_001)}ORIGINAL-END` : "ORIGINAL-CONTENT";
		if (kind === "tool") {
			// A complete tool turn: a trailing tool result would be an interrupted, unarchivable session.
			const turn = [
				{
					type: "message",
					id: "tool-call",
					parentId: "m2",
					message: {
						role: "assistant",
						content: [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "input.txt" } }],
						usage: makeAssistantMessage().usage,
					},
				},
				{
					type: "message",
					id: "tool-result",
					parentId: "tool-call",
					message: {
						role: "toolResult",
						toolCallId: "call-1",
						toolName: "read",
						content: [{ type: "text", text: marker }],
						isError: false,
						timestamp: 1,
					},
				},
				{
					type: "message",
					id: "after-tool",
					parentId: "tool-result",
					message: { role: "assistant", content: [], usage: makeAssistantMessage().usage },
				},
			];
			await fs.appendFile(sessionFile, `${turn.map(entry => JSON.stringify(entry)).join("\n")}\n`);
		} else if (kind === "header") {
			await Bun.write(
				sessionFile,
				sessionBody(SESSION_ID, PROMPT, root).replace(
					'"type":"session",',
					`"type":"session","unknownHeaderContent":"${marker}",`,
				),
			);
		} else {
			await Bun.write(sessionFile, sessionBody(SESSION_ID, marker, root));
		}
		const { manager, conflict, source, archived } = await openIncompleteArchive();
		await manager.close();
		const pending = await fs.readFile(pendingPath());
		const original = await Bun.file(sessionFile).text();
		const changed = original.replace(
			kind === "beyond-truncation-boundary" ? "ORIGINAL-END" : marker,
			"CHANGED-CONTENT",
		);
		expect(changed).not.toBe(original);
		await Bun.write(sessionFile, changed);
		await fs.rmdir(conflict);
		const retried = await restoreArchivedSession(archiveFile, root);
		expect(retried.artifactsRestored).toBe(false);
		expect(retried.notRestored.join("\n")).toContain("verified snapshot");
		expect(await Bun.file(sessionFile).text()).toBe(changed);
		for (const file of [sessionFile, archiveFile]) {
			const readable = await openSession(file);
			try {
				expect(readable.getSessionFile()).toBe(sessionFile);
				expect(readable.getSessionId()).toBe(SESSION_ID);
				expect(archiveNotices(readable)).toMatchObject([{ reason: "archive-recovery", archiveFile }]);
				if (kind !== "beyond-truncation-boundary") {
					expect(await readable.setSessionName("still readable", "user")).toBe(true);
				}
			} finally {
				await readable.close();
			}
		}
		const cli = await runGcCommand({ flags: { agentDir: root, restore: archiveFile, apply: true, json: true } });
		expect(cli.restore?.artifactsRestored).toBe(false);
		expect(cli.restore?.notRestored.join("\n")).toContain("verified snapshot");
		expect(cli.restore?.errors.join("\n")).toContain("verified snapshot");
		expect(await fs.readFile(archiveFile)).toEqual(archived);
		expect(await fs.readFile(pendingPath())).toEqual(pending);
		expect(await Bun.file(source).text()).toBe("EXACT-ARCHIVED-ARTIFACT\n");
		expect(await Bun.file(conflict).exists()).toBe(false);
	},
);

test("pre-v3 random-id migration remains recoverable after a verified rewrite", async () => {
	const legacyEntries = [
		{ type: "session", version: 1, id: SESSION_ID, timestamp: "2026-01-01T00:00:00.000Z", cwd: root },
		{ type: "message", message: { role: "user", content: PROMPT } },
		{ type: "message", message: makeAssistantMessage() },
	];
	await Bun.write(sessionFile, `${legacyEntries.map(entry => JSON.stringify(entry)).join("\n")}\n`);
	const { manager, conflict, archived } = await openIncompleteArchive();
	let ids: string[];
	try {
		ids = manager.getEntries().map(entry => entry.id);
		expect(ids.every(id => typeof id === "string" && id.length > 0)).toBe(true);
		await manager.setSessionName("migrated title", "user");
		expect(await fs.readFile(archiveFile)).toEqual(archived);
	} finally {
		await manager.close();
	}
	const reopened = await openSession(sessionFile);
	try {
		expect(
			reopened
				.getEntries()
				.slice(0, ids!.length)
				.map(entry => entry.id),
		).toEqual(ids!);
		expect(archiveNotices(reopened)).toMatchObject([{ reason: "archive-recovery", archiveFile }]);
	} finally {
		await reopened.close();
	}
	await fs.rmdir(conflict);
	expect(await restoreArchivedSession(archiveFile, root)).toMatchObject({
		sessionPath: sessionFile,
		artifactsRestored: true,
		notRestored: [],
	});
	expect(await Bun.file(conflict).text()).toBe("EXACT-ARCHIVED-ARTIFACT\n");
	expect(await Bun.file(archiveFile).exists()).toBe(false);
});

test.each([
	"pending-link",
	"pending-linked",
	"rewrite-link",
	"rewrite-linked",
	"rewrite-publish",
	"location-link",
	"location-linked",
	"move-transcript",
	"move-artifacts",
	"move-header",
	"complete-link",
	"complete-linked",
] as const)("SIGKILL at %s preserves discoverable lineage and original sources for real retry", async boundary => {
	const original = sessionFile;
	const moving = boundary.startsWith("move-") || boundary.startsWith("location-");
	const initial = boundary.startsWith("pending-") || boundary.startsWith("complete-");
	const source = path.join(archiveFile.slice(0, -".jsonl.gz".length), "blocked.txt");
	if (initial) {
		await archiveEverything();
		await Bun.write(source, "EXACT-ARCHIVED-ARTIFACT\n");
	} else {
		const partial = await openIncompleteArchive();
		await partial.manager.close();
	}
	const archived = await fs.readFile(archiveFile);
	const moved = path.join(root, "moved-sessions", path.basename(original));
	await fs.mkdir(path.join(root, "moved-project"), { recursive: true });
	let trigger: string;
	if (boundary.startsWith("pending-")) {
		trigger = pendingPath();
	} else if (boundary.startsWith("location-")) {
		trigger = `${generationKey()}.restore-location-`;
	} else if (boundary === "rewrite-link" || boundary === "rewrite-linked") {
		trigger = `${generationKey()}.restore-snapshot-`;
	} else if (boundary === "move-artifacts") {
		trigger = moved.slice(0, -".jsonl".length);
	} else if (boundary.startsWith("complete-")) {
		trigger = path.dirname(recoveryKey());
	} else {
		trigger = moving ? moved : original;
	}
	await killRestoreAtBoundary(trigger, boundary);
	expect(await fs.readFile(archiveFile)).toEqual(archived);
	expect(await Bun.file(source).text()).toBe("EXACT-ARCHIVED-ARTIFACT\n");
	const pendingExpected = boundary !== "pending-link";
	expect(await Bun.file(pendingPath()).exists()).toBe(pendingExpected);
	if (pendingExpected) {
		const old = new Date(Date.now() - 30 * 86_400_000);
		await fs.utimes(pendingPath(), old, old);
		const gc = await runGcCommand({ flags: { agentDir: root, blobs: true, apply: true, json: true } });
		expect(gc.blobs?.deleted).toBe(0);
		expect(gc.blobs?.errors.join("\n")).toContain("Incomplete archive restore");
	}
	const movedTranscript = await Bun.file(moved).exists();
	const live = movedTranscript ? moved : original;
	if (!initial) {
		for (const file of [original, moved]) {
			const conflict = path.join(file.slice(0, -".jsonl".length), "blocked.txt");
			const stat = await fs.lstat(conflict).catch(() => undefined);
			if (stat?.isDirectory()) await fs.rmdir(conflict);
		}
	}
	const restored = await restoreArchivedSession(archiveFile, root);
	expect(restored).toMatchObject({ sessionPath: live, artifactsRestored: true, notRestored: [] });
	expect(await Bun.file(path.join(live.slice(0, -".jsonl".length), "blocked.txt")).text()).toBe(
		"EXACT-ARCHIVED-ARTIFACT\n",
	);
	expect(await Bun.file(pendingPath()).exists()).toBe(false);
	expect(await Bun.file(archiveFile).exists()).toBe(false);
	if (movedTranscript) expect(await Bun.file(original).exists()).toBe(false);
	const reopened = await openSession(live);
	try {
		expect(reopened.getSessionId()).toBe(SESSION_ID);
		expect(archiveNotices(reopened)).toEqual([]);
		if (boundary === "rewrite-publish") expect(reopened.getSessionName()).toBe("crash title");
	} finally {
		await reopened.close();
	}
});

/** The stage and its journal, as an older build killed while it fills the stage leaves them. */
async function leaveOlderBuildStage(artifacts: string, mode: number): Promise<string> {
	const stage = sessionStagingPath(artifacts);
	const copied = path.join(stage, "copied");
	await Bun.write(path.join(copied, "part.txt"), "PARTIAL-STAGE\n");
	await fs.chmod(copied, 0o500);
	await fs.chmod(stage, 0o700);
	const { dev, ino } = await fs.lstat(stage);
	const directory = "";
	const hash = new Bun.CryptoHasher("sha256").update(directory).digest("hex");
	await Bun.write(
		`${recoveryKey()}.restore-stage-${hash}.json`,
		JSON.stringify({ version: 1, directory, dev, ino, mode, stage: path.basename(stage) }),
	);
	return stage;
}

test.each(["mode", "stage"] as const)(
	"a move retains a killed restore's %s journal and retry repairs its bound inode or stage at the recorded location",
	async kind => {
		const original = sessionFile;
		const artifacts = original.slice(0, -".jsonl".length);
		await Bun.write(path.join(artifacts, "missing.txt"), "RECOVERED-AFTER-MOVE\n");
		await archiveEverything();
		const archiveArtifacts = archiveFile.slice(0, -".jsonl.gz".length);
		await fs.chmod(archiveArtifacts, 0o500);
		await Bun.write(artifacts, "INITIAL-ARTIFACT-KIND-CONFLICT\n");
		const manager = await openSession(archiveFile);
		expect(archiveNotices(manager)).toMatchObject([{ reason: "archive-recovery", archiveFile }]);
		await fs.unlink(artifacts);
		if (kind === "mode") {
			await Bun.write(path.join(artifacts, "newer.txt"), "NEWER-LIVE-BYTES\n");
			await fs.chmod(artifacts, 0o500);
		}
		const originalInode = kind === "mode" ? await fs.stat(artifacts) : undefined;
		const moved = path.join(getSessionsDir(root), "--journal-moved--", path.basename(original));
		const movedArtifacts = moved.slice(0, -".jsonl".length);
		try {
			const stage = kind === "stage" ? await leaveOlderBuildStage(artifacts, 0o500) : undefined;
			if (!stage) await killRestoreAtBoundary(path.join(archiveArtifacts, "missing.txt"));
			const journals = (await fs.readdir(path.dirname(recoveryKey()))).filter(name =>
				name.startsWith(`${path.basename(recoveryKey())}.restore-${kind}-`),
			);
			expect(journals).toHaveLength(1);
			let journalFile = path.join(path.dirname(recoveryKey()), journals[0]);
			const legacyJournal = path.join(
				path.dirname(original),
				journals[0].replace(path.basename(recoveryKey()), path.basename(original)),
			);
			await fs.rename(journalFile, legacyJournal);
			journalFile = legacyJournal;
			const journal = await fs.readFile(journalFile);
			if (!stage) expect((await fs.stat(artifacts)).mode & 0o7777).toBe(0o700);
			await manager.moveTo(root, path.dirname(moved));
			expect(manager.getSessionFile()).toBe(moved);
			expect(await fs.readFile(journalFile)).toEqual(journal);
			await manager.close();
			const collected = await runGcCommand({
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
			expect(collected.archive?.archived).toBe(0);
			expect(collected.blobs?.deleted).toBe(0);
			expect(await fs.readFile(journalFile)).toEqual(journal);
			if (stage) expect(await Bun.file(path.join(stage, "copied", "part.txt")).text()).toBe("PARTIAL-STAGE\n");
			const restored = await restoreArchivedSession(archiveFile, root);
			expect(restored).toMatchObject({ sessionPath: moved, artifactsRestored: true, notRestored: [] });
			expect(await Bun.file(path.join(movedArtifacts, "missing.txt")).text()).toBe("RECOVERED-AFTER-MOVE\n");
			expect((await fs.stat(movedArtifacts)).mode & 0o7777).toBe(0o500);
			if (originalInode) {
				const current = await fs.stat(movedArtifacts);
				expect({ dev: current.dev, ino: current.ino, uid: current.uid, gid: current.gid }).toEqual({
					dev: originalInode.dev,
					ino: originalInode.ino,
					uid: originalInode.uid,
					gid: originalInode.gid,
				});
				expect(await Bun.file(path.join(movedArtifacts, "newer.txt")).text()).toBe("NEWER-LIVE-BYTES\n");
			}
			if (stage) expect(await fs.lstat(stage).catch(() => undefined)).toBeUndefined();
			expect(await Bun.file(journalFile).exists()).toBe(false);
			expect(await Bun.file(original).exists()).toBe(false);
			expect(await Bun.file(archiveFile).exists()).toBe(false);
		} finally {
			await manager.close();
			for (const directory of [artifacts, movedArtifacts, archiveArtifacts]) {
				await fs.chmod(directory, 0o700).catch(() => undefined);
			}
		}
	},
);

test("offline archives retain lineage through title changes, moves and source retry", async () => {
	const partial = await openIncompleteArchive();
	await partial.manager.close();
	const original = sessionFile;
	const offline = `${archiveFile}.offline`;
	const moved = path.join(getSessionsDir(root), "--offline-moved--", path.basename(original));
	await fs.rename(archiveFile, offline);
	try {
		const readable = await openSession(sessionFile);
		try {
			expect(archiveNotices(readable)).toMatchObject([{ reason: "archive-recovery", archiveFile }]);
			expect(await readable.setSessionName("renamed while offline", "user")).toBe(true);
			await readable.moveTo(root, path.dirname(moved));
			expect(readable.getSessionFile()).toBe(moved);
		} finally {
			await readable.close();
		}
		const explicit = await openSession(archiveFile);
		try {
			expect(explicit.getSessionFile()).toBe(moved);
			expect(explicit.getSessionName()).toBe("renamed while offline");
			expect(archiveNotices(explicit)).toMatchObject([
				{ reason: "archive-recovery", sessionFile: moved, archiveFile },
			]);
		} finally {
			await explicit.close();
		}
		expect(await fs.readFile(offline)).toEqual(partial.archived);
		expect(await Bun.file(partial.source).text()).toBe("EXACT-ARCHIVED-ARTIFACT\n");
	} finally {
		await fs.rename(offline, archiveFile);
	}
	await fs.rmdir(path.join(moved.slice(0, -".jsonl".length), "blocked.txt"));
	expect(await restoreArchivedSession(archiveFile, root)).toMatchObject({
		sessionPath: moved,
		artifactsRestored: true,
		notRestored: [],
	});
	expect(await Bun.file(original).exists()).toBe(false);
	expect(await Bun.file(archiveFile).exists()).toBe(false);
	expect(await Bun.file(path.join(moved.slice(0, -".jsonl".length), "blocked.txt")).text()).toBe(
		"EXACT-ARCHIVED-ARTIFACT\n",
	);
});

test("parent moves bind nested recovery before relocating their artifact tree", async () => {
	const parentFile = sessionFile;
	const nestedId = "nested-move-lineage";
	const nestedFile = path.join(parentFile.slice(0, -".jsonl".length), "nested.jsonl");
	const nestedArchive = path.join(
		getArchivedSessionsDir(root),
		`${path.relative(getSessionsDir(root), nestedFile)}.gz`,
	);
	const nestedSource = path.join(nestedArchive.slice(0, -".jsonl.gz".length), "blocked.txt");
	await Bun.write(nestedArchive, gzipSync(Buffer.from(sessionBody(nestedId, "NESTED-MOVE-CONTENT\n", root))));
	await Bun.write(nestedSource, "NESTED-ARCHIVED-ARTIFACT\n");
	await fs.mkdir(path.join(nestedFile.slice(0, -".jsonl".length), "blocked.txt"), { recursive: true });
	const nested = await openSession(nestedArchive);
	try {
		expect(archiveNotices(nested)).toMatchObject([{ reason: "archive-recovery", archiveFile: nestedArchive }]);
	} finally {
		await nested.close();
	}
	const pending = await fs.readFile(pendingPath(nestedId));
	const parent = await openSession(parentFile);
	const target = path.join(getSessionsDir(root), "--nested-moved--");
	const movedParent = path.join(target, path.basename(parentFile));
	const movedNested = path.join(movedParent.slice(0, -".jsonl".length), "nested.jsonl");
	try {
		await parent.moveTo(root, target);
		expect(parent.getSessionFile()).toBe(movedParent);
	} finally {
		await parent.close();
	}
	expect(await Bun.file(nestedFile).exists()).toBe(false);
	const readable = await openSession(movedNested);
	try {
		expect(readable.getSessionId()).toBe(nestedId);
		expect(archiveNotices(readable)).toMatchObject([
			{ reason: "archive-recovery", sessionFile: movedNested, archiveFile: nestedArchive },
		]);
	} finally {
		await readable.close();
	}
	const old = new Date(Date.now() - 30 * 86_400_000);
	await fs.utimes(movedParent, old, old);
	await fs.utimes(movedNested, old, old);
	const result = await runGcCommand({
		flags: {
			agentDir: root,
			archive: true,
			strip: true,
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
	expect(await fs.readFile(pendingPath(nestedId))).toEqual(pending);
	expect(await Bun.file(nestedSource).text()).toBe("NESTED-ARCHIVED-ARTIFACT\n");
	await fs.rmdir(path.join(movedNested.slice(0, -".jsonl".length), "blocked.txt"));
	expect(await restoreArchivedSession(nestedArchive, root)).toMatchObject({
		sessionPath: movedNested,
		artifactsRestored: true,
		notRestored: [],
	});
	expect(await Bun.file(nestedFile).exists()).toBe(false);
	expect(await Bun.file(path.join(movedNested.slice(0, -".jsonl".length), "blocked.txt")).text()).toBe(
		"NESTED-ARCHIVED-ARTIFACT\n",
	);
});

test("a recovery lookup failure without detected intent logs once and refreshes the readable primary", async () => {
	const original = await Bun.file(sessionFile).text();
	const appended = `${JSON.stringify({
		type: "message",
		id: "lookup-failure-refresh",
		parentId: "m2",
		message: { role: "user", content: "REAL-PRIMARY-REFRESH-AFTER-LOOKUP-FAILURE" },
	})}\n`;
	const failure = Object.assign(new Error("recovery directory unavailable"), {
		code: "EACCES",
		path: path.dirname(recoveryKey()),
	});
	const lookup = spyOn(sessionArchive, "archiveForSessionRestore").mockRejectedValue(failure);
	const warnings = spyOn(logger, "warn").mockImplementation(() => {
		fsSync.appendFileSync(sessionFile, appended);
	});
	try {
		const manager = await openSession(sessionFile);
		try {
			expect(manager.getSessionId()).toBe(SESSION_ID);
			expect(archiveNotices(manager)).toEqual([]);
			expect(JSON.stringify(manager.getEntries())).toContain("REAL-PRIMARY-REFRESH-AFTER-LOOKUP-FAILURE");
			expect(warnings.mock.calls).toHaveLength(1);
			expect(warnings.mock.calls[0][1]?.error).toBe(failure);
			expect(await Bun.file(sessionFile).text()).toBe(original + appended);
			expect(await Bun.file(pendingPath()).exists()).toBe(false);
		} finally {
			await manager.close();
		}
	} finally {
		lookup.mockRestore();
		warnings.mockRestore();
	}
});

test.each([
	["lookup failure", "open", true],
	["archive access failure", "switch", true],
	["restoration", "open", true],
	["restoration", "switch", true],
	["lookup failure", "open", false],
] as const)(
	"%s through %s loads the complete recovered transcript with coldStore=%s",
	async (recovery, route, coldStore) => {
		await writeLargeCompactedSession();
		const conflict = path.join(sessionFile.slice(0, -".jsonl".length), "blocked.txt");
		const source = path.join(archiveFile.slice(0, -".jsonl.gz".length), "blocked.txt");
		if (recovery === "restoration") {
			await Bun.write(archiveFile, gzipSync(await fs.readFile(sessionFile)));
			await fs.unlink(sessionFile);
			await Bun.write(source, "LARGE-RESTORE-ARTIFACT\n");
			await fs.mkdir(conflict, { recursive: true });
		}
		const storage = new FileSessionStorage();
		const previous =
			route === "switch"
				? SessionManager.create(root, path.join(root, "previous"), storage, { suppressBreadcrumb: true })
				: undefined;
		const failure = Object.assign(new Error("archive metadata unavailable"), { code: "EACCES" });
		const lookup =
			recovery === "lookup failure"
				? spyOn(sessionArchive, "archiveForSessionRestore").mockRejectedValue(failure)
				: undefined;
		const exists = storage.exists.bind(storage);
		const access =
			recovery === "archive access failure"
				? spyOn(storage, "exists").mockImplementation(file => {
						if (file === archiveFile) return Promise.reject(failure);
						return exists(file);
					})
				: undefined;
		const warnings = spyOn(logger, "warn").mockImplementation(() => {});
		const spool = watchColdSpooling(storage);
		let manager: SessionManager | undefined;
		try {
			const requested = recovery === "restoration" ? archiveFile : sessionFile;
			if (previous) {
				await previous.setSessionFile(requested);
				manager = previous;
			} else {
				manager = await SessionManager.open(requested, undefined, storage, { suppressBreadcrumb: true, coldStore });
			}
			// A whole preloaded entries array cannot satisfy this: it reaches EOF before any record goes cold.
			expect(spool.spooledBeforeEof() > 0).toBe(coldStore);
			expect(manager.getSessionId()).toBe(SESSION_ID);
			expect(manager.getSessionFile()).toBe(sessionFile);
			const older = manager.getEntry("older");
			expect(older && isColdEntry(older)).toBe(coldStore);
			const materializations = manager.coldStoreStats().materializations;
			const context = manager.buildSessionContext();
			expect(context.messages.filter(message => message.role === "user").map(message => message.content)).toEqual([
				"kept",
			]);
			expect(context.messages.at(-1)).toMatchObject({ role: "assistant", content: [{ type: "text", text: "ok" }] });
			expect(manager.coldStoreStats().materializations).toBe(materializations);
			expect(older).toMatchObject({ type: "message", message: { content: "older ".repeat(200) } });
			const pad = manager.getEntry("pad");
			expect(pad?.type === "custom" && typeof pad.data === "string" && pad.data.length).toBe(9 * MiB);
			if (recovery === "restoration") {
				// A real byte-changing rewrite must extend the streamed snapshot's lineage, or retry refuses it.
				expect(archiveNotices(manager)).toMatchObject([{ reason: "archive-recovery", archiveFile }]);
				await manager.setSessionName("large recovered session", "user");
				await manager.rewriteEntries();
				await manager.close();
				await fs.rmdir(conflict);
				expect(await restoreArchivedSession(archiveFile, root)).toMatchObject({
					sessionPath: sessionFile,
					artifactsRestored: true,
					notRestored: [],
				});
				expect(await Bun.file(conflict).text()).toBe("LARGE-RESTORE-ARTIFACT\n");
				expect(await Bun.file(archiveFile).exists()).toBe(false);
				expect(await Bun.file(pendingPath()).exists()).toBe(false);
			} else {
				expect(archiveNotices(manager)).toEqual([]);
			}
		} finally {
			spool.restore();
			lookup?.mockRestore();
			access?.mockRestore();
			warnings.mockRestore();
			await (manager ?? previous)?.close();
		}
	},
);

test.each(["read failure", "raced read"] as const)(
	"a recovered cold load closes every partial store after %s and preserves the recovery error",
	async kind => {
		await writeLargeCompactedSession();
		const failure = Object.assign(new Error("recovery directory unavailable"), { code: "EACCES" });
		const lookup = spyOn(sessionArchive, "archiveForSessionRestore").mockRejectedValue(failure);
		const warnings = spyOn(logger, "warn").mockImplementation(() => {});
		const storage = new FileSessionStorage();
		const spool = watchColdSpooling(storage, offset => {
			if (offset < MiB) return;
			if (kind === "raced read") throw new SessionReadConflictError(sessionFile);
			throw Object.assign(new Error("live read denied"), { code: "EACCES", path: sessionFile });
		});
		let manager: SessionManager | undefined;
		try {
			const opening = SessionManager.open(sessionFile, undefined, storage, { suppressBreadcrumb: true }).then(
				opened => {
					manager = opened;
					return opened;
				},
			);
			await expect(opening).rejects.toMatchObject({
				cause: failure,
				message: expect.stringContaining(archiveRestoreCommand(archiveFile)),
			});
			expect(spool.spooledBeforeEof()).toBeGreaterThan(0);
			expect(spool.stores.every(store => !store.writable)).toBe(true);
		} finally {
			spool.restore();
			lookup.mockRestore();
			warnings.mockRestore();
			await manager?.close();
		}
	},
);

test.each(["empty", "malformed", "header-only"] as const)(
	"a live recovery reloads a file replaced after its workspace probe with %s content",
	async state => {
		const header = (await Bun.file(sessionFile).text()).split("\n")[0]!;
		const replacement =
			state === "empty" ? "" : state === "malformed" ? '{"type":"message","id":"bad"}\n' : `${header}\n`;
		const failure = Object.assign(new Error("recovery lookup denied"), { code: "EACCES" });
		const lookup = spyOn(sessionArchive, "archiveForSessionRestore").mockRejectedValue(failure);
		const warnings = spyOn(logger, "warn").mockImplementation(() => {});
		const storage = new FileSessionStorage();
		const ensure = storage.ensureDirSync.bind(storage);
		let replaced = false;
		const workspace = spyOn(storage, "ensureDirSync").mockImplementation(directory => {
			ensure(directory);
			// Construction follows the header/cwd probe, before adoption reads the transcript.
			if (!replaced && directory === path.dirname(sessionFile)) {
				replaced = true;
				fsSync.writeFileSync(sessionFile, replacement);
			}
		});
		let manager: SessionManager | undefined;
		try {
			const opening = SessionManager.open(sessionFile, path.dirname(sessionFile), storage, {
				suppressBreadcrumb: true,
			});
			if (state === "header-only") {
				manager = await opening;
				expect(manager.getSessionId()).toBe(SESSION_ID);
				expect(manager.getEntries()).toEqual([]);
				expect(manager.getSessionFile()).toBe(sessionFile);
			} else {
				await expect(opening).rejects.toMatchObject({
					cause: failure,
					message: expect.stringContaining(archiveRestoreCommand(archiveFile)),
				});
			}
			expect(replaced).toBe(true);
			expect(await Bun.file(sessionFile).text()).toBe(replacement);
		} finally {
			workspace.mockRestore();
			lookup.mockRestore();
			warnings.mockRestore();
			await manager?.close();
		}
	},
);

test("stale-only GC keeps moved recovery sources and removes an unrelated expired replica", async () => {
	const agentDir = path.join(root, "agent");
	setAgentDir(agentDir);
	const original = path.join(getSessionsDir(agentDir), "--work--", `2026-01-01T00-00-00-000Z_${SESSION_ID}.jsonl`);
	const archived = path.join(
		getArchivedSessionsDir(agentDir),
		`${path.relative(getSessionsDir(agentDir), original)}.gz`,
	);
	const archiveArtifacts = archived.slice(0, -".jsonl.gz".length);
	await Bun.write(archived, gzipSync(Buffer.from(sessionBody(SESSION_ID, PROMPT, root))));
	await Bun.write(path.join(archiveArtifacts, "blocked.txt"), "STALE-MUST-KEEP-SOURCE\n");
	await fs.mkdir(path.join(original.slice(0, -".jsonl".length), "blocked.txt"), { recursive: true });
	const manager = await openSession(archived);
	const collab = path.join(root, "collab");
	const moved = path.join(collab, path.basename(original));
	try {
		await manager.moveTo(root, collab);
		expect(manager.getSessionFile()).toBe(moved);
	} finally {
		await manager.close();
	}
	const key = sessionRestoreKey(SESSION_ID, agentDir);
	const pending = await fs.readFile(`${key}.restore-pending.json`);
	const live = await fs.readFile(moved);
	const gzip = await fs.readFile(archived);
	const control = path.join(collab, "expired-unrelated.jsonl");
	await Bun.write(control, sessionBody("stale-unrelated", "EXPIRED-CONTROL\n", root));
	const old = new Date(Date.now() - 30 * 86_400_000);
	for (const file of [moved, control]) await fs.utimes(file, old, old);
	const result = await runGcCommand({
		flags: { agentDir, stale: true, staleRetainNewest: 0, staleRetainDays: 0, apply: true, json: true },
	});
	expect(result.stale).toMatchObject({ expiredReplicas: 1, deleted: 1, errors: [] });
	expect(await Bun.file(control).exists()).toBe(false);
	expect(await fs.readFile(moved)).toEqual(live);
	expect(await fs.readFile(archived)).toEqual(gzip);
	expect(await fs.readFile(`${key}.restore-pending.json`)).toEqual(pending);
	expect(await Bun.file(path.join(archiveArtifacts, "blocked.txt")).text()).toBe("STALE-MUST-KEEP-SOURCE\n");
	expect((await fs.stat(path.join(moved.slice(0, -".jsonl".length), "blocked.txt"))).isDirectory()).toBe(true);
});

test("a genuinely missing live session keeps ENOENT without acquiring the GC lock", async () => {
	await fs.unlink(sessionFile);
	const lock = spyOn(gcLock, "withGcLock").mockImplementation(async () => {
		throw new Error("A missing session must not acquire the GC lock");
	});
	try {
		await expect(openSession(sessionFile)).rejects.toMatchObject({ code: "ENOENT", path: sessionFile });
		expect(lock).not.toHaveBeenCalled();
		expect(await Bun.file(sessionFile).exists()).toBe(false);
		expect(await Bun.file(archiveFile).exists()).toBe(false);
		expect(await Bun.file(pendingPath()).exists()).toBe(false);
	} finally {
		lock.mockRestore();
	}
});

test.each(["open", "switch"] as const)("a missing live path restores its paired archive through %s", async route => {
	const artifacts = sessionFile.slice(0, -".jsonl".length);
	await Bun.write(path.join(artifacts, "restored.txt"), "MISSING-LIVE-ARTIFACT\n");
	const original = await fs.readFile(sessionFile);
	expect((await archiveEverything()).archive).toMatchObject({ archived: 1, errors: [] });
	expect(await Bun.file(sessionFile).exists()).toBe(false);
	const manager =
		route === "open"
			? await openSession(sessionFile)
			: await openSession(await writeSession("2026-01-02T00-00-00-000Z", "switch-control", "CONTROL\n"));
	const previous = manager.getSessionFile()!;
	const previousBytes = await fs.readFile(previous);
	try {
		if (route === "switch") await manager.setSessionFile(sessionFile);
		expect(manager.getSessionFile()).toBe(sessionFile);
		expect(manager.getSessionId()).toBe(SESSION_ID);
		expect(await fs.readFile(sessionFile)).toEqual(original);
		expect(await Bun.file(path.join(artifacts, "restored.txt")).text()).toBe("MISSING-LIVE-ARTIFACT\n");
		expect(archiveNotices(manager)).toEqual([]);
		expect(await Bun.file(archiveFile).exists()).toBe(false);
		expect(await Bun.file(pendingPath()).exists()).toBe(false);
		if (route === "switch") expect(await fs.readFile(previous)).toEqual(previousBytes);
	} finally {
		await manager.close();
	}
});

test("a missing original still finds moved recovery metadata while its archive is offline", async () => {
	const { manager, source, archived } = await openIncompleteArchive();
	const original = sessionFile;
	try {
		await manager.moveTo(root, path.join(getSessionsDir(root), "--missing-original--"));
		sessionFile = manager.getSessionFile()!;
	} finally {
		await manager.close();
	}
	const live = await fs.readFile(sessionFile);
	const pending = await fs.readFile(pendingPath());
	const offline = `${archiveFile}.offline`;
	await fs.rename(archiveFile, offline);
	const reopened = await openSession(original);
	try {
		expect(reopened.getSessionFile()).toBe(sessionFile);
		expect(reopened.getSessionId()).toBe(SESSION_ID);
		expect(archiveNotices(reopened)).toMatchObject([{ reason: "archive-recovery", sessionFile, archiveFile }]);
	} finally {
		await reopened.close();
	}
	expect(await Bun.file(original).exists()).toBe(false);
	expect(await fs.readFile(sessionFile)).toEqual(live);
	expect(await fs.readFile(offline)).toEqual(archived);
	expect(await fs.readFile(pendingPath())).toEqual(pending);
	expect(await Bun.file(source).text()).toBe("EXACT-ARCHIVED-ARTIFACT\n");
	expect((await fs.stat(path.join(sessionFile.slice(0, -".jsonl".length), "blocked.txt"))).isDirectory()).toBe(true);
});

test.each(["different-id", "invalid-header"] as const)(
	"an existing %s occupant is not mistaken for a missing live destination",
	async kind => {
		await archiveEverything();
		const gzip = await fs.readFile(archiveFile);
		const occupant = kind === "different-id" ? sessionBody("B", "B-CONTENTS\n", root) : "INVALID-HEADER-BYTES\n";
		await Bun.write(sessionFile, occupant);
		await expect(openSession(archiveFile)).rejects.toThrow("identity conflict");
		expect(await Bun.file(sessionFile).text()).toBe(occupant);
		expect(await fs.readFile(archiveFile)).toEqual(gzip);
		expect(await Bun.file(pendingPath()).exists()).toBe(false);
		if (kind === "different-id") {
			const direct = await openSession(sessionFile);
			try {
				expect(direct.getSessionId()).toBe("B");
				expect(archiveNotices(direct)).toEqual([]);
			} finally {
				await direct.close();
			}
		}
	},
);

test("inflating a transcript onto an occupied name names the occupant and leaves it as it was", async () => {
	await archiveEverything();
	await Bun.write(sessionFile, "OCCUPANT\n");

	await expect(inflateArchivedTranscript(archiveFile, sessionFile)).rejects.toMatchObject({
		code: "EEXIST",
		message: `Archive restore destination appeared during publication: ${sessionFile}`,
	});

	expect(await Bun.file(sessionFile).text()).toBe("OCCUPANT\n");
	expect(await fs.readdir(path.dirname(sessionFile))).toEqual([path.basename(sessionFile)]);
});

test.each([true, false])("transcript publication (matching A=%s) preserves the arriving file", async matching => {
	const artifacts = sessionFile.slice(0, -".jsonl".length);
	await Bun.write(path.join(artifacts, "a-only.txt"), "ARCHIVED-A-ARTIFACT\n");
	await archiveEverything();
	const gzip = await fs.readFile(archiveFile);
	const arriving = sessionBody(matching ? SESSION_ID : "arriving-B", matching ? PROMPT : "ARRIVING-B\n", root);
	let arrived = false;
	const arrive = async (destination: string): Promise<void> => {
		if (destination !== sessionFile || arrived) return;
		arrived = true;
		await Bun.write(sessionFile, arriving);
		await Bun.write(path.join(artifacts, "arriving-only.txt"), "ARRIVING-ARTIFACT\n");
	};
	// The file arrives before a rename too, so a publisher that replaces it fails on its content.
	const link = fs.link.bind(fs);
	const linkSpy = spyOn(fs, "link").mockImplementation(async (source, destination) => {
		await arrive(String(destination));
		return link(source, destination);
	});
	const rename = fs.rename.bind(fs);
	const renameSpy = spyOn(fs, "rename").mockImplementation(async (source, destination) => {
		await arrive(String(destination));
		return rename(source, destination);
	});
	try {
		if (matching) {
			const opened = await openSession(archiveFile);
			try {
				expect(opened.getSessionId()).toBe(SESSION_ID);
				expect(archiveNotices(opened)).toMatchObject([{ reason: "archive-recovery", archiveFile }]);
			} finally {
				await opened.close();
			}
		} else {
			await expect(openSession(archiveFile)).rejects.toThrow("identity conflict");
			const direct = await openSession(sessionFile);
			try {
				expect(direct.getSessionId()).toBe("arriving-B");
				expect(archiveNotices(direct)).toEqual([]);
			} finally {
				await direct.close();
			}
		}
		expect(arrived).toBe(true);
		expect(await Bun.file(sessionFile).text()).toBe(arriving);
		expect(await fs.readFile(archiveFile)).toEqual(gzip);
		expect(await Bun.file(pendingPath()).exists()).toBe(true);
		expect(await Bun.file(path.join(artifacts, "a-only.txt")).exists()).toBe(false);
		expect(await Bun.file(path.join(artifacts, "arriving-only.txt")).text()).toBe("ARRIVING-ARTIFACT\n");
		expect(await Bun.file(path.join(archiveFile.slice(0, -".jsonl.gz".length), "a-only.txt")).text()).toBe(
			"ARCHIVED-A-ARTIFACT\n",
		);
	} finally {
		linkSpy.mockRestore();
		renameSpy.mockRestore();
	}
	if (matching) {
		expect(await restoreArchivedSession(archiveFile, root)).toMatchObject({
			artifactsRestored: true,
			notRestored: [],
		});
		expect(await Bun.file(path.join(artifacts, "a-only.txt")).text()).toBe("ARCHIVED-A-ARTIFACT\n");
		expect(await Bun.file(path.join(artifacts, "arriving-only.txt")).text()).toBe("ARRIVING-ARTIFACT\n");
	}
});

test.each(["same bytes", "different bytes"] as const)(
	"a kill after pending unlink cannot make an old generation consume rearchived %s",
	async kind => {
		// Begin in the current writer format, so a real move+rollback can
		// leave proof/location records while restoring byte-identical content.
		const canonical = await openSession(sessionFile);
		try {
			await canonical.rewriteEntries();
		} finally {
			await canonical.close();
		}
		const original = await fs.readFile(sessionFile);
		const partial = await openIncompleteArchive();
		const oldId = generationId();
		const oldKey = generationKey();
		const snapshot = partial.manager.captureState();
		try {
			await partial.manager.moveTo(root, path.join(getSessionsDir(root), "--generation-away--"));
			await partial.manager.rollbackMove(snapshot);
		} finally {
			await partial.manager.close();
		}
		expect(await fs.readFile(sessionFile)).toEqual(original);
		await fs.rmdir(partial.conflict);
		expect(await killRestoreAtBoundary(pendingPath(), "pending-unlinked")).toBe(pendingPath());
		expect(await Bun.file(pendingPath()).exists()).toBe(false);
		expect(await Bun.file(archiveFile).exists()).toBe(false);
		expect(await Bun.file(partial.source).exists()).toBe(false);
		const orphanNames = (await fs.readdir(path.dirname(oldKey))).filter(name =>
			name.startsWith(`${path.basename(oldKey)}.restore-`),
		);
		expect(orphanNames.some(name => name.includes(".restore-location-"))).toBe(true);
		expect(orphanNames.some(name => name.includes(".restore-snapshot-"))).toBe(true);
		expect(orphanNames).toContain(`${path.basename(oldKey)}.restore-complete.json`);
		if (kind === "different bytes") {
			const resumed = await openSession(sessionFile);
			try {
				resumed.appendMessage(makeAssistantMessage());
			} finally {
				await resumed.close();
			}
		}
		const next = await fs.readFile(sessionFile);
		if (kind === "same bytes") expect(next).toEqual(original);
		else expect(next).not.toEqual(original);
		await Bun.write(partial.conflict, "NEW-GENERATION-ARTIFACT\n");
		expect((await archiveEverything()).archive).toMatchObject({ archived: 1, errors: [] });
		const nextArchive = await fs.readFile(archiveFile);
		await fs.mkdir(partial.conflict, { recursive: true });
		const reopened = await openSession(archiveFile);
		try {
			expect(reopened.getSessionId()).toBe(SESSION_ID);
			expect(archiveNotices(reopened)).toMatchObject([{ reason: "archive-recovery", archiveFile }]);
		} finally {
			await reopened.close();
		}
		expect(await Bun.file(pendingPath()).json()).toMatchObject({ version: 3 });
		expect(generationId()).not.toBe(oldId);
		for (const name of orphanNames) {
			expect(await fs.lstat(path.join(path.dirname(oldKey), name)).catch(() => undefined)).toBeUndefined();
		}
		const collected = await runGcCommand({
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
		expect(collected.archive?.archived).toBe(0);
		expect(collected.archive?.errors).toEqual([]);
		expect(collected.strip?.stripped).toBe(0);
		expect(collected.blobs?.deleted).toBe(0);
		expect(collected.blobs?.errors.join("\n")).toContain("Incomplete archive restore");
		expect(await fs.readFile(archiveFile)).toEqual(nextArchive);
		expect(await fs.readFile(sessionFile)).toEqual(next);
		expect(await Bun.file(partial.source).text()).toBe("NEW-GENERATION-ARTIFACT\n");
		expect((await fs.stat(partial.conflict)).isDirectory()).toBe(true);
		await fs.rmdir(partial.conflict);
		expect(await restoreArchivedSession(archiveFile, root)).toMatchObject({
			sessionPath: sessionFile,
			artifactsRestored: true,
			notRestored: [],
		});
		expect(await Bun.file(partial.conflict).text()).toBe("NEW-GENERATION-ARTIFACT\n");
		expect(await Bun.file(archiveFile).exists()).toBe(false);
		expect(await Bun.file(pendingPath()).exists()).toBe(false);
	},
);

test.each(["explicit directory", "managed default"] as const)(
	"a %s no-op does not wait for or fail on GC acquisition",
	async kind => {
		const manager = kind === "explicit directory" ? await openSession(sessionFile) : SessionManager.create(root);
		await manager.ensureOnDisk();
		const file = manager.getSessionFile()!;
		const before = await fs.readFile(file);
		const lock = spyOn(gcLock, "withGcLock").mockImplementation(async () => {
			throw new Error("GC already running: no-op must not acquire it");
		});
		try {
			await manager.moveTo(root, kind === "explicit directory" ? path.dirname(file) : undefined);
			expect(manager.getSessionFile()).toBe(file);
			expect(await fs.readFile(file)).toEqual(before);
			expect(archiveNotices(manager)).toEqual([]);
		} finally {
			lock.mockRestore();
			await manager.close();
		}
	},
);

test.each(["restoreId", "sessionId", "archiveDigest"] as const)(
	"a completion marker with the wrong %s is rejected and keeps every source",
	async field => {
		const partial = await openIncompleteArchive();
		await partial.manager.close();
		const pending: {
			sessionId: string;
			restoreId: string;
			archiveDigest: string;
		} = await Bun.file(pendingPath()).json();
		const marker = `${generationKey()}.restore-complete.json`;
		const record = {
			version: 1,
			sessionId: pending.sessionId,
			restoreId: pending.restoreId,
			sessionPath: sessionFile,
			archiveDigest: pending.archiveDigest,
		};
		const valid = record[field];
		record[field] = `${valid.slice(0, -1)}${valid.endsWith("0") ? "1" : "0"}`;
		await Bun.write(marker, JSON.stringify(record));
		await expect(restoreArchivedSession(archiveFile, root)).rejects.toThrow(
			"Invalid completed archive restore record",
		);
		expect(await fs.readFile(archiveFile)).toEqual(partial.archived);
		expect(await Bun.file(partial.source).text()).toBe("EXACT-ARCHIVED-ARTIFACT\n");
		expect(await Bun.file(pendingPath()).exists()).toBe(true);
		expect(await Bun.file(marker).exists()).toBe(true);
	},
);

test.each([
	["location", "restoreId"],
	["location", "sessionId"],
	["snapshot", "restoreId"],
	["snapshot", "sessionId"],
] as const)("a %s record with the wrong %s keeps every source and grants no completion", async (kind, field) => {
	const partial = await openIncompleteArchive();
	try {
		await partial.manager.setSessionName("record boundary", "user");
		await partial.manager.moveTo(root, path.join(getSessionsDir(root), "--record-boundary--"));
		sessionFile = partial.manager.getSessionFile()!;
	} finally {
		await partial.manager.close();
	}
	const live = await fs.readFile(sessionFile);
	const pending = await fs.readFile(pendingPath());
	const key = generationKey();
	const prefix = `${path.basename(key)}.restore-${kind}-`;
	const names = (await fs.readdir(path.dirname(key))).filter(
		name => name.startsWith(prefix) && name.endsWith(".json"),
	);
	expect(names.length).toBeGreaterThan(0);
	const file = path.join(path.dirname(key), names[0]);
	const record: { sessionId: string; restoreId: string } = await Bun.file(file).json();
	const valid = record[field];
	record[field] = `${valid.slice(0, -1)}${valid.endsWith("0") ? "1" : "0"}`;
	const invalid = JSON.stringify(record);
	await Bun.write(file, invalid);
	if (kind === "location") {
		await expect(restoreArchivedSession(archiveFile, root)).rejects.toThrow("Invalid restore location record");
	} else {
		const restored = await restoreArchivedSession(archiveFile, root);
		expect(restored).toMatchObject({ sessionPath: sessionFile, artifactsRestored: false });
		expect(restored.notRestored.join("\n")).toContain("Invalid restore snapshot record");
		expect(restored.lineage).toBeUndefined();
	}
	expect(await fs.readFile(archiveFile)).toEqual(partial.archived);
	expect(await Bun.file(partial.source).text()).toBe("EXACT-ARCHIVED-ARTIFACT\n");
	expect(await Bun.file(pendingPath()).exists()).toBe(true);
	expect(await fs.readFile(pendingPath())).toEqual(pending);
	expect(await Bun.file(file).exists()).toBe(true);
	expect(await Bun.file(file).text()).toBe(invalid);
	expect(await fs.readFile(sessionFile)).toEqual(live);
	const conflict = path.join(sessionFile.slice(0, -".jsonl".length), "blocked.txt");
	expect((await fs.stat(conflict)).isDirectory()).toBe(true);
});

test.each([
	["required open", "lock busy"],
	["plain open", "lock busy"],
	["switch", "lock busy"],
	["required open", "damaged archive"],
	["plain open", "damaged archive"],
	["switch", "damaged archive"],
	["required open", "inaccessible archive"],
	["plain open", "inaccessible archive"],
	["switch", "inaccessible archive"],
] as const)("%s never creates a blank over missing archived A after %s", async (route, problem) => {
	const artifacts = sessionFile.slice(0, -".jsonl".length);
	await Bun.write(path.join(artifacts, "retained.txt"), "ARCHIVED-FAILURE-SOURCE\n");
	expect((await archiveEverything()).archive).toMatchObject({ archived: 1, errors: [] });
	if (problem === "damaged archive") {
		await Bun.write(archiveFile, (await fs.readFile(archiveFile)).subarray(0, -4));
	}
	const archived = await fs.readFile(archiveFile);
	const source = path.join(archiveFile.slice(0, -".jsonl.gz".length), "retained.txt");
	const previousFile = await writeSession("2026-01-02T00-00-00-000Z", "failure-control", "PREVIOUS-SESSION\n");
	const previous = await openSession(previousFile);
	const previousBytes = await fs.readFile(previousFile);
	const previousState = previous.captureState();
	const injected = Object.assign(
		new Error(problem === "lock busy" ? "GC already running: injected holder" : "archive access denied"),
		{ code: "EACCES", path: archiveFile },
	);
	const lock = problem === "lock busy" ? spyOn(gcLock, "withGcLock").mockRejectedValue(injected) : undefined;
	const access = fsSync.promises.access.bind(fsSync.promises);
	const inaccessible =
		problem === "inaccessible archive"
			? spyOn(fsSync.promises, "access").mockImplementation(async (file, mode) => {
					if (String(file) === archiveFile) throw injected;
					return access(file, mode);
				})
			: undefined;
	try {
		const result: unknown = await openLiveSessionRoute(route, sessionFile, previous).then(
			manager => {
				if (manager !== previous) return manager.close().then(() => undefined);
				return undefined;
			},
			(error: unknown) => error,
		);
		expect(result).toBeInstanceOf(Error);
		if (!(result instanceof Error)) throw new Error("Opening missing archived A unexpectedly succeeded");
		expect(result.message).toContain(archiveRestoreCommand(archiveFile));
		expect(result.message).toContain("Cannot finish archive recovery");
		if (problem === "lock busy") {
			expect(result.cause).toMatchObject({ cause: injected });
			expect(lock).toHaveBeenCalledTimes(1);
		} else if (problem === "inaccessible archive") {
			expect(result.cause).toBe(injected);
			expect(inaccessible).toHaveBeenCalled();
		} else {
			expect(result.cause).toBeInstanceOf(Error);
			expect(String(result.cause)).toContain("damaged");
		}
		expect(previous.getSessionFile()).toBe(previousFile);
		expect(previous.getSessionId()).toBe("failure-control");
		expect(previous.captureState()).toEqual(previousState);
		expect(await fs.readFile(previousFile)).toEqual(previousBytes);
		expect(await Bun.file(sessionFile).exists()).toBe(false);
		expect(await fs.readFile(archiveFile)).toEqual(archived);
		expect(await Bun.file(source).text()).toBe("ARCHIVED-FAILURE-SOURCE\n");
		expect(await Bun.file(pendingPath()).exists()).toBe(false);
	} finally {
		lock?.mockRestore();
		inaccessible?.mockRestore();
		await previous.close();
	}
});

test.each(["plain open", "switch"] as const)(
	"%s finds moved A through a missing original and offline archive without creating a blank",
	async route => {
		const partial = await openIncompleteArchive();
		const original = sessionFile;
		try {
			await partial.manager.moveTo(root, path.join(getSessionsDir(root), "--offline-route--"));
			sessionFile = partial.manager.getSessionFile()!;
		} finally {
			await partial.manager.close();
		}
		const live = await fs.readFile(sessionFile);
		const pending = await fs.readFile(pendingPath());
		const offline = `${archiveFile}.offline`;
		await fs.rename(archiveFile, offline);
		const previousFile = await writeSession("2026-01-02T00-00-00-000Z", "offline-control");
		const previous = await openSession(previousFile);
		const previousBytes = await fs.readFile(previousFile);
		let opened: SessionManager | undefined;
		try {
			opened = await openLiveSessionRoute(route, original, previous);
			expect(opened.getSessionFile()).toBe(sessionFile);
			expect(opened.getSessionId()).toBe(SESSION_ID);
			expect(archiveNotices(opened)).toMatchObject([{ reason: "archive-recovery", sessionFile, archiveFile }]);
			expect(await Bun.file(original).exists()).toBe(false);
			expect(await fs.readFile(sessionFile)).toEqual(live);
			expect(await fs.readFile(offline)).toEqual(partial.archived);
			expect(await fs.readFile(pendingPath())).toEqual(pending);
			expect(await Bun.file(partial.source).text()).toBe("EXACT-ARCHIVED-ARTIFACT\n");
			const conflict = path.join(sessionFile.slice(0, -".jsonl".length), "blocked.txt");
			expect((await fs.stat(conflict)).isDirectory()).toBe(true);
			expect(await fs.readFile(previousFile)).toEqual(previousBytes);
		} finally {
			if (opened && opened !== previous) await opened.close();
			await previous.close();
		}
	},
);

test.each(["plain open", "switch"] as const)(
	"%s keeps ordinary new-session behavior for a genuinely missing path without acquiring GC",
	async route => {
		await fs.unlink(sessionFile);
		const previousFile = await writeSession("2026-01-02T00-00-00-000Z", "new-session-control");
		const previous = await openSession(previousFile);
		const previousBytes = await fs.readFile(previousFile);
		const lock = spyOn(gcLock, "withGcLock").mockImplementation(async () => {
			throw new Error("A genuinely missing path must not acquire the GC lock");
		});
		let opened: SessionManager | undefined;
		try {
			opened = await openLiveSessionRoute(route, sessionFile, previous);
			expect(opened.getSessionFile()).toBe(sessionFile);
			expect(opened.getSessionId()).not.toBe(SESSION_ID);
			expect(await Bun.file(sessionFile).exists()).toBe(true);
			expect(archiveNotices(opened)).toEqual([]);
			expect(lock).not.toHaveBeenCalled();
			expect(await Bun.file(archiveFile).exists()).toBe(false);
			expect(await Bun.file(pendingPath()).exists()).toBe(false);
			expect(await fs.readFile(previousFile)).toEqual(previousBytes);
		} finally {
			lock.mockRestore();
			if (opened && opened !== previous) await opened.close();
			await previous.close();
		}
	},
);

test.each(["plain open", "switch"] as const)(
	"%s opens only direct B and leaves archived A and its pending untouched",
	async route => {
		const partial = await openIncompleteArchive();
		await partial.manager.close();
		const pending = await fs.readFile(pendingPath());
		const b = sessionBody("route-B", "DIRECT-B-ONLY\n", root);
		await Bun.write(sessionFile, b);
		const previousFile = await writeSession("2026-01-02T00-00-00-000Z", "b-control");
		const previous = await openSession(previousFile);
		const previousBytes = await fs.readFile(previousFile);
		let opened: SessionManager | undefined;
		try {
			opened = await openLiveSessionRoute(route, sessionFile, previous);
			expect(opened.getSessionId()).toBe("route-B");
			expect(archiveNotices(opened)).toEqual([]);
			expect(opened.captureState().archiveLineage).toBeUndefined();
			expect(await Bun.file(sessionFile).text()).toBe(b);
			expect(await fs.readFile(pendingPath())).toEqual(pending);
			expect(await fs.readFile(archiveFile)).toEqual(partial.archived);
			expect(await Bun.file(partial.source).text()).toBe("EXACT-ARCHIVED-ARTIFACT\n");
			expect(await fs.readFile(previousFile)).toEqual(previousBytes);
		} finally {
			if (opened && opened !== previous) await opened.close();
			await previous.close();
		}
	},
);

test.each(["plain open", "switch"] as const)(
	"%s preserves the recovery failure if the readable live fallback disappears before its fresh load",
	async route => {
		const original = await fs.readFile(sessionFile);
		await archiveEverything();
		await Bun.write(sessionFile, original);
		await Bun.write(archiveFile, (await fs.readFile(archiveFile)).subarray(0, -4));
		const archived = await fs.readFile(archiveFile);
		const previousFile = await writeSession("2026-01-02T00-00-00-000Z", "fallback-control");
		const previous = await openSession(previousFile);
		const previousState = previous.captureState();
		const previousBytes = await fs.readFile(previousFile);
		const warning = spyOn(logger, "warn").mockImplementation(() => {
			fsSync.unlinkSync(sessionFile);
		});
		try {
			const result = openLiveSessionRoute(route, sessionFile, previous);
			await expect(result).rejects.toThrow(archiveRestoreCommand(archiveFile));
			await expect(result).rejects.toMatchObject({ cause: expect.any(Error) });
			expect(warning).toHaveBeenCalledTimes(1);
			expect(previous.captureState()).toEqual(previousState);
			expect(await fs.readFile(previousFile)).toEqual(previousBytes);
			expect(await Bun.file(sessionFile).exists()).toBe(false);
			expect(await fs.readFile(archiveFile)).toEqual(archived);
			expect(await Bun.file(pendingPath()).exists()).toBe(false);
		} finally {
			warning.mockRestore();
			await previous.close();
		}
	},
);

test("plain open restores missing archived A and its artifacts without minting another identity", async () => {
	const artifacts = sessionFile.slice(0, -".jsonl".length);
	await Bun.write(path.join(artifacts, "restored.txt"), "PLAIN-OPEN-ARCHIVED-ARTIFACT\n");
	const original = await fs.readFile(sessionFile);
	expect((await archiveEverything()).archive).toMatchObject({ archived: 1, errors: [] });
	expect(await Bun.file(sessionFile).exists()).toBe(false);
	const opened = await SessionManager.open(sessionFile, undefined, undefined, { suppressBreadcrumb: true });
	try {
		expect(opened.getSessionId()).toBe(SESSION_ID);
		expect(opened.getSessionFile()).toBe(sessionFile);
		expect(await fs.readFile(sessionFile)).toEqual(original);
		expect(await Bun.file(path.join(artifacts, "restored.txt")).text()).toBe("PLAIN-OPEN-ARCHIVED-ARTIFACT\n");
		expect(archiveNotices(opened)).toEqual([]);
		expect(await Bun.file(archiveFile).exists()).toBe(false);
		expect(await Bun.file(pendingPath()).exists()).toBe(false);
	} finally {
		await opened.close();
	}
});

test("required open of archived A reports a restored transcript deleted before adoption as a recovery failure", async () => {
	expect((await archiveEverything()).archive).toMatchObject({ archived: 1, errors: [] });
	expect(await Bun.file(sessionFile).exists()).toBe(false);
	// The restored transcript goes inside the open's one read of it, so only the check at adoption observes it.
	const readText = FileSessionStorage.prototype.readText;
	let deleted = false;
	const read = spyOn(FileSessionStorage.prototype, "readText").mockImplementation(async function (
		this: FileSessionStorage,
		file: string,
		view?: "stored",
	) {
		const text = await readText.call(this, file, view);
		if (file === sessionFile && !deleted) {
			await fs.rm(file);
			deleted = true;
		}
		return text;
	});
	try {
		const result: unknown = await openSession(sessionFile).then(
			manager => manager.close().then(() => undefined),
			(error: unknown) => error,
		);
		expect(deleted).toBe(true);
		expect(result).toBeInstanceOf(Error);
		if (!(result instanceof Error))
			throw new Error("Opening A after its restored transcript went unexpectedly succeeded");
		expect(result.message).toContain("Cannot finish archive recovery");
		expect(result.message).toContain(archiveRestoreCommand(archiveFile));
		expect(result.cause).toMatchObject({ code: "ENOENT" });
		expect(await Bun.file(sessionFile).exists()).toBe(false);
	} finally {
		read.mockRestore();
	}
});

test.each([
	["required open", "missing"],
	["plain open", "missing"],
	["switch", "missing"],
	["required open", "readable"],
	["plain open", "readable"],
	["switch", "readable"],
] as const)("%s leaves an unpaired %s session under an unreadable parent to ordinary loading", async (route, state) => {
	const parent = path.join(root, "custom-sessions");
	const requested = path.join(parent, "custom.jsonl");
	await fs.mkdir(parent);
	const original = sessionBody("custom-session", "CUSTOM-SESSION\n", root);
	if (state === "readable") await Bun.write(requested, original);
	const previousFile = await writeSession("2026-01-02T00-00-00-000Z", "custom-control");
	const previous = await openSession(previousFile);
	const previousBytes = await fs.readFile(previousFile);
	// Keep the same listing denial when root or Windows bypasses the POSIX mode.
	const readdir = fs.readdir;
	let listedParent = false;
	const listing = spyOn(fs, "readdir").mockImplementation((async (target: string, ...rest: unknown[]) => {
		if (String(target) === parent) {
			listedParent = true;
			throw Object.assign(new Error("custom parent is not readable"), { code: "EACCES", path: parent });
		}
		return (readdir as (...args: unknown[]) => Promise<unknown>)(target, ...rest);
	}) as typeof fs.readdir);
	const warnings = spyOn(logger, "warn").mockImplementation(() => {});
	let opened: SessionManager | undefined;
	try {
		await fs.chmod(parent, 0o300);
		if (process.platform !== "win32" && process.getuid?.() !== 0) {
			await expect(readdir(parent)).rejects.toMatchObject({ code: "EACCES" });
		}
		if (state === "missing" && route === "required open") {
			await expect(openLiveSessionRoute(route, requested, previous)).rejects.toMatchObject({
				code: "ENOENT",
				path: requested,
			});
			expect(await Bun.file(requested).exists()).toBe(false);
			expect(previous.getSessionFile()).toBe(previousFile);
		} else {
			opened = await openLiveSessionRoute(route, requested, previous);
			expect(opened.getSessionFile()).toBe(requested);
			expect(archiveNotices(opened)).toEqual([]);
			if (state === "readable") {
				expect(opened.getSessionId()).toBe("custom-session");
				expect(await Bun.file(requested).text()).toBe(original);
			} else {
				expect(await Bun.file(requested).exists()).toBe(true);
			}
		}
		expect(listedParent).toBe(false);
		expect(warnings).not.toHaveBeenCalled();
		expect(await fs.readFile(previousFile)).toEqual(previousBytes);
	} finally {
		listing.mockRestore();
		warnings.mockRestore();
		await fs.chmod(parent, 0o700);
		if (opened && opened !== previous) await opened.close();
		await previous.close();
	}
});

test.each(["required open", "plain open", "switch"] as const)(
	"%s still finds by-id recovery for a session moved outside the sessions tree",
	async route => {
		const partial = await openIncompleteArchive();
		const original = sessionFile;
		try {
			await partial.manager.moveTo(root, path.join(root, "moved-custom-sessions"));
			sessionFile = partial.manager.getSessionFile()!;
		} finally {
			await partial.manager.close();
		}
		expect(sessionArchive.archivedSessionPathForLive(sessionFile, root)).toBeUndefined();
		const live = await fs.readFile(sessionFile);
		const pending = await fs.readFile(pendingPath());
		const offline = `${archiveFile}.offline`;
		await fs.rename(archiveFile, offline);
		const previousFile = await writeSession("2026-01-02T00-00-00-000Z", "moved-custom-control");
		const previous = await openSession(previousFile);
		const previousBytes = await fs.readFile(previousFile);
		let opened: SessionManager | undefined;
		try {
			opened = await openLiveSessionRoute(route, sessionFile, previous);
			expect(opened.getSessionFile()).toBe(sessionFile);
			expect(opened.getSessionId()).toBe(SESSION_ID);
			expect(archiveNotices(opened)).toMatchObject([{ reason: "archive-recovery", sessionFile, archiveFile }]);
			expect(await Bun.file(original).exists()).toBe(false);
			expect(await fs.readFile(sessionFile)).toEqual(live);
			expect(await fs.readFile(pendingPath())).toEqual(pending);
			expect(await fs.readFile(offline)).toEqual(partial.archived);
			expect(await Bun.file(partial.source).text()).toBe("EXACT-ARCHIVED-ARTIFACT\n");
			const conflict = path.join(sessionFile.slice(0, -".jsonl".length), "blocked.txt");
			expect((await fs.stat(conflict)).isDirectory()).toBe(true);
			expect(await fs.readFile(previousFile)).toEqual(previousBytes);
		} finally {
			if (opened && opened !== previous) await opened.close();
			await previous.close();
		}
	},
);
