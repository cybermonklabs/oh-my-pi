/**
 * A copy of a session's artifacts (its subagent transcripts among them) into another session's directory runs after
 * that session's file is there: a second manager in this process on a journal another manager here still writes goes
 * on in a sibling and copies in the background, and a fork writes its file before its copy runs. A reader that lists
 * the destination's artifacts waits for every such copy, at most as long as a subagent waits for its parent's move,
 * and fails past that so a retry reads the whole directory.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { ensurePersistedRoster, registerPersistedSubagents } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import {
	awaitSessionArtifactsCopied,
	SessionArtifactsPendingError,
} from "@oh-my-pi/pi-coding-agent/session/artifact-copies";
import { copySessionArtifacts, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { listSubSessionFiles } from "@oh-my-pi/pi-coding-agent/session/sub-sessions";
import { TempDir } from "@oh-my-pi/pi-utils";
import { assistantMsg, userMsg } from "../utilities";

afterEach(() => {
	vi.restoreAllMocks();
});

/** Holds every artifact copy (`fs.promises.cp`) until `release()`; `started` resolves once one reaches the hold. */
function holdArtifactCopies(): { started: Promise<void>; release: () => void } {
	const gate = Promise.withResolvers<void>();
	const started = Promise.withResolvers<void>();
	const cp = fs.promises.cp.bind(fs.promises);
	vi.spyOn(fs.promises, "cp").mockImplementation((source, destination, options) => {
		started.resolve();
		return gate.promise.then(() => cp(source, destination, options));
	});
	return { started: started.promise, release: () => gate.resolve() };
}

/** Holds each artifact copy (`fs.promises.cp`) out of one of `sourceDirs` until that source's `release()`. */
function holdArtifactCopiesFrom(...sourceDirs: string[]): Array<{ release: () => void }> {
	const gates = sourceDirs.map(() => Promise.withResolvers<void>());
	const cp = fs.promises.cp.bind(fs.promises);
	vi.spyOn(fs.promises, "cp").mockImplementation((source, destination, options) => {
		const gate = gates[sourceDirs.indexOf(String(source))];
		return (gate?.promise ?? Promise.resolve()).then(() => cp(source, destination, options));
	});
	return gates.map(gate => ({ release: () => gate.resolve() }));
}

/**
 * `next()` resolves at the next poll of a reader parked in `awaitSessionArtifactsCopied`: it found a copy into the
 * file it reads and waits for it, so it has not listed the directory. No timer is involved: the poll is the call.
 */
function watchParkedReaders(): { next: () => Promise<void> } {
	const sleep = Bun.sleep.bind(Bun);
	let parked: PromiseWithResolvers<void> | undefined;
	vi.spyOn(Bun, "sleep").mockImplementation((ms: number | Date) => {
		if (new Error().stack?.includes("awaitSessionArtifactsCopied")) parked?.resolve();
		return sleep(ms);
	});
	return {
		next: () => {
			parked = Promise.withResolvers<void>();
			return parked.promise;
		},
	};
}

/** Whether `listed` is still waiting when its reader parks on a copy, before it settles. */
function raceParked(listed: Promise<unknown>, parked: Promise<void>): Promise<"listed" | "waiting"> {
	return Promise.race([listed.then(() => "listed" as const), parked.then(() => "waiting" as const)]);
}

function artifactsDir(sessionFile: string): string {
	return sessionFile.slice(0, -".jsonl".length);
}

function names(files: readonly { file: string }[]): string[] {
	return files.map(file => file.file.split(/[\\/]/).pop()!).sort();
}

/** A session written to `dir/<name>`, still open, with one finished subagent transcript among its artifacts. */
async function sessionWithChild(dir: TempDir, name = "sessions") {
	const cwd = dir.path();
	const session = SessionManager.create(cwd, dir.join(name));
	session.appendMessage(userMsg("spawn"));
	session.appendMessage(assistantMsg("spawned"));
	await session.ensureOnDisk();
	await session.flush();
	const sourceFile = session.getSessionFile()!;
	const child = SessionManager.create(cwd, artifactsDir(sourceFile));
	child.appendMessage(userMsg("probe"));
	child.appendMessage(assistantMsg("probed"));
	await child.ensureOnDisk();
	await child.flush();
	await child.close();
	return { session, sourceFile, childName: child.getSessionFile()!.split(/[\\/]/).pop()! };
}

/**
 * A session with one finished subagent transcript, still held by the manager that wrote it, and a second manager
 * that reopened it, wrote, and so went on in a sibling whose artifact copy has started.
 */
async function movedSession(dir: TempDir) {
	const { session: held, sourceFile: heldFile, childName } = await sessionWithChild(dir);
	const reopened = SessionManager.create(dir.path(), dir.join("sessions"));
	await reopened.setSessionFile(heldFile);
	reopened.appendMessage(userMsg("ping"));
	await reopened.ensureOnDisk();
	const sibling = reopened.getSessionFile()!;
	return { held, reopened, heldFile, sibling, childName };
}

describe("a reader of a session's artifacts while a copy into them runs", () => {
	it("retries both sibling rosters after two managers move off the same held source while both copies are pending", async () => {
		using dir = TempDir.createSync("@pi-pending-artifact-copy-");
		const copies = holdArtifactCopies();
		const { held, reopened, heldFile, sibling, childName } = await movedSession(dir);
		const second = SessionManager.create(dir.path(), dir.join("sessions"));
		try {
			await second.setSessionFile(heldFile);
			second.appendMessage(userMsg("another reader"));
			await second.ensureOnDisk();
			const secondSibling = second.getSessionFile()!;
			expect(secondSibling).not.toBe(heldFile);
			expect(secondSibling).not.toBe(sibling);
			// The second move replaced the first one's record of the source; a new session drops the second's.
			await second.newSession();
			expect(second.getSessionFile()).not.toBe(secondSibling);
			const firstRegistry = new AgentRegistry();
			const secondRegistry = new AgentRegistry();

			// Both copies stay held past the real move wait. Each failed scan must drop its latch, though no record of
			// either move is left.
			const started = performance.now();
			await Promise.all([
				ensurePersistedRoster(firstRegistry, sibling),
				ensurePersistedRoster(secondRegistry, secondSibling),
			]);
			expect(performance.now() - started).toBeLessThan(5_000);
			expect(firstRegistry.list()).toEqual([]);
			expect(secondRegistry.list()).toEqual([]);

			copies.release();
			await Promise.all([
				ensurePersistedRoster(firstRegistry, sibling),
				ensurePersistedRoster(secondRegistry, secondSibling),
			]);
			expect(firstRegistry.list().map(ref => ref.sessionFile)).toEqual([
				path.join(artifactsDir(sibling), childName),
			]);
			expect(secondRegistry.list().map(ref => ref.sessionFile)).toEqual([
				path.join(artifactsDir(secondSibling), childName),
			]);
		} finally {
			copies.release();
			await second.close();
			await reopened.close();
			await held.close();
		}
	});

	it("fails a roster scan within the move wait when the copy never ends, and scans again once it ends", async () => {
		using dir = TempDir.createSync("@pi-pending-artifact-copy-");
		const copies = holdArtifactCopies();
		const { held, reopened, heldFile, sibling } = await movedSession(dir);
		try {
			expect(sibling).not.toBe(heldFile);
			const registry = new AgentRegistry();
			// The deadline is the real move wait: the scan has to give up on the platform clock.
			const started = performance.now();
			const failure = await registerPersistedSubagents(registry, sibling).then(
				() => undefined,
				(error: unknown) => error,
			);
			expect(failure).toBeInstanceOf(SessionArtifactsPendingError);
			expect(performance.now() - started).toBeLessThan(5_000);
			expect(registry.list()).toEqual([]);

			copies.release();
			await registerPersistedSubagents(registry, sibling);
			expect(registry.list().filter(ref => ref.kind === "sub")).toHaveLength(1);
		} finally {
			copies.release();
			await reopened.close();
			await held.close();
		}
	});

	it("lists the subagent transcripts of a moved session once its pending copy ends", async () => {
		using dir = TempDir.createSync("@pi-pending-artifact-copy-");
		const copies = holdArtifactCopies();
		const { held, reopened, heldFile, sibling, childName } = await movedSession(dir);
		try {
			expect(sibling).not.toBe(heldFile);
			const readers = watchParkedReaders();
			const readdir = vi.spyOn(fs.promises, "readdir");
			const parked = readers.next();
			const listed = listSubSessionFiles(sibling);
			// A listing that does not wait reads the empty sibling at once; this one parks on the held copy first,
			// and has not read the sibling's directory.
			expect(await raceParked(listed, parked)).toBe("waiting");
			expect(readdir.mock.calls.map(([dirPath]) => String(dirPath))).not.toContain(artifactsDir(sibling));
			copies.release();
			expect(names(await listed)).toEqual([childName]);
		} finally {
			copies.release();
			await reopened.close();
			await held.close();
		}
	});

	it("lists the subagent transcripts of a branch that copies its source's artifacts once that copy ends", async () => {
		using dir = TempDir.createSync("@pi-pending-artifact-copy-");
		const { session, sourceFile, childName } = await sessionWithChild(dir);
		const copies = holdArtifactCopies();
		try {
			const branchFile = session.createBranchedSession(session.getLeafId()!, { copyArtifacts: true })!;
			expect(branchFile).not.toBe(sourceFile);
			const failure = await listSubSessionFiles(branchFile).then(
				() => undefined,
				(error: unknown) => error,
			);
			expect(failure).toBeInstanceOf(SessionArtifactsPendingError);

			copies.release();
			expect(names(await listSubSessionFiles(branchFile))).toEqual([childName]);
		} finally {
			copies.release();
			await session.close();
		}
	});

	it("lists the subagent transcripts of a fork of a session file once the fork's artifact copy ends", async () => {
		using dir = TempDir.createSync("@pi-pending-artifact-copy-");
		const { session, sourceFile, childName } = await sessionWithChild(dir);
		const copies = holdArtifactCopies();
		const readers = watchParkedReaders();
		const forkFile = path.join(dir.join("forks"), "Fork.jsonl");
		const forked = SessionManager.forkFrom(sourceFile, dir.path(), dir.join("forks"), undefined, {
			suppressBreadcrumb: true,
			sessionFile: forkFile,
		});
		try {
			// The fork's file is written before its artifacts are copied in: a reader that finds it then waits.
			await copies.started;
			expect(fs.existsSync(forkFile)).toBe(true);
			const parked = readers.next();
			const listed = listSubSessionFiles(forkFile);
			expect(await raceParked(listed, parked)).toBe("waiting");

			copies.release();
			expect(names(await listed)).toEqual([childName]);
		} finally {
			copies.release();
			await (await forked).close();
			await session.close();
		}
	});

	it("lists the subagent transcripts of a fork of the open session once the fork's artifact copy ends", async () => {
		using dir = TempDir.createSync("@pi-pending-artifact-copy-");
		const { session, sourceFile, childName } = await sessionWithChild(dir);
		const copies = holdArtifactCopies();
		const readers = watchParkedReaders();
		try {
			const forked = (await session.fork(undefined, { copyArtifacts: true }))!;
			expect(forked.oldSessionFile).toBe(sourceFile);
			expect(fs.existsSync(forked.newSessionFile)).toBe(true);
			const parked = readers.next();
			const listed = listSubSessionFiles(forked.newSessionFile);
			expect(await raceParked(listed, parked)).toBe("waiting");

			copies.release();
			await forked.artifactsCopied;
			expect(names(await listed)).toEqual([childName]);
		} finally {
			copies.release();
			await session.close();
		}
	});

	it("waits for a second copy into a file that starts while a reader waits for the first", async () => {
		using dir = TempDir.createSync("@pi-pending-artifact-copy-");
		const first = await sessionWithChild(dir, "first");
		const second = await sessionWithChild(dir, "second");
		const [firstCopy, secondCopy] = holdArtifactCopiesFrom(
			artifactsDir(fs.realpathSync(first.sourceFile)),
			artifactsDir(fs.realpathSync(second.sourceFile)),
		);
		const readers = watchParkedReaders();
		const target = path.join(dir.join("target"), "Target.jsonl");
		const firstCopied = copySessionArtifacts(first.sourceFile, target);
		try {
			const listed = listSubSessionFiles(target);
			expect(await raceParked(listed, readers.next())).toBe("waiting");
			const secondCopied = copySessionArtifacts(second.sourceFile, target);
			firstCopy.release();
			await firstCopied;

			// The first copy has ended, and the reader parks on the second instead of listing half of the directory.
			expect(await raceParked(listed, readers.next())).toBe("waiting");
			secondCopy.release();
			await secondCopied;
			expect(names(await listed)).toEqual([first.childName, second.childName].sort());
		} finally {
			firstCopy.release();
			secondCopy.release();
			await first.session.close();
			await second.session.close();
		}
	});
});

describe("the fork's own spill manager while its artifact copy runs", () => {
	async function sourceWithSpill(dir: TempDir) {
		const storage = new FileSessionStorage();
		const session = SessionManager.create(dir.path(), dir.join("sessions"), storage);
		session.appendMessage(userMsg("keep the inherited spill"));
		await session.ensureOnDisk();
		await session.flush();
		const inherited = (await session.saveArtifact("inherited spill bytes"))!;
		session.appendMessage(assistantMsg(`local://${inherited}.log`));
		await session.flush();
		return { session, storage, inherited };
	}

	it.each(["flush", "close"] as const)(
		"protects a spill manager cached before the fork is written, including %s",
		async finish => {
			using dir = TempDir.createSync("@pi-fork-spill-readiness-");
			const { session, storage, inherited } = await sourceWithSpill(dir);
			const sourceFile = session.getSessionFile()!;
			const writing = Promise.withResolvers<string>();
			const publish = Promise.withResolvers<void>();
			const write = storage.writeTextAtomic.bind(storage);
			const writeSpy = vi.spyOn(storage, "writeTextAtomic").mockImplementation(async (file, content, options) => {
				if (file !== sourceFile) {
					writing.resolve(file);
					await publish.promise;
				}
				await write(file, content, options);
			});
			const copies = holdArtifactCopies();
			const forked = session.fork(undefined, { copyArtifacts: true });
			let lookup: Promise<string | null> | undefined;
			let saving: Promise<string | undefined> | undefined;
			let finishing: Promise<void> | undefined;
			try {
				const destination = await writing.promise;
				expect(fs.existsSync(destination)).toBe(false);
				// Construct and cache the fork's manager during the transcript write, before the copy even starts.
				const cached = session.getArtifactManager();
				expect(cached.sessionDir).toBe(artifactsDir(destination));
				const inheritedPath = path.join(cached.dir, `${inherited}.log`);
				const stat = vi.spyOn(fsPromises, "stat");
				const mkdir = vi.spyOn(fsPromises, "mkdir");
				let lookedUp = false;
				let saved = false;
				lookup = session.getArtifactPath(inherited).then(file => {
					lookedUp = true;
					return file;
				});
				saving = session.saveArtifact("new fork spill bytes").then(id => {
					saved = true;
					return id;
				});
				// Drain runnable microtasks, not a timed portion of any production deadline. Neither operation may
				// issue filesystem work against the incomplete spill directory.
				await setImmediate();
				expect(stat.mock.calls.map(([file]) => String(file))).not.toContain(inheritedPath);
				expect(mkdir.mock.calls.map(([file]) => String(file))).not.toContain(cached.dir);
				expect(lookedUp).toBe(false);
				expect(saved).toBe(false);

				publish.resolve();
				const fork = (await forked)!;
				await copies.started;
				expect(fs.existsSync(destination)).toBe(true);
				expect(session.getArtifactManager()).toBe(cached);
				let finished = false;
				finishing = session[finish]().then(() => {
					finished = true;
				});
				await setImmediate();
				expect(lookedUp).toBe(false);
				expect(saved).toBe(false);
				expect(finished).toBe(false);

				copies.release();
				await fork.artifactsCopied;
				expect(await lookup).toBe(inheritedPath);
				expect(await Bun.file(inheritedPath).text()).toBe("inherited spill bytes");
				const newId = await saving;
				expect(newId).toBeDefined();
				expect(newId).not.toBe(inherited);
				const newPath = await session.getArtifactPath(newId!);
				expect(newPath).not.toBeNull();
				expect(await Bun.file(newPath!).text()).toBe("new fork spill bytes");
				await finishing;
				expect(finished).toBe(true);
			} finally {
				publish.resolve();
				copies.release();
				writeSpy.mockRestore();
				await forked.catch(() => undefined);
				await Promise.allSettled([lookup, saving, finishing]);
				await session.close();
			}
		},
	);

	it("releases the reservation and discards the cached spill manager when the fork's write fails", async () => {
		using dir = TempDir.createSync("@pi-fork-spill-readiness-");
		const { session, storage, inherited } = await sourceWithSpill(dir);
		const sourceFile = session.getSessionFile()!;
		const writing = Promise.withResolvers<string>();
		const publish = Promise.withResolvers<void>();
		const failure = new Error("fork transcript write failed");
		const write = storage.writeTextAtomic.bind(storage);
		const writeSpy = vi.spyOn(storage, "writeTextAtomic").mockImplementation(async (file, content, options) => {
			if (file !== sourceFile) {
				writing.resolve(file);
				await publish.promise;
				throw failure;
			}
			await write(file, content, options);
		});
		const forked = session.fork(undefined, { copyArtifacts: true });
		try {
			const destination = await writing.promise;
			const cached = session.getArtifactManager();
			const lookup = session.getArtifactPath(inherited);
			publish.resolve();
			await expect(forked).rejects.toBe(failure);
			writeSpy.mockRestore();

			expect(await awaitSessionArtifactsCopied(destination)).toBe(true);
			expect(await lookup).toBeNull();
			expect(session.getArtifactManager()).not.toBe(cached);
			const after = (await session.saveArtifact("after the failed fork"))!;
			expect(after).not.toBe(inherited);
			// Flush reports an unproven transcript write; it does not republish one. Prove that failure still
			// surfaces without a pending-copy hang, then use the explicit recovery before the successful flush.
			await expect(session.flush()).rejects.toBe(failure);
			await session.recoverPersistenceFromCurrentState();
			await session.flush();
			expect(await Bun.file((await session.getArtifactPath(after))!).text()).toBe("after the failed fork");
		} finally {
			publish.resolve();
			writeSpy.mockRestore();
			await forked.catch(() => undefined);
			await session.close();
		}
	});
});
