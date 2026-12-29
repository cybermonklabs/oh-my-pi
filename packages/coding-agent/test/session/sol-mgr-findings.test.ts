/**
 * The manager's half of the drain invariant, one cell per way of breaking it.
 *
 * THE INVARIANT (stated where the drain set is built, `IndexedSessionStorage.drainSessions`): every path that can
 * still receive a write is in the drain set before any step that can yield, and it leaves the set only when the
 * store says it is quiet.
 *
 * A manager hands a path off four ways (a move, a switch, a drop, a subagent following its parent), and each of them
 * owes the drain set an entry BEFORE it yields. The cells here each hold one of those handoffs, plus the two ways a
 * close or a flush can wait or fail with nothing in the log.
 *
 * Every session file here carries neither an id nor a timestamp where the path does not need one: a filename-derived
 * match is the instrument's own blind spot.
 */
import { expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { IndexedSessionStorage } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager, setSessionWaitSaysAfterMs } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { logger } from "@oh-my-pi/pi-utils";
import { endsMeanwhile, HeldBackend } from "./held-session-backend";
import { transcript } from "./sql-session-lease-fixture";

const OWNER_ID = "01a1f000-0000-7000-8000-0000000000c1";
const OTHER_ID = "01a1f000-0000-7000-8000-0000000000c2";
const WORKER_ID = "01a1f000-0000-7000-8000-0000000000c3";
const LATE_LINE = "the subagent line written after the handoff";
const HELD_TITLE = "a title the store holds";

async function tempDir(name: string): Promise<string> {
	return await fs.mkdtemp(path.join(os.tmpdir(), `${name}-`));
}

/** Every line `logger.warn` and `logger.error` were given while the spies ran, as text. */
function said(...spies: Array<{ mock: { calls: unknown[][] } }>): string[] {
	return spies.flatMap(spy => spy.mock.calls.map(call => JSON.stringify(call)));
}

/**
 * The first wait line the spies were given, polled for rather than slept for, or `undefined` once `turns` turns
 * of the event loop have passed without one. The sayer behind it is a real `setInterval` on the process clock,
 * which no fake timer here reaches: the store's work is real asynchronous work, and a fake clock would stop it.
 */
async function waitForWaitLine(spy: { mock: { calls: unknown[][] } }, turns = 400): Promise<string | undefined> {
	for (let turn = 0; turn < turns; turn++) {
		const line = said(spy).find(call => call.includes("still waiting for the session store"));
		if (line) return line;
		await Bun.sleep(5);
	}
	return undefined;
}

/**
 * Let `backend`'s held write go the moment the store's session scan has a path in its hands, so a failure of that
 * write lands inside the scan's wait and the scan is what collects it. The hook goes on the instance: `_openWork`
 * belongs to this store, and a subclass of a store without it compiles nowhere else.
 */
function releaseInsideScan(storage: IndexedSessionStorage, backend: HeldBackend): void {
	const hooks = storage as unknown as { _openWork?: (files: readonly string[]) => Promise<void>[] };
	const openWork = hooks._openWork?.bind(storage);
	if (!openWork) return;
	hooks._openWork = files => {
		const work = openWork(files);
		if (work.length > 0) backend.release();
		return work;
	};
}

test("a move that has renamed the journal keeps the destination tree in the close's scope", async () => {
	const dir = await tempDir("mgr-move");
	try {
		const old = path.join(dir, "old", "current.jsonl");
		const worker = path.join(dir, "old", "current", "Worker.jsonl");
		const destination = path.join(dir, "new");
		const destinationTree = path.resolve(path.join(destination, "current"));
		const late = path.join(destinationTree, "Late.jsonl");
		const parked = Promise.withResolvers<void>();
		const atDestination = Promise.withResolvers<void>();
		const lateIssued = Promise.withResolvers<void>();
		const lateHeld = Promise.withResolvers<void>();
		const backend = new HeldBackend(() => false);
		const write = backend.writeFull.bind(backend);
		backend.writeFull = async (file, content) => {
			if (file === late) {
				lateIssued.resolve();
				await lateHeld.promise;
			}
			await write(file, content);
		};
		// The park is in the move's transcript-tree step, which runs AFTER the journal rename: the destination key
		// is live and takes writes, and the manager's own key is still the source.
		class ParkedMove extends IndexedSessionStorage {
			parks = false;
			override async renameNoReplace(from: string, to: string): Promise<void> {
				// Under the destination's artifacts tree, never its journal: the journal rename is the step this
				// park must come after.
				if (this.parks && path.resolve(to).startsWith(`${destinationTree}${path.sep}`)) {
					this.parks = false;
					atDestination.resolve();
					await parked.promise;
				}
				return await super.renameNoReplace(from, to);
			}
		}
		const storage = new ParkedMove(backend);
		await storage.initialize();
		await storage.writeText(old, transcript(OWNER_ID, "the parent before the move", dir));
		await storage.writeText(worker, transcript(WORKER_ID, "the subagent before the move", dir));
		const owner = await SessionManager.open(old, undefined, storage, {
			initialCwd: dir,
			suppressBreadcrumb: true,
		});
		storage.parks = true;
		const moving = owner.moveTo(destination, destination);
		await atDestination.promise;
		// The handoff is half done: the journal is at the destination, the manager still names the source.
		expect(owner.getSessionFile()).toBe(old);
		storage.writeTextSync(late, transcript(OTHER_ID, LATE_LINE, dir));
		await lateIssued.promise;
		const closing = owner.close();
		const returnedWhileHeld = await endsMeanwhile(closing);
		parked.resolve();
		await moving;
		lateHeld.resolve();
		await closing;
		expect({ returnedWhileHeld, stored: backend.files.get(late)?.includes(LATE_LINE) ?? false }).toEqual({
			returnedWhileHeld: false,
			stored: true,
		});
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}, 30_000);

test("a switch during a close's scan puts the key it adopts in that scan", async () => {
	const dir = await tempDir("mgr-switch-scan");
	try {
		const first = path.join(dir, "current.jsonl");
		const second = path.join(dir, "alternate.jsonl");
		const worker = path.join(dir, "current", "Worker.jsonl");
		const late = path.join(dir, "alternate", "Late.jsonl");
		const workerHeld = Promise.withResolvers<void>();
		const workerIssued = Promise.withResolvers<void>();
		const lateIssued = Promise.withResolvers<void>();
		const lateHeld = Promise.withResolvers<void>();
		const backend = new HeldBackend(() => false);
		const write = backend.writeFull.bind(backend);
		backend.writeFull = async (file, content) => {
			if (file === worker && content.includes(LATE_LINE)) {
				workerIssued.resolve();
				await workerHeld.promise;
			}
			if (file === late) {
				lateIssued.resolve();
				await lateHeld.promise;
			}
			await write(file, content);
		};
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		// One session id at two filenames, neither of which carries it: the close can learn the second key from
		// the manager alone.
		await storage.writeText(first, transcript(OWNER_ID, "the first file", dir));
		await storage.writeText(second, transcript(OWNER_ID, "the second file", dir));
		const owner = await SessionManager.open(first, undefined, storage, {
			initialCwd: dir,
			suppressBreadcrumb: true,
		});
		storage.writeTextSync(worker, transcript(WORKER_ID, LATE_LINE, dir));
		await workerIssued.promise;
		let switching: Promise<void> | undefined;
		const hooks = storage as unknown as { _openWork?: (files: readonly string[]) => Promise<void>[] };
		const openWork = hooks._openWork?.bind(storage);
		if (openWork) {
			hooks._openWork = files => {
				const work = openWork(files);
				// The switch starts while the scan holds the first key's child, which is where the review found the
				// adopted key outside the scan.
				if (work.length > 0 && !switching) {
					switching = owner.setSessionFile(second).then(() => {
						storage.writeTextSync(late, transcript(OTHER_ID, LATE_LINE, dir));
					});
				}
				return work;
			};
		}
		const closing = owner.close();
		await lateIssued.promise;
		workerHeld.resolve();
		expect(owner.getSessionFile()).toBe(second);
		const returnedWhileHeld = await endsMeanwhile(closing);
		lateHeld.resolve();
		await switching;
		await closing;
		expect({ returnedWhileHeld, stored: backend.files.get(late)?.includes(LATE_LINE) ?? false }).toEqual({
			returnedWhileHeld: false,
			stored: true,
		});
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}, 30_000);

test("a subagent that follows its parent's move keeps its old tree in its close's scope", async () => {
	const dir = await tempDir("mgr-follow");
	try {
		const stem = `2026-12-28T00-00-00-000Z_${OWNER_ID}`;
		const parentFile = path.join(dir, `${stem}.jsonl`);
		const childFile = path.join(dir, stem, "Worker.jsonl");
		const grandchild = path.join(dir, stem, "Worker", "Sub.jsonl");
		const held = Promise.withResolvers<void>();
		const issued = Promise.withResolvers<void>();
		const backend = new HeldBackend(() => false);
		const write = backend.writeFull.bind(backend);
		backend.writeFull = async (file, content) => {
			if (file === grandchild) {
				issued.resolve();
				await held.promise;
			}
			await write(file, content);
		};
		/** A store that claims sessions, as SQL storage does: only such a store lets a subagent follow its parent. */
		class ClaimingStore extends IndexedSessionStorage {
			readonly lost = new Set<string>();
			claimSession(sessionId: string): (() => void) | null {
				return this.lost.has(sessionId) ? null : () => undefined;
			}
			acquireSessionClaim(sessionId: string): Promise<(() => void) | null> {
				return Promise.resolve(this.lost.has(sessionId) ? null : () => undefined);
			}
			sessionClaimLost(sessionId: string): boolean {
				return this.lost.has(sessionId);
			}
			retargetWriterClaim(): void {}
		}
		const storage = new ClaimingStore(backend);
		await storage.initialize();
		await storage.writeText(parentFile, transcript(OWNER_ID, "the parent session", dir));
		await storage.writeText(childFile, transcript(WORKER_ID, "the subagent transcript", dir));
		const parent = await SessionManager.open(parentFile, dir, storage, {
			initialCwd: dir,
			suppressBreadcrumb: true,
		});
		const child = await SessionManager.open(childFile, dir, storage, {
			initialCwd: dir,
			suppressBreadcrumb: true,
		});
		await parent.claimOpenedSession();
		await child.claimOpenedSession();
		// Another process takes the parent's lease over. The parent goes on in a sibling; the subagent transcript,
		// which writes under that lease, follows it there.
		storage.lost.add(OWNER_ID);
		parent.appendMessage({ role: "user", content: "the parent writes once more", timestamp: Date.now() });
		await parent.flush().catch(() => undefined);
		child.appendMessage({ role: "user", content: "the subagent writes once more", timestamp: Date.now() });
		await child.flush().catch(() => undefined);
		const followed = child.getSessionFile();
		expect(followed).not.toBe(childFile);
		// A subagent of the subagent writes under the tree the follow left behind.
		storage.writeTextSync(grandchild, transcript(OTHER_ID, LATE_LINE, dir));
		await issued.promise;
		const closing = child.close().catch(() => undefined);
		const returnedWhileHeld = await endsMeanwhile(closing);
		held.resolve();
		await closing;
		await parent.close().catch(() => undefined);
		expect({ returnedWhileHeld, stored: backend.files.get(grandchild)?.includes(LATE_LINE) ?? false }).toEqual({
			returnedWhileHeld: false,
			stored: true,
		});
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}, 30_000);

test("a close after a drop and a switch still waits for the dropped session's tree", async () => {
	const dropped = "/mgr-drop/current.jsonl";
	const next = "/mgr-drop/next.jsonl";
	const worker = "/mgr-drop/current/Worker.jsonl";
	const backend = new HeldBackend((file, body) => file === worker && body.includes(LATE_LINE));
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	await storage.writeText(dropped, transcript(OWNER_ID, "the session the drop deletes"));
	await storage.writeText(next, transcript(OTHER_ID, "the session opened after the drop"));
	const owner = await SessionManager.open(dropped, undefined, storage, {
		initialCwd: "/project",
		suppressBreadcrumb: true,
	});
	await owner.dropSession(dropped);
	// A subagent of the dropped session writes once more. Its key is under the deleted tree, and the manager is
	// about to hold another session's key, so only the record of the drop can reach it.
	storage.writeTextSync(worker, transcript(WORKER_ID, LATE_LINE));
	await backend.issued.promise;
	await owner.setSessionFile(next);
	expect(owner.getSessionFile()).toBe(next);
	const closing = owner.close();
	const returnedWhileHeld = await endsMeanwhile(closing);
	backend.release();
	await closing;
	expect({ returnedWhileHeld, stored: backend.files.get(worker)?.includes(LATE_LINE) ?? false }).toEqual({
		returnedWhileHeld: false,
		stored: true,
	});
}, 30_000);

test("a close held in a phase before its first monitored wait still says what it waits for", async () => {
	const session = "/mgr-early/current.jsonl";
	const backend = new HeldBackend((file, body) => file === session && body.includes(LATE_LINE));
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	await storage.writeText(session, transcript(OWNER_ID, "the owner"));
	const owner = await SessionManager.open(session, undefined, storage, {
		initialCwd: "/project",
		suppressBreadcrumb: true,
	});
	// The hold is on the session's OWN path, so the wait that holds the close is in #closeLocked, before close
	// reaches the drain it monitors today.
	storage.writeTextSync(session, `${transcript(OWNER_ID, "the owner")}${LATE_LINE}\n`);
	await backend.issued.promise;
	setSessionWaitSaysAfterMs(50);
	const warn = vi.spyOn(logger, "warn");
	const closing = owner.close();
	try {
		const line = await waitForWaitLine(warn);
		expect(line).toMatch(/"wait":"the [a-z- ]+ of/);
		expect(line).toContain(session);
		expect(line).toContain("waitedMs");
	} finally {
		setSessionWaitSaysAfterMs(undefined);
		backend.release();
		await closing;
		warn.mockRestore();
	}
}, 30_000);

/**
 * The wait this holds is the writer's, and who says it moves: the manager says the wait for its disk-work queue
 * to reach the task ("the disk-work queue of <file>"), and the store's writer says the wait for the append it
 * holds ("the drain of the writer appending to <file>"). Either line answers the question this cell asks — what
 * is this flush waiting for — and once the store's writer says it, that is the line that must appear.
 */
test("a flush held before its monitored drain still says what it waits for", async () => {
	const session = "/mgr-flush-early/current.jsonl";
	const backend = new HeldBackend((file, body) => file === session && body.includes(LATE_LINE));
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	await storage.writeText(session, transcript(OWNER_ID, "the owner"));
	const owner = await SessionManager.open(session, undefined, storage, {
		initialCwd: "/project",
		suppressBreadcrumb: true,
	});
	owner.appendMessage({ role: "user", content: LATE_LINE, timestamp: Date.now() });
	setSessionWaitSaysAfterMs(50);
	const warn = vi.spyOn(logger, "warn");
	const flushing = owner.flush().catch(() => undefined);
	try {
		const line = await waitForWaitLine(warn);
		expect(line).toBeDefined();
		expect(line).toMatch(/"wait":"the (disk-work queue|drain of the writer appending to)/);
		expect(line).toContain(session);
		expect(line).toContain("waitedMs");
	} finally {
		setSessionWaitSaysAfterMs(undefined);
		backend.release();
		await flushing;
		warn.mockRestore();
		await owner.close().catch(() => undefined);
	}
}, 30_000);

test("a store whose drain of the closing key throws before it returns a promise still has its writes waited for", async () => {
	const session = "/mgr-throw/current.jsonl";
	const worker = "/mgr-throw/current/Worker.jsonl";
	const backend = new HeldBackend((file, body) => file === worker && body.includes(LATE_LINE));
	class ThrowingDrain extends IndexedSessionStorage {
		armed = false;
		override drain(file?: string): Promise<void> {
			// Not a rejected promise: a throw in the call itself, which neither a `.then` nor a `.catch` on the
			// result ever sees.
			if (this.armed && file !== undefined) throw new Error("this store's drain cannot run");
			return super.drain(file);
		}
	}
	const storage = new ThrowingDrain(backend);
	await storage.initialize();
	await storage.writeText(session, transcript(OWNER_ID, "the owner"));
	const owner = await SessionManager.open(session, undefined, storage, {
		initialCwd: "/project",
		suppressBreadcrumb: true,
	});
	storage.writeTextSync(worker, transcript(WORKER_ID, LATE_LINE));
	await backend.issued.promise;
	storage.armed = true;
	const closing = owner.close().then(
		() => "fulfilled",
		error => `rejected: ${error instanceof Error ? error.message : String(error)}`,
	);
	const returnedWhileHeld = await endsMeanwhile(closing);
	backend.release();
	expect({
		returnedWhileHeld,
		settled: await closing,
		stored: backend.files.get(worker)?.includes(LATE_LINE),
	}).toEqual({ returnedWhileHeld: false, settled: "fulfilled", stored: true });
}, 30_000);

test("a write failure on a path a switch leaves is reported, with its path, before the switch takes it", async () => {
	const dir = await tempDir("mgr-departed");
	try {
		const left = path.join(dir, "current.jsonl");
		const next = path.join(dir, "next.jsonl");
		const unrelated = path.join(dir, "unrelated.jsonl");
		const refusal = new Error("the store refused the write to the session left behind");
		const backend = new HeldBackend(() => false);
		const write = backend.writeFull.bind(backend);
		backend.writeFull = async (file, content) => {
			if (file === left && content.includes("the line the store refuses")) throw refusal;
			await write(file, content);
		};
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		await storage.writeText(left, transcript(OWNER_ID, "the session left behind", dir));
		await storage.writeText(next, transcript(OTHER_ID, "the session switched to", dir));
		const owner = await SessionManager.open(left, undefined, storage, {
			initialCwd: dir,
			suppressBreadcrumb: true,
		});
		storage.writeTextSync(left, "the line the store refuses\n");
		await storage.drain(unrelated).catch(() => undefined);
		// An unrelated write that lands clears the store-wide refusal hint, so the failure above counts only
		// against the path it was made on: the switch's drain is the one route left to it.
		await storage.writeText(unrelated, transcript(OTHER_ID, "a write that lands", dir));
		const warn = vi.spyOn(logger, "warn");
		const errors = vi.spyOn(logger, "error");
		try {
			await owner.setSessionFile(next);
			const line = said(warn, errors).find(call => call.includes(refusal.message));
			expect(line).toBeDefined();
			expect(line).toContain(left);
			// The drain took it: nothing in the store holds it now, so the line above is the only record.
			expect(storage.refusedWritePaths()).toEqual([]);
		} finally {
			warn.mockRestore();
			errors.mockRestore();
			await owner.close().catch(() => undefined);
		}
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}, 30_000);

test("a close reports the scan's failure as well as the one its own drain gave it", async () => {
	const session = "/mgr-two-failures/current.jsonl";
	const worker = "/mgr-two-failures/current/Worker.jsonl";
	const scanned = new Error("the store refused the subagent's write");
	const earlier = new Error("a refusal from before this close, on another session");
	const backend = new HeldBackend((file, body) => file === worker && body.includes(LATE_LINE));
	const write = backend.writeFull.bind(backend);
	backend.writeFull = async (file, content) => {
		await write(file, content);
		if (file === worker) throw scanned;
	};
	class ReportingDrain extends IndexedSessionStorage {
		armed = false;
		override async drain(file?: string): Promise<void> {
			await super.drain(file);
			// The store hands a close a refusal that belongs to no path it is closing (its store-wide hint). The
			// scan then collects a DIFFERENT failure, on a path the close covers.
			if (this.armed && file === session) throw earlier;
		}
	}
	const storage = new ReportingDrain(backend);
	await storage.initialize();
	await storage.writeText(session, transcript(OWNER_ID, "the owner"));
	const owner = await SessionManager.open(session, undefined, storage, {
		initialCwd: "/project",
		suppressBreadcrumb: true,
	});
	// The hold goes only once the SCAN has the path in its hands, so the failure lands inside the scan's own wait
	// and the scan is the one that collects it. Released any earlier, the write has settled before the scan looks,
	// it covers nothing, and the cell measures the close's naming of an untaken failure, which is another repair.
	releaseInsideScan(storage, backend);
	storage.writeTextSync(worker, transcript(WORKER_ID, LATE_LINE));
	await backend.issued.promise;
	const warn = vi.spyOn(logger, "warn");
	const errors = vi.spyOn(logger, "error");
	storage.armed = true;
	const closing = owner.close();
	try {
		await closing;
		// The close's own report of what the store refused. Each of the two is named, and named once: the close
		// holds a list, not one slot a second failure cannot enter and a repeat can fill twice. (The manager's
		// persistence log says the first of them once more, as the failure its own drain handed it.)
		const reported = said(warn, errors).filter(line => line.includes("refused a write, maybe another session's"));
		expect(reported.filter(line => line.includes(earlier.message)).length).toBe(1);
		// The scan took this one out of the store, so the close's own report is the only record of it.
		expect(reported.filter(line => line.includes(scanned.message)).length).toBe(1);
		expect(storage.refusedWritePaths()).toEqual([]);
	} finally {
		warn.mockRestore();
		errors.mockRestore();
	}
}, 30_000);

/**
 * The guard on the repair of the cell above, and the measurement behind one half of the review's finding 4: the
 * review read a single child failure as logged twice, "first through the current-key drain's store-wide refusal
 * hint and then through the scan". It is logged once here, before the repair and after it. The close holding a
 * LIST of failures is what could make it two, so this cell stays.
 */
test("one failure the store's hint and the scan both hand a close is named once", async () => {
	const session = "/mgr-one-failure/current.jsonl";
	const worker = "/mgr-one-failure/current/Worker.jsonl";
	const refusal = new Error("the store refused this one write");
	const backend = new HeldBackend((file, body) => file === worker && body.includes(LATE_LINE));
	const write = backend.writeFull.bind(backend);
	backend.writeFull = async (file, content) => {
		await write(file, content);
		if (file === worker) throw refusal;
	};
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	await storage.writeText(session, transcript(OWNER_ID, "the owner"));
	const owner = await SessionManager.open(session, undefined, storage, {
		initialCwd: "/project",
		suppressBreadcrumb: true,
	});
	// The first write fails at once, so the store holds the failure under the worker's path AND as its store-wide
	// hint, which the close's drain of its own key reports. The second is held into the scan, so the scan covers
	// that path and collects the same failure: the two routes the review saw, on one failure.
	storage.writeTextSync(worker, transcript(WORKER_ID, "the first line the store refuses"));
	await Bun.sleep(5);
	releaseInsideScan(storage, backend);
	storage.writeTextSync(worker, transcript(WORKER_ID, LATE_LINE));
	await backend.issued.promise;
	const warn = vi.spyOn(logger, "warn");
	const errors = vi.spyOn(logger, "error");
	const closing = owner.close();
	try {
		await closing;
		// The close's own report of what the store refused, which is the line a list could repeat. The manager's
		// persistence log says the same failure once more, under its own name ("Session persistence error."): that
		// is the latch of a failure the drain handed this session, a different fact, and not this close's doing.
		const named = said(warn, errors).filter(line => line.includes("refused a write, maybe another session's"));
		expect(named.length).toBe(1);
		expect(named[0]).toContain(refusal.message);
	} finally {
		warn.mockRestore();
		errors.mockRestore();
	}
}, 30_000);

/**
 * The measurement behind keeping the three `the disk-work queue of <file>` waits that enclose a
 * `#scheduleDiskWork(...)` whose work is the writer's. They are NOT the writer's wait, which the store says for
 * itself ("the drain of the writer appending to <path>"): they are the wait for the manager's disk queue to
 * reach the task at all, and during that wait no writer is waiting, so no store line can be emitted. Delete them
 * as duplicates and a close whose queue is held by work it did not start waits with nothing in the log.
 */
test("a close whose disk queue is held by work it did not start says so, with no writer waiting", async () => {
	const session = "/mgr-queue/current.jsonl";
	const titled = Promise.withResolvers<void>();
	const titling = Promise.withResolvers<void>();
	const backend = new HeldBackend(() => false);
	const write = backend.writeFull.bind(backend);
	backend.writeFull = async (file, content) => {
		if (content.includes(HELD_TITLE)) {
			titling.resolve();
			await titled.promise;
		}
		await write(file, content);
	};
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	await storage.writeText(session, transcript(OWNER_ID, "the owner"));
	const owner = await SessionManager.open(session, undefined, storage, {
		initialCwd: "/project",
		suppressBreadcrumb: true,
	});
	// One publish by this manager, so the stored header holds a title slot and the title write below goes to the
	// slot on the disk queue rather than rewriting the file (which a close awaits as its queued rewrite).
	owner.appendMessage({ role: "user", content: "a turn before the title", timestamp: Date.now() });
	await owner.flush();
	// A title write, not a close's own work and not a writer append: it takes the disk queue and holds it.
	const naming = owner.setSessionName(HELD_TITLE, "user").catch(() => false);
	await titling.promise;
	setSessionWaitSaysAfterMs(50);
	const warn = vi.spyOn(logger, "warn");
	const closing = owner.close().catch(() => undefined);
	try {
		const line = await waitForWaitLine(warn);
		expect(line).toBeDefined();
		expect(line).toContain('"wait":"the disk-work queue of');
		expect(line).toContain(session);
		expect(line).toContain("waitedMs");
		// Nothing is waiting in a writer here, so the store's writer can say nothing: this line is the only one.
		expect(said(warn).some(call => call.includes("the drain of the writer appending to"))).toBe(false);
	} finally {
		setSessionWaitSaysAfterMs(undefined);
		titled.resolve();
		backend.release();
		await naming;
		await closing;
		warn.mockRestore();
	}
}, 30_000);

/**
 * The composition's own finding, out of scope for the manager member and closed here: `#closeLocked` drains the
 * closing key inside its disk queue, under `.catch(() => undefined)`, and those drains run BEFORE the close's
 * own. A drain TAKES the failures it reports (`#takeFailures`), so a failure reported to that catch was gone
 * from the store by the time the close drained again: the close's report named nothing and `refusedWrites()`
 * had nothing left to show. The only record left was the latch's "Session persistence error.", which
 * `#noteDiskFailure` writes for the FIRST failure of a session only; the close rethrows the latch itself just
 * when entries were released or did not all reach the store, so a close that landed its own entries said
 * nothing about the refusal it had taken.
 *
 * Two measurements shape this cell. The store reports its failure ONCE, which is what taking it means — a store
 * that kept reporting it would hide the fault, because the close's own drain would find it again. And no write
 * fails before the close: a failed write moves the disk epoch, after which `#scheduleDiskWork` skips the queued
 * drain entirely (measured: with a refused subagent write first, the ONLY drain of the closing key in the whole
 * close is the close's own, at the end), so the phase this cell is about never runs in that shape.
 */
test("a refusal an earlier close phase took out of the store is still named by the close", async () => {
	const session = "/mgr-taken-failure/current.jsonl";
	const taken = new Error("the refusal the close's first drain took");
	const backend = new HeldBackend(() => false);
	class OneShotDrain extends IndexedSessionStorage {
		armed = false;
		drains = 0;
		override async drain(file?: string): Promise<void> {
			await super.drain(file);
			if (file !== session) return;
			this.drains++;
			if (this.armed) {
				this.armed = false;
				throw taken;
			}
		}
	}
	const storage = new OneShotDrain(backend);
	await storage.initialize();
	await storage.writeText(session, transcript(OWNER_ID, "the owner"));
	const owner = await SessionManager.open(session, undefined, storage, {
		initialCwd: "/project",
		suppressBreadcrumb: true,
	});
	const warn = vi.spyOn(logger, "warn");
	const errors = vi.spyOn(logger, "error");
	storage.armed = true;
	try {
		await owner.close();
		const lines = said(warn, errors);
		// The failure a phase before the close's own drain took, named by the close that took it.
		expect(
			lines.filter(line => line.includes("refused a write, maybe another session's") && line.includes(taken.message))
				.length,
		).toBe(1);
		// The cell is about a phase BEFORE the close's own drain, so it must be sure that phase ran: more than
		// one drain of the closing key, and the store with nothing left to report afterwards.
		expect(storage.drains).toBeGreaterThan(1);
		expect(storage.refusedWritePaths()).toEqual([]);
	} finally {
		warn.mockRestore();
		errors.mockRestore();
	}
}, 30_000);
