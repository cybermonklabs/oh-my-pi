/**
 * The store-side findings of Sol's review of the drain invariant, one cell (or a few) per finding, each written to
 * go red on the head before its fix. The invariant they all serve (IndexedSessionStorage.drainSessions): every path
 * that can still receive a write is in the drain set before any step that can yield, and it leaves the set only
 * when the store says it is quiet; an operation that reserves a path before a yield keeps the position it took.
 *
 * The cells import only what the head before these fixes also exports, so a run against that head shows each loss
 * as the behaviour it was, not as a module that fails to link.
 */
import { expect, test, vi } from "bun:test";
import {
	IndexedSessionStorage,
	SessionScanReportedError,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import * as SessionStorageModule from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SessionLeaseLostError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { copyTranscriptTree } from "@oh-my-pi/pi-coding-agent/session/session-transcript-tree";
import { isEnoent, logger, toError } from "@oh-my-pi/pi-utils";
import { nextTurn, until } from "../helpers/refusing-session-stores";
import { HeldBackend } from "./held-session-backend";
import { transcript } from "./sql-session-lease-fixture";

const OWNER_ID = "01a1f000-0000-7000-8000-0000000000a1";
const WORKER_ID = "01a1f000-0000-7000-8000-0000000000a2";
const ACCEPTED = "the destination write the store accepted\n";

/** `_openWork` is protected on the store; a cell hooks it on the instance to act at a precise look of the scan. */
interface ScanHooks {
	_openWork(files: readonly string[]): Promise<void>[];
}

/** Run `step` after `hops` chained microtasks, none of which yields to the event loop. */
function afterMicrotasks(hops: number, step: () => void): void {
	if (hops === 0) step();
	else queueMicrotask(() => afterMicrotasks(hops - 1, step));
}

/** A store whose open is deferred and held until `open()`, over a backend that already holds `files`. */
function storeOpeningLater(files: Record<string, string>): {
	backend: HeldBackend;
	storage: IndexedSessionStorage;
	open: () => void;
} {
	const backend = new HeldBackend(() => false);
	for (const [file, text] of Object.entries(files)) backend.files.set(file, text);
	const opening = Promise.withResolvers<void>();
	backend.init = () => opening.promise;
	const storage = new IndexedSessionStorage(backend);
	storage.openOnFirstUse();
	return { backend, storage, open: () => opening.resolve() };
}

// S1. A deferred delete took the session key's place before the open and the artifact keys' places only after it.

test("S1: a synchronous write called after a deferred delete is refused before it accepts a byte, never erased", async () => {
	const session = "/s1-sync/current.jsonl";
	const child = "/s1-sync/current/Worker.jsonl";
	const { backend, storage, open } = storeOpeningLater({
		[session]: transcript(OWNER_ID, "the owner"),
		[child]: transcript(WORKER_ID, "the worker"),
	});
	const writer = storage.openWriter(child);
	const deleting = storage.deleteSessionWithArtifacts(session);
	const refusals: string[] = [];
	// Each was called AFTER the delete. Accepted, its bytes would be erased by the delete called before it.
	for (const write of [
		() => storage.writeTextSync(session, "the journal written after the delete\n"),
		() => writer.appendSync?.("a worker line appended after the delete\n"),
	]) {
		try {
			write();
			refusals.push("accepted");
		} catch (error) {
			refusals.push(toError(error).name);
		}
	}
	open();
	await deleting;
	await storage.drain().catch(() => {});
	expect({ refusals, stored: [backend.files.get(session), backend.files.get(child)] }).toEqual({
		refusals: ["SessionDeletePendingError", "SessionDeletePendingError"],
		stored: [undefined, undefined],
	});
});

test("S1: an artifact written after a deferred delete was called lands after it, so the delete does not erase it", async () => {
	const session = "/s1-async/current.jsonl";
	const child = "/s1-async/current/Worker.jsonl";
	const { backend, storage, open } = storeOpeningLater({
		[session]: transcript(OWNER_ID, "the owner"),
		[child]: transcript(WORKER_ID, "the worker before the delete"),
	});
	const deleting = storage.deleteSessionWithArtifacts(session);
	const writing = storage.writeText(child, "the worker written after the delete\n");
	open();
	const results = (await Promise.allSettled([deleting, writing])).map(result => result.status);
	expect({ results, session: backend.files.has(session), child: backend.files.get(child) }).toEqual({
		results: ["fulfilled", "fulfilled"],
		session: false,
		child: "the worker written after the delete\n",
	});
});

test("S1: a rename from an artifact onto the session, called while the delete waits for the open, does not deadlock it", async () => {
	const session = "/s1-cycle/current.jsonl";
	const child = "/s1-cycle/current/Worker.jsonl";
	const { backend, storage, open } = storeOpeningLater({
		[session]: transcript(OWNER_ID, "the owner"),
		[child]: transcript(WORKER_ID, "the worker"),
	});
	const deleting = storage.deleteSessionWithArtifacts(session);
	const renaming = storage.rename(child, session);
	const outcomes: string[] = [];
	void Promise.allSettled([deleting, renaming]).then(results => {
		for (const result of results) {
			if (result.status === "fulfilled") outcomes.push("fulfilled");
			else outcomes.push(isEnoent(result.reason) ? "ENOENT" : toError(result.reason).message);
		}
	});
	open();
	// Event-loop turns, not a clock: with the cycle neither operation ever reaches the backend, so no number of
	// turns ends it, and the cell reads what has settled once these have passed.
	await until(() => outcomes.length > 0, "the delete and the rename settled", 500).catch(() => {});
	expect({ outcomes, stored: [...backend.files.keys()] }).toEqual({
		// The rename was called after the delete: it runs after it and finds its source gone.
		outcomes: ["fulfilled", "ENOENT"],
		stored: [],
	});
});

// S2. A branch's transcript copy opened the destination with `flags: "w"` after it had yielded to read its source.

/** A store over a backend that truncates for real, whose read of `from` waits for `release()`. */
async function storeWithHeldRead(from: string): Promise<{
	backend: HeldBackend;
	storage: IndexedSessionStorage;
	reading: Promise<void>;
	release: () => void;
}> {
	const backend = new HeldBackend(() => false);
	backend.truncate = async (...args: unknown[]) => {
		backend.files.set(String(args[0]), "");
	};
	const reading = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	const read = backend.readFull.bind(backend);
	backend.readFull = async file => {
		if (file === from) {
			reading.resolve();
			await gate.promise;
		}
		return read(file);
	};
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	return { backend, storage, reading: reading.promise, release: () => gate.resolve() };
}

function stagedUnder(backend: HeldBackend, dir: string): string[] {
	return [...backend.files.keys()].filter(key => key.startsWith(dir) && key.endsWith(".tmp"));
}

test("S2: a transcript copy keeps a destination write that landed while it read its source", async () => {
	const fromDir = "/s2-race/source";
	const toDir = "/s2-race/destination";
	const from = `${fromDir}/Worker.jsonl`;
	const to = `${toDir}/Worker.jsonl`;
	const { backend, storage, reading, release } = await storeWithHeldRead(from);
	await storage.writeText(from, "the source's line\n");
	const copying = copyTranscriptTree(storage, fromDir, toDir, "*");
	await reading;
	await storage.writeText(to, ACCEPTED);
	release();
	const copied = await copying;
	expect({
		stored: backend.files.get(to),
		copied: copied.map(placement => placement.to),
		staged: stagedUnder(backend, toDir),
	}).toEqual({ stored: ACCEPTED, copied: [], staged: [] });
});

test("S2: a transcript copy that fails cleans up only what it staged, never the destination", async () => {
	const fromDir = "/s2-fail/source";
	const toDir = "/s2-fail/destination";
	const from = `${fromDir}/Worker.jsonl`;
	const to = `${toDir}/Worker.jsonl`;
	const { backend, storage, reading, release } = await storeWithHeldRead(from);
	await storage.writeText(from, "the source's line\n");
	const append = backend.append.bind(backend);
	backend.append = async (file, line) => {
		if (file.startsWith(toDir)) throw new Error("the store refused the copy's append");
		await append(file, line);
	};
	const copying = copyTranscriptTree(storage, fromDir, toDir, "*").then(
		() => "copied",
		error => toError(error).message,
	);
	await reading;
	await storage.writeText(to, ACCEPTED);
	release();
	const outcome = await copying;
	await storage.drain().catch(() => {});
	expect({ outcome, stored: backend.files.get(to), staged: stagedUnder(backend, toDir) }).toEqual({
		outcome: "the store refused the copy's append",
		stored: ACCEPTED,
		staged: [],
	});
});

// S3. The scan's end: one microtask was not enough, and a callback that stopped naming a session dropped it.

/** A store with the parent's first child write held, and a second child write that waits for `secondHeld`. */
async function scanRig(base: string): Promise<{
	backend: HeldBackend;
	storage: IndexedSessionStorage;
	parent: string;
	first: string;
	second: string;
	secondIssued: Promise<void>;
	secondHeld: PromiseWithResolvers<void>;
}> {
	const parent = `${base}/current.jsonl`;
	const first = `${base}/current/First.jsonl`;
	const second = `${base}/current/Second.jsonl`;
	const backend = new HeldBackend((file, body) => file === first && body.includes("the first held write"));
	const secondIssued = Promise.withResolvers<void>();
	const secondHeld = Promise.withResolvers<void>();
	const write = backend.writeFull.bind(backend);
	backend.writeFull = async (file, content) => {
		if (file === second) {
			secondIssued.resolve();
			await secondHeld.promise;
		}
		await write(file, content);
	};
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	await storage.writeText(parent, transcript(OWNER_ID, "the parent"));
	storage.writeTextSync(first, "the first held write\n");
	await backend.issued.promise;
	return { backend, storage, parent, first, second, secondIssued: secondIssued.promise, secondHeld };
}

for (const hops of [2, 64]) {
	test(`S3: a write a ${hops}-hop microtask chain admits at the scan's quiet look is waited for`, async () => {
		const { backend, storage, parent, second, secondIssued, secondHeld } = await scanRig(`/s3-hops-${hops}`);
		const hooks = storage as unknown as ScanHooks;
		const openWork = hooks._openWork.bind(storage);
		const seen = { work: false, chained: false };
		hooks._openWork = files => {
			const work = openWork(files);
			if (work.length > 0) seen.work = true;
			else if (seen.work && !seen.chained) {
				seen.chained = true;
				afterMicrotasks(hops, () => storage.writeTextSync(second, "the second write\n"));
			}
			return work;
		};
		let resolved = false;
		const scanning = storage
			.drainSessions(() => [parent])
			.then(() => {
				resolved = true;
			});
		try {
			await until(() => seen.work, "the scan found the first write");
			backend.release();
			await secondIssued;
			await nextTurn();
			await nextTurn();
			expect({ resolvedWhileSecondHeld: resolved }).toEqual({ resolvedWhileSecondHeld: false });
		} finally {
			secondHeld.resolve();
			backend.release();
			await scanning;
		}
		expect(backend.files.get(second)).toBe("the second write\n");
	});
}

test("S3: the scan is bounded: a write that waits for a later event-loop turn is not waited for", async () => {
	// The other half of the settle rule: the scan believes a quiet look once the job queue it ran in has run dry,
	// and does not wait for a producer that had not started then. Event-loop turns, not a clock.
	const { backend, storage, parent, second, secondIssued, secondHeld } = await scanRig("/s3-bounded");
	const hooks = storage as unknown as ScanHooks;
	const openWork = hooks._openWork.bind(storage);
	const seen = { work: false, scheduled: false };
	hooks._openWork = files => {
		const work = openWork(files);
		if (work.length > 0) seen.work = true;
		else if (seen.work && !seen.scheduled) {
			seen.scheduled = true;
			// Two macrotask turns later: queued before the scan's own settle turn, it runs after it.
			setImmediate(() => setImmediate(() => storage.writeTextSync(second, "a later producer's write\n")));
		}
		return work;
	};
	let resolved = false;
	const scanning = storage
		.drainSessions(() => [parent])
		.then(() => {
			resolved = true;
		});
	try {
		await until(() => seen.work, "the scan found the first write");
		backend.release();
		await secondIssued;
		expect({ resolvedBeforeTheLaterProducer: resolved }).toEqual({ resolvedBeforeTheLaterProducer: true });
	} finally {
		secondHeld.resolve();
		await scanning;
		await storage.drain().catch(() => {});
	}
});

test("S3: a session the scan's callback stops naming is still scanned, so its later write is waited for", async () => {
	const { backend, storage, parent, second, secondIssued, secondHeld } = await scanRig("/s3-shrink");
	let looks = 0;
	// Names the session at its first call only: a left session forgotten while the scan waits.
	const files = (): readonly string[] => (looks++ === 0 ? [parent] : []);
	let resolved = false;
	const scanning = storage.drainSessions(files).then(() => {
		resolved = true;
	});
	try {
		storage.writeTextSync(second, "the second write\n");
		backend.release();
		await secondIssued;
		await nextTurn();
		await nextTurn();
		expect({ resolvedWhileSecondHeld: resolved }).toEqual({ resolvedWhileSecondHeld: false });
	} finally {
		secondHeld.resolve();
		backend.release();
		await scanning;
	}
	expect(backend.files.get(second)).toBe("the second write\n");
});

// S4. A lease fence's refusal of a raw queued write was dropped on the assumption that a manager republishes it.

test("S4: a fence refusal of a raw synchronous write is reported by the scan that covered it, with its path", async () => {
	const parent = "/s4-raw/current.jsonl";
	const child = "/s4-raw/current/Worker.jsonl";
	const backend = new HeldBackend(() => false);
	const write = backend.writeFull.bind(backend);
	const fence = Promise.withResolvers<void>();
	backend.writeFull = async (file, content) => {
		if (file === child) {
			await fence.promise;
			throw new SessionLeaseLostError(child, WORKER_ID);
		}
		await write(file, content);
	};
	const storage = new IndexedSessionStorage(backend);
	const hooks = storage as unknown as ScanHooks;
	const openWork = hooks._openWork.bind(storage);
	// The refusal arrives while the scan waits for the path, as Sol injected it.
	hooks._openWork = files => {
		const work = openWork(files);
		if (work.length > 0) fence.resolve();
		return work;
	};
	await storage.initialize();
	await storage.writeText(parent, transcript(OWNER_ID, "the parent"));
	storage.writeTextSync(child, "a raw write no manager owns\n");
	const outcome = await storage
		.drainSessions(() => [parent])
		.then(
			() => undefined,
			(error: unknown) => error,
		);
	const reported = outcome instanceof SessionScanReportedError ? outcome.failures : undefined;
	expect({
		stored: backend.files.has(child),
		reported: reported?.map(({ path, error }) => [path, error.name]),
	}).toEqual({ stored: false, reported: [[child, "SessionLeaseLostError"]] });
});

test("S4 control: a fence refusal a confirmWrites caller took is that caller's, and no drain reports it again", async () => {
	const session = "/s4-owned/current.jsonl";
	const backend = new HeldBackend(() => false);
	const write = backend.writeFull.bind(backend);
	backend.writeFull = async (file, content) => {
		if (content.includes("a fenced rewrite")) throw new SessionLeaseLostError(session, OWNER_ID);
		await write(file, content);
	};
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	await storage.writeText(session, transcript(OWNER_ID, "the owner"));
	storage.writeTextSync(session, "a fenced rewrite\n");
	const heard = await storage.confirmWrites(session).then(
		() => "confirmed",
		error => toError(error).name,
	);
	const drained = await storage.drain(session).then(
		() => "clean",
		error => toError(error).name,
	);
	expect({ heard, drained }).toEqual({ heard: "SessionLeaseLostError", drained: "clean" });
});

// S5. The scan reported its first failure and stranded the rest.

test("S5: a scan reports every failure it takes, each with its path, and strands none", async () => {
	const parent = "/s5-two/current.jsonl";
	const one = "/s5-two/current/One.jsonl";
	const two = "/s5-two/current/Two.jsonl";
	const backend = new HeldBackend(() => false);
	const write = backend.writeFull.bind(backend);
	const refuse = Promise.withResolvers<void>();
	backend.writeFull = async (file, content) => {
		if (file === one || file === two) {
			await refuse.promise;
			throw new Error(`the store refused ${file}`);
		}
		await write(file, content);
	};
	const storage = new IndexedSessionStorage(backend);
	const hooks = storage as unknown as ScanHooks;
	const openWork = hooks._openWork.bind(storage);
	hooks._openWork = files => {
		const work = openWork(files);
		if (work.length > 0) refuse.resolve();
		return work;
	};
	await storage.initialize();
	await storage.writeText(parent, transcript(OWNER_ID, "the parent"));
	storage.writeTextSync(one, "one\n");
	storage.writeTextSync(two, "two\n");
	const outcome = await storage
		.drainSessions(() => [parent])
		.then(
			() => undefined,
			(error: unknown) => error,
		);
	const reported = outcome instanceof SessionScanReportedError ? outcome.failures : undefined;
	expect({
		reported: reported?.map(({ path, error }) => [path, error.message]),
		stranded: storage.refusedWritePaths(),
	}).toEqual({
		reported: [
			[one, `the store refused ${one}`],
			[two, `the store refused ${two}`],
		],
		stranded: [],
	});
});

test("S5: failures recorded before a scan stay for their owners, and the store gives every one with its error", async () => {
	const parent = "/s5-six/current.jsonl";
	const children = Array.from({ length: 6 }, (_, index) => `/s5-six/current/Worker${index}.jsonl`);
	const backend = new HeldBackend(() => false);
	const write = backend.writeFull.bind(backend);
	backend.writeFull = async (file, content) => {
		if (children.includes(file)) throw new Error(`the store refused ${file}`);
		await write(file, content);
	};
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	await storage.writeText(parent, transcript(OWNER_ID, "the parent"));
	for (const child of children) storage.writeTextSync(child, "a refused line\n");
	await until(() => storage.pendingWritePaths().length === 0, "the six refusals settled");
	// A refusal with nothing queued is left for the manager that owns its session (the existing contract).
	await storage.drainSessions(() => [parent]);
	expect(storage.refusedWrites().map(({ path, error }) => [path, error.message])).toEqual(
		children.map(child => [child, `the store refused ${child}`]),
	);
});

// S6. The store is the one that says a wait on it is still going on, whoever waits.

/** The store's "still waiting" lines `warn` recorded, as their context objects. */
function waitLines(warn: { mock: { calls: unknown[][] } }): Record<string, unknown>[] {
	return warn.mock.calls
		.filter(([message]) => message === "A session is still waiting for the session store")
		.map(([, context]) => context as Record<string, unknown>);
}

test("S6: a direct drain of one path, with no manager anywhere, says it is waiting, with the path and the pending count", async () => {
	const session = "/s6-drain/current.jsonl";
	const backend = new HeldBackend("a held line");
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	storage.writeTextSync(session, "a held line\n");
	await backend.issued.promise;
	const warn = vi.spyOn(logger, "warn");
	vi.useFakeTimers();
	try {
		const draining = storage.drain(session);
		const scanning = storage.drainSessions(() => [session]);
		// The default interval, 5 s, on a fake clock: nothing in this process may set it shorter for this cell.
		vi.advanceTimersByTime(5_001);
		vi.useRealTimers();
		backend.release();
		await Promise.all([draining, scanning]);
		const lines = waitLines(warn);
		expect(lines.map(({ wait, path, pending, pendingPaths }) => ({ wait, path, pending, pendingPaths }))).toEqual([
			{ wait: `the drain of ${session}`, path: session, pending: 1, pendingPaths: [session] },
			{ wait: "the scan of the sessions a close named", path: session, pending: 1, pendingPaths: [session] },
		]);
		expect(lines.every(line => typeof line.waitedMs === "number")).toBe(true);
	} finally {
		vi.useRealTimers();
		backend.release();
		warn.mockRestore();
	}
});

test("S6: a writer's flush and close, where a SQL close was measured held, say the wait once per writer", async () => {
	// Measured on PostgreSQL: a close whose append is held waits in the writer's close (its flush), before it ever
	// calls drain() or drainSessions(), so a store that said only those two waits said nothing there.
	const session = "/s6-writer/current.jsonl";
	const backend = new HeldBackend("a held line");
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	const writer = storage.openWriter(session);
	writer.appendSync?.("a held line\n");
	await backend.issued.promise;
	const warn = vi.spyOn(logger, "warn");
	vi.useFakeTimers();
	try {
		// The manager confirms each appended entry with a flush, and its close is one more waiter on the same queue:
		// three callers, one wait, so one line, not three.
		const waiting = [writer.flush(), writer.flush(), writer.close()];
		vi.advanceTimersByTime(5_001);
		vi.useRealTimers();
		backend.release();
		await Promise.all(waiting);
		expect(
			waitLines(warn).map(({ wait, path, pending, pendingPaths }) => ({ wait, path, pending, pendingPaths })),
		).toEqual([
			{
				wait: `the drain of the writer appending to ${session}`,
				path: session,
				pending: 1,
				pendingPaths: [session],
			},
		]);
	} finally {
		vi.useRealTimers();
		backend.release();
		warn.mockRestore();
	}
});

test("S6: the interval is the store's knob, read again at each wait", async () => {
	const session = "/s6-knob/current.jsonl";
	const backend = new HeldBackend("a held line");
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	storage.writeTextSync(session, "a held line\n");
	await backend.issued.promise;
	const warn = vi.spyOn(logger, "warn");
	vi.useFakeTimers();
	try {
		SessionStorageModule.setSessionWaitSaysAfterMs(40);
		expect(SessionStorageModule.sessionWaitSaysAfterMs()).toBe(40);
		const draining = storage.drain();
		vi.advanceTimersByTime(41);
		vi.useRealTimers();
		backend.release();
		await draining;
		expect(waitLines(warn).map(({ wait, pending }) => ({ wait, pending }))).toEqual([
			{ wait: "the drain of the whole store", pending: 1 },
		]);
	} finally {
		SessionStorageModule.setSessionWaitSaysAfterMs(undefined);
		vi.useRealTimers();
		backend.release();
		warn.mockRestore();
	}
	expect(SessionStorageModule.sessionWaitSaysAfterMs()).toBe(SessionStorageModule.SESSION_WAIT_SAYS_AFTER_MS);
});
