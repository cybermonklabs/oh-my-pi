/**
 * The drain invariant, one cell per way of breaking it.
 *
 * THE INVARIANT (stated where the drain set is built, `IndexedSessionStorage.drainSessions`): every path that can
 * still receive a write is in the drain set before any step that can yield, and it leaves the set only when the
 * store says it is quiet. An operation that reserves a path before a yield keeps the position it took.
 *
 * Every session file here carries neither an id nor a timestamp: a filename-derived match is the instrument's own
 * blind spot, and these cells must not share it.
 */
import { expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { IndexedSessionStorage } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager, setSessionWaitSaysAfterMs } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SESSION_WAIT_SAYS_AFTER_MS } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { logger } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { nextTurn, until } from "../helpers/refusing-session-stores";
import { endsMeanwhile, HeldBackend, heldClient, holdOn } from "./held-session-backend";
import { openLeaseDb, ROW_LEASE_BACKENDS, STILL, transcript } from "./sql-session-lease-fixture";

/** The line whose SQL statement is held open, so a close on a SQL store has something real to wait for. */
const HELD_SQL_LINE = "a write that is never let go";

const OWNER_ID = "01a1f000-0000-7000-8000-0000000000f1";
const WORKER_ID = "01a1f000-0000-7000-8000-0000000000f2";
const LATE_LINE = "the subagent line written after the move";

async function tempDir(name: string): Promise<string> {
	return await fs.mkdtemp(path.join(os.tmpdir(), `${name}-`));
}

/**
 * Poll `find` with real sleeps until it returns a value or `ms` have passed, and return what it found. Real sleeps,
 * not event-loop turns: the waits these cells read are said on a timer, and a turn-counting wait gives up before any
 * timer fires. The loop ends on both arms: a loop only a `Promise.race` gave up on went on reading the spy after the
 * cell had restored it.
 */
async function pollFor<T>(find: () => T | undefined, ms: number): Promise<T | undefined> {
	const deadline = Date.now() + ms;
	for (;;) {
		const found = find();
		if (found !== undefined || Date.now() >= deadline) return found;
		await Bun.sleep(10);
	}
}

test("a move keeps the old tree in the close's scope, under a filename with no id", async () => {
	const dir = await tempDir("drain-invariant-move");
	try {
		const old = path.join(dir, "old", "current.jsonl");
		const worker = path.join(dir, "old", "current", "Worker.jsonl");
		const destination = path.join(dir, "new");
		const backend = new HeldBackend((file, body) => file === worker && body.includes(LATE_LINE));
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		await storage.writeText(old, transcript(OWNER_ID, "the parent before the move", dir));
		const owner = await SessionManager.open(old, undefined, storage, {
			initialCwd: dir,
			suppressBreadcrumb: true,
		});
		await owner.moveTo(destination, destination);
		expect(owner.getSessionFile()).toBe(path.join(destination, "current.jsonl"));
		// The departure is what puts the old tree in the scope: the new filename holds no id either, so a lease
		// matcher has nothing to recover it by.
		expect(owner.getLeftSessions().map(left => left.file)).toContain(old);
		storage.writeTextSync(worker, transcript(WORKER_ID, LATE_LINE, dir));
		await backend.issued.promise;
		const closing = owner.close();
		const returnedWhileHeld = await endsMeanwhile(closing);
		backend.release();
		await closing;
		expect({ returnedWhileHeld, stored: backend.files.get(worker)?.includes(LATE_LINE) ?? false }).toEqual({
			returnedWhileHeld: false,
			stored: true,
		});
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}, 30_000);

test("a delete that reserved before the open keeps its place, so a later write survives", async () => {
	const backend = new HeldBackend(() => false);
	const storage = new IndexedSessionStorage(backend);
	const session = "/invariant-delete/current.jsonl";
	const order: string[] = [];
	const remove = backend.remove.bind(backend);
	const write = backend.writeFull.bind(backend);
	backend.remove = async (paths, prefix) => {
		if (paths.includes(session)) order.push("delete");
		await remove(paths, prefix);
	};
	backend.writeFull = async (file, content) => {
		if (file === session && content.includes("the later write")) order.push("write");
		await write(file, content);
	};
	await storage.initialize();
	await storage.writeText(session, transcript(OWNER_ID, "the first body"));
	// The open is deferred and held: the delete reserves the session key here, and the write that follows it
	// reserves behind that reservation. Call order must survive the open.
	const opening = Promise.withResolvers<void>();
	backend.init = () => opening.promise;
	storage.openOnFirstUse();
	const deleting = storage.deleteSessionWithArtifacts(session);
	const writing = storage.writeText(session, "the later write\n");
	opening.resolve();
	const results = (await Promise.allSettled([deleting, writing])).map(result => result.status);
	expect({ results, order, stored: backend.files.get(session) }).toEqual({
		results: ["fulfilled", "fulfilled"],
		order: ["delete", "write"],
		stored: "the later write\n",
	});
});

test("a write admitted at the scan's reporting boundary is waited for, not left behind", async () => {
	const parent = "/invariant-scan/current.jsonl";
	const first = "/invariant-scan/current/First.jsonl";
	const second = "/invariant-scan/current/Second.jsonl";
	const backend = new HeldBackend("the first held write");
	const held = Promise.withResolvers<void>();
	const write = backend.writeFull.bind(backend);
	backend.writeFull = async (file, content) => {
		if (file === second) await held.promise;
		await write(file, content);
	};
	// The hook goes on the instance: `_openWork` is this store's, and a subclass of a store without it compiles
	// nowhere else (the same reason the review's probe could not ship as written).
	const storage = new IndexedSessionStorage(backend);
	const hooks = storage as unknown as { _openWork?: (files: readonly string[]) => Promise<void>[] };
	const openWork = hooks._openWork?.bind(storage);
	const seen = { work: false, queued: false };
	if (openWork) {
		hooks._openWork = files => {
			const work = openWork(files);
			if (work.length > 0) seen.work = true;
			if (work.length === 0 && seen.work && !seen.queued) {
				seen.queued = true;
				queueMicrotask(() => storage.writeTextSync(second, "the second write\n"));
			}
			return work;
		};
	}
	await storage.initialize();
	await storage.writeText(parent, transcript(OWNER_ID, "the parent"));
	const owner = await SessionManager.open(parent, undefined, storage, {
		initialCwd: "/project",
		suppressBreadcrumb: true,
	});
	storage.writeTextSync(first, "the first held write\n");
	await backend.issued.promise;
	let resolved = false;
	const closing = owner.close().then(() => {
		resolved = true;
	});
	try {
		await until(() => seen.work, "the first path reached the scan");
		backend.release();
		await nextTurn();
		await nextTurn();
		// The second write was admitted while the scan was taking the first path's failures. The close owes it a
		// wait, so it has not resolved.
		expect({ resolved, second: backend.files.has(second) }).toEqual({ resolved: false, second: false });
	} finally {
		held.resolve();
		backend.release();
		await closing;
	}
	expect(backend.files.get(second)).toBe("the second write\n");
}, 30_000);

test("a store whose scan throws before it returns a promise still has its writes waited for", async () => {
	const session = "/invariant-throw/current.jsonl";
	const worker = "/invariant-throw/current/Worker.jsonl";
	const backend = new HeldBackend((file, body) => file === worker && body.includes(LATE_LINE));
	class ThrowingScan extends IndexedSessionStorage {
		override drainSessions(): Promise<void> {
			// Not a rejected promise: a throw in the call itself, which a `.then` on the result never sees.
			throw new Error("this store's scan cannot run");
		}
	}
	const storage = new ThrowingScan(backend);
	await storage.initialize();
	await storage.writeText(session, transcript(OWNER_ID, "the owner"));
	const owner = await SessionManager.open(session, undefined, storage, {
		initialCwd: "/project",
		suppressBreadcrumb: true,
	});
	storage.writeTextSync(worker, transcript(WORKER_ID, LATE_LINE));
	await backend.issued.promise;
	const closing = owner.close();
	const returnedWhileHeld = await endsMeanwhile(closing);
	backend.release();
	await closing;
	expect({ returnedWhileHeld, stored: backend.files.get(worker)?.includes(LATE_LINE) ?? false }).toEqual({
		returnedWhileHeld: false,
		stored: true,
	});
}, 30_000);

test("reloading the file this manager already holds records no departure", async () => {
	const dir = await tempDir("drain-invariant-reload");
	try {
		const own = path.join(dir, "current.jsonl");
		const backend = new HeldBackend(() => false);
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		await storage.writeText(own, transcript(OWNER_ID, "the only session", dir));
		const owner = await SessionManager.open(own, undefined, storage, {
			initialCwd: dir,
			suppressBreadcrumb: true,
		});
		await owner.setSessionFile(own);
		expect({ file: owner.getSessionFile(), left: owner.getLeftSessions() }).toEqual({ file: own, left: [] });
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}, 30_000);

test("a write failure a close cannot take is still named, with its path", async () => {
	const session = "/invariant-frozen/current.jsonl";
	const worker = "/invariant-frozen/current/Worker.jsonl";
	const frozen = Object.freeze(new Error("the store refused the write"));
	// The write fails while the scan is NOT yet looking, so the scan cannot take it: it is the close that must
	// name it. The cell below covers the other half, where the scan itself takes the failure.
	const backend = new HeldBackend((file, body) => file === worker && body.includes("a refused line"));
	const write = backend.writeFull.bind(backend);
	backend.writeFull = async (file, content) => {
		await write(file, content);
		if (file === worker) throw frozen;
	};
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	await storage.writeText(session, transcript(OWNER_ID, "the owner"));
	const owner = await SessionManager.open(session, undefined, storage, {
		initialCwd: "/project",
		suppressBreadcrumb: true,
	});
	storage.writeTextSync(worker, "a refused line\n");
	await backend.issued.promise;
	const warn = vi.spyOn(logger, "warn");
	const errors = vi.spyOn(logger, "error");
	const closing = owner.close();
	backend.release();
	try {
		await closing;
		const said = [...warn.mock.calls, ...errors.mock.calls].map(call => JSON.stringify(call));
		// The failure stays for the manager that owns that session: its own drain must still report it. The close
		// says it is there, under the path it was refused on — the store keeps that path for whoever reports the
		// failure, so the close names the refused session and not the one that happened to drain. Said ONCE: the
		// close's report and the store's "still holds" line are the same fact, and the second is for failures the
		// close could not name at all. And nothing tries to write a mark onto an error that cannot take one.
		const reported = said.filter(
			line =>
				line.includes(worker) &&
				(line.includes("still holds a write failure no drain has reported") ||
					line.includes("refused a write, maybe another session's")),
		);
		expect(reported).toHaveLength(1);
		expect(said.some(line => line.includes("not extensible") || line.includes("read only"))).toBe(false);
		expect(storage.refusedWritePaths()).toEqual([worker]);
	} finally {
		warn.mockRestore();
		errors.mockRestore();
	}
}, 30_000);

test("a frozen failure the scan takes is reported by the close, not replaced by a mark failure", async () => {
	const session = "/invariant-scan-frozen/current.jsonl";
	const worker = "/invariant-scan-frozen/current/Worker.jsonl";
	const frozen = Object.freeze(new Error("the store refused the held write"));
	const backend = new HeldBackend((file, body) => file === worker && body.includes("a refused line"));
	const write = backend.writeFull.bind(backend);
	backend.writeFull = async (file, content) => {
		await write(file, content);
		if (file === worker) throw frozen;
	};
	const storage = new IndexedSessionStorage(backend);
	// The hold is released only once the SCAN has the path in its hands, so the failure arrives inside the
	// scan's own wait and the scan is the one that collects it. Released any earlier, the failure lands before
	// the scan looks, and the cell measures the close's naming instead, which is a different repair.
	const hooks = storage as unknown as { _openWork?: (files: readonly string[]) => Promise<void>[] };
	const openWork = hooks._openWork?.bind(storage);
	if (openWork) {
		hooks._openWork = files => {
			const work = openWork(files);
			if (work.length > 0) backend.release();
			return work;
		};
	}
	await storage.initialize();
	await storage.writeText(session, transcript(OWNER_ID, "the owner"));
	const owner = await SessionManager.open(session, undefined, storage, {
		initialCwd: "/project",
		suppressBreadcrumb: true,
	});
	storage.writeTextSync(worker, "a refused line\n");
	await backend.issued.promise;
	const warn = vi.spyOn(logger, "warn");
	const errors = vi.spyOn(logger, "error");
	try {
		await owner.close();
		const said = [...warn.mock.calls, ...errors.mock.calls].map(call => JSON.stringify(call));
		// The close's own report carries the store's message. A mark written onto the error object would throw a
		// TypeError here, because this error is frozen, and that TypeError would take the refusal's place.
		const reported = said.find(line => line.includes("refused a write, maybe another session's"));
		expect(reported).toContain("the store refused the held write");
		expect(said.some(line => line.includes("not extensible") || line.includes("read only"))).toBe(false);
	} finally {
		backend.release();
		warn.mockRestore();
		errors.mockRestore();
	}
}, 30_000);

test("a close that waits says which path it waits for, how long, and how many are pending", async () => {
	const session = "/invariant-says/current.jsonl";
	const worker = "/invariant-says/current/Worker.jsonl";
	const backend = new HeldBackend((file, body) => file === worker && body.includes(LATE_LINE));
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	await storage.writeText(session, transcript(OWNER_ID, "the owner"));
	const owner = await SessionManager.open(session, undefined, storage, {
		initialCwd: "/project",
		suppressBreadcrumb: true,
	});
	storage.writeTextSync(worker, transcript(WORKER_ID, LATE_LINE));
	await backend.issued.promise;
	// Read without waiting: before this, nothing outside the store could name the path that holds a close.
	expect(storage.pendingWritePaths()).toContain(worker);
	// The report interval is set in process: under `bun test` the preload strips OMP_ variables that are not
	// OMP_TEST_, so an environment override here would measure nothing and look like a working instrument.
	setSessionWaitSaysAfterMs(50);
	const warn = vi.spyOn(logger, "warn");
	const closing = owner.close();
	try {
		const said = await pollFor(
			() =>
				warn.mock.calls
					.map(call => JSON.stringify(call))
					.find(call => call.includes("still waiting for the session store")),
			10_000,
		);
		// Whichever wait holds it (the file's own drain, or the scan of this session and the ones it left), the
		// line must name that wait, the path, the time waited and the paths still holding a write.
		expect(said).toMatch(/"wait":"the (drain|scan) of/);
		expect(said).toContain("waitedMs");
		expect(said).toContain("pendingPaths");
		expect(said).toContain(worker);
	} finally {
		setSessionWaitSaysAfterMs(undefined);
		backend.release();
		await closing;
		warn.mockRestore();
	}
	// The wait is over, so the store says nothing is pending.
	expect(storage.pendingWritePaths()).toEqual([]);
}, 60_000);

/** The interval the SQL cell sets, a hundredth of the default, so a line said on the default cannot pass for its own. */
const SQL_SAYS_AFTER_MS = 50;

// The line the cell above reads is measured on a map-backed store, and the stall it exists for happened on SQL. A
// guarantee proved only on the backend that did not have the fault is the blind instrument this member is about: so
// the same cell runs against each row-lease backend a URL is given for, with the hold on the SQL statement itself.
//
// MEASURED BEFORE THE STORE SAID ITS OWN WAITS: on PostgreSQL this close produced NO line in ten seconds. It never
// reached the three waits the manager wrapped: it stopped earlier, in `#closeLocked`'s close of the session's writer,
// whose flush waits for the held append, and nothing there said anything. That is the case for the store, not the
// manager, being the one that says a wait is running: a guarantee owned by three call sites held for three call
// sites, and twelve others and every caller outside this file got nothing. The store now says it in `drain`,
// `drainSessions` and its writer's flush, and this cell, once marked `failing`, passes on PostgreSQL.
for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	(url ? test : test.skip)(
		`a close waiting on ${adapter} says which path it waits for`,
		async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const hold = holdOn(HELD_SQL_LINE);
			// No claim: a refused lease would move the manager to a new id, and the id lives in the header here.
			const storage = await db.open({ claims: false, lease: STILL, wrap: client => heldClient(client, hold) });
			const dir = db.dir.path();
			const file = path.join(dir, "sessions", "-project-", "current.jsonl");
			await storage.writeText(file, transcript(OWNER_ID, "the owner", dir));
			const owner = await SessionManager.open(file, undefined, storage, {
				initialCwd: dir,
				suppressBreadcrumb: true,
			});
			// Set BEFORE the append. The manager confirms the append with a flush of its writer, the writer's wait
			// starts at that flush and reads the interval there, and the close's own flush joins that same wait. Set
			// after the append, the line this cell asserts ran on the 5 s default, still landed inside the window,
			// and a store that ignored the knob passed.
			setSessionWaitSaysAfterMs(SQL_SAYS_AFTER_MS);
			const warn = vi.spyOn(logger, "warn");
			let closing: Promise<unknown> | undefined;
			try {
				owner.appendMessage(createAssistantMessage(HELD_SQL_LINE));
				await hold.met;
				// Only what is said once the close waits counts.
				const sinceClose = warn.mock.calls.length;
				closing = owner.close();
				// The close stops in `#closeLocked`'s writer close, whose flush waits for the held append: no
				// manager wrapper covers that wait, so the line that must exist is the store's own, for the writer
				// of the closing path. The whole window is read, not its first line: the close is inside the
				// manager's own disk-work queue AND inside the store's writer at the same time, and which of the
				// two timers fires first is a race this cell must not depend on.
				const writerWait = `the drain of the writer appending to ${file}`;
				const line = await pollFor(
					() =>
						warn.mock.calls
							.slice(sinceClose)
							.filter(([message]) => message === "A session is still waiting for the session store")
							.map(([, fields]) => fields)
							.find(fields => fields?.wait === writerWait),
					10_000,
				);
				// ONE line carries all of it: that wait, the closing path and the time waited. Read as the union
				// of the window, another writer's line supplied the wait and the manager's phase line the path,
				// and a closing writer that said nothing passed.
				expect(line).toBeDefined();
				expect(line?.path).toBe(file);
				expect(line?.waitedMs).toBeTypeOf("number");
				// On the interval this cell set: a wait armed on the default says nothing before it. (Not
				// `toMatchObject` with `expect.any`: Bun 1.4.5 writes the matcher into the object it matched.)
				expect(line?.waitedMs).toBeLessThan(SESSION_WAIT_SAYS_AFTER_MS);
			} finally {
				setSessionWaitSaysAfterMs(undefined);
				hold.open();
				await closing?.catch(() => undefined);
				warn.mockRestore();
			}
		},
		90_000,
	);
}
