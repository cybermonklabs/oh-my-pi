import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { SessionStorageChunk } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import * as piUtils from "@oh-my-pi/pi-utils";
import { __resetDirsFromEnvForTests, removeWithRetries, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";

const tempDirs: TempDir[] = [];

function makeTempDir(prefix: string): string {
	const dir = TempDir.createSync(prefix);
	tempDirs.push(dir);
	return dir.path();
}

const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const originalPiProfile = process.env.PI_PROFILE;
const originalOmpProfile = process.env.OMP_PROFILE;

function restoreEnv(key: string, value: string | undefined): void {
	if (value === undefined) {
		delete process.env[key];
	} else {
		process.env[key] = value;
	}
}

beforeEach(() => {
	setAgentDir(path.join(makeTempDir("@pi-cwd-agent-dir-"), "agent"));
});

afterEach(async () => {
	restoreEnv("PI_CODING_AGENT_DIR", originalAgentDir);
	restoreEnv("PI_PROFILE", originalPiProfile);
	restoreEnv("OMP_PROFILE", originalOmpProfile);
	__resetDirsFromEnvForTests();
	await Promise.all(tempDirs.splice(0).map(dir => dir.remove()));
});

/**
 * Persist a single-message session under `cwd`/`sessionDir` and return its file path.
 * The on-disk header records `cwd`, which is what resume adoption keys off of.
 */
async function writeSession(cwd: string, sessionDir: string): Promise<string> {
	const manager = SessionManager.create(cwd, sessionDir);
	manager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
	await manager.rewriteEntries();
	const file = manager.getSessionFile();
	if (!file) throw new Error("expected a persisted session file");
	// The writing process is finished: resume opens the file from scratch.
	await manager.close();
	return file;
}

/** Counts whole-text reads, the read a resume parses a session below the streaming threshold from. */
class CountingFileSessionStorage extends FileSessionStorage {
	fullReads = 0;

	override readText(filePath: string): Promise<string> {
		this.fullReads++;
		return super.readText(filePath);
	}
}

/** A session `id` recorded in `cwd`, past the 8 MiB from which a resume streams it. */
function longTranscript(id: string, cwd: string): string {
	const timestamp = "2026-11-18T00:00:00.000Z";
	return [
		{ type: "session", version: 3, id, timestamp, cwd },
		{ type: "custom", id: "pad", parentId: null, timestamp, customType: "pad", data: "x".repeat(9 * 1024 * 1024) },
	]
		.map(entry => `${JSON.stringify(entry)}\n`)
		.join("");
}

/**
 * File storage on which another writer replaces `file` with `replacement` right after the header
 * probe read its first bytes (`readTextSlices`): before the chunked read a resume loads from. A
 * chunked read from a byte past the start is the resume's suffix probe, a window read back from the
 * end to find the newest compaction, and counts in `suffixReads`, apart from the loads in `reads`;
 * so is a read with its head (`readChunksWithHead`), each window of a resume's read of a cut.
 */
class ReplacedAfterProbeStorage extends FileSessionStorage {
	probes = 0;
	reads = 0;
	suffixReads = 0;

	constructor(
		readonly file: string,
		readonly replacement: string,
	) {
		super();
	}

	override async readTextSlices(
		filePath: string,
		prefixBytes: number,
		suffixBytes: number,
	): Promise<[string, string]> {
		const slices = await super.readTextSlices(filePath, prefixBytes, suffixBytes);
		if (filePath === this.file && ++this.probes === 1) await Bun.write(filePath, this.replacement);
		return slices;
	}

	override async *readChunks(
		filePath: string,
		fromByte = 0,
		view?: "stored",
		maxBytes?: number,
	): AsyncGenerator<Uint8Array> {
		if (filePath === this.file) {
			if (fromByte) this.suffixReads++;
			else this.reads++;
		}
		// Each view and limit as asked: the stored view takes the limit.
		yield* view === "stored"
			? super.readChunks(filePath, fromByte, view, maxBytes)
			: super.readChunks(filePath, fromByte);
	}

	/** A read with its head, as a resume reads each window of a cut: counted as {@link readChunks} counts. */
	override async *readChunksWithHead(
		filePath: string,
		fromByte: number,
		headBytes: number,
	): AsyncGenerator<SessionStorageChunk> {
		if (filePath === this.file) {
			if (fromByte) this.suffixReads++;
			else this.reads++;
		}
		yield* super.readChunksWithHead(filePath, fromByte, headBytes);
	}
}

describe("SessionManager cwd adoption on resume", () => {
	it("adopts the resumed session's own cwd and session directory", async () => {
		const projectA = makeTempDir("@pi-cwd-a-");
		const projectB = makeTempDir("@pi-cwd-b-");
		const sessionsB = path.join(projectB, "sessions");
		const fileB = await writeSession(projectB, sessionsB);

		// A manager started in project A loads a session that lives in project B.
		const manager = SessionManager.create(projectA, path.join(projectA, "sessions"));
		expect(manager.getCwd()).toBe(path.resolve(projectA));

		await manager.setSessionFile(fileB);

		expect(manager.getCwd()).toBe(path.resolve(projectB));
		expect(manager.getSessionDir()).toBe(path.resolve(sessionsB));
		// New session/fork targets must follow the adopted directory, not the launch one.
		expect(manager.getHeader()?.cwd).toBe(path.resolve(projectB));
	});

	it("leaves cwd untouched when the resumed session has no recorded cwd", async () => {
		const projectA = makeTempDir("@pi-cwd-a-");
		const projectB = makeTempDir("@pi-cwd-b-");
		const sessionsB = path.join(projectB, "sessions");
		const fileB = await writeSession(projectB, sessionsB);

		// Simulate a legacy session whose header predates the cwd field.
		const raw = await Bun.file(fileB).text();
		const lines = raw.split("\n").filter(Boolean);
		// The fixed-width title slot is line 0 now; edit the session header itself.
		const headerIndex = lines.findIndex(line => {
			try {
				const parsed = JSON.parse(line) as Record<string, unknown>;
				return parsed.type === "session";
			} catch {
				return false;
			}
		});
		const header = JSON.parse(lines[headerIndex]) as Record<string, unknown>;
		header.cwd = "";
		lines[headerIndex] = JSON.stringify(header);
		await Bun.write(fileB, `${lines.join("\n")}\n`);

		const launchDir = path.join(projectA, "sessions");
		const manager = SessionManager.create(projectA, launchDir);
		await manager.setSessionFile(fileB);

		expect(manager.getCwd()).toBe(path.resolve(projectA));
		expect(manager.getSessionDir()).toBe(path.resolve(launchDir));
	});

	it("restores cwd and session directory when a switch is rolled back", async () => {
		const projectA = makeTempDir("@pi-cwd-a-");
		const projectB = makeTempDir("@pi-cwd-b-");
		const sessionsA = path.join(projectA, "sessions");
		const sessionsB = path.join(projectB, "sessions");
		const fileB = await writeSession(projectB, sessionsB);

		const manager = SessionManager.create(projectA, sessionsA);
		const snapshot = manager.captureState();

		await manager.setSessionFile(fileB);
		expect(manager.getCwd()).toBe(path.resolve(projectB));

		manager.restoreState(snapshot);
		expect(manager.getCwd()).toBe(path.resolve(projectA));
		expect(manager.getSessionDir()).toBe(path.resolve(sessionsA));
	});
	it("clears fallback persistence after adopting an accessible session", async () => {
		const launch = makeTempDir("@pi-cwd-fallback-launch-");
		const deniedProject = makeTempDir("@pi-cwd-fallback-denied-");
		const store = makeTempDir("@pi-cwd-fallback-store-");
		const launchSessions = path.join(launch, "sessions");
		const deniedFile = await writeSession(deniedProject, store);
		const accessibleFile = await writeSession(launch, launchSessions);
		await removeWithRetries(deniedProject);

		const manager = await SessionManager.open(deniedFile, undefined, undefined, { initialCwd: launch });
		await manager.setSessionFile(accessibleFile);
		await manager.addWorkspaceDirectory(path.join(launch, "extra"));
		await manager.flush();
		await manager.close();

		const reopened = await SessionManager.open(accessibleFile);
		try {
			expect(reopened.getAdditionalDirectories()).toContain(path.join(launch, "extra"));
		} finally {
			await reopened.close();
		}
	});

	it("keeps the current cwd when the resumed session's project directory is gone", async () => {
		const launch = makeTempDir("@pi-cwd-launch-");
		const store = makeTempDir("@pi-cwd-store-");
		const goneProject = makeTempDir("@pi-cwd-gone-");
		// The session file survives in `store` (like ~/.omp), but its header cwd
		// points at a project directory that we then delete.
		const file = await writeSession(goneProject, store);
		await removeWithRetries(goneProject);

		const launchSessions = path.join(launch, "sessions");
		const manager = SessionManager.create(launch, launchSessions);
		await manager.setSessionFile(file);

		// Adopting the missing cwd would make the follow-up `setProjectDir` chdir
		// throw, so resume stays put instead.
		expect(manager.getCwd()).toBe(path.resolve(launch));
		expect(manager.getSessionDir()).toBe(path.resolve(launchSessions));
	});

	it("falls back to the launch cwd with one full read when the recorded project directory is gone", async () => {
		const launch = makeTempDir("@pi-cwd-launch-");
		const store = makeTempDir("@pi-cwd-store-");
		const goneProject = makeTempDir("@pi-cwd-gone-");
		const file = await writeSession(goneProject, store);
		await removeWithRetries(goneProject);
		const storage = new CountingFileSessionStorage();

		const manager = await SessionManager.open(file, undefined, storage, { initialCwd: launch });

		expect(manager.getCwd()).toBe(path.resolve(launch));
		// /new and /branch anchor to the launch cwd, not the deleted project's store.
		expect(manager.getSessionDir()).toBe(SessionManager.getDefaultSessionDir(launch));
		expect(manager.getSessionDir()).not.toBe(path.resolve(store));
		expect(storage.fullReads).toBe(1);
	});
	it("resumes a long transcript replaced after its header was probed in the workspace the replacement records", async () => {
		// If this regresses, a long session another process replaced between the header probe and the
		// load resumes as the replacement but in the replaced session's project, though the replacement's
		// own project is gone, so the resume falls back to the launch directory as it does for that file alone.
		const launch = makeTempDir("@pi-cwd-launch-");
		const probedProject = makeTempDir("@pi-cwd-probed-");
		const store = makeTempDir("@pi-cwd-store-");
		const file = path.join(store, "long.jsonl");
		await Bun.write(file, longTranscript("probed", probedProject));
		const storage = new ReplacedAfterProbeStorage(file, longTranscript("replacement", path.join(store, "gone")));

		const manager = await SessionManager.open(file, undefined, storage, {
			initialCwd: launch,
			suppressBreadcrumb: true,
		});

		expect({
			sessionId: manager.getSessionId(),
			cwd: manager.getCwd(),
			sessionDir: manager.getSessionDir(),
			headerProbes: storage.probes,
			chunkedReads: storage.reads,
			suffixReads: storage.suffixReads,
		}).toEqual({
			sessionId: "replacement",
			cwd: path.resolve(launch),
			sessionDir: SessionManager.getDefaultSessionDir(launch),
			headerProbes: 1,
			chunkedReads: 1,
			// The suffix probe's windows over the replacement, which holds no compaction: 512 KiB, then 2 MiB.
			suffixReads: 2,
		});
		await manager.close();
	});
	it("reads an unchanged fail-closed session once to parse and once to confirm it is unchanged", async () => {
		const project = makeTempDir("@pi-cwd-fail-closed-");
		const sessionDir = path.join(project, "sessions");
		const file = await writeSession(project, sessionDir);
		const storage = new CountingFileSessionStorage();

		const manager = await SessionManager.open(file, undefined, storage, { throwIfMissing: true });

		expect(manager.getSessionFile()).toBe(path.resolve(file));
		// The confirmation hashes the file's byte stream instead of reading its
		// text, so only the parse reads the text; a second parse would read it again.
		expect(storage.fullReads).toBe(1);
		await manager.close();
	});

	it("adopts a same-length in-place rewrite made during the cwd probe that kept size, mtime, and inode", async () => {
		const project = makeTempDir("@pi-cwd-in-place-");
		const file = await writeSession(project, path.join(project, "sessions"));
		// Whole-millisecond timestamps survive utimes exactly, so the rewrite below
		// leaves size, mtime, and inode all equal to what open() first parsed.
		const stamp = new Date(Math.floor(Date.now() / 1000) * 1000);
		fs.utimesSync(file, stamp, stamp);
		const inode = fs.statSync(file).ino;
		const probe = spyOn(piUtils, "directoryIsEnterable").mockImplementationOnce(async () => {
			const original = fs.readFileSync(file, "utf8");
			fs.writeFileSync(file, original.replace('"content":"hello"', '"content":"HELLO"'));
			fs.utimesSync(file, stamp, stamp);
			return true;
		});
		try {
			const manager = await SessionManager.open(file, undefined, new FileSessionStorage(), { throwIfMissing: true });
			expect(probe).toHaveBeenCalledTimes(1);
			expect(fs.statSync(file).ino).toBe(inode);
			const turns = manager
				.getEntries()
				.flatMap(entry =>
					entry.type === "message" && entry.message.role === "user" ? [entry.message.content] : [],
				);
			expect(turns).toEqual(["HELLO"]);
			await manager.close();
		} finally {
			probe.mockRestore();
		}
	});
});
