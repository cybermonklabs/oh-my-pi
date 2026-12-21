import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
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
	type WriteTextAtomicOptions,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getConfigRootDir, setAgentDir } from "@oh-my-pi/pi-utils";
import type { Subprocess } from "bun";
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

/** File storage that refuses, as another process's publish lock would, its first whole write into `dir`. */
class LockedDestinationStorage extends FileSessionStorage {
	refusal: SessionLockError | undefined;

	constructor(readonly dir: string) {
		super();
	}

	override writeTextAtomic(fpath: string, content: string, options?: WriteTextAtomicOptions): Promise<void> {
		if (!this.refusal && path.dirname(fpath) === this.dir) {
			this.refusal = new SessionLockError(fpath, "another writer holds the publish lock");
			return Promise.reject(this.refusal);
		}
		return super.writeTextAtomic(fpath, content, options);
	}
}

/** The native module a lock-holding child process imports, by its absolute path. */
const NATIVES_ENTRY = Bun.resolveSync("@oh-my-pi/pi-natives", import.meta.dir);

/**
 * Another process that holds `file`'s publish lock (the OS gate `.<name>.lock.os`, which file storage takes first)
 * for `holdMs` after it reports holding it. The child gets no OMP_* or PI_* variable: no omp configuration reaches it.
 */
async function holdPublishLockElsewhere(file: string, holdMs: number): Promise<Subprocess> {
	const gate = path.join(path.dirname(file), `.${path.basename(file)}.lock.os`);
	const source = [
		`import { FileLock } from ${JSON.stringify(NATIVES_ENTRY)};`,
		`const gate = FileLock.tryAcquire(${JSON.stringify(gate)});`,
		`if (!gate.acquired) { console.log("busy"); process.exit(1); }`,
		`console.log("held");`,
		`await Bun.sleep(${holdMs});`,
		`gate.release();`,
	].join("\n");
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(OMP_|PI_)/.test(key)));
	const child = Bun.spawn([process.execPath, "-e", source], { env, stdout: "pipe", stderr: "inherit" });
	const reader = (child.stdout as ReadableStream<Uint8Array>).getReader();
	const said = new TextDecoder().decode((await reader.read()).value);
	reader.releaseLock();
	if (!said.includes("held")) {
		child.kill();
		throw new Error(`The lock holder did not take the lock: ${said}`);
	}
	return child;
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
		vi.restoreAllMocks();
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

	it("moves the session after more than one try while another process holds its publish lock past one wait", async () => {
		setDefaultSessionStorage(new FileSessionStorage());
		const tries = vi.spyOn(FileSessionStorage.prototype, "rename");
		const holder = await holdPublishLockElsewhere(sessionFile, 1500);
		// A real interval: what it shows is whether the real event loop ran while the move waited for another
		// process, which fake timers cannot.
		let ticks = 0;
		const ticker = setInterval(() => ticks++, 10);
		try {
			const manager = await SessionManager.openRelocated(sessionFile, goneCwd, cwd);
			clearInterval(ticker);
			try {
				const moved = manager.getSessionFile();
				if (!moved) throw new Error("Expected the moved session file");
				expect(tries.mock.calls.length).toBeGreaterThan(1);
				expect({
					dir: path.dirname(moved),
					headerCwd: await headerCwd(moved),
					sourceLeft: fs.existsSync(sessionFile),
				}).toEqual({
					dir: SessionManager.getDefaultSessionDir(cwd),
					headerCwd: path.resolve(cwd),
					sourceLeft: false,
				});
				// Each refused try blocked the loop for the storage's 500 ms lock wait; the wait after it left the loop
				// free about as long.
				expect(ticks).toBeGreaterThanOrEqual(10);
			} finally {
				await manager.close();
			}
		} finally {
			clearInterval(ticker);
			holder.kill();
			await holder.exited;
		}
	}, 15_000);

	it("hands a lock refusal that comes after the journal moved to the caller, with no other try", async () => {
		const storage = new LockedDestinationStorage(SessionManager.getDefaultSessionDir(cwd));
		setDefaultSessionStorage(storage);
		const moves = vi.spyOn(SessionManager.prototype, "moveTo");

		const outcome = await SessionManager.openRelocated(sessionFile, goneCwd, cwd).then(
			manager => manager.close().then(() => "returned a manager"),
			(error: unknown) => error,
		);

		expect(storage.refusal).toBeInstanceOf(SessionLockError);
		expect(outcome).toBe(storage.refusal);
		expect(moves).toHaveBeenCalledTimes(1);
		expect(fs.existsSync(sessionFile)).toBe(false);
	});
});
