import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { SessionHeader } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { loadEntriesFromFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	defaultSessionStorage,
	FileSessionStorage,
	SessionLockError,
	type SessionStorage,
	type SessionStorageMoveOptions,
	setDefaultSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getConfigRootDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { makeAssistantMessage } from "./helpers";

/** File storage whose first `refusals` session moves meet a publish lock another process holds past the wait. */
class LockedMoveStorage extends FileSessionStorage {
	moves = 0;

	constructor(readonly refusals: number) {
		super();
	}

	override rename(from: string, to: string, options?: SessionStorageMoveOptions): Promise<void> {
		this.moves++;
		if (this.moves <= this.refusals) {
			return Promise.reject(new SessionLockError(from, "another writer holds the publish lock"));
		}
		return super.rename(from, to, options);
	}
}

async function headerCwd(file: string): Promise<string | undefined> {
	const entries = await loadEntriesFromFile(file);
	return entries.find((entry): entry is SessionHeader => entry.type === "session")?.cwd;
}

describe("SessionManager.openRelocated against another process's publish lock", () => {
	const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
	let previousStorage: SessionStorage;
	let root: string;
	let goneCwd: string;
	let cwd: string;
	let sessionFile: string;

	beforeEach(async () => {
		previousStorage = defaultSessionStorage();
		root = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-relocate-lock-"));
		setAgentDir(path.join(root, "agent"));
		goneCwd = path.join(root, "worktree-gone");
		cwd = path.join(root, "checkout");
		fs.mkdirSync(goneCwd, { recursive: true });
		fs.mkdirSync(cwd, { recursive: true });
		const session = SessionManager.create(goneCwd);
		session.appendMessage({ role: "user", content: "before the worktree went", timestamp: 1 });
		session.appendMessage(makeAssistantMessage());
		await session.flush();
		const file = session.getSessionFile();
		if (!file) throw new Error("Expected a persisted session file");
		sessionFile = file;
		await session.close();
		await fsp.rm(goneCwd, { recursive: true, force: true });
	});

	afterEach(async () => {
		setDefaultSessionStorage(previousStorage);
		if (originalAgentDir) {
			setAgentDir(originalAgentDir);
		} else {
			setAgentDir(path.join(getConfigRootDir(), "agent"));
			delete process.env.PI_CODING_AGENT_DIR;
		}
		await fsp.rm(root, { recursive: true, force: true });
	});

	it("moves the session once the lock is let go within the bound", async () => {
		const storage = new LockedMoveStorage(2);
		setDefaultSessionStorage(storage);

		const manager = await SessionManager.openRelocated(sessionFile, goneCwd, cwd);
		try {
			const moved = manager.getSessionFile();
			if (!moved) throw new Error("Expected the moved session file");
			expect({
				moves: storage.moves,
				dir: path.dirname(moved),
				headerCwd: await headerCwd(moved),
				sourceLeft: fs.existsSync(sessionFile),
			}).toEqual({
				moves: 3,
				dir: SessionManager.getDefaultSessionDir(cwd),
				headerCwd: path.resolve(cwd),
				sourceLeft: false,
			});
		} finally {
			await manager.close();
		}
	});

	it("fails with the lock after the bound and leaves the session where it was", async () => {
		const storage = new LockedMoveStorage(Number.POSITIVE_INFINITY);
		setDefaultSessionStorage(storage);
		const lockWaitMs = 200;

		const started = Date.now();
		const outcome = await SessionManager.openRelocated(sessionFile, goneCwd, cwd, undefined, { lockWaitMs }).then(
			manager => manager.close().then(() => "moved"),
			(error: unknown) => error,
		);

		expect(outcome).toBeInstanceOf(SessionLockError);
		expect(Date.now() - started).toBeGreaterThanOrEqual(lockWaitMs);
		expect(storage.moves).toBeGreaterThan(1);
		expect(await headerCwd(sessionFile)).toBe(path.resolve(goneCwd));
	});
});
