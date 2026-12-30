/**
 * The drain invariant, one cell per way of breaking it.
 *
 * THE INVARIANT (stated where the drain set is built, `IndexedSessionStorage.drainSessions`): every path that can
 * still receive a write is in the drain set before any step that can yield, and it leaves the set only when the
 * store says it is quiet. An operation that reserves a path before a yield keeps the position it took.
 *
 * Every session file here carries neither an id nor a timestamp: a filename-derived match is the instrument's own
 * blind spot, and two losses closed earlier hid behind it.
 */
import { expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { IndexedSessionStorage, sessionScanReported } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import {
	SessionCloseNotDrainedError,
	SessionManager,
	setSessionCloseDrainBoundMs,
	setSessionWaitSaysAfterMs,
} from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { logger } from "@oh-my-pi/pi-utils";
import { nextTurn, until } from "../helpers/refusing-session-stores";
import { endsMeanwhile, HeldBackend } from "./held-session-backend";
import { transcript } from "./sql-session-lease-fixture";

const OWNER_ID = "01a1f000-0000-7000-8000-0000000000f1";
const WORKER_ID = "01a1f000-0000-7000-8000-0000000000f2";
const LATE_LINE = "the subagent line written after the move";

async function tempDir(name: string): Promise<string> {
	return await fs.mkdtemp(path.join(os.tmpdir(), `${name}-`));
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
		override drainSessions(): Promise<readonly string[]> {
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

test("a write failure the scan does not take is kept by the close, with its path", async () => {
	const session = "/invariant-frozen/current.jsonl";
	const worker = "/invariant-frozen/current/Worker.jsonl";
	const frozen = Object.freeze(new Error("the store refused the write"));
	// The write fails while the scan is NOT yet looking, so the scan cannot take it: it is the close's own drain
	// that takes it. The cell below covers the other half, where the scan itself takes the failure.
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
	const closing = owner.close().then(
		() => undefined,
		(error: unknown) => error,
	);
	backend.release();
	try {
		const closed = await closing;
		const said = [...warn.mock.calls, ...errors.mock.calls].map(call => JSON.stringify(call));
		// The close's drain of the worker path takes this failure in time, so the close keeps it under that path
		// and rejects with it: a close that only said it would answer success on a line the store does not hold.
		// Nothing tries to write a mark onto an error that cannot take one.
		expect(closed).toBeInstanceOf(SessionCloseNotDrainedError);
		if (!(closed instanceof SessionCloseNotDrainedError)) throw new Error("the close did not refuse");
		expect({ refused: closed.refused?.paths, cause: closed.cause }).toEqual({ refused: [worker], cause: frozen });
		expect(said.some(line => line.includes(worker))).toBe(true);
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
		// The scan took the store's last word on that write, so this close is the one that must say it: it refuses
		// rather than answering success, and its report carries the store's own message.
		const closed = await owner.close().then(
			() => "ended",
			(error: unknown) => `refused: ${error instanceof Error ? error.constructor.name : String(error)}`,
		);
		const said = [...warn.mock.calls, ...errors.mock.calls].map(call => JSON.stringify(call));
		// A mark written onto the error object would throw a TypeError here, because this error is frozen, and
		// that TypeError would take the refusal's place.
		const reported = said.find(line => line.includes("refused a write, maybe another session's"));
		expect(reported).toContain("the store refused the held write");
		expect(said.some(line => line.includes("not extensible") || line.includes("read only"))).toBe(false);
		expect(closed).toBe("refused: SessionCloseNotDrainedError");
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
		const said = await Promise.race([
			(async () => {
				for (;;) {
					const line = warn.mock.calls
						.map(call => JSON.stringify(call))
						.find(call => call.includes("still waiting for the session store"));
					if (line) return line;
					await Bun.sleep(10);
				}
			})(),
			Bun.sleep(10_000).then(() => undefined),
		]);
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

/**
 * A store whose looks a row can watch: `onLook` runs at every look of a scan, with the work that look found
 * open. The rows below need the moment right after the look that found nothing, which no public call reaches.
 */
class WatchedStorage extends IndexedSessionStorage {
	/** Runs at every look of a scan, with the open work that look found. */
	onLook: ((open: ReadonlyArray<{ path: string; work: Promise<unknown> }>) => void) | undefined;
	quietLooks = 0;
	protected override _openWork(files: readonly string[]): Array<{ path: string; work: Promise<unknown> }> {
		const open = super._openWork(files);
		if (open.length === 0) this.quietLooks++;
		this.onLook?.(open);
		return open;
	}
}

/** A backend that holds one write, then refuses it: a failure the store records for that path. */
function refusingBackend(line: string): { backend: HeldBackend; issued: Promise<void>; letGo: () => void } {
	const backend = new HeldBackend(() => false);
	const issued = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	const refuse = async (): Promise<never> => {
		issued.resolve();
		await gate.promise;
		throw new Error("the store refused this write after holding it");
	};
	const append = backend.append.bind(backend);
	const writeFull = backend.writeFull.bind(backend);
	backend.append = async (file: string, text: string): Promise<void> =>
		text.includes(line) ? refuse() : append(file, text);
	backend.writeFull = async (file: string, content: string): Promise<void> =>
		content.includes(line) ? refuse() : writeFull(file, content);
	return { backend, issued: issued.promise, letGo: () => gate.resolve() };
}

// The scan takes the failures of the paths it covered with NO await after the look that found them quiet. Both
// rows below put something in the microtask right after that look and show it finds nothing left to take: the
// first reads the store's record, the second drains the whole store, which would take the record if it were
// still there. Each is red when an `await` is put back before the scan takes its failures.
test("a microtask after the quiet look cannot see the scan's covered failure", async () => {
	const session = "/scan-boundary/current.jsonl";
	const worker = "/scan-boundary/current/Worker.jsonl";
	const failure = new Error("a worker write the store refuses during the scan");
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const afterQuiet = Promise.withResolvers<boolean>();
	const backend = new HeldBackend(() => false);
	const write = backend.writeFull.bind(backend);
	backend.writeFull = async (file, text) => {
		if (file !== worker) return write(file, text);
		entered.resolve();
		await release.promise;
		throw failure;
	};
	const storage = new WatchedStorage(backend);
	await storage.initialize();
	await storage.writeText(session, transcript(OWNER_ID, "the owner"));
	storage.writeTextSync(worker, transcript(WORKER_ID, "the worker line"));
	await entered.promise;
	let reached = false;
	let scheduled = false;
	storage.onLook = open => {
		if (open.some(work => work.path === worker)) {
			// The look that still SEES the worker's write lets it go, so the next look is the quiet one.
			reached = true;
			release.resolve();
		} else if (reached && !scheduled && storage.refusedWritePaths().includes(worker)) {
			scheduled = true;
			queueMicrotask(() => afterQuiet.resolve(storage.refusedWritePaths().includes(worker)));
		}
	};
	const scanned = await storage
		.drainSessions(() => [session])
		.then(
			() => "quiet",
			(error: unknown) => String(error),
		);
	// The instrument ran: a row whose hook never fired would otherwise read as a pass.
	expect({ reached, scheduled }).toEqual({ reached: true, scheduled: true });
	expect(backend.files.has(worker)).toBe(false);
	expect(scanned).toContain(failure.message);
	expect(await Promise.race([afterQuiet.promise, Bun.sleep(500).then(() => "not run")])).toBe(false);
}, 30_000);

test("a drain in the microtask after the quiet look finds the failure already taken", async () => {
	const held = "a line the store holds and then refuses";
	const made = refusingBackend(held);
	const storage = new WatchedStorage(made.backend);
	await storage.initialize();
	const session = "/scan-boundary-drain/current.jsonl";
	storage.writeTextSync(session, `${held}\n`);
	await made.issued;
	let sibling = "not run";
	let scheduled = false;
	storage.onLook = open => {
		if (open.length > 0 || scheduled || !storage.refusedWritePaths().includes(session)) return;
		scheduled = true;
		queueMicrotask(() => {
			sibling = "ran";
			void storage.drain().then(
				() => {
					sibling = "clean";
				},
				(error: unknown) => {
					sibling = `took: ${error instanceof Error ? error.message : String(error)}`;
				},
			);
		});
	};
	const scanning = storage
		.drainSessions(() => [session], { boundMs: 5_000 })
		.then(
			paths => `resolved ${JSON.stringify(paths)}`,
			(error: unknown) =>
				sessionScanReported(error) ? "rejected with the reported failure" : `rejected: ${String(error)}`,
		);
	made.letGo();
	const scanned = await scanning;
	await Bun.sleep(20);
	// The other drain RAN: an instrument that never fired would leave "not run" here and prove nothing.
	expect(sibling).not.toBe("not run");
	expect({ scanned, sibling }).toEqual({ scanned: "rejected with the reported failure", sibling: "clean" });
}, 30_000);

// A line under the session, written by another writer (a subagent's transcript), that the store refuses while the
// parent's close covers it. The scan TAKES that failure, so the question this row answers is whether the writer
// that wrote the line still learns of it: if it did not, the refusal would be known to nobody who can act on it.
test("a worker's own writer is told of a refusal the parent's close took from the store", async () => {
	const held = "a worker line the store holds and then refuses";
	const made = refusingBackend(held);
	const storage = new IndexedSessionStorage(made.backend);
	await storage.initialize();
	const session = "/worker-told/current.jsonl";
	const worker = "/worker-told/current/Worker.jsonl";
	await storage.writeText(session, transcript(OWNER_ID, "the owner"));
	const owner = await SessionManager.open(session, undefined, storage, {
		initialCwd: "/project",
		suppressBreadcrumb: true,
	});
	// The writer handle a subagent manager holds for its own transcript.
	const writer = storage.openWriter(worker);
	const appended = writer.append(`${held}\n`).then(
		() => "landed",
		(error: unknown) => `refused: ${error instanceof Error ? error.message : String(error)}`,
	);
	await made.issued;
	const closing = owner.close().then(
		() => "ended",
		(error: unknown) => `refused: ${error instanceof Error ? error.constructor.name : String(error)}`,
	);
	await Bun.sleep(50);
	made.letGo();
	const closed = await closing;
	const told = await appended;
	const flushed = await writer.flush().then(
		() => "clean",
		(error: unknown) => `refused: ${error instanceof Error ? error.message : String(error)}`,
	);
	// The instrument saw the write fail: otherwise this row measures nothing.
	expect(made.backend.files.get(worker)?.includes(held) ?? false).toBe(false);
	// Its own writer learns, by the promise of the append and by its flush, whoever took the store's record.
	expect(told).toContain("refused");
	expect(flushed).toContain("refused");
	// And the close that covered that line does not answer success on it.
	expect(closed).toContain("refused");
}, 30_000);

/**
 * A close drains the key it is closing inside its own disk queue, BEFORE the drain whose report the close makes.
 * A drain TAKES the failure it reports, so a failure that reached a swallowing catch there was gone from the
 * store by the time the close drained again: the report named nothing, `refusedWritePaths()` had nothing left,
 * and the only record was the latch's "Session persistence error.", written for a session's FIRST failure alone.
 *
 * The row arms ONE drain of the closing key to throw, so it measures that phase and not the close's own drain:
 * the store reports a failure once, which is what taking it means, and more than one drain of that key must have
 * run for the phase under test to have run at all.
 */
test("a refusal an earlier close phase took out of the store is still named by the close", async () => {
	const session = "/close-phase-took/current.jsonl";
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
		await owner.close().catch(() => undefined);
		const lines = [...warn.mock.calls, ...errors.mock.calls].map(call => JSON.stringify(call));
		// The failure a phase before the close's own drain took, named ONCE by the close's own report. Any line
		// carrying the message is not enough: the latch logs a failed disk-work step with its message too, and
		// that line is there whether or not the close names what it took.
		const report = "refused a write, maybe another session's";
		expect(lines.filter(line => line.includes(report) && line.includes(taken.message)).length).toBe(1);
		// The cell is about a phase BEFORE the close's own drain, so it must be sure that phase ran: more than one
		// drain of the closing key, and the store with nothing left to report afterwards.
		expect(storage.drains).toBeGreaterThan(1);
		expect(storage.refusedWritePaths()).toEqual([]);
	} finally {
		warn.mockRestore();
		errors.mockRestore();
	}
}, 30_000);

// The scan takes a covered path's failure at the look that found it quiet. A write queued right after that look keeps
// the scan going until its bound, and a scan that then returned the still-queued keys alone had taken the failure
// out of the store's record and reported it to nobody. It throws the failure with those keys instead. The control
// is the same scan with nothing queued after the quiet look: it throws the failure with no keys.
for (const writeAfterQuiet of [false, true]) {
	test(`a scan that ends at its bound still throws the failure it took at the quiet look (${writeAfterQuiet ? "a write follows that look" : "control: nothing follows"})`, async () => {
		const refusedLine = "a worker line the store refuses";
		const heldLine = "a later worker line the store holds";
		const failure = new Error("the store refused the covered worker line");
		const backend = new HeldBackend(() => false);
		const issued = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const hold = Promise.withResolvers<void>();
		const write = backend.writeFull.bind(backend);
		backend.writeFull = async (file, content) => {
			if (content.includes(refusedLine)) {
				issued.resolve();
				await gate.promise;
				throw failure;
			}
			if (content.includes(heldLine)) await hold.promise;
			await write(file, content);
		};
		const storage = new WatchedStorage(backend);
		await storage.initialize();
		const session = "/scan-bound/current.jsonl";
		const refused = "/scan-bound/current/First.jsonl";
		const later = "/scan-bound/current/Second.jsonl";
		storage.writeTextSync(refused, `${refusedLine}\n`);
		await issued.promise;
		let scheduled = false;
		storage.onLook = open => {
			if (!writeAfterQuiet || scheduled || open.length > 0 || !storage.refusedWritePaths().includes(refused)) return;
			scheduled = true;
			queueMicrotask(() => storage.writeTextSync(later, `${heldLine}\n`));
		};
		try {
			const scanning = storage
				.drainSessions(() => [session], { boundMs: 300 })
				.then(
					paths => ({ ended: "resolved", reported: false, cause: "", stillQueued: [...paths] }),
					(error: unknown) => ({
						ended: "rejected",
						reported: sessionScanReported(error),
						cause: error instanceof Error && error.cause instanceof Error ? error.cause.message : String(error),
						stillQueued:
							error instanceof Error && "stillQueued" in error && Array.isArray(error.stillQueued)
								? error.stillQueued.map(String)
								: [],
					}),
				);
			gate.resolve();
			const scanned = await scanning;
			console.log(JSON.stringify({ writeAfterQuiet, scheduled, scanned }));
			// The instrument ran exactly when asked.
			expect(scheduled).toBe(writeAfterQuiet);
			expect(backend.files.has(refused)).toBe(false);
			expect(scanned).toEqual({
				ended: "rejected",
				reported: true,
				cause: failure.message,
				stillQueued: writeAfterQuiet ? [later] : [],
			});
		} finally {
			hold.resolve();
		}
	}, 30_000);
}

// The same at a close: its scan takes a subagent's refusal at the quiet look and then runs to its bound. The close
// names the refusal in its own report, read the moment it returns (a line said after that reaches nobody who acted
// on the close), carries it as its cause, and a second close does not answer success on it. The control has nothing
// queued after that look: the scan ends at once with the refusal. The third case is a store that stops at its bound
// and answers one round trip later, as a SQL store answers once its query returns: given the close's own deadline,
// that answer came after the close had returned, and the refusal was told to nobody who acted on the close.
for (const { writeAfterQuiet, roundTrip } of [
	{ writeAfterQuiet: false, roundTrip: false },
	{ writeAfterQuiet: true, roundTrip: false },
	{ writeAfterQuiet: true, roundTrip: true },
]) {
	test(`a close whose scan took a subagent's refusal names it ${writeAfterQuiet ? `although the scan then ran to its bound${roundTrip ? " and answered a round trip after it" : ""}` : "when the scan ends at once (control)"}, and a second close refuses too`, async () => {
		const refusedLine = "a worker line the store refuses at the close";
		const heldLine = "a later worker line the store holds at the close";
		const failure = new Error("the store refused the worker line the close covered");
		const backend = new HeldBackend(() => false);
		const issued = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const hold = Promise.withResolvers<void>();
		const write = backend.writeFull.bind(backend);
		backend.writeFull = async (file, content) => {
			if (content.includes(refusedLine)) {
				issued.resolve();
				await gate.promise;
				throw failure;
			}
			if (content.includes(heldLine)) await hold.promise;
			await write(file, content);
		};
		const storage = new WatchedStorage(backend);
		await storage.initialize();
		const session = "/scan-bound-close/current.jsonl";
		const refused = "/scan-bound-close/current/X.jsonl";
		const later = "/scan-bound-close/current/Y.jsonl";
		await storage.writeText(session, transcript(OWNER_ID, "the owner"));
		const owner = await SessionManager.open(session, undefined, storage, {
			initialCwd: "/project",
			suppressBreadcrumb: true,
		});
		storage.writeTextSync(refused, `${refusedLine}\n`);
		await issued.promise;
		let scheduled = false;
		storage.onLook = open => {
			if (!writeAfterQuiet || scheduled || open.length > 0 || !storage.refusedWritePaths().includes(refused)) return;
			scheduled = true;
			queueMicrotask(() => storage.writeTextSync(later, `${heldLine}\n`));
		};
		const scan = storage.drainSessions.bind(storage);
		const entered = Promise.withResolvers<void>();
		storage.drainSessions = (files, options) => {
			entered.resolve();
			const scanned = scan(files, options);
			// The round trip is a real 1 ms timer on purpose: it puts the scan's answer after its own deadline, as
			// the store's would be, so the close must have given its scan a deadline before its own.
			return roundTrip ? scanned.finally(() => Bun.sleep(1)) : scanned;
		};
		setSessionCloseDrainBoundMs(400);
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const errors = vi.spyOn(logger, "error").mockImplementation(() => {});
		try {
			const closing = owner.close().then(
				() => undefined,
				(error: unknown) => error,
			);
			await entered.promise;
			gate.resolve();
			const first = await closing;
			const named = [...warn.mock.calls, ...errors.mock.calls].some(call =>
				JSON.stringify(call).includes(failure.message),
			);
			const cause = first instanceof Error && first.cause instanceof Error ? first.cause.message : undefined;
			hold.resolve();
			await until(() => !storage.pendingWritePaths().includes(later), "the later write landed");
			const second = await owner.close().then(
				() => "ended",
				(error: unknown) => (error instanceof Error ? error.constructor.name : String(error)),
			);
			console.log(
				JSON.stringify({ writeAfterQuiet, roundTrip, scheduled, first: String(first), named, cause, second }),
			);
			expect(scheduled).toBe(writeAfterQuiet);
			expect(backend.files.has(refused)).toBe(false);
			expect({
				first: first instanceof Error ? first.constructor.name : String(first),
				named,
				cause,
				second,
			}).toEqual({
				first: "SessionCloseNotDrainedError",
				named: true,
				cause: failure.message,
				second: "SessionCloseNotDrainedError",
			});
		} finally {
			hold.resolve();
			warn.mockRestore();
			errors.mockRestore();
			setSessionCloseDrainBoundMs(undefined);
		}
	}, 30_000);
}

// A second failure on a path that already holds one is the store's only record of that write, as the first is of
// its own. The whole-store drain reports both, also after a write lands elsewhere, which ends the store-wide hint
// that once was the second failure's only record. The control has nothing landing after the second failure.
for (const landsAfter of [false, true]) {
	test(`the whole-store drain reports both failures on one path (${landsAfter ? "a write lands after the second" : "control: nothing lands after"})`, async () => {
		const backend = new HeldBackend(() => false);
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const held = "/two-refusals/held/child.jsonl";
		const firstRefusal = "the first refusal on the held path";
		const secondRefusal = "the second refusal on the held path";
		const write = backend.writeFull.bind(backend);
		backend.writeFull = async (file, body) => {
			if (file === held && body.includes("first")) throw new Error(firstRefusal);
			if (file === held && body.includes("second")) throw new Error(secondRefusal);
			await write(file, body);
		};
		storage.writeTextSync(held, "first\n");
		await until(() => storage.refusedWritePaths().includes(held), "the first write was refused");
		storage.writeTextSync("/two-refusals/landing-1.jsonl", "lands\n");
		await storage.confirmWrites("/two-refusals/landing-1.jsonl");
		storage.writeTextSync(held, "second\n");
		await until(() => !storage.pendingWritePaths().includes(held), "the second write settled");
		if (landsAfter) {
			storage.writeTextSync("/two-refusals/landing-2.jsonl", "lands too\n");
			await storage.confirmWrites("/two-refusals/landing-2.jsonl");
		}
		const outcome = await storage.drain().then(
			() => "clean",
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);
		console.log(JSON.stringify({ landsAfter, outcome, after: storage.refusedWritePaths() }));
		expect(outcome).toContain(firstRefusal);
		expect(outcome).toContain(secondRefusal);
		expect(storage.refusedWritePaths()).toEqual([]);
	}, 30_000);
}
