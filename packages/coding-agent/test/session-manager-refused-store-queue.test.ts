/**
 * Sessions whose writes the store refused wait, oldest first, for a write that lands on the same store,
 * and that write sends one of them again: a live session writes the entries it keeps in memory (an idle
 * subagent has no next append of its own), and a closed one sends the transcript its refused close kept.
 * A close that lands sends every one of them once and waits. A send never replaces a stored file another
 * writer changed. Every case opens while the store accepts writes, so each fails before the change at
 * the behaviour it names, not at the open.
 *
 * All file stores share one queue (they write the one local file system), and other test files in the
 * same process can leave sessions in it; so the cases on the file store observe a close, which sends
 * every queued session, and the cases that count sends per landed write use a SQL store, whose queue is
 * its own.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, tryAcquireSessionLease } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import {
	assistant,
	type FullDisk,
	fsError,
	heldIds,
	installFullDisk,
	nextTurn,
	RefusingSqlClient,
	storedIds,
	storedSqlContent,
} from "./helpers/refusing-session-stores";

const tempDirs: TempDir[] = [];
// Leave five seconds for failure and teardown before the package runner's 30 s timeout.
const STORE_TEST_BUDGET_MS = 25_000;
const STORE_EVENT_TIMEOUT_MS = 15_000;

interface StoreWaitScope {
	deadline: number;
	teardown: AbortController;
}

let storeWaitScope: StoreWaitScope;

beforeEach(() => {
	storeWaitScope = { deadline: performance.now() + STORE_TEST_BUDGET_MS, teardown: new AbortController() };
});

afterEach(async () => {
	storeWaitScope.teardown.abort();
	vi.restoreAllMocks();
	await Promise.all(tempDirs.splice(0).map(dir => dir.remove()));
});

class StoreObservations {
	readonly #events = new EventTarget();
	readonly #scope: StoreWaitScope;

	constructor(scope: StoreWaitScope) {
		this.#scope = scope;
	}

	record(): void {
		this.#events.dispatchEvent(new Event("observed"));
	}

	async waitFor<T>(what: string, observe: () => T, matches: (observed: T) => boolean): Promise<void> {
		const { deadline, teardown } = this.#scope;
		const signal = teardown.signal;
		const error = (reason: string) =>
			new Error(`${reason} waiting for ${what}. Observed ${JSON.stringify(observe())}`);
		if (signal.aborted) throw error("Cancelled at teardown while");
		const startedAt = performance.now();
		const timeoutMs = Math.min(STORE_EVENT_TIMEOUT_MS, deadline - startedAt);
		if (timeoutMs <= 0) throw error("Test deadline reached while");
		const expiresAt = startedAt + timeoutMs;
		const timeoutReason = `Timed out after ${Math.ceil(timeoutMs)} ms`;
		const alreadyObserved = matches(observe());
		if (performance.now() >= expiresAt) throw error(timeoutReason);
		if (alreadyObserved) return;

		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const cleanup = () => {
			clearTimeout(timer);
			this.#events.removeEventListener("observed", onObservation);
			signal.removeEventListener("abort", onTeardown);
		};
		const onObservation = () => {
			const observed = matches(observe());
			if (performance.now() >= expiresAt) {
				onTimeout();
				return;
			}
			if (!observed) return;
			cleanup();
			resolve();
		};
		const onTeardown = () => {
			cleanup();
			reject(error("Cancelled at teardown while"));
		};
		const onTimeout = () => {
			cleanup();
			reject(error(timeoutReason));
		};
		const timer = setTimeout(onTimeout, Math.ceil(expiresAt - performance.now()));
		this.#events.addEventListener("observed", onObservation);
		signal.addEventListener("abort", onTeardown, { once: true });
		return promise;
	}
}

function observeSqlWrites(client: RefusingSqlClient, scope: StoreWaitScope): StoreObservations {
	const observations = new StoreObservations(scope);
	const push = client.writes.push.bind(client.writes);
	vi.spyOn(client.writes, "push").mockImplementation((...paths) => {
		const length = push(...paths);
		observations.record();
		return length;
	});
	return observations;
}

function tempDir(): TempDir {
	const dir = TempDir.createSync("@pi-refused-store-queue-");
	tempDirs.push(dir);
	return dir;
}

/** A disk on which only the subagents' directory refuses writes, accepting them at first. */
function subagentDisk(dir: TempDir): { disk: FullDisk; childDir: string } {
	const childDir = dir.join("parent");
	return { disk: installFullDisk(fpath => fpath.startsWith(childDir + path.sep), false), childDir };
}

/** A subagent session opened while the store accepts writes, with one answer stored. */
async function openChild(dir: TempDir, childDir: string, name: string): Promise<SessionManager> {
	const child = await SessionManager.open(path.join(childDir, `${name}.jsonl`), undefined, undefined, {
		initialCwd: dir.path(),
	});
	child.appendMessage({ role: "user", content: `${name}: first question`, timestamp: Date.now() });
	child.appendMessage(assistant(`${name}: first answer`));
	return child;
}

/** A subagent session on a SQL store, opened while the store accepts writes, with one answer stored. */
async function openSqlChild(storage: SqlSessionStorage, name: string): Promise<SessionManager> {
	const child = await SessionManager.open(path.resolve(`/sessions/parent/${name}.jsonl`), undefined, storage, {
		initialCwd: "/cwd",
	});
	child.appendMessage(assistant(`${name}: first answer`));
	await storage.drain();
	return child;
}

/** Close `child` as session dispose does (seal, then close), while the store refuses it. */
async function closeRefused(child: SessionManager, seal: { keepEntries?: boolean } = {}): Promise<string[]> {
	const ids = heldIds(child);
	child.seal(seal);
	await expect(child.close()).rejects.toThrow();
	return ids;
}

/** Whether another holder can take `sessionId`'s claim now (the OS lease a file store's claim holds). */
function claimFree(sessionId: string): boolean {
	const contender = tryAcquireSessionLease(sessionId);
	contender?.release();
	return contender !== null;
}

function storedFile(file: string): string[] {
	return fs.existsSync(file) ? storedIds(fs.readFileSync(file, "utf8")) : [];
}

// These cases share one wait scope and one set of spies. If cases overlap, afterEach can cancel
// another case's waits and restore its spies.
describe("a session the store refused is sent again once another session's write lands", () => {
	it.serial(
		"a live session's refused entries (an idle subagent's) are written once another session's write and close land",
		async () => {
			const dir = tempDir();
			const { disk, childDir } = subagentDisk(dir);
			const child = await openChild(dir, childDir, "Idle");
			disk.full = true;
			child.appendMessage(assistant("Idle: refused answer"));
			const file = child.getSessionFile() as string;
			expect(storedFile(file)).not.toEqual(heldIds(child));

			disk.full = false;
			const parent = SessionManager.create(dir.path(), dir.join("main"));
			parent.appendMessage(assistant("the parent's write lands"));
			await parent.close();

			// The child appended nothing since the store came back.
			expect(storedFile(file)).toEqual(heldIds(child));
			await child.close();
		},
	);

	for (const refusal of ["read-only", "connection"] as const) {
		it.serial(
			`a live session's entries a SQL store refused (${refusal}) are written by the next write another session lands`,
			async () => {
				const scope = storeWaitScope;
				const client = new RefusingSqlClient(new SQL("sqlite::memory:"));
				const storage = await SqlSessionStorage.create({ client });
				const child = await openSqlChild(storage, "Idle");
				client.refusal = refusal;
				child.appendMessage(assistant("Idle: refused answer"));
				await storage.drain().catch(() => undefined);
				if (scope.teardown.signal.aborted) return;
				const file = child.getSessionFile() as string;

				client.refusal = undefined;
				client.writes.splice(0);
				const writes = observeSqlWrites(client, scope);
				const parent = SessionManager.create("/cwd", path.resolve("/sessions/main"), storage);
				parent.appendMessage(assistant("the parent's write lands"));
				await writes.waitFor(
					"the child's entries sent after the parent's write",
					() => client.writes,
					paths => paths.includes(file),
				);
				// The send is on the store's queue now; the drain waits for it to land.
				await storage.drain();

				expect(storedIds(await storedSqlContent(client, file))).toEqual(heldIds(child));
				await parent.close();
				await child.close();
				await client.end();
			},
		);
	}

	it.serial(
		"a transcript whose close the file store refused is kept, written once another session's write and close land, and then released",
		async () => {
			const dir = tempDir();
			const { disk, childDir } = subagentDisk(dir);
			const child = await openChild(dir, childDir, "Closed");
			disk.full = true;
			child.appendMessage(assistant("Closed: refused answer"));
			const ids = await closeRefused(child);
			const file = child.getSessionFile() as string;
			// Held: the transcript stays in memory while the store refuses it.
			expect(child.getEntries()).toHaveLength(ids.length - 1);

			disk.full = false;
			const parent = SessionManager.create(dir.path(), dir.join("main"));
			parent.appendMessage(assistant("the parent's write lands"));
			await parent.close();

			expect(storedFile(file)).toEqual(ids);
			// Sent: the sealed session drops its transcript.
			expect(child.getEntries()).toHaveLength(0);
		},
	);

	it.serial(
		"a transcript sealed with keepEntries stays in memory after its held send lands, until it is released",
		async () => {
			const dir = tempDir();
			const { disk, childDir } = subagentDisk(dir);
			const child = await openChild(dir, childDir, "Kept");
			disk.full = true;
			child.appendMessage(assistant("Kept: refused answer"));
			const ids = await closeRefused(child, { keepEntries: true });
			const file = child.getSessionFile() as string;
			expect(child.holdsTranscript()).toBe(true);

			disk.full = false;
			const parent = SessionManager.create(dir.path(), dir.join("main"));
			parent.appendMessage(assistant("the parent's write lands"));
			await parent.close();

			expect(storedFile(file)).toEqual(ids);
			// Sent, and the hold is over; the entries stay for the owner that asked to keep them.
			expect({ holds: child.holdsTranscript(), held: heldIds(child) }).toEqual({ holds: false, held: ids });
			child.releaseRetainedEntries();
			expect(child.getEntries()).toHaveLength(0);
		},
	);

	it.serial("a close that lands releases the session's claim at once (control)", async () => {
		const dir = tempDir();
		const { childDir } = subagentDisk(dir);
		const child = await openChild(dir, childDir, "Landed");
		const id = child.getSessionId();
		expect(claimFree(id)).toBe(false);

		child.seal();
		await child.close();

		expect(claimFree(id)).toBe(true);
	});

	it.serial(
		"a close the store refused for an outage keeps the session's claim while the transcript is held, and the hold's end releases it",
		async () => {
			const dir = tempDir();
			const { disk, childDir } = subagentDisk(dir);
			const child = await openChild(dir, childDir, "Claimed");
			const id = child.getSessionId();
			expect(claimFree(id)).toBe(false);
			disk.full = true;
			child.appendMessage(assistant("Claimed: refused answer"));
			const ids = await closeRefused(child);
			const file = child.getSessionFile() as string;

			// Held: no other holder may take the session while its transcript waits to be sent.
			expect({ holds: child.holdsTranscript(), free: claimFree(id) }).toEqual({ holds: true, free: false });

			disk.full = false;
			const parent = SessionManager.create(dir.path(), dir.join("main"));
			parent.appendMessage(assistant("the parent's write lands"));
			await parent.close();

			// Sent: the hold is over, and with it the claim.
			expect(storedFile(file)).toEqual(ids);
			expect({ holds: child.holdsTranscript(), free: claimFree(id) }).toEqual({ holds: false, free: true });
		},
	);

	for (const refusal of ["read-only", "connection"] as const) {
		it.serial(
			`a transcript whose close a SQL store refused (${refusal}) is kept, and written once another session's write and close land`,
			async () => {
				const client = new RefusingSqlClient(new SQL("sqlite::memory:"));
				const storage = await SqlSessionStorage.create({ client });
				const child = await openSqlChild(storage, "Closed");
				client.refusal = refusal;
				child.appendMessage(assistant("Closed: refused answer"));
				await storage.drain().catch(() => undefined);
				const ids = await closeRefused(child);
				const file = child.getSessionFile() as string;

				client.refusal = undefined;
				const parent = SessionManager.create("/cwd", path.resolve("/sessions/main"), storage);
				parent.appendMessage(assistant("the parent's write lands"));
				await parent.close();

				expect(storedIds(await storedSqlContent(client, file))).toEqual(ids);
				await client.end();
			},
		);
	}

	it.serial("a close that lands sends every refused session once and waits, held and live alike", async () => {
		const dir = tempDir();
		const { disk, childDir } = subagentDisk(dir);
		const closed = await openChild(dir, childDir, "Closed");
		const live = await openChild(dir, childDir, "Live");
		disk.full = true;
		closed.appendMessage(assistant("Closed: refused answer"));
		live.appendMessage(assistant("Live: refused answer"));
		const closedIds = await closeRefused(closed);

		disk.full = false;
		// The parent wrote nothing: only its close sends them.
		await SessionManager.create(dir.path(), dir.join("main")).close();

		expect(storedFile(closed.getSessionFile() as string)).toEqual(closedIds);
		expect(storedFile(live.getSessionFile() as string)).toEqual(heldIds(live));
		await live.close();
	});

	it.serial(
		"each landed write starts one send, in queue order, and a refused one goes to the back; once the store accepts, one landed write drains the queue",
		async () => {
			const scope = storeWaitScope;
			const client = new RefusingSqlClient(new SQL("sqlite::memory:"));
			const storage = await SqlSessionStorage.create({ client });
			const children: SessionManager[] = [];
			for (const name of ["A", "B", "C"]) children.push(await openSqlChild(storage, name));
			client.refusal = "read-only";
			client.refusesPath = sessionPath => sessionPath.startsWith(path.resolve("/sessions/parent") + path.sep);
			const ids: string[][] = [];
			for (const child of children) {
				child.appendMessage(assistant("refused answer"));
				await storage.drain().catch(() => undefined);
				ids.push(await closeRefused(child));
			}
			// A send can take several statements (a SQL store that keeps a transcript in parts): a run of
			// statements on one path is one send.
			const sends = (): string[] =>
				client.writes
					.filter(write => client.refusesPath?.(write))
					.map(write => path.basename(write))
					.filter((name, index, all) => index === 0 || all[index - 1] !== name);
			if (scope.teardown.signal.aborted) return;
			client.writes.splice(0);
			const writes = observeSqlWrites(client, scope);

			const parent = SessionManager.create("/cwd", path.resolve("/sessions/main"), storage);
			const parentFile = parent.getSessionFile();
			const unsafe = client.unsafe.bind(client);
			let delayedParentQuery = false;
			vi.spyOn(client, "unsafe").mockImplementation(async (query, values) => {
				if (!delayedParentQuery && parentFile !== undefined && values?.includes(parentFile)) {
					delayedParentQuery = true;
					// Expose waits that assume a store write must settle within 2,000 turns.
					for (let turn = 0; turn < 2001; turn++) await nextTurn();
				}
				return unsafe(query, values);
			});
			for (let landed = 1; landed <= 4; landed++) {
				parent.appendMessage(assistant(`landed write ${landed}`));
				await writes.waitFor(`the send of landed write ${landed}`, sends, observed => observed.length >= landed);
				// The refused send settles in the microtasks after its write failed.
				await nextTurn();
				if (scope.teardown.signal.aborted) return;
			}
			expect(delayedParentQuery).toBe(true);
			expect(sends()).toEqual(["A.jsonl", "B.jsonl", "C.jsonl", "A.jsonl"]);

			client.refusal = undefined;
			client.writes.splice(0);
			parent.appendMessage(assistant("the store accepts writes"));
			await writes.waitFor("every held transcript sent", sends, observed => observed.length >= 3);
			await storage.drain();
			expect(sends()).toEqual(["B.jsonl", "C.jsonl", "A.jsonl"]);
			for (const [i, child] of children.entries()) {
				expect(storedIds(await storedSqlContent(client, child.getSessionFile() as string))).toEqual(ids[i]!);
			}
			await parent.close();
			await client.end();
		},
	);

	it.serial("a send starts after the write that landed returns, never inside it", async () => {
		const scope = storeWaitScope;
		const dir = tempDir();
		const { disk, childDir } = subagentDisk(dir);
		const child = await openChild(dir, childDir, "Held");
		disk.full = true;
		child.appendMessage(assistant("Held: refused answer"));
		const ids = await closeRefused(child);
		if (scope.teardown.signal.aborted) return;
		const file = child.getSessionFile() as string;
		disk.full = false;

		// A held send's first step reads its stored file, in parts: note each read of the child's file, inside
		// a landing write or after it. All file stores share one queue, and sessions other test files left in
		// it can come before this child, so writes land until the child's send has started.
		let landing = false;
		const inside: string[] = [];
		const after: string[] = [];
		const reads = new StoreObservations(scope);
		const readChunks = FileSessionStorage.prototype.readChunks;
		vi.spyOn(FileSessionStorage.prototype, "readChunks").mockImplementation(function (
			this: FileSessionStorage,
			fpath: string,
			...rest: unknown[]
		) {
			if (fpath === file) {
				(landing ? inside : after).push(fpath);
				reads.record();
			}
			return Reflect.apply(readChunks, this, [fpath, ...rest]);
		});
		const parent = SessionManager.create(dir.path(), dir.join("main"));
		for (let landed = 0; landed < 200 && inside.length + after.length === 0; landed++) {
			landing = true;
			parent.appendMessage(assistant(`the parent's write ${landed} lands`));
			landing = false;
			await nextTurn();
			if (scope.teardown.signal.aborted) return;
		}
		await reads.waitFor(
			"the held send after a landing write",
			() => ({ inside, after }),
			observed => observed.inside.length + observed.after.length > 0,
		);

		expect({ inside: inside.length, after: after.length > 0 }).toEqual({ inside: 0, after: true });
		await parent.close();
		expect(storedFile(file)).toEqual(ids);
	});

	it.serial(
		"a refused session whose own next write fails for another reason leaves the queue: other sessions' writes no longer send it",
		async () => {
			const dir = tempDir();
			const { disk, childDir } = subagentDisk(dir);
			const child = await openChild(dir, childDir, "Refused");
			disk.full = true;
			child.appendMessage(assistant("Refused: refused answer"));
			disk.error = () => fsError("EISDIR", "EISDIR: illegal operation on a directory, open");
			child.appendMessage(assistant("Refused: broken answer"));
			disk.full = false;
			disk.attempts.splice(0);

			const parent = SessionManager.create(dir.path(), dir.join("main"));
			for (let landed = 1; landed <= 3; landed++) {
				parent.appendMessage(assistant(`landed write ${landed}`));
				await nextTurn();
			}
			await parent.close();

			expect(disk.attempts).toEqual([]);
			await child.close().catch(() => undefined);
		},
	);

	it.serial(
		"a session whose write failed for a reason other than a refusal is not sent by other sessions' writes or closes",
		async () => {
			const dir = tempDir();
			const { disk, childDir } = subagentDisk(dir);
			const child = await openChild(dir, childDir, "Broken");
			disk.error = () => fsError("EISDIR", "EISDIR: illegal operation on a directory, open");
			disk.full = true;
			child.appendMessage(assistant("Broken: failed answer"));
			disk.attempts.splice(0);
			disk.full = false;

			const parent = SessionManager.create(dir.path(), dir.join("main"));
			for (let landed = 1; landed <= 3; landed++) {
				parent.appendMessage(assistant(`landed write ${landed}`));
				await nextTurn();
			}
			await parent.close();

			expect(disk.attempts).toEqual([]);
			await child.close().catch(() => undefined);
		},
	);

	it.serial(
		"held transcripts stay in memory until the store accepts them: 25 closed while it refused all land, are released, and none is left",
		async () => {
			const dir = tempDir();
			const { disk, childDir } = subagentDisk(dir);
			const children: SessionManager[] = [];
			for (let i = 0; i < 25; i++) children.push(await openChild(dir, childDir, `Child${i}`));
			disk.full = true;
			const ids: string[][] = [];
			for (const child of children) {
				child.appendMessage(assistant("refused answer"));
				ids.push(await closeRefused(child));
			}
			// Held: every transcript is still in memory.
			expect(children.map(child => child.getEntries().length)).toEqual(ids.map(own => own.length - 1));

			disk.full = false;
			const parent = SessionManager.create(dir.path(), dir.join("main"));
			parent.appendMessage(assistant("the store accepts writes"));
			await parent.close();
			for (const [i, child] of children.entries()) {
				expect(storedFile(child.getSessionFile() as string)).toEqual(ids[i]!);
			}
			// Sent: every one is released.
			expect(children.map(child => child.getEntries().length)).toEqual(ids.map(() => 0));

			// Nothing is left to send: a later close sends none of them.
			disk.attempts.splice(0);
			await SessionManager.create(dir.path(), dir.join("main2")).close();
			expect(disk.attempts).toEqual([]);
		},
	);
});

describe("a session the store refuses for permission waits only on its own writes", () => {
	it.serial(
		"is not sent by other sessions' landed writes, and its own next append writes once the permission is back",
		async () => {
			const dir = tempDir();
			const { disk, childDir } = subagentDisk(dir);
			const child = await openChild(dir, childDir, "Denied");
			disk.error = () => fsError("EACCES", "EACCES: permission denied, open");
			disk.full = true;
			child.appendMessage(assistant("Denied: refused answer"));
			const file = child.getSessionFile() as string;
			expect(storedFile(file)).not.toEqual(heldIds(child));
			// The permission is back, but no other session's write can show it.
			disk.full = false;
			disk.attempts.splice(0);

			const parent = SessionManager.create(dir.path(), dir.join("main"));
			for (let landed = 1; landed <= 3; landed++) {
				parent.appendMessage(assistant(`landed write ${landed}`));
				await nextTurn();
			}
			await parent.close();
			expect(disk.attempts).toEqual([]);

			child.appendMessage(assistant("Denied: its own next answer"));
			await child.flush();
			expect(storedFile(file)).toEqual(heldIds(child));
			await child.close();
		},
	);

	it.serial("a close it refuses is not held: no later write sends it", async () => {
		const dir = tempDir();
		const { disk, childDir } = subagentDisk(dir);
		const child = await openChild(dir, childDir, "Denied");
		disk.error = () => fsError("EACCES", "EACCES: permission denied, open");
		disk.full = true;
		child.appendMessage(assistant("Denied: refused answer"));
		const ids = await closeRefused(child);
		const file = child.getSessionFile() as string;

		disk.full = false;
		disk.attempts.splice(0);
		const parent = SessionManager.create(dir.path(), dir.join("main"));
		parent.appendMessage(assistant("the parent's write lands"));
		await parent.close();

		expect(disk.attempts).toEqual([]);
		expect(storedFile(file)).not.toEqual(ids);
	});
});

describe("a held send never replaces a file another writer changed", () => {
	/** A child whose close was refused after "Held: first answer" was stored, and its file. */
	async function heldChild(dir: TempDir): Promise<{ disk: FullDisk; file: string; child: SessionManager }> {
		const { disk, childDir } = subagentDisk(dir);
		const child = await openChild(dir, childDir, "Held");
		disk.full = true;
		child.appendMessage(assistant("Held: refused answer"));
		await closeRefused(child);
		return { disk, file: child.getSessionFile() as string, child };
	}

	for (const [what, replacement] of [
		["in place, at the same length", "Held: FIRST ANSWER"],
		["keeping its entries, at another length", "Held: first answer, pruned by maintenance"],
	] as const) {
		it.serial(`another writer rewrote it ${what}: kept, and the dropped transcript is released`, async () => {
			const dir = tempDir();
			const { disk, file, child } = await heldChild(dir);
			const theirs = fs.readFileSync(file, "utf8").replace("Held: first answer", replacement);
			fs.writeFileSync(file, theirs);

			disk.full = false;
			disk.attempts.splice(0);
			const parent = SessionManager.create(dir.path(), dir.join("main"));
			parent.appendMessage(assistant("the parent's write lands"));
			await parent.close();

			expect(fs.readFileSync(file, "utf8")).toBe(theirs);
			expect(disk.attempts).toEqual([]);
			expect(child.getEntries()).toHaveLength(0);
		});
	}

	it.serial(
		"unreadable at the send: kept without a write; readable later as another writer's: dropped, and kept",
		async () => {
			const scope = storeWaitScope;
			const dir = tempDir();
			const { disk, file } = await heldChild(dir);
			if (scope.teardown.signal.aborted) return;
			const theirs = fs.readFileSync(file, "utf8").replace("Held: first answer", "another writer's answer, longer");
			fs.writeFileSync(file, theirs);
			let unreadable = true;
			const reads: string[] = [];
			const readChunks = FileSessionStorage.prototype.readChunks;
			vi.spyOn(FileSessionStorage.prototype, "readChunks").mockImplementation(function (
				this: FileSessionStorage,
				fpath: string,
				...rest: unknown[]
			) {
				if (fpath === file) {
					reads.push(fpath);
					if (unreadable)
						return {
							[Symbol.asyncIterator]: () => ({
								next: () => Promise.reject(fsError("EIO", "EIO: i/o error, read")),
							}),
						};
				}
				return Reflect.apply(readChunks, this, [fpath, ...rest]);
			});

			disk.full = false;
			disk.attempts.splice(0);
			await SessionManager.create(dir.path(), dir.join("main")).close();
			expect(reads.length).toBeGreaterThan(0);
			expect(fs.readFileSync(file, "utf8")).toBe(theirs);

			unreadable = false;
			await SessionManager.create(dir.path(), dir.join("main2")).close();
			expect(fs.readFileSync(file, "utf8")).toBe(theirs);

			// Dropped: a later close no longer reads it.
			reads.splice(0);
			await SessionManager.create(dir.path(), dir.join("main3")).close();
			expect(reads).toEqual([]);
			expect(disk.attempts).toEqual([]);
		},
	);

	it.serial("a SQL store's row another process rewrote at another length while the close was refused", async () => {
		const sqlite = new SQL("sqlite::memory:");
		const client = new RefusingSqlClient(sqlite);
		const storage = await SqlSessionStorage.create({ client });
		const child = await openSqlChild(storage, "Held");
		const file = child.getSessionFile() as string;
		client.refusal = "connection";
		child.appendMessage(assistant("Held: refused answer"));
		await storage.drain().catch(() => undefined);
		await closeRefused(child);

		const other = await SqlSessionStorage.create({ client: new RefusingSqlClient(sqlite) });
		const theirs = (await storedSqlContent(client, file)).replace("Held: first answer", "pruned by another process");
		await other.writeTextAtomic(file, theirs);
		await other.drain();

		client.refusal = undefined;
		const parent = SessionManager.create("/cwd", path.resolve("/sessions/main"), storage);
		parent.appendMessage(assistant("the parent's write lands"));
		await parent.close();

		expect(await storedSqlContent(client, file)).toBe(theirs);
		await client.end();
	});

	it.serial(
		"a SQL store's row another process made where this session's own never landed: kept, and the send stops",
		async () => {
			const scope = storeWaitScope;
			const sqlite = new SQL("sqlite::memory:");
			const client = new RefusingSqlClient(sqlite);
			const storage = await SqlSessionStorage.create({ client });
			if (scope.teardown.signal.aborted) return;
			const file = path.resolve("/sessions/parent/Late.jsonl");
			// Refuse the first publish, not the reads that must establish the path is absent.
			const refresh = storage.refresh.bind(storage);
			const once = vi.spyOn(storage, "refresh");
			once.mockImplementationOnce(async scope => {
				try {
					const result = await refresh(scope);
					client.refusal = "connection";
					return result;
				} finally {
					once.mockRestore();
				}
			});
			const child = await SessionManager.open(file, undefined, storage, { initialCwd: "/cwd" });
			child.appendMessage(assistant("Late: refused answer"));
			await storage.drain().catch(() => undefined);
			await closeRefused(child);

			const theirs = `${JSON.stringify({ type: "session", version: 3, id: "another-process", timestamp: new Date().toISOString(), cwd: "/elsewhere" })}\n`;
			const other = await SqlSessionStorage.create({ client: new RefusingSqlClient(sqlite) });
			await other.writeTextAtomic(file, theirs);
			await other.drain();

			client.refusal = undefined;
			const parent = SessionManager.create("/cwd", path.resolve("/sessions/main"), storage);
			parent.appendMessage(assistant("the parent's write lands"));
			await parent.close();
			expect(await storedSqlContent(client, file)).toBe(theirs);

			// Dropped: later landed writes and closes send it no more.
			const writes = client.writes.filter(write => write === file).length;
			const next = SessionManager.create("/cwd", path.resolve("/sessions/main2"), storage);
			next.appendMessage(assistant("a later write"));
			await next.close();
			expect(client.writes.filter(write => write === file).length).toBe(writes);
			await client.end();
		},
	);
});
