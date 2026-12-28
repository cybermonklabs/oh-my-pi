import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import * as piUtils from "@oh-my-pi/pi-utils";
import { __resetDirsFromEnvForTests, removeWithRetries, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";

const tempDirs: TempDir[] = [];
const ENV_KEYS = ["PI_CODING_AGENT_DIR", "PI_PROFILE", "OMP_PROFILE"] as const;
const originalEnv = ENV_KEYS.map(key => [key, process.env[key]] as const);

function makeTempDir(): string {
	const dir = TempDir.createSync("@pi-cwd-adoption-");
	tempDirs.push(dir);
	return dir.path();
}

beforeEach(() => {
	setAgentDir(path.join(makeTempDir(), "agent"));
});

afterEach(async () => {
	for (const [key, value] of originalEnv) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	__resetDirsFromEnvForTests();
	await Promise.all(tempDirs.splice(0).map(dir => dir.remove()));
});

/** Persist a one-message session whose header records `cwd` (what resume adoption keys off) and return its file. */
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

/** A session stored in `store` whose recorded project directory has been deleted. */
async function writeOrphanedSession(store: string): Promise<string> {
	const goneProject = makeTempDir();
	const file = await writeSession(goneProject, store);
	await removeWithRetries(goneProject);
	return file;
}

/** A session whose header predates the cwd field. */
async function writeLegacySession(): Promise<string> {
	const project = makeTempDir();
	const file = await writeSession(project, path.join(project, "sessions"));
	const lines = (await Bun.file(file).text()).split("\n").filter(Boolean);
	const headerIndex = lines.findIndex(line => line.startsWith('{"type":"session"'));
	lines[headerIndex] = JSON.stringify({ ...JSON.parse(lines[headerIndex]), cwd: "" });
	await Bun.write(file, `${lines.join("\n")}\n`);
	return file;
}

/** Counts whole-file reads, the I/O a resume spends on a session below the streaming threshold. */
class CountingFileSessionStorage extends FileSessionStorage {
	fullReads = 0;

	override readText(filePath: string): Promise<string> {
		this.fullReads++;
		return super.readText(filePath);
	}
}

/** A transcript large enough for resume to stream it rather than keep its header probe's whole read. */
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
 * end to find the newest compaction, and counts in `suffixReads`, apart from the loads in `reads`.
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
}

describe("SessionManager cwd adoption on resume", () => {
	it("adopts the resumed session's cwd and session directory, and restores them on rollback", async () => {
		const projectA = makeTempDir();
		const projectB = makeTempDir();
		const sessionsA = path.join(projectA, "sessions");
		const sessionsB = path.join(projectB, "sessions");
		const fileB = await writeSession(projectB, sessionsB);
		const manager = SessionManager.create(projectA, sessionsA);
		const snapshot = manager.captureState();

		await manager.setSessionFile(fileB);
		expect(manager.getCwd()).toBe(path.resolve(projectB));
		expect(manager.getSessionDir()).toBe(path.resolve(sessionsB));
		// New session/fork targets follow the adopted directory, not the launch one.
		expect(manager.getHeader()?.cwd).toBe(path.resolve(projectB));

		manager.restoreState(snapshot);
		expect(manager.getCwd()).toBe(path.resolve(projectA));
		expect(manager.getSessionDir()).toBe(path.resolve(sessionsA));
	});

	it.each([
		["the resumed legacy session has no recorded cwd", writeLegacySession],
		// Adopting a missing cwd would make the follow-up setProjectDir chdir throw.
		["the resumed session's project directory is gone", () => writeOrphanedSession(makeTempDir())],
	])("keeps the launch cwd and session directory when %s", async (_, writeTarget) => {
		const launch = makeTempDir();
		const launchSessions = path.join(launch, "sessions");
		const file = await writeTarget();
		const manager = SessionManager.create(launch, launchSessions);
		await manager.setSessionFile(file);

		expect(manager.getCwd()).toBe(path.resolve(launch));
		expect(manager.getSessionDir()).toBe(path.resolve(launchSessions));
	});

	it("forgets the directory kept for new sessions once a session whose directory is gone opens", async () => {
		const launch = makeTempDir();
		const launchSessions = path.join(launch, "sessions");
		const manager = SessionManager.create(launch, launchSessions);
		manager.setCwdWithoutRelocation(launch, launchSessions);
		await manager.setSessionFile(await writeOrphanedSession(makeTempDir()));
		await manager.newSession();

		expect(manager.getSessionDir()).toBe(SessionManager.getDefaultSessionDir(launch));
	});

	it("clears fallback persistence after adopting an accessible session", async () => {
		const launch = makeTempDir();
		const deniedFile = await writeOrphanedSession(makeTempDir());
		const accessibleFile = await writeSession(launch, path.join(launch, "sessions"));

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

	it("opens a session whose project directory is gone at the launch cwd with one full read", async () => {
		const launch = makeTempDir();
		const store = makeTempDir();
		const file = await writeOrphanedSession(store);
		const storage = new CountingFileSessionStorage();

		const manager = await SessionManager.open(file, undefined, storage, { initialCwd: launch });

		expect(manager.getCwd()).toBe(path.resolve(launch));
		// /new and /branch anchor to the launch cwd, not the deleted project's store.
		expect(manager.getSessionDir()).toBe(SessionManager.getDefaultSessionDir(launch));
		expect(storage.fullReads).toBe(1);
	});
	it("reads an unchanged fail-closed session once to parse and once to confirm it is unchanged", async () => {
		const project = makeTempDir();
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
		const project = makeTempDir();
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

	// If this regresses, a long session another process replaced between the header probe and the load
	// resumes as the replacement but in the replaced session's project. The replacement chooses as it would
	// alone: its own project and the file's directory when that project exists, else the launch directory.
	it.each(["existing", "missing"] as const)(
		"adopts a streamed replacement's cwd after the header probe when its project is %s",
		async project => {
			const launch = makeTempDir();
			const probedProject = makeTempDir();
			const store = makeTempDir();
			const replacementProject = project === "existing" ? makeTempDir() : path.join(store, "gone");
			const expectedCwd = project === "existing" ? replacementProject : launch;
			const expectedSessionDir =
				project === "existing" ? path.resolve(store) : SessionManager.getDefaultSessionDir(launch);
			const file = path.join(store, "long.jsonl");
			await Bun.write(file, longTranscript("probed", probedProject));
			const storage = new ReplacedAfterProbeStorage(file, longTranscript("replacement", replacementProject));

			const manager = await SessionManager.open(file, undefined, storage, {
				initialCwd: launch,
				suppressBreadcrumb: true,
			});
			try {
				expect({
					sessionId: manager.getSessionId(),
					cwd: manager.getCwd(),
					sessionDir: manager.getSessionDir(),
					headerProbes: storage.probes,
					chunkedReads: storage.reads,
					suffixReads: storage.suffixReads,
				}).toEqual({
					sessionId: "replacement",
					cwd: path.resolve(expectedCwd),
					sessionDir: expectedSessionDir,
					headerProbes: 1,
					chunkedReads: 1,
					// The suffix probe's windows over the replacement, which holds no compaction: 512 KiB, then 2 MiB.
					suffixReads: 2,
				});
			} finally {
				await manager.close();
			}
		},
	);
});
