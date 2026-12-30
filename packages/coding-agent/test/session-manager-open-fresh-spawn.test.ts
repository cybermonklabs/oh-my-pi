/**
 * The open of a path its caller made for a session that starts now (`fresh`: a spawned subagent's
 * transcript, whose id was allocated against the ids in its parent's artifacts directory, which the
 * store has loaded) reads nothing of that path and does not wait for its header to be stored. The
 * header is written as the session's later entries are: queued, the transcript's first record after
 * its title slot, and no entry lands before it. A header write that fails is reported as a
 * persistence error and sent again by a later write; it never fails the open. A resume
 * (`throwIfMissing`), a path the store holds a session at, and a path the store has not loaded open
 * as they always have. A transcript another session wrote at that path is never written over: the
 * session goes on in a sibling, under `OMP_SESSION_EXCLUSIVE=1` as well.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { SubagentSpendTracker } from "@oh-my-pi/pi-coding-agent/modes/subagent-spend-tracker";
import { artifactsCopyPending, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	CarriedDestination,
	carriedJournalStamp,
	readCarriedBody,
} from "@oh-my-pi/pi-coding-agent/session/session-transcript-tree";
import {
	FileSessionStorage,
	SessionLockError,
	SessionWriteConflictError,
	type SessionStorage,
	type SessionStorageWriteOptions,
	type WriteTextAtomicOptions,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { collectSubSessions } from "@oh-my-pi/pi-coding-agent/session/sub-sessions";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { PathWatchingSqlClient } from "./helpers/path-watching-sql-client";
import {
	assistant,
	heldIds,
	installFullDisk,
	nextTurn,
	RefusingSqlClient,
	storedIds,
	storedSqlContent,
} from "./helpers/refusing-session-stores";

const tempDirs: TempDir[] = [];
const ends: Array<() => Promise<void>> = [];

afterEach(async () => {
	vi.restoreAllMocks();
	delete process.env.OMP_SESSION_EXCLUSIVE;
	for (const end of ends.splice(0)) await end();
	for (const dir of tempDirs.splice(0)) dir.removeSync();
});

function tempDir(): TempDir {
	const dir = TempDir.createSync("@pi-open-fresh-spawn-");
	tempDirs.push(dir);
	return dir;
}

/** A parent session's transcript and the path of a new subagent's beside it, as the task executor names them. */
function spawnPaths(root: string): { parentFile: string; childFile: string } {
	const parentFile = path.join(root, "sessions", "parent.jsonl");
	return { parentFile, childFile: path.join(parentFile.slice(0, -".jsonl".length), "Child.jsonl") };
}

/** The open the task executor makes for a subagent it spawns. */
function openFresh(
	childFile: string,
	parentFile: string,
	cwd: string,
	storage: SessionStorage,
): Promise<SessionManager> {
	return SessionManager.open(childFile, undefined, storage, {
		initialCwd: cwd,
		parentSession: parentFile,
		suppressBreadcrumb: true,
		fresh: true,
	});
}

/** The transcript at `file`, read by a store of its own on the same SQLite database. */
async function storedSqlite(database: string, file: string): Promise<string> {
	const client = new SQL(`sqlite:${database}`);
	try {
		const reader = await SqlSessionStorage.create({ client });
		return (await reader.exists(file)) ? await reader.readText(file) : "";
	} finally {
		await client.end();
	}
}

/**
 * A SQL store over `database` whose view of the child's directory is loaded and empty, as the id
 * allocator leaves it before a spawn (AgentOutputManager scans that directory).
 */
async function storeWithLoadedDir(
	database: string,
	childFile: string,
	watch?: PathWatchingSqlClient,
): Promise<SqlSessionStorage> {
	const client = watch ?? new SQL(`sqlite:${database}`);
	const storage = await SqlSessionStorage.create({ client, claims: true });
	await storage.load({ dirs: [path.dirname(childFile)] });
	return storage;
}

/** How many fresh opens took the fast path and how many read the path instead, since `before`. */
function freshOpensSince(before: { fresh: number; read: number }): { fresh: number; read: number } {
	return {
		fresh: SessionManager.freshOpens.fresh - before.fresh,
		read: SessionManager.freshOpens.read - before.read,
	};
}

function freshOpensNow(): { fresh: number; read: number } {
	return { fresh: SessionManager.freshOpens.fresh, read: SessionManager.freshOpens.read };
}

/**
 * Resolves once `manager` writes at another path than `from`: the move a refused first write makes. It waits on
 * the manager's own notice, not on a count of event-loop turns, which pass while a write waits on storage.
 */
function movedOff(manager: SessionManager, from: string): Promise<string> {
	const { promise, resolve, reject } = Promise.withResolvers<string>();
	const settle = (): boolean => {
		const file = manager.getSessionFile();
		if (!file || file === from) return false;
		resolve(file);
		return true;
	};
	const unsubscribe = manager.onSessionFileChanged(() => {
		if (settle()) unsubscribe();
	});
	if (settle()) unsubscribe();
	// A real bound, so a move that never happens fails by name instead of running the suite's timeout out. The wait
	// is on the manager's own notice, which can only arrive after a store answers, so no fake clock can drive it.
	const bound = setTimeout(() => {
		unsubscribe();
		reject(new Error(`the session never moved off ${from}`));
	}, 20_000);
	return promise.finally(() => clearTimeout(bound));
}

describe("a fresh spawn's open", () => {
	it("on SQL storage reads nothing of the new path and returns while its header write is held", async () => {
		const dir = tempDir();
		const database = dir.join("sessions.sqlite");
		const { parentFile, childFile } = spawnPaths(dir.path());
		const client = new PathWatchingSqlClient(new SQL(`sqlite:${database}`), childFile);
		ends.push(() => client.end());
		const storage = await storeWithLoadedDir(database, childFile, client);
		const counted = freshOpensNow();
		const held = client.holdWrites();

		// The open waits for no read and no write: it returns before the store reaches the held header write,
		// which the open of a session that is no fresh spawn waits for.
		const opening = openFresh(childFile, parentFile, dir.path(), storage);
		let opened: SessionManager | undefined;
		try {
			const first = await Promise.race([opening.then(() => "opened" as const), held.then(() => "held" as const)]);
			expect({ first, reads: client.reads, stored: client.writesStored }).toEqual({
				first: "opened",
				reads: [],
				stored: 0,
			});
			opened = await opening;
			// Entries recorded while the header waits follow it, in order.
			opened.appendMessage({ role: "user", content: "the task", timestamp: Date.now() });
			opened.appendMessage(assistant("the first answer"));
			await held;
			expect(client.writesStored).toBe(0);
		} finally {
			client.releaseWrites();
		}
		opened ??= await opening;
		const manager = opened;
		ends.unshift(() => manager.close());
		await manager.flush();
		await storage.drain();
		const stored = await storedSqlite(database, childFile);
		expect(storedIds(stored)).toEqual(heldIds(manager));
		expect(stored.split("\n")[0]).toContain('"type":"title"');
		expect(JSON.parse(stored.split("\n")[1] as string)).toMatchObject({ type: "session", parentSession: parentFile });
		expect(manager.getSessionFile()).toBe(childFile);
		expect(freshOpensSince(counted)).toEqual({ fresh: 1, read: 0 });
	});

	it("on file storage reads nothing of the new path and returns while its header write is held", async () => {
		const dir = tempDir();
		const { parentFile, childFile } = spawnPaths(dir.path());
		const storage = new FileSessionStorage();
		const reads: string[] = [];
		for (const name of [
			"exists",
			"readText",
			"readTextSync",
			"readTextRangeSync",
			"readChunks",
			"scanLines",
		] as const) {
			const original = storage[name].bind(storage) as (...args: unknown[]) => unknown;
			vi.spyOn(storage, name).mockImplementation(((...args: unknown[]) => {
				if (args[0] === childFile) reads.push(name);
				return original(...args);
			}) as never);
		}
		const gate = Promise.withResolvers<void>();
		const reached = Promise.withResolvers<void>();
		const publish = storage.writeLinesAtomic.bind(storage);
		vi.spyOn(storage, "writeLinesAtomic").mockImplementation(
			async (fpath: string, lines: Iterable<string>, options?: WriteTextAtomicOptions) => {
				if (fpath === childFile) {
					reached.resolve();
					await gate.promise;
				}
				await publish(fpath, lines, options);
			},
		);
		const counted = freshOpensNow();

		const opening = openFresh(childFile, parentFile, dir.path(), storage);
		const first = await Promise.race([
			opening.then(() => "opened" as const),
			reached.promise.then(() => "held" as const),
		]);
		expect({ first, reads, exists: fs.existsSync(childFile) }).toEqual({ first: "opened", reads: [], exists: false });
		const manager = await opening;
		ends.push(() => manager.close());
		gate.resolve();
		await manager.flush();
		expect(storedIds(fs.readFileSync(childFile, "utf8"))).toEqual(heldIds(manager));
		expect(freshOpensSince(counted)).toEqual({ fresh: 1, read: 0 });
	});

	it("reports a header write the SQL store fails (42501, which is no refusal) and writes it once the store accepts", async () => {
		const dir = tempDir();
		const { parentFile, childFile } = spawnPaths(dir.path());
		const client = new RefusingSqlClient(new SQL("sqlite::memory:"));
		ends.push(() => client.end());
		const storage = await SqlSessionStorage.create({ client });
		await storage.load({ dirs: [path.dirname(childFile)] });
		client.refusal = "permission";

		// The open returns: the failed header write is a persistence error the session reports and retries. The
		// store holds the client's error under its code alone (SqlDriverError), never the server's own text.
		const manager = await openFresh(childFile, parentFile, dir.path(), storage);
		ends.unshift(() => manager.close());
		await expect(manager.flush()).rejects.toThrow("SQL client error ERR_POSTGRES_SERVER_ERROR 42501");
		expect(await storedSqlContent(client, childFile)).toBe("");

		client.refusal = undefined;
		manager.appendMessage({ role: "user", content: "the task", timestamp: Date.now() });
		manager.appendMessage(assistant("written"));
		await manager.flush();
		await storage.drain();
		expect(storedIds(await storedSqlContent(client, childFile))).toEqual(heldIds(manager));
	});

	it("reports a header write the file store fails (a held publish lock) and writes it with the next append", async () => {
		const dir = tempDir();
		const { parentFile, childFile } = spawnPaths(dir.path());
		const disk = installFullDisk(fpath => fpath === childFile);
		disk.dirs = false;
		disk.error = () => new SessionLockError(childFile, "another writer holds the publish lock");

		const manager = await openFresh(childFile, parentFile, dir.path(), new FileSessionStorage());
		ends.push(() => manager.close());
		await expect(manager.flush()).rejects.toBeInstanceOf(SessionLockError);
		expect(fs.existsSync(childFile)).toBe(false);

		disk.full = false;
		manager.appendMessage(assistant("written"));
		await manager.flush();
		expect(storedIds(fs.readFileSync(childFile, "utf8"))).toEqual(heldIds(manager));
	});

	it("is never a resume: with throwIfMissing a missing path still rejects", async () => {
		const dir = tempDir();
		const { parentFile, childFile } = spawnPaths(dir.path());
		await expect(
			SessionManager.open(childFile, undefined, new FileSessionStorage(), {
				parentSession: parentFile,
				throwIfMissing: true,
				fresh: true,
			}),
		).rejects.toThrow();
		expect(fs.existsSync(childFile)).toBe(false);
	});

	it("opens a path the file store holds a session at as before: it reads it and resumes it", async () => {
		const dir = tempDir();
		const { parentFile, childFile } = spawnPaths(dir.path());
		const existing = SessionManager.create(dir.path(), path.dirname(childFile));
		existing.appendMessage({ role: "user", content: "an earlier question", timestamp: Date.now() });
		existing.appendMessage(assistant("an earlier answer"));
		await existing.flush();
		fs.renameSync(existing.getSessionFile() as string, childFile);
		const ids = heldIds(existing);
		await existing.close();
		const before = fs.readFileSync(childFile, "utf8");
		const counted = freshOpensNow();

		const manager = await openFresh(childFile, parentFile, dir.path(), new FileSessionStorage());
		ends.push(() => manager.close());
		expect(heldIds(manager)).toEqual(ids);
		expect(fs.readFileSync(childFile, "utf8")).toBe(before);
		expect(freshOpensSince(counted)).toEqual({ fresh: 0, read: 1 });
	});

	it("opens a path the SQL store holds a session at as before: it reads it and resumes it", async () => {
		const dir = tempDir();
		const database = dir.join("sessions.sqlite");
		const { parentFile, childFile } = spawnPaths(dir.path());
		const client = new SQL(`sqlite:${database}`);
		ends.push(() => client.end());
		const storage = await storeWithLoadedDir(database, childFile, client as unknown as PathWatchingSqlClient);
		const existing = await openFresh(childFile, parentFile, dir.path(), storage);
		existing.appendMessage(assistant("an earlier answer"));
		await existing.flush();
		await storage.drain();
		const ids = heldIds(existing);
		await existing.close();
		const counted = freshOpensNow();

		const manager = await openFresh(childFile, parentFile, dir.path(), storage);
		ends.unshift(() => manager.close());
		expect(heldIds(manager)).toEqual(ids);
		expect(freshOpensSince(counted)).toEqual({ fresh: 0, read: 1 });
	});

	it("opens a path the store has not loaded as before: it reads it", async () => {
		const dir = tempDir();
		const database = dir.join("sessions.sqlite");
		const { parentFile, childFile } = spawnPaths(dir.path());
		const client = new SQL(`sqlite:${database}`);
		ends.push(() => client.end());
		const storage = await SqlSessionStorage.create({ client, claims: true });
		const counted = freshOpensNow();

		const manager = await openFresh(childFile, parentFile, dir.path(), storage);
		ends.unshift(() => manager.close());
		manager.appendMessage(assistant("an answer"));
		await manager.flush();
		await storage.drain();
		expect(storedIds(await storedSqlite(database, childFile))).toEqual(heldIds(manager));
		expect(freshOpensSince(counted)).toEqual({ fresh: 0, read: 1 });
	});

	for (const exclusive of [false, true]) {
		it(`leaves untouched a transcript another session wrote at the path after the view was loaded${exclusive ? " (OMP_SESSION_EXCLUSIVE=1)" : ""}`, async () => {
			const dir = tempDir();
			const database = dir.join("sessions.sqlite");
			const { parentFile, childFile } = spawnPaths(dir.path());
			// This store's view of the directory is loaded and empty, as the id allocator leaves it.
			const oursClient = new SQL(`sqlite:${database}`);
			ends.push(() => oursClient.end());
			const oursStorage = await storeWithLoadedDir(
				database,
				childFile,
				oursClient as unknown as PathWatchingSqlClient,
			);

			// Another process's store writes a session at that path afterwards.
			const theirsClient = new SQL(`sqlite:${database}`);
			ends.unshift(() => theirsClient.end());
			const theirsStorage = await SqlSessionStorage.create({ client: theirsClient, claims: true });
			const theirs = await SessionManager.open(childFile, undefined, theirsStorage, {
				initialCwd: dir.path(),
				parentSession: parentFile,
				suppressBreadcrumb: true,
			});
			theirs.appendMessage(assistant("the other writer's answer"));
			await theirs.flush();
			await theirsStorage.drain();
			await theirs.close();
			const stored = await storedSqlite(database, childFile);
			expect(storedIds(stored)).toHaveLength(2);

			if (exclusive) process.env.OMP_SESSION_EXCLUSIVE = "1";
			const ours = await openFresh(childFile, parentFile, dir.path(), oursStorage);
			ends.unshift(() => ours.close());
			const notices: string[] = [];
			ours.onPersistenceNotice(notice => notices.push(notice.reason));
			const failures: string[] = [];
			ours.onPersistenceError(error => failures.push(error.message));
			ours.appendMessage(assistant("our answer"));
			await movedOff(ours, childFile);
			await ours.flush();
			await oursStorage.drain();

			expect(await storedSqlite(database, childFile)).toBe(stored);
			const oursFile = ours.getSessionFile() as string;
			expect(path.dirname(oursFile)).toBe(path.dirname(childFile));
			expect(storedIds(await storedSqlite(database, oursFile))).toEqual(heldIds(ours));
			// The path is another live session's (its claim), or holds its stored transcript: either way this
			// session goes on beside it and writes nothing there.
			expect(notices.some(reason => reason === "replaced" || reason === "open-elsewhere")).toBe(true);
			// Nothing of this session was lost, so nothing reports a failure, the first write begun at the path included.
			expect(failures).toEqual([]);
		});
	}

	it("moves to a sibling when the first write is refused because a transcript is there (a store with no claims)", async () => {
		const dir = tempDir();
		const database = dir.join("sessions.sqlite");
		const { parentFile, childFile } = spawnPaths(dir.path());
		// No claims: nothing fences the path by a lease, so only the first write's own rule ("this path must hold
		// nothing") can refuse it.
		const oursClient = new SQL(`sqlite:${database}`);
		ends.push(() => oursClient.end());
		const oursStorage = await SqlSessionStorage.create({ client: oursClient });
		await oursStorage.load({ dirs: [path.dirname(childFile)] });

		const theirsClient = new SQL(`sqlite:${database}`);
		ends.unshift(() => theirsClient.end());
		const theirsStorage = await SqlSessionStorage.create({ client: theirsClient });
		const theirs = await SessionManager.open(childFile, undefined, theirsStorage, {
			initialCwd: dir.path(),
			parentSession: parentFile,
			suppressBreadcrumb: true,
		});
		theirs.appendMessage(assistant("the other writer's answer"));
		await theirs.flush();
		await theirsStorage.drain();
		await theirs.close();
		const stored = await storedSqlite(database, childFile);
		expect(storedIds(stored)).toHaveLength(2);

		const ours = await openFresh(childFile, parentFile, dir.path(), oursStorage);
		ends.unshift(() => ours.close());
		expect(ours.getSessionFile()).toBe(childFile);
		ours.appendMessage(assistant("our answer"));
		await movedOff(ours, childFile);
		await ours.flush();
		await oursStorage.drain();

		expect(await storedSqlite(database, childFile)).toBe(stored);
		const oursFile = ours.getSessionFile() as string;
		expect(path.dirname(oursFile)).toBe(path.dirname(childFile));
		expect(storedIds(await storedSqlite(database, oursFile))).toEqual(heldIds(ours));
	});

	it("carries a header change made while the header write is held (an added workspace root)", async () => {
		const dir = tempDir();
		const database = dir.join("sessions.sqlite");
		const { parentFile, childFile } = spawnPaths(dir.path());
		const client = new PathWatchingSqlClient(new SQL(`sqlite:${database}`), childFile);
		ends.push(() => client.end());
		const storage = await storeWithLoadedDir(database, childFile, client);
		const extra = dir.join("extra");
		fs.mkdirSync(extra, { recursive: true });

		const held = client.holdWrites();
		const manager = await openFresh(childFile, parentFile, dir.path(), storage);
		ends.unshift(() => manager.close());
		await held;
		// The write has serialized its body: a root added now must still reach the stored header.
		const setting = manager.setAdditionalDirectories([extra]);
		for (let turn = 0; turn < 50; turn++) await nextTurn();
		let settled = false;
		void setting.then(() => {
			settled = true;
		});
		await nextTurn();
		expect(settled).toBe(true);
		client.releaseWrites();
		await setting;
		await manager.flush();
		await storage.drain();
		const stored = await storedSqlite(database, childFile);
		expect(JSON.parse(stored.split("\n")[1] as string)).toMatchObject({ additionalDirectories: [extra] });
	});

	it("moves a sealed session off a path another session took, and keeps its entries (disposal)", async () => {
		const dir = tempDir();
		const database = dir.join("sessions.sqlite");
		const { parentFile, childFile } = spawnPaths(dir.path());
		const oursClient = new SQL(`sqlite:${database}`);
		ends.push(() => oursClient.end());
		const oursStorage = await SqlSessionStorage.create({ client: oursClient });
		// The view of the directory is loaded and empty, as the id allocator leaves it.
		await oursStorage.load({ dirs: [path.dirname(childFile)] });

		// Another session writes a transcript at that path.
		const theirsClient = new SQL(`sqlite:${database}`);
		ends.unshift(() => theirsClient.end());
		const theirsStorage = await SqlSessionStorage.create({ client: theirsClient });
		const theirs = await SessionManager.open(childFile, undefined, theirsStorage, {
			initialCwd: dir.path(),
			parentSession: parentFile,
			suppressBreadcrumb: true,
		});
		theirs.appendMessage(assistant("the other writer's answer"));
		await theirs.flush();
		await theirsStorage.drain();
		await theirs.close();
		const stored = await storedSqlite(database, childFile);

		// This session starts there, records an entry, and is sealed before its first write ran (a disposal):
		// the close meets the refusal, moves to a sibling, and publishes the transcript there.
		const ours = await openFresh(childFile, parentFile, dir.path(), oursStorage);
		ours.appendMessage(assistant("our answer"));
		ours.seal();
		await ours.close();
		await oursStorage.drain();
		expect(await storedSqlite(database, childFile)).toBe(stored);
		const oursFile = ours.getSessionFile() as string;
		expect(oursFile).not.toBe(childFile);
		expect(storedIds(await storedSqlite(database, oursFile))).toEqual(heldIds(ours));
	});

	it("copies no foreign transcript into the sibling it moves to", async () => {
		const dir = tempDir();
		const { parentFile, childFile } = spawnPaths(dir.path());
		const storage = new FileSessionStorage();
		fs.mkdirSync(path.dirname(childFile), { recursive: true });
		const nestedDir = childFile.slice(0, -".jsonl".length);
		const nested = path.join(nestedDir, "TheirChild.jsonl");
		const theirs = `${JSON.stringify({ type: "session", version: 3, id: "their-session", timestamp: new Date().toISOString(), cwd: dir.path() })}\n`;
		// Another session writes the path, with a nested transcript of its own, between this open and its first write.
		const land = (fpath: string): void => {
			if (fpath !== childFile || fs.existsSync(childFile)) return;
			fs.writeFileSync(childFile, theirs);
			fs.mkdirSync(nestedDir, { recursive: true });
			fs.writeFileSync(nested, theirs);
		};
		const publishAtomic = storage.writeLinesAtomic.bind(storage);
		vi.spyOn(storage, "writeLinesAtomic").mockImplementation(
			async (fpath: string, lines: Iterable<string>, options?: WriteTextAtomicOptions) => {
				land(fpath);
				await publishAtomic(fpath, lines, options);
			},
		);
		const publishSync = storage.writeLinesSync.bind(storage);
		vi.spyOn(storage, "writeLinesSync").mockImplementation(
			(fpath: string, lines: Iterable<string>, options?: SessionStorageWriteOptions) => {
				land(fpath);
				publishSync(fpath, lines, options);
			},
		);

		const ours = await openFresh(childFile, parentFile, dir.path(), storage);
		ends.push(() => ours.close());
		ours.appendMessage(assistant("our answer"));
		await movedOff(ours, childFile);
		await ours.flush();
		const oursFile = ours.getSessionFile() as string;
		const oursDir = oursFile.slice(0, -".jsonl".length);
		expect(fs.readFileSync(childFile, "utf8")).toBe(theirs);
		expect(fs.existsSync(path.join(oursDir, "TheirChild.jsonl"))).toBe(false);
		expect(fs.existsSync(nested)).toBe(true);
		expect(storedIds(fs.readFileSync(oursFile, "utf8"))).toEqual(heldIds(ours));
	});

	it("keeps header changes acknowledged while the first write was unconfirmed, through a seal and close", async () => {
		const dir = tempDir();
		const database = dir.join("sessions.sqlite");
		const { parentFile, childFile } = spawnPaths(dir.path());
		const client = new PathWatchingSqlClient(new SQL(`sqlite:${database}`), childFile);
		ends.push(() => client.end());
		const storage = await storeWithLoadedDir(database, childFile, client);
		const extraDir = tempDir();
		const extra = extraDir.path();

		const held = client.holdWrites();
		const manager = await openFresh(childFile, parentFile, dir.path(), storage);
		await held;
		const changes = Promise.all([
			manager.setAdditionalDirectories([extra]),
			manager.setTaskPromptCacheKey("cache-key"),
		]);
		client.releaseWrites();
		await changes;
		manager.seal();
		await manager.close();
		await storage.drain();
		const stored = await storedSqlite(database, childFile);
		expect(JSON.parse(stored.split("\n")[1] as string)).toMatchObject({
			additionalDirectories: [extra],
			taskPromptCacheKey: "cache-key",
		});
	});

	it("opens a relative key as before, whatever the store's view holds", async () => {
		const dir = tempDir();
		const database = dir.join("sessions.sqlite");
		const { parentFile } = spawnPaths(dir.path());
		const relativeChild = path.join(
			path.relative(process.cwd(), parentFile.slice(0, -".jsonl".length)),
			"Child.jsonl",
		);
		const client = new SQL(`sqlite:${database}`);
		ends.push(() => client.end());
		const storage = await SqlSessionStorage.create({ client });
		await storage.load({ dirs: [path.dirname(path.resolve(relativeChild))] });
		const counted = freshOpensNow();

		const manager = await openFresh(relativeChild, parentFile, dir.path(), storage);
		ends.unshift(() => manager.close());
		expect(freshOpensSince(counted)).toEqual({ fresh: 0, read: 1 });
	});

	/** A session that collides once, flushes to its sibling, and then grows a child and a grandchild at the path it left. */
	async function movedWithLateDescendants(
		dir: TempDir,
		storage: FileSessionStorage,
	): Promise<{
		ours: SessionManager;
		childFile: string;
		sibling: string;
		ownChildFile: string;
		ownChildIds: string[];
		ownGrandIds: string[];
	}> {
		const { parentFile, childFile } = spawnPaths(dir.path());
		fs.mkdirSync(path.dirname(childFile), { recursive: true });
		const theirs = `${JSON.stringify({ type: "session", version: 3, id: "their-session", timestamp: new Date().toISOString(), cwd: dir.path() })}\n`;
		const land = (fpath: string): void => {
			if (fpath === childFile && !fs.existsSync(childFile)) fs.writeFileSync(childFile, theirs);
		};
		const publishAtomic = storage.writeLinesAtomic.bind(storage);
		vi.spyOn(storage, "writeLinesAtomic").mockImplementation(
			async (fpath: string, lines: Iterable<string>, options?: WriteTextAtomicOptions) => {
				land(fpath);
				await publishAtomic(fpath, lines, options);
			},
		);
		const publishSync = storage.writeLinesSync.bind(storage);
		vi.spyOn(storage, "writeLinesSync").mockImplementation(
			(fpath: string, lines: Iterable<string>, options?: SessionStorageWriteOptions) => {
				land(fpath);
				publishSync(fpath, lines, options);
			},
		);

		const ours = await openFresh(childFile, parentFile, dir.path(), storage);
		ends.push(() => ours.close());
		ours.appendMessage(assistant("our answer"));
		const sibling = await movedOff(ours, childFile);
		await ours.flush();

		const ownChildFile = path.join(childFile.slice(0, -".jsonl".length), "OurChild.jsonl");
		const ownNested = await SessionManager.open(ownChildFile, undefined, storage, {
			initialCwd: dir.path(),
			parentSession: childFile,
			suppressBreadcrumb: true,
		});
		ownNested.appendMessage(assistant("the nested answer"));
		await ownNested.flush();
		const ownChildIds = heldIds(ownNested);
		const ownGrand = await SessionManager.open(
			path.join(ownChildFile.slice(0, -".jsonl".length), "OurGrand.jsonl"),
			undefined,
			storage,
			{ initialCwd: dir.path(), parentSession: ownChildFile, suppressBreadcrumb: true },
		);
		ownGrand.appendMessage(assistant("the grandchild's answer"));
		await ownGrand.flush();
		const ownGrandIds = heldIds(ownGrand);
		await ownGrand.close();
		await ownNested.close();
		return { ours, childFile, sibling, ownChildFile, ownChildIds, ownGrandIds };
	}

	it("drops its carries when the journal it is reloaded from is an independent copy", async () => {
		const dir = tempDir();
		const storage = new FileSessionStorage();
		const { ours, sibling, childFile } = await movedWithLateDescendants(dir, storage);

		// A copy of this journal's transcript at another path: same header, same id, another session's file.
		const copyFile = dir.join("copy-of-the-journal.jsonl");
		fs.copyFileSync(sibling, copyFile);
		await ours.setSessionFile(copyFile);

		// A descendant of the path the journal left, published after the switch to that copy.
		const liveFile = path.join(childFile.slice(0, -".jsonl".length), "Live.jsonl");
		const live = await SessionManager.open(liveFile, undefined, storage, {
			initialCwd: dir.path(),
			parentSession: childFile,
			suppressBreadcrumb: true,
		});
		live.appendMessage(assistant("a child of the path that was left"));
		await live.flush();
		await live.close();

		ours.appendMessage(assistant("an answer in the copy"));
		await ours.flush();
		const copyDir = copyFile.slice(0, -".jsonl".length);
		expect({
			plantedInTheCopy: fs.existsSync(path.join(copyDir, "Live.jsonl")),
			stillAtTheLeftPath: fs.existsSync(liveFile),
		}).toEqual({ plantedInTheCopy: false, stillAtTheLeftPath: true });
	});

	it("plants nothing of one journal in another that moves after it was switched to (probe E)", async () => {
		const dir = tempDir();
		const storage = new FileSessionStorage();
		const { ours, childFile } = await movedWithLateDescendants(dir, storage);

		// Another stored journal, switched into with no flush in between, so the pending carries survive.
		const other = SessionManager.create(dir.path(), dir.join("other"), storage, { suppressBreadcrumb: true });
		other.appendMessage(assistant("the other journal's own answer"));
		await other.flush();
		const otherFile = other.getSessionFile() as string;
		const otherBytes = fs.readFileSync(otherFile, "utf8");
		await other.close();
		await ours.setSessionFile(otherFile);

		// A descendant of the path the first journal left, published after the switch.
		const liveFile = path.join(childFile.slice(0, -".jsonl".length), "Live.jsonl");
		const live = await SessionManager.open(liveFile, undefined, storage, {
			initialCwd: dir.path(),
			parentSession: childFile,
			suppressBreadcrumb: true,
		});
		live.appendMessage(assistant("a child of the path that was left"));
		await live.flush();
		await live.close();

		// The journal that was switched to now moves for a reason of its own: its new id must not adopt the carries.
		fs.writeFileSync(
			otherFile,
			`${JSON.stringify({ type: "session", version: 3, id: "a-third-writer", timestamp: new Date().toISOString(), cwd: dir.path() })}\n`,
		);
		ours.appendMessage(assistant("an answer in the other journal"));
		const sibling = await movedOff(ours, otherFile);
		await ours.flush();

		expect({
			plantedInTheSibling: fs.existsSync(path.join(sibling.slice(0, -".jsonl".length), "Live.jsonl")),
			stillAtTheLeftPath: fs.existsSync(liveFile),
			otherUntouched: fs.readFileSync(otherFile, "utf8").includes("a-third-writer"),
		}).toEqual({ plantedInTheSibling: false, stillAtTheLeftPath: true, otherUntouched: true });
		void otherBytes;
	});

	it("carries a final record that is complete but unterminated, and terminates the copy", async () => {
		const dir = tempDir();
		const storage = new FileSessionStorage();
		const { ours, sibling, ownChildFile } = await movedWithLateDescendants(dir, storage);
		await ours.flush();
		const carried = path.join(sibling.slice(0, -".jsonl".length), "OurChild.jsonl");

		// A whole record with no terminal newline: a load reads it, so the carry must carry it.
		const record = JSON.stringify({
			type: "message",
			message: { role: "user", content: "the unterminated last turn" },
		});
		fs.appendFileSync(ownChildFile, record);
		ours.appendMessage(assistant("a later answer"));
		await ours.flush();
		expect(fs.readFileSync(carried, "utf8")).toBe(`${fs.readFileSync(ownChildFile, "utf8")}\n`);

		// A load of the source holds that record, which is why dropping it would lose an entry.
		const reader = await SessionManager.open(ownChildFile, undefined, storage, { throwIfMissing: true });
		ends.push(() => reader.close());
		expect(JSON.stringify(reader.getEntries())).toContain("the unterminated last turn");

		// And the copy is a file a writer can append to: the next acknowledged append is a record of its own, and
		// a reopen reads both, which an unterminated copy would have joined into one malformed line.
		const resumed = await SessionManager.open(carried, undefined, storage, { throwIfMissing: true });
		resumed.appendMessage(assistant("a turn appended to the copy"));
		await resumed.flush();
		await resumed.close();
		const reopened = await SessionManager.open(carried, undefined, storage, { throwIfMissing: true });
		ends.unshift(() => reopened.close());
		const text = JSON.stringify(reopened.getEntries());
		expect({
			unterminated: text.includes("the unterminated last turn"),
			appended: text.includes("a turn appended to the copy"),
			malformed: fs
				.readFileSync(carried, "utf8")
				.split("\n")
				.filter(line => line.trim().length > 0)
				.some(line => {
					try {
						JSON.parse(line);
						return false;
					} catch {
						return true;
					}
				}),
		}).toEqual({ unterminated: true, appended: true, malformed: false });
	});

	it("carries the rest of a subtree when one transcript cannot be read", async () => {
		const dir = tempDir();
		const storage = new FileSessionStorage();
		const { ours, childFile } = await movedWithLateDescendants(dir, storage);

		// A second child of the path that was left, beside the one the helper made.
		const otherChild = path.join(childFile.slice(0, -".jsonl".length), "OtherChild.jsonl");
		const other = await SessionManager.open(otherChild, undefined, storage, {
			initialCwd: dir.path(),
			parentSession: childFile,
			suppressBreadcrumb: true,
		});
		other.appendMessage(assistant("the other child's answer"));
		await other.flush();
		const otherIds = heldIds(other);
		await other.close();

		// One of them cannot be read, and not because it is gone: the pass must still carry the others.
		const readText = storage.readText.bind(storage);
		vi.spyOn(storage, "readText").mockImplementation(async (fpath: string) => {
			if (fpath.endsWith("OurChild.jsonl")) {
				throw Object.assign(new Error("EACCES: permission denied, open"), { code: "EACCES" });
			}
			return readText(fpath);
		});

		ours.appendMessage(assistant("a later answer"));
		await ours.flush();
		const oursDir = (ours.getSessionFile() as string).slice(0, -".jsonl".length);
		expect({
			other: fs.existsSync(path.join(oursDir, "OtherChild.jsonl"))
				? storedIds(fs.readFileSync(path.join(oursDir, "OtherChild.jsonl"), "utf8"))
				: [],
			unreadable: fs.existsSync(path.join(oursDir, "OurChild.jsonl")),
		}).toEqual({ other: otherIds, unreadable: false });
	});

	it("keeps a cooperating writer's same-length replacement at a carried destination", async () => {
		const dir = tempDir();
		const storage = new FileSessionStorage();
		const { ours, sibling, ownChildFile } = await movedWithLateDescendants(dir, storage);
		await ours.flush();
		const carried = path.join(sibling.slice(0, -".jsonl".length), "OurChild.jsonl");
		const mine = fs.readFileSync(carried, "utf8");

		const theirs = new FileSessionStorage();
		const replacement = mine.replace("the nested answer", "a foreign answer!");
		expect(replacement).not.toBe(mine);
		expect(Buffer.byteLength(replacement)).toBe(Buffer.byteLength(mine));
		await theirs.writeTextAtomic(carried, replacement, { expectedSize: Buffer.byteLength(mine) });

		// A later source turn gives the carry a reason to update the copy.
		fs.appendFileSync(
			ownChildFile,
			`${JSON.stringify({ type: "message", message: { role: "user", content: "a turn after the stranger" } })}\n`,
		);
		ours.appendMessage(assistant("a later answer"));
		await ours.flush();
		expect(await theirs.readText(carried)).toBe(replacement);
	});

	it("leaves a child and its descendants at the source when the child's parent changes after the scan", async () => {
		const dir = tempDir();
		const storage = new FileSessionStorage();
		const { ours, sibling, childFile, ownChildFile } = await movedWithLateDescendants(dir, storage);
		const theirs = new FileSessionStorage();
		const original = await theirs.readText(ownChildFile);
		const replacement = original.replace(JSON.stringify(childFile), JSON.stringify(dir.join("unrelated.jsonl")));
		expect(replacement).not.toBe(original);
		const readText = storage.readText.bind(storage);
		let reads = 0;
		vi.spyOn(storage, "readText").mockImplementation(async key => {
			if (key === ownChildFile && ++reads === 2) {
				await theirs.writeTextAtomic(key, replacement, { expectedSize: Buffer.byteLength(original) });
			}
			return readText(key);
		});

		await ours.flush();

		const target = sibling.slice(0, -".jsonl".length);
		expect(await theirs.readText(ownChildFile)).toBe(replacement);
		expect(await theirs.exists(path.join(target, "OurChild.jsonl"))).toBe(false);
		expect(await theirs.exists(path.join(target, "OurChild", "OurGrand.jsonl"))).toBe(false);
	});

	it("carries a branch whose valid header follows a malformed record", async () => {
		const dir = tempDir();
		const storage = new FileSessionStorage();
		const { ours, sibling, ownChildFile } = await movedWithLateDescendants(dir, storage);
		const body = await storage.readText(ownChildFile);
		const titleEnd = body.indexOf("\n") + 1;
		const recoverable = `${body.slice(0, titleEnd)}malformed record\n${body.slice(titleEnd)}`;
		await storage.writeTextAtomic(ownChildFile, recoverable);
		const loaded = await SessionManager.open(ownChildFile, undefined, storage, { throwIfMissing: true });
		await loaded.close();

		await ours.flush();

		const target = sibling.slice(0, -".jsonl".length);
		expect(await storage.readText(path.join(target, "OurChild.jsonl"))).toBe(recoverable);
		expect(await storage.exists(path.join(target, "OurChild", "OurGrand.jsonl"))).toBe(true);
	});

	it("places no descendant under a destination of its own that another writer replaced", async () => {
		const dir = tempDir();
		const storage = new FileSessionStorage();
		const { ours, sibling, childFile, ownChildFile } = await movedWithLateDescendants(dir, storage);
		await ours.flush();
		const carried = path.join(sibling.slice(0, -".jsonl".length), "OurChild.jsonl");
		expect(fs.existsSync(carried)).toBe(true);

		// Another writer replaces the copy this carry made, while the source child does not change at all: a pass
		// that trusted "the source is unchanged" would place this child's children under that writer's transcript.
		const stranger = `${JSON.stringify({ type: "session", version: 3, id: "a-third-writer", timestamp: new Date().toISOString(), cwd: dir.path() })}\n`;
		fs.writeFileSync(carried, stranger);

		// A grandchild published at the source after that replacement.
		const lateGrand = path.join(ownChildFile.slice(0, -".jsonl".length), "LateGrand.jsonl");
		const late = await SessionManager.open(lateGrand, undefined, storage, {
			initialCwd: dir.path(),
			parentSession: ownChildFile,
			suppressBreadcrumb: true,
		});
		late.appendMessage(assistant("a grandchild published after the replacement"));
		await late.flush();
		await late.close();

		ours.appendMessage(assistant("a later answer"));
		await ours.flush();
		expect({
			strangerKept: fs.readFileSync(carried, "utf8"),
			grandUnderStranger: fs.existsSync(path.join(carried.slice(0, -".jsonl".length), "LateGrand.jsonl")),
			grandAtItsSource: fs.existsSync(lateGrand),
		}).toEqual({ strangerKept: stranger, grandUnderStranger: false, grandAtItsSource: true });
		void childFile;
	});

	for (const replaceAt of ["never", "parent publish", "grandchild publish"] as const) {
		it(`the export collector respects the carried parent's ownership (${replaceAt})`, async () => {
			const dir = tempDir();
			const storage = new FileSessionStorage();
			const other = new FileSessionStorage();
			const { ours, sibling, ownChildFile } = await movedWithLateDescendants(dir, storage);
			const parent = path.join(sibling.slice(0, -".jsonl".length), "OurChild.jsonl");
			const grandchild = path.join(parent.slice(0, -".jsonl".length), "OurGrand.jsonl");
			const source = path.join(ownChildFile.slice(0, -".jsonl".length), "OurGrand.jsonl");
			const original = await other.readText(ownChildFile);
			const originalGrandchild = await other.readText(source);
			const [, header] = original.split("\n");
			if (!header) throw new Error("Expected a child transcript header");
			const { id } = JSON.parse(header) as { id: string };
			const replacementId = (id.startsWith("f") ? "e" : "f") + id.slice(1);
			const replacement = original.replace(JSON.stringify(id), JSON.stringify(replacementId));
			expect(replacement).not.toBe(original);
			expect(Buffer.byteLength(replacement)).toBe(Buffer.byteLength(original));
			let replaced = false;
			const write = storage.writeTextAtomic.bind(storage);
			const spy = vi.spyOn(storage, "writeTextAtomic").mockImplementation(async (key, body, options) => {
				if (replaceAt === "parent publish" && key === parent) {
					await other.writeTextAtomic(parent, replacement, { expectedSize: null });
					replaced = true;
				}
				if (replaceAt === "grandchild publish" && key === grandchild) {
					expect(await other.readText(parent)).toBe(original);
					await other.writeTextAtomic(parent, replacement, { expectedSize: Buffer.byteLength(original) });
					replaced = true;
				}
				return write(key, body, options);
			});
			try {
				await ours.flush();
			} finally {
				spy.mockRestore();
			}

			expect(replaced).toBe(replaceAt !== "never");
			const expectedGrandchild = replaceAt === "never";
			const beforeClose = await collectSubSessions(parent, { storage: other });
			expect(JSON.stringify(beforeClose.OurGrand?.entries ?? []).includes("the grandchild's answer")).toBe(
				expectedGrandchild,
			);
			await ours.close();
			const afterClose = await collectSubSessions(parent, { storage: other });
			expect(JSON.stringify(afterClose.OurGrand?.entries ?? []).includes("the grandchild's answer")).toBe(
				expectedGrandchild,
			);
			expect(await other.readText(parent)).toBe(expectedGrandchild ? original : replacement);
			expect(await other.readText(source)).toBe(originalGrandchild);
		});
	}

	for (const replaceAt of ["never", "before carry with reload", "first child publish"] as const) {
		it(`the export collector attributes no original children to a replacement at the moved root (${replaceAt})`, async () => {
			const dir = tempDir();
			const storage = new FileSessionStorage();
			const other = new FileSessionStorage();
			const { ours, sibling, ownChildFile } = await movedWithLateDescendants(dir, storage);
			const childDestination = path.join(sibling.slice(0, -".jsonl".length), "OurChild.jsonl");
			const sourceGrandchild = path.join(ownChildFile.slice(0, -".jsonl".length), "OurGrand.jsonl");
			const root = await other.readText(sibling);
			const child = await other.readText(ownChildFile);
			const grandchild = await other.readText(sourceGrandchild);
			const id = ours.getSessionId();
			const replacementId = (id.startsWith("f") ? "e" : "f") + id.slice(1);
			const replacement = root.replace(JSON.stringify(id), JSON.stringify(replacementId));
			expect(replacement).not.toBe(root);
			expect(Buffer.byteLength(replacement)).toBe(Buffer.byteLength(root));
			expect(await collectSubSessions(sibling, { storage: other })).toEqual({});

			if (replaceAt === "before carry with reload") {
				await other.writeTextAtomic(sibling, replacement, { expectedSize: Buffer.byteLength(root) });
				await ours.setSessionFile(sibling);
				expect(ours.getSessionId()).toBe(replacementId);
			}
			let intercepted = 0;
			const write = storage.writeTextAtomic.bind(storage);
			const spy = vi.spyOn(storage, "writeTextAtomic").mockImplementation(async (key, content, options) => {
				if (key === childDestination && ++intercepted === 1 && replaceAt === "first child publish") {
					expect(await other.readText(sibling)).toBe(root);
					expect(await other.exists(childDestination)).toBe(false);
					await other.writeTextAtomic(sibling, replacement, { expectedSize: Buffer.byteLength(root) });
				}
				await write(key, content, options);
			});
			try {
				const expectedKeys = replaceAt === "never" ? ["OurChild", "OurChild/OurGrand"] : [];
				await ours.flush();
				expect(Object.keys(await collectSubSessions(sibling, { storage: other })).sort()).toEqual(expectedKeys);
				await ours.close();
				const after = await collectSubSessions(sibling, { storage: other });
				expect(Object.keys(after).sort()).toEqual(expectedKeys);
				expect(JSON.stringify(after).includes("the grandchild's answer")).toBe(replaceAt === "never");
				expect(intercepted > 0).toBe(replaceAt !== "before carry with reload");
				expect(await other.readText(sibling)).toBe(replaceAt === "never" ? root : replacement);
				expect(await other.readText(ownChildFile)).toBe(child);
				expect(await other.readText(sourceGrandchild)).toBe(grandchild);
			} finally {
				spy.mockRestore();
			}
		});
	}

	it("does not carry a transcript whose header skips the destination directory's parent", async () => {
		const dir = tempDir();
		const storage = new FileSessionStorage();
		const other = new FileSessionStorage();
		const { ours, childFile, sibling, ownChildFile } = await movedWithLateDescendants(dir, storage);
		const source = path.join(ownChildFile.slice(0, -".jsonl".length), "OurGrand.jsonl");
		const misplaced = (await storage.readText(source)).replace(
			JSON.stringify(ownChildFile),
			JSON.stringify(childFile),
		);
		await storage.writeTextAtomic(source, misplaced);

		const parent = path.join(sibling.slice(0, -".jsonl".length), "OurChild.jsonl");
		const foreign = `${JSON.stringify({ type: "session", version: 3, id: "foreign", timestamp: new Date().toISOString(), cwd: dir.path() })}\n`;
		await other.writeTextAtomic(parent, foreign, { expectedSize: null });
		await ours.flush();
		await ours.close();

		expect(Object.keys(await collectSubSessions(sibling, { storage: other }))).toEqual(["OurChild"]);
		expect(await other.readText(parent)).toBe(foreign);
		expect(await other.readText(source)).toBe(misplaced);
	});

	it("does not copy previously carried transcripts under an uncommitted second sibling", async () => {
		const dir = tempDir();
		const storage = new FileSessionStorage();
		const other = new FileSessionStorage();
		const { ours, sibling, ownChildFile } = await movedWithLateDescendants(dir, storage);
		await ours.flush();
		const stem = sibling.slice(0, -".jsonl".length);
		expect(Object.keys(await collectSubSessions(sibling, { storage: other })).sort()).toEqual([
			"OurChild",
			"OurChild/OurGrand",
		]);
		// Only the intermediate sibling's verified copies survive when the original tree is removed.
		await other.unlink(path.join(ownChildFile.slice(0, -".jsonl".length), "OurGrand.jsonl"));
		await other.unlink(ownChildFile);
		fs.writeFileSync(path.join(stem, "a-tool-artifact.log"), "the tool output");
		const foreign = `${JSON.stringify({ type: "session", version: 3, id: "foreign", timestamp: new Date().toISOString(), cwd: dir.path() })}\n`;
		await other.writeTextAtomic(sibling, foreign, { expectedSize: Buffer.byteLength(await other.readText(sibling)) });

		const firstWrite = Promise.withResolvers<string>();
		const releaseWrite = Promise.withResolvers<void>();
		const artifactsCopied = Promise.withResolvers<void>();
		let secondSibling: string | undefined;
		const writeSpy = vi.spyOn(storage, "writeLinesAtomic").mockImplementation(async (file, lines, options) => {
			if (file !== sibling && options?.expectedSize === null && secondSibling === undefined) {
				secondSibling = file;
				firstWrite.resolve(file);
				await releaseWrite.promise;
			}
			await FileSessionStorage.prototype.writeLinesAtomic.call(storage, file, lines, options);
		});
		const cp = fs.promises.cp.bind(fs.promises);
		const copySpy = vi.spyOn(fs.promises, "cp").mockImplementation(async (from, to, options) => {
			await cp(from, to, options);
			if (from === stem) artifactsCopied.resolve();
		});
		const moving = ours.setAdditionalDirectories([tempDir().path()]);
		try {
			const [file] = await Promise.all([firstWrite.promise, artifactsCopied.promise]);
			expect(await other.exists(file)).toBe(false);
			expect(fs.readFileSync(path.join(file.slice(0, -".jsonl".length), "a-tool-artifact.log"), "utf8")).toBe(
				"the tool output",
			);
			await other.writeTextAtomic(file, foreign, { expectedSize: null });
			expect(await collectSubSessions(file, { storage: other })).toEqual({});
			releaseWrite.resolve();
			await moving;
			await ours.close();
			expect(await other.readText(file)).toBe(foreign);
			expect(await collectSubSessions(file, { storage: other })).toEqual({});
			const final = ours.getSessionFile();
			if (!final) throw new Error("Expected the final sibling");
			expect(Object.keys(await collectSubSessions(final, { storage: other })).sort()).toEqual([
				"OurChild",
				"OurChild/OurGrand",
			]);
		} finally {
			releaseWrite.resolve();
			await moving.catch(() => undefined);
			copySpy.mockRestore();
			writeSpy.mockRestore();
		}
	});

	it("keeps a pending descendant carry when the journal moves to a new workspace", async () => {
		const dir = tempDir();
		const storage = new FileSessionStorage();
		const other = new FileSessionStorage();
		const { ours, sibling, ownChildFile } = await movedWithLateDescendants(dir, storage);
		expect(await collectSubSessions(sibling, { storage: other })).toEqual({});

		await ours.moveTo(tempDir().path(), tempDir().path());
		const moved = ours.getSessionFile();
		if (!moved) throw new Error("Expected the relocated journal");
		expect(moved).not.toBe(sibling);
		expect(Object.keys(await collectSubSessions(moved, { storage: other })).sort()).toEqual([
			"OurChild",
			"OurChild/OurGrand",
		]);

		const late = await SessionManager.open(
			path.join(ownChildFile.slice(0, -".jsonl".length), "LateGrand.jsonl"),
			undefined,
			storage,
			{ initialCwd: dir.path(), parentSession: ownChildFile, suppressBreadcrumb: true },
		);
		late.appendMessage(assistant("the late grandchild's answer"));
		await late.close();
		await ours.moveTo(tempDir().path(), tempDir().path());
		const movedAgain = ours.getSessionFile();
		if (!movedAgain) throw new Error("Expected the journal after the second relocation");
		const collected = await collectSubSessions(movedAgain, { storage: other });
		expect(JSON.stringify(collected["OurChild/LateGrand"]?.entries)).toContain("the late grandchild's answer");
	});

	it("does not move a carried grandchild beneath an occupied child in the next workspace", async () => {
		const dir = tempDir();
		const storage = new FileSessionStorage();
		const other = new FileSessionStorage();
		const { ours, sibling } = await movedWithLateDescendants(dir, storage);
		await ours.flush();
		const nextDir = tempDir();
		const target = nextDir.join(path.basename(sibling));
		const occupied = path.join(target.slice(0, -".jsonl".length), "OurChild.jsonl");
		const foreign = `${JSON.stringify({ type: "session", version: 3, id: "foreign", timestamp: new Date().toISOString(), cwd: dir.path() })}\n`;
		await other.writeTextAtomic(occupied, foreign, { expectedSize: null });
		expect(await other.exists(target)).toBe(false);

		await ours.moveTo(tempDir().path(), nextDir.path());
		expect(ours.getSessionFile()).toBe(target);
		expect(Object.keys(await collectSubSessions(target, { storage: other }))).toEqual(["OurChild"]);
		expect(await other.readText(occupied)).toBe(foreign);
	});

	it("does not replace a carried parent with an independent source journal at the same relative path", async () => {
		const dir = tempDir();
		const storage = new FileSessionStorage();
		const other = new FileSessionStorage();
		const { ours, sibling, ownChildFile } = await movedWithLateDescendants(dir, storage);
		const child = path.join(sibling.slice(0, -".jsonl".length), "OurChild.jsonl");
		const native = await SessionManager.open(child, undefined, other, {
			initialCwd: dir.path(),
			parentSession: sibling,
			suppressBreadcrumb: true,
		});
		native.appendMessage(assistant("the intermediate sibling's own child"));
		await native.close();
		const grand = await SessionManager.open(
			path.join(child.slice(0, -".jsonl".length), "NativeGrand.jsonl"),
			undefined,
			other,
			{
				initialCwd: dir.path(),
				parentSession: child,
				suppressBreadcrumb: true,
			},
		);
		grand.appendMessage(assistant("the intermediate sibling's own grandchild"));
		await grand.close();
		const firstSource = await other.readText(ownChildFile);
		expect(Buffer.byteLength(await other.readText(child))).not.toBe(Buffer.byteLength(firstSource));
		const foreign = `${JSON.stringify({ type: "session", version: 3, id: "foreign", timestamp: new Date().toISOString(), cwd: dir.path() })}\n`;
		await other.writeTextAtomic(sibling, foreign, { expectedSize: Buffer.byteLength(await other.readText(sibling)) });
		await ours.setAdditionalDirectories([tempDir().path()]);
		await ours.close();

		const target = ours.getSessionFile();
		if (!target) throw new Error("Expected the next sibling");
		const collected = await collectSubSessions(target, { storage: other });
		expect(collected.OurChild?.header?.id).toBe(native.getSessionId());
		expect(Object.keys(collected).sort()).toEqual(["OurChild", "OurChild/NativeGrand"]);
		expect(await other.readText(ownChildFile)).toBe(firstSource);
	});

	it("drops its carries when another transcript replaced its journal at the same pathname", async () => {
		const dir = tempDir();
		const storage = new FileSessionStorage();
		const { ours, sibling, childFile } = await movedWithLateDescendants(dir, storage);

		// Another writer publishes its own transcript at this journal's pathname, carrying this journal's id but a
		// header of its own, and the manager reloads that file: the file comparator answers path equality, so only
		// the rest of the header tells the two apart.
		const header = JSON.parse(fs.readFileSync(sibling, "utf8").split("\n")[1] as string) as { id: string };
		fs.writeFileSync(
			sibling,
			`${JSON.stringify({ type: "session", version: 3, id: header.id, timestamp: new Date(Date.now() + 60_000).toISOString(), cwd: dir.join("elsewhere") })}\n`,
		);
		await ours.setSessionFile(sibling);

		const liveFile = path.join(childFile.slice(0, -".jsonl".length), "Live.jsonl");
		const live = await SessionManager.open(liveFile, undefined, storage, {
			initialCwd: dir.path(),
			parentSession: childFile,
			suppressBreadcrumb: true,
		});
		live.appendMessage(assistant("a child of the path that was left"));
		await live.flush();
		await live.close();

		ours.appendMessage(assistant("an answer after the reload"));
		await ours.flush();
		expect({
			planted: fs.existsSync(path.join(sibling.slice(0, -".jsonl".length), "Live.jsonl")),
			stillAtTheLeftPath: fs.existsSync(liveFile),
		}).toEqual({ planted: false, stillAtTheLeftPath: true });
	});

	it("a keyed store refuses a conditional publish another client already satisfied", async () => {
		const dir = tempDir();
		const database = dir.join("sessions.sqlite");
		const key = dir.join("tree", "shared.jsonl");
		const body = `${JSON.stringify({ type: "session", version: 3, id: "shared-body", timestamp: new Date().toISOString(), cwd: dir.path() })}\n`;

		const firstClient = new SQL(`sqlite:${database}`);
		ends.push(() => firstClient.end());
		const first = await SqlSessionStorage.create({ client: firstClient });
		const secondClient = new SQL(`sqlite:${database}`);
		ends.unshift(() => secondClient.end());
		const second = await SqlSessionStorage.create({ client: secondClient });
		// The second client's view of the key is taken while nothing is there, so its own condition passes locally
		// and the refusal comes from the shared store — the path where a matching body could be read as a publish.
		await second.load({ paths: [key] });
		await first.load({ paths: [key] });
		await first.writeTextAtomic(key, body, { expectedSize: null });
		await first.drain();

		// The second client publishes the identical body under the same condition: its write did not store it, and
		// a publisher that rests ownership on this answer must be told so (see placeCarriedTranscript).
		await expect(second.writeTextAtomic(key, body, { expectedSize: null })).rejects.toBeInstanceOf(
			SessionWriteConflictError,
		);

		// An unconditional publish of a body the store already holds is still not a failure: nothing was asked.
		await second.writeTextAtomic(key, body);
		await second.drain();
	});

	it("does not take a keyed store's matching body as its own publish", async () => {
		const dir = tempDir();
		const database = dir.join("sessions.sqlite");
		const { parentFile, childFile } = spawnPaths(dir.path());
		const oursClient = new SQL(`sqlite:${database}`);
		ends.push(() => oursClient.end());
		const oursStorage = await SqlSessionStorage.create({ client: oursClient });
		await oursStorage.load({ dirs: [path.dirname(childFile)] });

		// Another session takes the path, so this one moves and owes a carry.
		const theirsClient = new SQL(`sqlite:${database}`);
		ends.unshift(() => theirsClient.end());
		const theirsStorage = await SqlSessionStorage.create({ client: theirsClient });
		const theirs = await SessionManager.open(childFile, undefined, theirsStorage, {
			initialCwd: dir.path(),
			parentSession: parentFile,
			suppressBreadcrumb: true,
		});
		theirs.appendMessage(assistant("the other writer's answer"));
		await theirs.flush();
		await theirsStorage.drain();
		await theirs.close();

		const ours = await openFresh(childFile, parentFile, dir.path(), oursStorage);
		ends.unshift(() => ours.close());
		ours.appendMessage(assistant("our answer"));
		const sibling = await movedOff(ours, childFile);
		await ours.flush();
		await oursStorage.drain();

		// A child at the old path, and a third client that publishes the identical body at the carry's destination
		// before the carry gets there: an equal body is not this carry's publish.
		const ownChildFile = path.join(childFile.slice(0, -".jsonl".length), "OurChild.jsonl");
		const child = await SessionManager.open(ownChildFile, undefined, oursStorage, {
			initialCwd: dir.path(),
			parentSession: childFile,
			suppressBreadcrumb: true,
		});
		child.appendMessage(assistant("the nested answer"));
		await child.flush();
		await oursStorage.drain();
		const grandFile = path.join(ownChildFile.slice(0, -".jsonl".length), "OurGrand.jsonl");
		const grand = await SessionManager.open(grandFile, undefined, oursStorage, {
			initialCwd: dir.path(),
			parentSession: ownChildFile,
			suppressBreadcrumb: true,
		});
		grand.appendMessage(assistant("the grandchild's answer"));
		await grand.flush();
		await oursStorage.drain();
		await grand.close();
		await child.close();

		const destination = path.join(sibling.slice(0, -".jsonl".length), "OurChild.jsonl");
		const thirdClient = new SQL(`sqlite:${database}`);
		ends.unshift(() => thirdClient.end());
		const third = await SqlSessionStorage.create({ client: thirdClient });
		await third.load({ paths: [destination, ownChildFile] });
		await third.writeTextAtomic(destination, await third.readText(ownChildFile), { expectedSize: null });
		await third.drain();

		ours.appendMessage(assistant("a later answer"));
		await ours.flush();
		await oursStorage.drain();
		const reader = await SqlSessionStorage.create({ client: new SQL(`sqlite:${database}`) });
		expect({
			// The destination is the third client's, so this carry does not descend into its tree.
			grandUnderIt: await reader.exists(path.join(destination.slice(0, -".jsonl".length), "OurGrand.jsonl")),
			grandAtItsSource: await reader.exists(grandFile),
		}).toEqual({ grandUnderIt: false, grandAtItsSource: true });
	});

	it("loses no record when a flush and a close carry at the same time", async () => {
		const dir = tempDir();
		const storage = new FileSessionStorage();
		const { ours, sibling, ownChildFile } = await movedWithLateDescendants(dir, storage);
		const carried = path.join(sibling.slice(0, -".jsonl".length), "OurChild.jsonl");

		// A flush parked at the destination's publish, a record appended at the source meanwhile, then a close that
		// carries too: the two must not refuse each other's publish and both report done.
		const gate = Promise.withResolvers<void>();
		let parked = false;
		let refused = 0;
		const writeAtomic = storage.writeTextAtomic.bind(storage);
		vi.spyOn(storage, "writeTextAtomic").mockImplementation(
			async (fpath: string, content: string, options?: WriteTextAtomicOptions) => {
				if (fpath === carried && !parked) {
					parked = true;
					await gate.promise;
				}
				try {
					await writeAtomic(fpath, content, options);
				} catch (error) {
					if (fpath === carried && error instanceof SessionWriteConflictError) refused++;
					throw error;
				}
			},
		);

		const flushing = ours.flush();
		// The publish the first carry parks at: its own spy says when it is there, so no clock is involved.
		for (let turn = 0; turn < 10_000 && !parked; turn++) await nextTurn();
		expect(parked).toBe(true);
		fs.appendFileSync(
			ownChildFile,
			`${JSON.stringify({ type: "message", message: { role: "user", content: "the last turn at the source" } })}\n`,
		);
		const closing = ours.close();
		gate.resolve();
		await flushing;
		await closing;
		// Whichever of the two reaches the store first, neither refuses the other: a refusal here would be a record
		// dropped by a call that resolved as done, with no later pass to retry it.
		expect({ carried: fs.readFileSync(carried, "utf8"), refused }).toEqual({
			carried: fs.readFileSync(ownChildFile, "utf8"),
			refused: 0,
		});
	});

	it("serializes two flushes waiting to publish to the same carried destination", async () => {
		const dir = tempDir();
		const storage = new FileSessionStorage();
		const { ours, sibling, ownChildFile } = await movedWithLateDescendants(dir, storage);
		const target = path.join(sibling.slice(0, -".jsonl".length), "OurChild.jsonl");
		const firstParked = Promise.withResolvers<void>();
		const followersDrained = Promise.withResolvers<void>();
		const followerParked = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		const releaseFollowers = Promise.withResolvers<void>();
		const drain = storage.drain.bind(storage);
		const writeText = storage.writeTextAtomic.bind(storage);
		let drains = 0;
		let writes = 0;
		let active = 0;
		let maxActive = 0;
		vi.spyOn(storage, "drain").mockImplementation(async () => {
			await drain();
			if (++drains === 3) followersDrained.resolve();
		});
		vi.spyOn(storage, "writeTextAtomic").mockImplementation(async (key, body, options) => {
			if (key !== target) return writeText(key, body, options);
			maxActive = Math.max(maxActive, ++active);
			try {
				if (++writes === 1) {
					firstParked.resolve();
					await releaseFirst.promise;
				} else {
					followerParked.resolve();
					await releaseFollowers.promise;
				}
				await writeText(key, body, options);
			} finally {
				active--;
			}
		});

		const pending = [ours.flush()];
		try {
			await firstParked.promise;
			pending.push(ours.flush(), ours.flush());
			await followersDrained.promise;
			await nextTurn();
			releaseFirst.resolve();
			await followerParked.promise;
			for (let turn = 0; turn < 100 && maxActive === 1; turn++) await nextTurn();
			releaseFollowers.resolve();
			await Promise.all(pending);
			expect(await storage.readText(target)).toBe(await storage.readText(ownChildFile));
			expect(maxActive).toBe(1);
		} finally {
			releaseFirst.resolve();
			releaseFollowers.resolve();
			await Promise.allSettled(pending);
		}
	});

	it("converges on the source through repeated carries, and publishes only whole records on the way", async () => {
		const dir = tempDir();
		const storage = new FileSessionStorage();
		const { ours, sibling, ownChildFile } = await movedWithLateDescendants(dir, storage);
		await ours.flush();
		const carried = path.join(sibling.slice(0, -".jsonl".length), "OurChild.jsonl");

		// Two rewrites of the source between carries: the pass after them lands the final one, not the first.
		const first = `${fs.readFileSync(ownChildFile, "utf8")}${JSON.stringify({ type: "message", message: { role: "user", content: "rewrite one" } })}\n`;
		fs.writeFileSync(ownChildFile, first);
		const second = `${first}${JSON.stringify({ type: "message", message: { role: "user", content: "rewrite two" } })}\n`;
		fs.writeFileSync(ownChildFile, second);
		ours.appendMessage(assistant("a later answer"));
		await ours.flush();
		expect(fs.readFileSync(carried, "utf8")).toBe(second);

		// Every state the destination passed through parses as whole records.
		for (const line of fs.readFileSync(carried, "utf8").split("\n").slice(0, -1)) {
			expect(() => JSON.parse(line) as unknown).not.toThrow();
		}
	});

	it("a title change on an ordinary session makes its close publish no body", async () => {
		const dir = tempDir();
		const database = dir.join("sessions.sqlite");
		const { childFile } = spawnPaths(dir.path());
		const client = new PathWatchingSqlClient(new SQL(`sqlite:${database}`), childFile);
		ends.push(() => client.end());
		const storage = await storeWithLoadedDir(database, childFile, client);

		// A session that is no fresh spawn: it publishes its header at the open, as it always has.
		const manager = await SessionManager.open(childFile, undefined, storage, {
			initialCwd: dir.path(),
			parentSession: spawnPaths(dir.path()).parentFile,
			suppressBreadcrumb: true,
		});
		manager.appendMessage(assistant("an answer"));
		await manager.flush();
		await storage.drain();
		expect(await manager.setSessionName("A named session", "user")).toBe(true);
		await manager.flush();
		await storage.drain();

		const before = client.writesStored;
		await manager.close();
		await storage.drain();
		// The close owes no body: a title change outside the first write's window is written as it always was.
		expect(client.writesStored - before).toBe(0);
	});

	it("stops looking at a path whose tree its owner removed", async () => {
		const dir = tempDir();
		const storage = new FileSessionStorage();
		const { ours, childFile, sibling } = await movedWithLateDescendants(dir, storage);
		await ours.flush();
		expect(fs.existsSync(path.join(sibling.slice(0, -".jsonl".length), "OurChild.jsonl"))).toBe(true);

		// The session that holds the path removes its whole tree, as a session that is deleted does.
		fs.rmSync(childFile.slice(0, -".jsonl".length), { recursive: true, force: true });
		fs.rmSync(childFile, { force: true });
		ours.appendMessage(assistant("a later answer"));
		await ours.flush();

		// From here nothing of that path is read again: the pair is retired, so a flush looks at no directory of it.
		const listed: string[] = [];
		const listFiles = storage.listFilesSync.bind(storage);
		vi.spyOn(storage, "listFilesSync").mockImplementation(((...args: Parameters<typeof listFiles>) => {
			listed.push(args[0]);
			return listFiles(...args);
		}) as typeof listFiles);
		ours.appendMessage(assistant("one more answer"));
		await ours.flush();
		expect(listed.filter(fpath => fpath.startsWith(childFile.slice(0, -".jsonl".length)))).toEqual([]);
	});

	it("leaves a cooperating writer's own copy of the same transcript, and its later turns, alone", async () => {
		const dir = tempDir();
		const storage = new FileSessionStorage();
		const { ours, sibling, ownChildFile } = await movedWithLateDescendants(dir, storage);
		const oursDir = sibling.slice(0, -".jsonl".length);
		const takenChild = path.join(oursDir, "OurChild.jsonl");

		// A cooperating writer copies the very same child transcript to the destination — same header id — and then
		// writes a turn of its own there, through a store of its own.
		fs.mkdirSync(oursDir, { recursive: true });
		const theirStorage = new FileSessionStorage();
		const theirBody = await readCarriedBody(theirStorage, ownChildFile);
		if (!theirBody) throw new Error("Expected the child's body");
		await theirStorage.writeTextAtomic(takenChild, theirBody.body, { expectedSize: null });
		const theirCopy = await SessionManager.open(takenChild, undefined, theirStorage, { throwIfMissing: true });
		theirCopy.appendMessage(assistant("a turn only the other writer took"));
		await theirCopy.flush();
		const theirIds = heldIds(theirCopy);
		await theirCopy.close();

		ours.appendMessage(assistant("a later answer"));
		await ours.flush();

		expect({
			kept: storedIds(fs.readFileSync(takenChild, "utf8")),
			turn: fs.readFileSync(takenChild, "utf8").includes("a turn only the other writer took"),
			// The branch is not this session's, so nothing of it is planted under that transcript.
			grandUnderTheirs: fs.existsSync(path.join(takenChild.slice(0, -".jsonl".length), "OurGrand.jsonl")),
		}).toEqual({ kept: theirIds, turn: true, grandUnderTheirs: false });
	});

	it("refuses to replace its own copy when another writer published over it first", async () => {
		const dir = tempDir();
		const storage = new FileSessionStorage();
		const { ours, sibling, ownChildFile } = await movedWithLateDescendants(dir, storage);
		await ours.flush();
		const carried = path.join(sibling.slice(0, -".jsonl".length), "OurChild.jsonl");
		expect(fs.existsSync(carried)).toBe(true);

		// The child takes another turn at the old path, so the carry has a refresh to make.
		const again = await SessionManager.open(ownChildFile, undefined, storage, { throwIfMissing: true });
		again.appendMessage(assistant("a turn taken after the carry"));
		await again.flush();
		await again.close();

		// Another writer publishes a transcript of its own over this carry's copy, between the carry's check of the
		// version it owns and its publish of the new one.
		const stranger = `${JSON.stringify({ type: "session", version: 3, id: "a-third-writer", timestamp: new Date().toISOString(), cwd: dir.path() })}\n`;
		const writeAtomic = storage.writeTextAtomic.bind(storage);
		vi.spyOn(storage, "writeTextAtomic").mockImplementation(
			async (fpath: string, content: string, options?: WriteTextAtomicOptions) => {
				if (fpath === carried) fs.writeFileSync(fpath, stranger);
				await writeAtomic(fpath, content, options);
			},
		);

		ours.appendMessage(assistant("a later answer"));
		await ours.flush();
		expect(fs.readFileSync(carried, "utf8")).toBe(stranger);
	});

	it("refreshes a carried copy whose source was rewritten to the same length", async () => {
		const dir = tempDir();
		const storage = new FileSessionStorage();
		const { ours, sibling, ownChildFile } = await movedWithLateDescendants(dir, storage);
		await ours.flush();
		const carried = path.join(sibling.slice(0, -".jsonl".length), "OurChild.jsonl");
		const before = fs.readFileSync(carried, "utf8");

		// A rewrite of the source that keeps its length: a different version all the same.
		const rewritten = fs.readFileSync(ownChildFile, "utf8").replace("the nested answer", "the nested rebuff");
		expect(Buffer.byteLength(rewritten)).toBe(Buffer.byteLength(fs.readFileSync(ownChildFile, "utf8")));
		await storage.writeTextAtomic(ownChildFile, rewritten, { expectedSize: Buffer.byteLength(before) });

		ours.appendMessage(assistant("a later answer"));
		await ours.flush();
		expect(fs.readFileSync(carried, "utf8")).toBe(rewritten);
	});

	it("publishes no torn tail: a source caught mid-record keeps the readable copy", async () => {
		const dir = tempDir();
		const storage = new FileSessionStorage();
		const { ours, sibling, ownChildFile } = await movedWithLateDescendants(dir, storage);
		await ours.flush();
		const carried = path.join(sibling.slice(0, -".jsonl".length), "OurChild.jsonl");
		const readable = fs.readFileSync(carried, "utf8");

		// The source holds half a record: an append caught between its two writes.
		const whole = `${JSON.stringify({ type: "message", message: { role: "user", content: "a turn still being written" } })}\n`;
		const torn = whole.slice(0, Math.floor(whole.length / 2));
		fs.appendFileSync(ownChildFile, torn);

		ours.appendMessage(assistant("a later answer"));
		await ours.flush();
		expect(fs.readFileSync(carried, "utf8")).toBe(readable);

		// Once the record is whole, the next pass carries it.
		fs.appendFileSync(ownChildFile, whole.slice(torn.length));
		ours.appendMessage(assistant("one more answer"));
		await ours.flush();
		expect(fs.readFileSync(carried, "utf8")).toBe(fs.readFileSync(ownChildFile, "utf8"));
	});

	it("keeps its carries across a reload of the same journal and drops them on a new one", async () => {
		const dir = tempDir();
		const storage = new FileSessionStorage();
		const { ours, sibling, childFile } = await movedWithLateDescendants(dir, storage);
		const oursDir = sibling.slice(0, -".jsonl".length);

		// A reload of the same journal: the carry is this journal's, so a descendant that lands afterwards goes.
		await ours.setSessionFile(sibling);
		await ours.flush();
		expect(fs.existsSync(path.join(oursDir, "OurChild.jsonl"))).toBe(true);

		// A new session in the same manager (`/new`): its journal owes nothing to the path the old one left.
		const lateFile = path.join(childFile.slice(0, -".jsonl".length), "LateChild.jsonl");
		const late = await SessionManager.open(lateFile, undefined, storage, {
			initialCwd: dir.path(),
			parentSession: childFile,
			suppressBreadcrumb: true,
		});
		late.appendMessage(assistant("a child of the path that was left"));
		await late.flush();
		await late.close();
		await ours.newSession();
		ours.appendMessage(assistant("the new session's own answer"));
		await ours.flush();
		const newDir = (ours.getSessionFile() as string).slice(0, -".jsonl".length);
		expect({
			carriedIntoNew: fs.existsSync(path.join(newDir, "LateChild.jsonl")),
			stillAtOldPath: fs.existsSync(lateFile),
		}).toEqual({ carriedIntoNew: false, stillAtOldPath: true });
	});

	it("carries nothing into an unrelated journal it is switched to", async () => {
		const dir = tempDir();
		const storage = new FileSessionStorage();
		const { ours } = await movedWithLateDescendants(dir, storage);

		// An unrelated stored transcript: this manager's next flush must not plant another session's descendants
		// in its tree.
		const unrelated = SessionManager.create(dir.path(), dir.join("unrelated"), storage, { suppressBreadcrumb: true });
		unrelated.appendMessage(assistant("the unrelated journal's own answer"));
		await unrelated.flush();
		const unrelatedFile = unrelated.getSessionFile() as string;
		const unrelatedBytes = fs.readFileSync(unrelatedFile, "utf8");
		await unrelated.close();

		await ours.setSessionFile(unrelatedFile);
		await ours.flush();

		const unrelatedDir = unrelatedFile.slice(0, -".jsonl".length);
		expect({
			bytes: fs.readFileSync(unrelatedFile, "utf8"),
			tree: fs.existsSync(unrelatedDir) ? fs.readdirSync(unrelatedDir) : [],
		}).toEqual({ bytes: unrelatedBytes, tree: [] });
	});

	it("leaves a branch whose place another session took, and plants nothing under it", async () => {
		const dir = tempDir();
		const storage = new FileSessionStorage();
		const { ours, sibling, ownChildFile, ownChildIds } = await movedWithLateDescendants(dir, storage);
		const oursDir = sibling.slice(0, -".jsonl".length);
		const takenChild = path.join(oursDir, "OurChild.jsonl");
		const stranger = `${JSON.stringify({ type: "session", version: 3, id: "a-third-writer", timestamp: new Date().toISOString(), cwd: dir.path() })}\n`;

		// A third writer publishes the child's destination just before the carry's own create-only publish.
		const writeAtomic = storage.writeTextAtomic.bind(storage);
		vi.spyOn(storage, "writeTextAtomic").mockImplementation(
			async (fpath: string, content: string, options?: WriteTextAtomicOptions) => {
				if (fpath === takenChild && !fs.existsSync(fpath)) {
					fs.mkdirSync(path.dirname(fpath), { recursive: true });
					fs.writeFileSync(fpath, stranger);
				}
				await writeAtomic(fpath, content, options);
			},
		);

		ours.appendMessage(assistant("a later answer"));
		await ours.flush();

		expect({
			taken: fs.readFileSync(takenChild, "utf8"),
			// The branch stays whole where it is, and nothing of it lands under the stranger's transcript.
			grandUnderStranger: fs.existsSync(path.join(takenChild.slice(0, -".jsonl".length), "OurGrand.jsonl")),
			childKept: storedIds(fs.readFileSync(ownChildFile, "utf8")),
		}).toEqual({ taken: stranger, grandUnderStranger: false, childKept: ownChildIds });
	});

	it("brings a carried child up to the turns it took at the old path after the carry", async () => {
		const dir = tempDir();
		const storage = new FileSessionStorage();
		const { ours, sibling, ownChildFile } = await movedWithLateDescendants(dir, storage);
		await ours.flush();
		const carried = path.join(sibling.slice(0, -".jsonl".length), "OurChild.jsonl");
		expect(fs.existsSync(carried)).toBe(true);

		// The child keeps writing at the path it still holds, as a running child does.
		const again = await SessionManager.open(ownChildFile, undefined, storage, { throwIfMissing: true });
		again.appendMessage(assistant("a turn taken after the carry"));
		await again.flush();
		const afterIds = heldIds(again);
		await again.close();

		await ours.flush();
		expect(storedIds(fs.readFileSync(carried, "utf8"))).toEqual(afterIds);
		expect(fs.readFileSync(carried, "utf8")).toContain("a turn taken after the carry");
	});

	it("carries a child that published after the move, and one after a second collision", async () => {
		const dir = tempDir();
		const { parentFile, childFile } = spawnPaths(dir.path());
		const storage = new FileSessionStorage();
		fs.mkdirSync(path.dirname(childFile), { recursive: true });
		const nestedDir = childFile.slice(0, -".jsonl".length);
		const theirs = (id: string): string =>
			`${JSON.stringify({ type: "session", version: 3, id, timestamp: new Date().toISOString(), cwd: dir.path() })}\n`;
		// Another session takes the path this one was given as its first write reaches the store, whichever write
		// of the two gets there first.
		const theirFirst = theirs("their-session");
		const land = (fpath: string): void => {
			if (fpath === childFile && !fs.existsSync(childFile)) fs.writeFileSync(childFile, theirFirst);
		};
		const publishAtomic = storage.writeLinesAtomic.bind(storage);
		vi.spyOn(storage, "writeLinesAtomic").mockImplementation(
			async (fpath: string, lines: Iterable<string>, options?: WriteTextAtomicOptions) => {
				land(fpath);
				await publishAtomic(fpath, lines, options);
			},
		);
		const publishSync = storage.writeLinesSync.bind(storage);
		vi.spyOn(storage, "writeLinesSync").mockImplementation(
			(fpath: string, lines: Iterable<string>, options?: SessionStorageWriteOptions) => {
				land(fpath);
				publishSync(fpath, lines, options);
			},
		);

		const ours = await openFresh(childFile, parentFile, dir.path(), storage);
		ends.push(() => ours.close());
		ours.appendMessage(assistant("our answer"));
		const firstSibling = await movedOff(ours, childFile);
		await ours.flush();

		// A child of the path this session was given, published after that move: the carry of the move could not
		// see it, so a later carry must.
		const ownChildFile = path.join(nestedDir, "OurChild.jsonl");
		const ownNested = await SessionManager.open(ownChildFile, undefined, storage, {
			initialCwd: dir.path(),
			parentSession: childFile,
			suppressBreadcrumb: true,
		});
		ownNested.appendMessage(assistant("the nested answer"));
		await ownNested.flush();
		const ownNestedIds = heldIds(ownNested);
		const ownGrand = await SessionManager.open(
			path.join(ownChildFile.slice(0, -".jsonl".length), "OurGrand.jsonl"),
			undefined,
			storage,
			{ initialCwd: dir.path(), parentSession: ownChildFile, suppressBreadcrumb: true },
		);
		ownGrand.appendMessage(assistant("the grandchild's answer"));
		await ownGrand.flush();
		const ownGrandIds = heldIds(ownGrand);
		await ownGrand.close();
		await ownNested.close();

		// A second session takes the sibling too: this session moves again, and the carry runs from the path it was
		// given to the file it holds now, never through the sibling it left in between.
		fs.writeFileSync(firstSibling, theirs("their-second-session"));
		ours.appendMessage(assistant("a later answer"));
		// A whole rewrite, which states the size this session published: the other session's bytes refuse it.
		const changing = ours.setAdditionalDirectories([tempDir().path()]).catch(() => undefined);
		const secondSibling = await movedOff(ours, firstSibling);
		await changing;
		await ours.close();

		expect(secondSibling).not.toBe(firstSibling);
		const oursDir = secondSibling.slice(0, -".jsonl".length);
		expect(storedIds(fs.readFileSync(path.join(oursDir, "OurChild.jsonl"), "utf8"))).toEqual(ownNestedIds);
		expect(storedIds(fs.readFileSync(path.join(oursDir, "OurChild", "OurGrand.jsonl"), "utf8"))).toEqual(ownGrandIds);
		// The path it was given keeps the other session's transcript, and the child stays there too.
		expect(fs.readFileSync(childFile, "utf8")).toBe(theirFirst);
		expect(fs.existsSync(ownChildFile)).toBe(true);
	});

	it("keeps spend partial after a second move cannot carry its only child", async () => {
		const dir = tempDir();
		const { parentFile, childFile } = spawnPaths(dir.path());
		const storage = new FileSessionStorage();
		fs.mkdirSync(path.dirname(childFile), { recursive: true });
		const nestedDir = childFile.slice(0, -".jsonl".length);
		const theirs = (id: string): string =>
			`${JSON.stringify({ type: "session", version: 3, id, timestamp: new Date().toISOString(), cwd: dir.path() })}\n`;
		// Another session takes the path this one was given as its first write reaches the store, whichever write
		// of the two gets there first.
		const theirFirst = theirs("their-session");
		const land = (fpath: string): void => {
			if (fpath === childFile && !fs.existsSync(childFile)) fs.writeFileSync(childFile, theirFirst);
		};
		const publishAtomic = storage.writeLinesAtomic.bind(storage);
		vi.spyOn(storage, "writeLinesAtomic").mockImplementation(
			async (fpath: string, lines: Iterable<string>, options?: WriteTextAtomicOptions) => {
				land(fpath);
				await publishAtomic(fpath, lines, options);
			},
		);
		const publishSync = storage.writeLinesSync.bind(storage);
		vi.spyOn(storage, "writeLinesSync").mockImplementation(
			(fpath: string, lines: Iterable<string>, options?: SessionStorageWriteOptions) => {
				land(fpath);
				publishSync(fpath, lines, options);
			},
		);

		const ours = await openFresh(childFile, parentFile, dir.path(), storage);
		ends.push(() => ours.close());
		ours.appendMessage(assistant("our answer"));
		const firstSibling = await movedOff(ours, childFile);
		await ours.flush();

		// A child of the path this session was given, published after that move: the carry of the move could not
		// see it, so a later carry must.
		const ownChildFile = path.join(nestedDir, "OurChild.jsonl");
		const ownNested = await SessionManager.open(ownChildFile, undefined, storage, {
			initialCwd: dir.path(),
			parentSession: childFile,
			suppressBreadcrumb: true,
		});
		ownNested.appendMessage(assistant("the nested answer"));
		await ownNested.flush();
		await ownNested.close();
		const writeTextAtomic = storage.writeTextAtomic.bind(storage);
		let refused = 0;
		vi.spyOn(storage, "writeTextAtomic").mockImplementation(async (file, body, options) => {
			if (file.endsWith("/OurChild.jsonl") && file !== ownChildFile && options?.expectedAncestors?.length) {
				refused++;
				throw Object.assign(new Error("injected child publication failure"), { code: "EIO" });
			}
			return writeTextAtomic(file, body, options);
		});

		// A second session takes the sibling too: this session moves again, and the carry runs from the path it was
		// given to the file it holds now, never through the sibling it left in between.
		fs.writeFileSync(firstSibling, theirs("their-second-session"));
		ours.appendMessage(assistant("a later answer"));
		// A whole rewrite, which states the size this session published: the other session's bytes refuse it.
		const changing = ours.setAdditionalDirectories([tempDir().path()]).catch(() => undefined);
		const secondSibling = await movedOff(ours, firstSibling);
		await changing;
		await ours.close();

		expect(secondSibling).not.toBe(firstSibling);
		expect(refused).toBeGreaterThan(0);
		expect(fs.existsSync(ownChildFile)).toBe(true);
		const to = path.join(secondSibling.slice(0, -6), "OurChild.jsonl");
		expect(fs.existsSync(to)).toBe(false);
		const kept = path.join(secondSibling.slice(0, -6), "Kept.jsonl");
		await storage.writeTextAtomic(kept, "kept\n", { expectedSize: null, spendCost: 3 });
		const changed = Promise.withResolvers<void>();
		const tracker = new SubagentSpendTracker({ root: secondSibling, storage, onChange: changed.resolve });
		try {
			tracker.start();
			await changed.promise;
			const inventory = tracker.inventory;
			const exact = inventory !== undefined && [...inventory].every(file => tracker.exact(file));
			expect({ keptSpend: tracker.spendFor(kept, undefined), exact }).toEqual({ keptSpend: 3, exact: false });
		} finally {
			tracker.dispose();
		}
	});

	it("keeps the destination tree pending while a carry publishes into it", async () => {
		const dir = tempDir();
		const storage = new FileSessionStorage();
		const { ours, sibling } = await movedWithLateDescendants(dir, storage);
		const target = path.join(sibling.slice(0, -".jsonl".length), "OurChild.jsonl");
		const parked = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const writeText = storage.writeTextAtomic.bind(storage);
		vi.spyOn(storage, "writeTextAtomic").mockImplementation(async (key, body, options) => {
			if (key === target) {
				parked.resolve();
				await release.promise;
			}
			return writeText(key, body, options);
		});

		// A reader of the tree while the carry is placing its child: the tree does not hold all it will.
		const flushing = ours.flush();
		let during: boolean | undefined;
		try {
			await parked.promise;
			during = artifactsCopyPending(sibling);
		} finally {
			release.resolve();
			await flushing;
		}
		expect({ during, after: artifactsCopyPending(sibling), carried: fs.existsSync(target) }).toEqual({
			during: true,
			after: false,
			carried: true,
		});
	});

	it("leaves a transcript published at the destination of a carry, and leaves no stub for a missing source", async () => {
		const dir = tempDir();
		const storage = new FileSessionStorage();
		const source = dir.join("source.jsonl");
		const destination = dir.join("tree", "destination.jsonl");
		fs.mkdirSync(path.dirname(destination), { recursive: true });
		const session = SessionManager.create(dir.path(), dir.join("sessions"), storage, { suppressBreadcrumb: true });
		session.appendMessage(assistant("the body to carry"));
		await session.flush();
		fs.renameSync(session.getSessionFile() as string, source);
		await session.close();

		// Another writer publishes a transcript at the destination while the copy runs: the copy must leave it.
		const competitor = `${JSON.stringify({ type: "session", version: 3, id: "competitor", timestamp: new Date().toISOString(), cwd: dir.path() })}\n`;
		const body = await readCarriedBody(storage, source);
		if (!body) throw new Error("Expected a body to carry");
		const rootFile = dir.join("tree.jsonl");
		await storage.writeTextAtomic(rootFile, body.body, { expectedSize: null });
		const header = session.getHeader();
		if (!header) throw new Error("Expected a source header");
		const root = await CarriedDestination.readRoot(storage, rootFile, {
			id: header.id,
			stamp: carriedJournalStamp(header),
		});
		if (!root) throw new Error("Expected a verified destination root");
		const writeAtomic = storage.writeTextAtomic.bind(storage);
		vi.spyOn(storage, "writeTextAtomic").mockImplementation(
			async (fpath: string, content: string, options?: WriteTextAtomicOptions) => {
				if (fpath === destination && !fs.existsSync(fpath)) fs.writeFileSync(fpath, competitor);
				await writeAtomic(fpath, content, options);
			},
		);
		expect(await root.publishChild(destination, body, null)).toBeUndefined();
		expect(fs.readFileSync(destination, "utf8")).toBe(competitor);

		// A source that is gone leaves nothing at all, not an empty file.
		const missingDestination = dir.join("tree", "missing.jsonl");
		expect(await readCarriedBody(storage, dir.join("gone.jsonl"))).toBeUndefined();
		expect(fs.existsSync(missingDestination)).toBe(false);
	});

	it("records no left session for a path it published nothing at", async () => {
		const dir = tempDir();
		const database = dir.join("sessions.sqlite");
		const { parentFile, childFile } = spawnPaths(dir.path());
		const oursClient = new SQL(`sqlite:${database}`);
		ends.push(() => oursClient.end());
		const oursStorage = await SqlSessionStorage.create({ client: oursClient });
		await oursStorage.load({ dirs: [path.dirname(childFile)] });

		const theirsClient = new SQL(`sqlite:${database}`);
		ends.unshift(() => theirsClient.end());
		const theirsStorage = await SqlSessionStorage.create({ client: theirsClient });
		const theirs = await SessionManager.open(childFile, undefined, theirsStorage, {
			initialCwd: dir.path(),
			parentSession: parentFile,
			suppressBreadcrumb: true,
		});
		theirs.appendMessage(assistant("the other writer's answer"));
		await theirs.flush();
		await theirsStorage.drain();
		await theirs.close();

		const ours = await openFresh(childFile, parentFile, dir.path(), oursStorage);
		ends.unshift(() => ours.close());
		ours.appendMessage(assistant("our answer"));
		await movedOff(ours, childFile);
		await ours.flush();
		// The path was never this session's: it is no session this manager left, and `--resume` of the left
		// sessions must not offer the other session's transcript as this one's history.
		expect(ours.getLeftSessions().map(left => left.file)).not.toContain(childFile);
	});

	it("carries its own nested transcript to the sibling and leaves the other session's keys", async () => {
		const dir = tempDir();
		const { parentFile, childFile } = spawnPaths(dir.path());
		const storage = new FileSessionStorage();
		fs.mkdirSync(path.dirname(childFile), { recursive: true });
		const nestedDir = childFile.slice(0, -".jsonl".length);
		const theirsNested = path.join(nestedDir, "TheirChild.jsonl");
		const theirs = `${JSON.stringify({ type: "session", version: 3, id: "their-session", timestamp: new Date().toISOString(), cwd: dir.path() })}\n`;
		// The first write is held, so this session's own nested transcript exists before the path is taken.
		const gate = Promise.withResolvers<void>();
		const reached = Promise.withResolvers<void>();
		const publishAtomic = storage.writeLinesAtomic.bind(storage);
		vi.spyOn(storage, "writeLinesAtomic").mockImplementation(
			async (fpath: string, lines: Iterable<string>, options?: WriteTextAtomicOptions) => {
				if (fpath === childFile && !fs.existsSync(childFile)) {
					fs.writeFileSync(childFile, theirs);
					fs.mkdirSync(nestedDir, { recursive: true });
					fs.writeFileSync(theirsNested, theirs);
					reached.resolve();
					await gate.promise;
				}
				await publishAtomic(fpath, lines, options);
			},
		);

		const ours = await openFresh(childFile, parentFile, dir.path(), storage);
		ends.push(() => ours.close());
		await reached.promise;
		// This session's own nested transcript: a child whose header names the path this session holds.
		const ownChildFile = path.join(nestedDir, "OurChild.jsonl");
		const ownNested = await SessionManager.open(ownChildFile, undefined, storage, {
			initialCwd: dir.path(),
			parentSession: childFile,
			suppressBreadcrumb: true,
		});
		ownNested.appendMessage(assistant("the nested answer"));
		await ownNested.flush();
		const ownNestedIds = heldIds(ownNested);
		await ownNested.close();
		// A grandchild: its header names the child, not the path being left, so the carry must follow the tree.
		const ownGrand = await SessionManager.open(
			path.join(ownChildFile.slice(0, -".jsonl".length), "OurGrand.jsonl"),
			undefined,
			storage,
			{ initialCwd: dir.path(), parentSession: ownChildFile, suppressBreadcrumb: true },
		);
		ownGrand.appendMessage(assistant("the grandchild's answer"));
		await ownGrand.flush();
		const ownGrandIds = heldIds(ownGrand);
		await ownGrand.close();
		gate.resolve();

		ours.appendMessage(assistant("our answer"));
		await movedOff(ours, childFile);
		await ours.flush();
		const oursDir = (ours.getSessionFile() as string).slice(0, -".jsonl".length);
		expect(storedIds(fs.readFileSync(path.join(oursDir, "OurChild.jsonl"), "utf8"))).toEqual(ownNestedIds);
		expect(storedIds(fs.readFileSync(path.join(oursDir, "OurChild", "OurGrand.jsonl"), "utf8"))).toEqual(ownGrandIds);
		// The other session's transcript and its own nested one stay where they are, and are not copied over.
		expect(fs.readFileSync(childFile, "utf8")).toBe(theirs);
		expect(fs.readFileSync(theirsNested, "utf8")).toBe(theirs);
		expect(fs.existsSync(path.join(oursDir, "TheirChild.jsonl"))).toBe(false);
	});

	it("reports a close that could not store an acknowledged header change", async () => {
		const dir = tempDir();
		const database = dir.join("sessions.sqlite");
		const { parentFile, childFile } = spawnPaths(dir.path());
		const client = new PathWatchingSqlClient(new SQL(`sqlite:${database}`), childFile);
		ends.push(() => client.end());
		const storage = await storeWithLoadedDir(database, childFile, client);
		const extraDir = tempDir();

		const held = client.holdWrites();
		const manager = await openFresh(childFile, parentFile, dir.path(), storage);
		manager.appendMessage(assistant("an answer"));
		await held;
		// Acknowledged while the first write is in flight: its body carries the change, or the close must.
		const changes = manager.setAdditionalDirectories([extraDir.path()]);
		client.releaseWrites();
		await changes;
		await storage.drain();
		expect(storedIds(await storedSqlite(database, childFile))).toEqual(heldIds(manager));

		// From here the store takes nothing: a close that reported success would hide the lost header.
		client.failWrites(Object.assign(new Error("EACCES: permission denied, write"), { code: "EACCES" }));
		const closed = await manager.close().then(
			() => "resolved",
			(error: Error) => `rejected: ${error.message}`,
		);
		client.failWrites(undefined);
		const stored = JSON.parse((await storedSqlite(database, childFile)).split("\n")[1] as string) as {
			additionalDirectories?: string[];
		};
		expect({ closed: closed.startsWith("rejected"), header: stored.additionalDirectories }).toEqual({
			closed: true,
			header: undefined,
		});
	});

	it("never replaces a transcript another writer published at the destination of its carry", async () => {
		const dir = tempDir();
		const { parentFile, childFile } = spawnPaths(dir.path());
		const storage = new FileSessionStorage();
		fs.mkdirSync(path.dirname(childFile), { recursive: true });
		const nestedDir = childFile.slice(0, -".jsonl".length);
		const theirs = `${JSON.stringify({ type: "session", version: 3, id: "their-session", timestamp: new Date().toISOString(), cwd: dir.path() })}\n`;
		const gate = Promise.withResolvers<void>();
		const reached = Promise.withResolvers<void>();
		const publishAtomic = storage.writeLinesAtomic.bind(storage);
		vi.spyOn(storage, "writeLinesAtomic").mockImplementation(
			async (fpath: string, lines: Iterable<string>, options?: WriteTextAtomicOptions) => {
				if (fpath === childFile && !fs.existsSync(childFile)) {
					fs.writeFileSync(childFile, theirs);
					reached.resolve();
					await gate.promise;
				}
				await publishAtomic(fpath, lines, options);
			},
		);

		const ours = await openFresh(childFile, parentFile, dir.path(), storage);
		ends.push(() => ours.close());
		await reached.promise;
		const ownChildFile = path.join(nestedDir, "OurChild.jsonl");
		const ownNested = await SessionManager.open(ownChildFile, undefined, storage, {
			initialCwd: dir.path(),
			parentSession: childFile,
			suppressBreadcrumb: true,
		});
		ownNested.appendMessage(assistant("the nested answer"));
		await ownNested.flush();
		await ownNested.close();
		gate.resolve();

		// Another writer publishes at the destination of the carry while the copy is taking it.
		const landed = { at: "" };
		const writeAtomic = storage.writeTextAtomic.bind(storage);
		vi.spyOn(storage, "writeTextAtomic").mockImplementation(
			async (fpath: string, content: string, options?: WriteTextAtomicOptions) => {
				if (fpath.endsWith("OurChild.jsonl") && !fpath.startsWith(nestedDir) && !fs.existsSync(fpath)) {
					fs.mkdirSync(path.dirname(fpath), { recursive: true });
					fs.writeFileSync(fpath, theirs);
					landed.at = fpath;
				}
				await writeAtomic(fpath, content, options);
			},
		);

		ours.appendMessage(assistant("our answer"));
		await movedOff(ours, childFile);
		await ours.flush();
		expect(landed.at).not.toBe("");
		expect(fs.readFileSync(landed.at, "utf8")).toBe(theirs);
	});

	it("publishes a title set while the first write was in flight, through a seal and close", async () => {
		const dir = tempDir();
		const database = dir.join("sessions.sqlite");
		const { parentFile, childFile } = spawnPaths(dir.path());
		const client = new PathWatchingSqlClient(new SQL(`sqlite:${database}`), childFile);
		ends.push(() => client.end());
		const storage = await storeWithLoadedDir(database, childFile, client);

		const held = client.holdWrites();
		const manager = await openFresh(childFile, parentFile, dir.path(), storage);
		await held;
		expect(await manager.setSessionName("A named session", "user")).toBe(true);
		client.releaseWrites();
		manager.seal();
		await manager.close();
		await storage.drain();
		const stored = await storedSqlite(database, childFile);
		const lines = stored.split("\n");
		expect(JSON.parse(lines[0] as string)).toMatchObject({ type: "title", title: "A named session" });
		expect(JSON.parse(lines[1] as string)).toMatchObject({ type: "session", title: "A named session" });
	});

	it("a flush writes the header and the entries recorded before it, with no close", async () => {
		const dir = tempDir();
		const database = dir.join("sessions.sqlite");
		const { parentFile, childFile } = spawnPaths(dir.path());
		const client = new PathWatchingSqlClient(new SQL(`sqlite:${database}`), childFile);
		ends.push(() => client.end());
		const storage = await storeWithLoadedDir(database, childFile, client);

		// The contract of a fresh open: the header is as durable as the session's first entry. A flush, an append's
		// confirmation, a seal and a close each publish it; nothing of the open waits for storage.
		const manager = await openFresh(childFile, parentFile, dir.path(), storage);
		ends.unshift(() => manager.close());
		manager.appendMessage({ role: "user", content: "the task", timestamp: Date.now() });
		await manager.flush();
		await storage.drain();
		const stored = await storedSqlite(database, childFile);
		expect(storedIds(stored)).toEqual(heldIds(manager));
		expect(stored).toContain("the task");
	});

	it("does not report a successful flush when a seal skips the queued first write", async () => {
		const dir = tempDir();
		const { parentFile, childFile } = spawnPaths(dir.path());
		const storage = new FileSessionStorage();
		const manager = await openFresh(childFile, parentFile, dir.path(), storage);
		ends.push(() => manager.close());
		manager.seal();
		await expect(manager.flush()).rejects.toThrow("The fresh session header has not been stored");
		expect(await storage.exists(childFile)).toBe(false);

		await manager.close();
		const observer = new FileSessionStorage();
		const stored = await SessionManager.open(childFile, undefined, observer, { throwIfMissing: true });
		ends.push(() => stored.close());
		expect(stored.getSessionId()).toBe(manager.getSessionId());
	});

	it("publishes the transcript from close() when a seal cancelled the queued header write", async () => {
		const dir = tempDir();
		const database = dir.join("sessions.sqlite");
		const { parentFile, childFile } = spawnPaths(dir.path());
		const client = new PathWatchingSqlClient(new SQL(`sqlite:${database}`), childFile);
		ends.push(() => client.end());
		const storage = await storeWithLoadedDir(database, childFile, client);

		const manager = await openFresh(childFile, parentFile, dir.path(), storage);
		manager.appendMessage(assistant("an answer before the close"));
		// Sealed before the queued first write runs: the seal's epoch skips it, so only the close can publish it.
		manager.seal();
		await manager.close();
		await storage.drain();
		expect(storedIds(await storedSqlite(database, childFile))).toEqual(heldIds(manager));
	});
});
