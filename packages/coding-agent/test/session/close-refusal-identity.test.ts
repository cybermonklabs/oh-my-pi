/**
 * What a close keeps of a refusal it took, on which paths, and what makes it good: every refusal any drain of a close
 * takes in time is kept, the file it closes among them; each refused write is owed on its own path, until its own
 * entries are on that path together, also when one error object refused two writes; and a close waits out its own
 * bound, not its scan's, for what that scan left queued.
 */
import { expect, test, vi } from "bun:test";
import { IndexedSessionStorage } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import {
	SessionCloseNotDrainedError,
	SessionFlushNotDrainedError,
	SessionManager,
	setSessionCloseDrainBoundMs,
} from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { logger } from "@oh-my-pi/pi-utils";
import { until } from "../helpers/refusing-session-stores";
import { HeldBackend } from "./held-session-backend";
import { transcript } from "./sql-session-lease-fixture";

const ROOT = "/identity/owner.jsonl";
const A = "/identity/owner/A.jsonl";
const B = "/identity/owner/B.jsonl";
const OWNER_ID = "01a1f000-0000-7000-8000-00000000c1d0";

/** A write a row holds at the backend until it lands or refuses it. */
interface Held {
	readonly entered: Promise<void>;
	land(): void;
	refuse(error: Error): void;
}

/** A session over a map-backed store whose next write on a held path waits for the row. */
async function openSession(scan: boolean) {
	const backend = new HeldBackend(() => false);
	const gates = new Map<
		string,
		{ entered: PromiseWithResolvers<void>; outcome: PromiseWithResolvers<Error | undefined> }
	>();
	const write = backend.writeFull.bind(backend);
	backend.writeFull = async (file, content) => {
		const gate = gates.get(file);
		if (gate) {
			gates.delete(file);
			gate.entered.resolve();
			const refusal = await gate.outcome.promise;
			if (refusal) throw refusal;
		}
		await write(file, content);
	};
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	await storage.writeText(ROOT, transcript(OWNER_ID, "the owner"));
	const manager = await SessionManager.open(ROOT, undefined, storage, {
		initialCwd: "/identity",
		suppressBreadcrumb: true,
	});
	if (!scan) Object.defineProperty(storage, "drainSessions", { value: undefined, configurable: true });
	const hold = (path: string): Held => {
		const entered = Promise.withResolvers<void>();
		const outcome = Promise.withResolvers<Error | undefined>();
		gates.set(path, { entered, outcome });
		return {
			entered: entered.promise,
			land: () => outcome.resolve(undefined),
			refuse: error => outcome.resolve(error),
		};
	};
	return { backend, storage, manager, hold };
}

interface Outcome {
	kind: "ok" | "close" | "flush";
	paths: string[];
	refused: string[];
	cause: string | undefined;
	message: string;
}

const OK = { kind: "ok", refused: [], cause: undefined };

/** How a close or a flush ended: the paths its refusal names, the store's refused ones and its cause. */
async function outcomeOf(pending: Promise<void>): Promise<Outcome> {
	try {
		await pending;
		return { kind: "ok", paths: [], refused: [], cause: undefined, message: "" };
	} catch (error) {
		if (!(error instanceof SessionCloseNotDrainedError) && !(error instanceof SessionFlushNotDrainedError)) {
			throw error;
		}
		return {
			kind: error instanceof SessionCloseNotDrainedError ? "close" : "flush",
			paths: [...error.paths].sort(),
			refused: [...(error.refused?.paths ?? [])].sort(),
			cause: error.cause instanceof Error ? error.cause.message : undefined,
			message: error.message,
		};
	}
}

/** Silence the close's lines, and read back whether one carried `text`. */
function listen() {
	const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
	const errors = vi.spyOn(logger, "error").mockImplementation(() => {});
	return {
		said: (text: string) =>
			[...warn.mock.calls, ...errors.mock.calls].some(call => JSON.stringify(call).includes(text)),
		stop: () => {
			warn.mockRestore();
			errors.mockRestore();
		},
	};
}

/**
 * A subagent's write that settles before a scan-less store's first close, or while that close's whole-store drain
 * waits for it, then the close, a flush and a second close. `scanFails`: the store has a scan, which rejects with
 * a failure of its own (not marked as the scan's report of refused writes), so the close drains the whole store
 * after it.
 */
async function keptFromOwnDrains(refuse: boolean, during: boolean, scanFails = false): Promise<void> {
	const { backend, storage, manager, hold } = await openSession(scanFails);
	if (scanFails) storage.drainSessions = () => Promise.reject(new Error("the store's scan failed"));
	const failure = new Error("the store refused the subagent's line");
	const write = hold(A);
	const drain = storage.drain.bind(storage);
	const wholeStore = Promise.withResolvers<void>();
	storage.drain = file => {
		if (file === undefined) wholeStore.resolve();
		return drain(file);
	};
	const settle = () => (refuse ? write.refuse(failure) : write.land());
	storage.writeTextSync(A, "the subagent's line\n");
	await write.entered;
	if (!during) {
		settle();
		await until(() => !storage.pendingWritePaths().includes(A), "the subagent's write settled");
	}
	const lines = listen();
	try {
		const closing = outcomeOf(manager.close());
		if (during) {
			await wholeStore.promise;
			// The whole-store drain waits on the held write now: it is the one that takes the refusal.
			expect(storage.pendingWritePaths()).toContain(A);
			settle();
		}
		const first = await closing;
		const flush = await outcomeOf(manager.flush());
		const again = await outcomeOf(manager.close());
		console.log(JSON.stringify({ refuse, during, first, flush, again }));
		expect(backend.files.get(A)).toBe(refuse ? undefined : "the subagent's line\n");
		expect(lines.said(failure.message)).toBe(refuse);
		const owed = { refused: [A], cause: failure.message };
		const closeOwed = { kind: "close", ...owed };
		const kept = { first: closeOwed, flush: { kind: "flush", ...owed }, again: closeOwed };
		expect({ first, flush, again }).toMatchObject(refuse ? kept : { first: OK, flush: OK, again: OK });
	} finally {
		lines.stop();
	}
}

// The first close's own drains (the drain of the file it closes, which hands over the store-wide hint, and the
// whole-store drain of a store with no scan) took a subagent's refusal and only said it: the close, the flush and
// every close after it answered success while the line was nowhere. That holds for a refusal recorded before the
// close and for one the whole-store drain itself waited for. The control is the same write landing then.
for (const during of [false, true]) {
	for (const refuse of [false, true]) {
		const when = during ? "during the whole-store drain" : "before the close";
		test(`a refusal the first close's own drains take is kept for every later close and flush (${refuse ? "refused" : "control: it lands"} ${when})`, async () => {
			await keptFromOwnDrains(refuse, during);
		}, 30_000);
	}
}

// A scan that rejects with a failure of its own (not marked as its report of refused writes) has lost no write: the
// close drains the whole store after it, and every refusal that drain takes is kept like any other. The control is
// the same write landing during that drain.
for (const refuse of [false, true]) {
	test(`a refusal the whole-store drain after a failed scan takes is kept (${refuse ? "refused" : "control: it lands"})`, async () => {
		await keptFromOwnDrains(refuse, true, true);
	}, 30_000);
}

// One error object refused writes on two paths, after the first close gave up on both. A drain of one path hands it
// back, and the store names the first path it recorded it under; kept under that one alone, the second write was
// owed by no one once the first landed again. Each is kept under every path the store holds a write refused with it
// on. The control refuses each write with its own error.
for (const shared of [false, true]) {
	test(`a refusal of two writes under one error object is kept on both paths when a drain of one takes it (${shared ? "one error" : "control: two errors"})`, async () => {
		setSessionCloseDrainBoundMs(200);
		const { backend, storage, manager, hold } = await openSession(true);
		const errA = new Error("the store refused A's line");
		const errB = shared ? errA : new Error("the store refused B's line");
		const a = hold(A);
		const b = hold(B);
		storage.writeTextSync(A, "A's line\n");
		storage.writeTextSync(B, "B's line\n");
		await Promise.all([a.entered, b.entered]);
		const lines = listen();
		try {
			const first = await outcomeOf(manager.close());
			a.refuse(errA);
			b.refuse(errB);
			await until(() => storage.pendingWritePaths().length === 0, "both writes refused");
			const retry = await outcomeOf(manager.close());
			await storage.writeText(A, "A's line\n");
			const afterA = { close: await outcomeOf(manager.close()), flush: await outcomeOf(manager.flush()) };
			await storage.writeText(B, "B's line\n");
			const afterB = { close: await outcomeOf(manager.close()), flush: await outcomeOf(manager.flush()) };
			console.log(JSON.stringify({ shared, first, retry, afterA, afterB }));
			// The first close gave up on both held writes, and names them.
			expect(first).toMatchObject({ kind: "close", refused: [] });
			expect(first.paths).toEqual(expect.arrayContaining([A, B]));
			expect(retry).toMatchObject({ kind: "close", refused: [A, B], cause: errA.message });
			expect(afterA).toMatchObject({
				close: { kind: "close", refused: [B], cause: errB.message },
				flush: { kind: "flush", refused: [B], cause: errB.message },
			});
			expect(afterB).toMatchObject({ close: OK, flush: OK });
			expect([backend.files.get(A), backend.files.get(B)]).toEqual(["A's line\n", "B's line\n"]);
		} finally {
			lines.stop();
			setSessionCloseDrainBoundMs(undefined);
		}
	}, 30_000);
}

/**
 * Two subagents' writes refused while one close's scan covers them, then each sent again: what the close, and the
 * close and the flush after each re-send, said.
 */
async function twoRefusedInOneScan(errors: "two errors" | "one error" | "A alone") {
	const { backend, storage, manager, hold } = await openSession(true);
	const errA = new Error("the store refused A's line");
	const errB = errors === "one error" ? errA : new Error("the store refused B's line");
	const a = hold(A);
	const b = hold(B);
	const scan = storage.drainSessions.bind(storage);
	const scanning = Promise.withResolvers<void>();
	storage.drainSessions = (files, options) => {
		scanning.resolve();
		return scan(files, options);
	};
	storage.writeTextSync(A, "A's line\n");
	storage.writeTextSync(B, "B's line\n");
	await Promise.all([a.entered, b.entered]);
	const lines = listen();
	try {
		const closing = outcomeOf(manager.close());
		await scanning.promise;
		a.refuse(errA);
		if (errors === "A alone") b.land();
		else b.refuse(errB);
		const first = await closing;
		await storage.writeText(A, "A's line\n");
		const afterA = { close: await outcomeOf(manager.close()), flush: await outcomeOf(manager.flush()) };
		await storage.writeText(B, "B's line\n");
		const afterB = { close: await outcomeOf(manager.close()), flush: await outcomeOf(manager.flush()) };
		console.log(JSON.stringify({ errors, first, afterA, afterB }));
		expect([backend.files.get(A), backend.files.get(B)]).toEqual(["A's line\n", "B's line\n"]);
		return { first, afterA, afterB, errA, errB };
	} finally {
		lines.stop();
	}
}

// The scan took the first covered path's refusal alone: the second path's refused write stayed in the store, said
// only as "still holds a write failure", and no close or flush refused on it. Every covered path's refusal is now
// taken by the scan and refused on its own path. The control refuses one write alone.
for (const errors of ["A alone", "two errors"] as const) {
	test(`a scan that took two covered paths' refusals refuses on both (${errors === "A alone" ? "control: one refused" : "two refused"})`, async () => {
		const { first, afterA, afterB, errA, errB } = await twoRefusedInOneScan(errors);
		if (errors === "A alone") {
			expect(first).toMatchObject({ kind: "close", refused: [A], cause: errA.message });
			expect(afterA).toMatchObject({ close: OK, flush: OK });
		} else {
			expect(first).toMatchObject({ kind: "close", refused: [A, B], cause: errA.message });
			expect(afterA).toMatchObject({
				close: { kind: "close", refused: [B], cause: errB.message },
				flush: { kind: "flush", refused: [B], cause: errB.message },
			});
		}
		expect(afterB).toMatchObject({ close: OK, flush: OK });
	}, 30_000);
}

// A refusal is owed by its path and its write, not by its error object: with one error refusing both subagents'
// writes, the first landing again made the store answer the second as landed while its line was nowhere. The
// control refuses each write with its own error.
for (const errors of ["two errors", "one error"] as const) {
	test(`a write landing on one path makes good no refusal on another (${errors === "one error" ? "one error object" : "control: two errors"})`, async () => {
		const { first, afterA, afterB, errA, errB } = await twoRefusedInOneScan(errors);
		expect(first).toMatchObject({ kind: "close", refused: [A, B], cause: errA.message });
		expect(afterA).toMatchObject({
			close: { kind: "close", refused: [B], cause: errB.message },
			flush: { kind: "flush", refused: [B], cause: errB.message },
		});
		expect(afterB).toMatchObject({ close: OK, flush: OK });
	}, 30_000);
}

// The same, where the other write is another session's, which this close does not cover: one error object refused a
// subagent's write the scan took and a write of another session's, and that other write landing again made the store
// answer the subagent's refusal as landed, so the close and the flush after it ended while its line was nowhere. The
// control refuses each write with its own error.
for (const shared of [false, true]) {
	test(`a write landing on another session's path makes good no refusal this close kept (${shared ? "one error object" : "control: two errors"})`, async () => {
		const other = "/identity/other.jsonl";
		const { backend, storage, manager, hold } = await openSession(true);
		const errA = new Error("the store refused the subagent's line");
		const errOther = shared ? errA : new Error("the store refused the other session's line");
		const a = hold(A);
		const b = hold(other);
		const scan = storage.drainSessions.bind(storage);
		const scanning = Promise.withResolvers<void>();
		storage.drainSessions = (files, options) => {
			scanning.resolve();
			return scan(files, options);
		};
		storage.writeTextSync(A, "A's line\n");
		storage.writeTextSync(other, "the other line\n");
		await Promise.all([a.entered, b.entered]);
		const lines = listen();
		try {
			const closing = outcomeOf(manager.close());
			await scanning.promise;
			a.refuse(errA);
			b.refuse(errOther);
			const first = await closing;
			await until(() => storage.pendingWritePaths().length === 0, "both writes refused");
			storage.writeTextSync(other, "the other line\n");
			await until(() => backend.files.get(other) !== undefined, "the other session's line landed");
			const close = await outcomeOf(manager.close());
			const flush = await outcomeOf(manager.flush());
			console.log(JSON.stringify({ shared, first, close, flush }));
			expect(backend.files.get(A)).toBeUndefined();
			const owed = { refused: [A], cause: errA.message };
			expect(first).toMatchObject({ kind: "close", ...owed });
			expect({ close, flush }).toMatchObject({
				close: { kind: "close", ...owed },
				flush: { kind: "flush", ...owed },
			});
		} finally {
			lines.stop();
		}
	}, 30_000);
}

// A refused write is made good when its own lines are on its path together: two later bodies, each with one of its
// two lines, counted both as landed while the path held one. The control sends the body with both lines.
for (const together of [false, true]) {
	test(`a refused write is made good only when its own lines are on the path together (${together ? "control: one body with both" : "two bodies, each with one"})`, async () => {
		const { backend, storage, manager, hold } = await openSession(true);
		const failure = new Error("the store refused both of the subagent's lines");
		const write = hold(A);
		const scan = storage.drainSessions.bind(storage);
		const scanning = Promise.withResolvers<void>();
		storage.drainSessions = (files, options) => {
			scanning.resolve();
			return scan(files, options);
		};
		storage.writeTextSync(A, "first\nsecond\n");
		await write.entered;
		const lines = listen();
		try {
			const closing = outcomeOf(manager.close());
			await scanning.promise;
			write.refuse(failure);
			const first = await closing;
			await storage.writeText(A, "first\n");
			await storage.writeText(A, together ? "first\nsecond\n" : "second\n");
			const close = await outcomeOf(manager.close());
			const flush = await outcomeOf(manager.flush());
			console.log(JSON.stringify({ together, first, close, flush, stored: backend.files.get(A) }));
			expect(backend.files.get(A)).toBe(together ? "first\nsecond\n" : "second\n");
			expect(first).toMatchObject({ kind: "close", refused: [A], cause: failure.message });
			const owed = { refused: [A], cause: failure.message };
			const kept = { close: { kind: "close", ...owed }, flush: { kind: "flush", ...owed } };
			expect({ close, flush }).toMatchObject(together ? { close: OK, flush: OK } : kept);
		} finally {
			lines.stop();
		}
	}, 30_000);
}

// The close tells its scan to end a little before the close does, so the scan's answer reaches it in time. That
// margin is the scan's: the close took the scan's early end as its own and refused a write that landed within the
// bound it was given, and named a write that never landed before its own bound had run out. The control lands the
// write before the scan's bound.
for (const lands of ["before the scan's bound", "after the scan's bound", "never"] as const) {
	test(`a close waits for a covered write up to its own bound, not its scan's (it lands ${lands})`, async () => {
		const boundMs = 1000;
		setSessionCloseDrainBoundMs(boundMs);
		const { backend, storage, manager, hold } = await openSession(true);
		const write = hold(A);
		const scan = storage.drainSessions.bind(storage);
		let scans = 0;
		storage.drainSessions = (files, options) => {
			scans++;
			const scanning = scan(files, options);
			if (scans === 1 && lands === "before the scan's bound") write.land();
			// Landed the moment the scan answers, at its own bound, which is before the close's.
			if (scans === 1 && lands === "after the scan's bound") {
				void scanning.then(
					() => write.land(),
					() => write.land(),
				);
			}
			return scanning;
		};
		storage.writeTextSync(A, "the subagent's line\n");
		await write.entered;
		const lines = listen();
		try {
			const began = performance.now();
			const closed = await outcomeOf(manager.close());
			const tookMs = performance.now() - began;
			write.land();
			await until(() => !storage.pendingWritePaths().includes(A), "the held write landed");
			console.log(JSON.stringify({ lands, closed, tookMs, scans }));
			expect(backend.files.get(A)).toBe("the subagent's line\n");
			if (lands === "never") {
				expect(closed).toMatchObject({ kind: "close", refused: [] });
				expect(closed.paths).toContain(A);
				expect(closed.message).toContain(`gave up after ${boundMs} ms`);
				// The close's own bound ran out, not its scan's: it waited until then.
				expect(tookMs).toBeGreaterThanOrEqual(boundMs - 10);
			} else {
				expect(closed).toMatchObject(OK);
			}
		} finally {
			lines.stop();
			setSessionCloseDrainBoundMs(undefined);
		}
	}, 30_000);
}

// A raw write on the file the close holds, refused while the close drains that file: the drain took the refusal and
// the close only said it, so it answered success on a line the store does not hold, and so did the flush after it.
// The control lands the write.
for (const refuse of [false, true]) {
	test(`a refusal the close's drain of its own file takes is kept (${refuse ? "the raw write refused" : "control: it lands"})`, async () => {
		const { backend, storage, manager, hold } = await openSession(true);
		const failure = new Error("the store refused the raw line");
		const body = `${backend.files.get(ROOT) ?? ""}the raw line\n`;
		const write = hold(ROOT);
		const drain = storage.drain.bind(storage);
		const draining = Promise.withResolvers<void>();
		storage.drain = file => {
			if (file === ROOT) draining.resolve();
			return drain(file);
		};
		storage.writeTextSync(ROOT, body);
		await write.entered;
		const lines = listen();
		try {
			const closing = outcomeOf(manager.close());
			await draining.promise;
			// The drain of the closing file waits on the held write now: it is the one that takes the refusal.
			expect(storage.pendingWritePaths()).toContain(ROOT);
			if (refuse) write.refuse(failure);
			else write.land();
			const first = await closing;
			const flush = await outcomeOf(manager.flush());
			console.log(JSON.stringify({ refuse, first, flush }));
			expect(backend.files.get(ROOT)?.includes("the raw line\n") ?? false).toBe(!refuse);
			expect(lines.said(failure.message)).toBe(refuse);
			const owed = { refused: [ROOT], cause: failure.message };
			const kept = { first: { kind: "close", ...owed }, flush: { kind: "flush", ...owed } };
			expect({ first, flush }).toMatchObject(refuse ? kept : { first: OK, flush: OK });
		} finally {
			lines.stop();
		}
	}, 30_000);
}

// A deferred open that fails rejects every write queued behind it with ONE error object (`pendingOpen`), on every
// path. One path's write landing again made the store answer the other path's refusal as landed, so the close after
// it ended while that path's line was nowhere. The control sends both writes again.
for (const both of [true, false]) {
	test(`a deferred open's one rejection stays owed on each path until that path's write lands (${both ? "control: both sent again" : "one sent again"})`, async () => {
		const backend = new HeldBackend(() => false);
		backend.files.set(ROOT, transcript(OWNER_ID, "the owner"));
		const failure = new Error("the store could not open");
		const entered = Promise.withResolvers<void>();
		const refused = Promise.withResolvers<void>();
		let opens = 0;
		backend.init = async () => {
			opens++;
			if (opens > 1) return;
			entered.resolve();
			await refused.promise;
			throw failure;
		};
		const storage = new IndexedSessionStorage(backend);
		storage.openOnFirstUse();
		storage.writeTextSync(A, "A's line\n");
		storage.writeTextSync(B, "B's line\n");
		await entered.promise;
		refused.resolve();
		await until(() => storage.pendingWritePaths().length === 0, "both writes refused");
		// The instrument: the one rejection refused both writes, and neither is stored.
		expect([...storage.refusedWritePaths()].sort()).toEqual([A, B]);
		expect([backend.files.get(A), backend.files.get(B)]).toEqual([undefined, undefined]);
		const manager = await SessionManager.open(ROOT, undefined, storage, {
			initialCwd: "/identity",
			suppressBreadcrumb: true,
		});
		const lines = listen();
		try {
			const first = await outcomeOf(manager.close());
			storage.writeTextSync(A, "A's line\n");
			if (both) storage.writeTextSync(B, "B's line\n");
			await until(() => storage.pendingWritePaths().length === 0, "the writes sent again settled");
			const close = await outcomeOf(manager.close());
			const flush = await outcomeOf(manager.flush());
			console.log(JSON.stringify({ both, first, close, flush }));
			expect([backend.files.get(A), backend.files.get(B)]).toEqual(["A's line\n", both ? "B's line\n" : undefined]);
			expect(first).toMatchObject({ kind: "close", refused: [A, B], cause: failure.message });
			const owed = { refused: [B], cause: failure.message };
			const kept = { close: { kind: "close", ...owed }, flush: { kind: "flush", ...owed } };
			expect({ close, flush }).toMatchObject(both ? { close: OK, flush: OK } : kept);
		} finally {
			lines.stop();
		}
	}, 30_000);
}

const OTHER = "/elsewhere/other.jsonl";
const OTHER_SUB = "/elsewhere/other/W.jsonl";
const OTHER_ID = "01a1f000-0000-7000-8000-00000000c1d1";

/**
 * Two sessions open on one store, and a write under the OTHER one's tree that the store refuses before either
 * closes; then this session closes, and the other session closes and flushes.
 */
async function otherSessionsRefusal(scan: boolean, refuse: boolean) {
	const { backend, storage, manager, hold } = await openSession(scan);
	await storage.writeText(OTHER, transcript(OTHER_ID, "the other session"));
	const owner = await SessionManager.open(OTHER, undefined, storage, {
		initialCwd: "/elsewhere",
		suppressBreadcrumb: true,
	});
	const failure = new Error("the store refused the other session's subagent line");
	const write = hold(OTHER_SUB);
	storage.writeTextSync(OTHER_SUB, "the other subagent's line\n");
	await write.entered;
	if (refuse) write.refuse(failure);
	else write.land();
	await until(() => !storage.pendingWritePaths().includes(OTHER_SUB), "the other session's write settled");
	const lines = listen();
	try {
		const here = await outcomeOf(manager.close());
		const said = lines.said(failure.message);
		const there = await outcomeOf(owner.close());
		const flush = await outcomeOf(owner.flush());
		console.log(JSON.stringify({ scan, refuse, here, said, there, flush }));
		expect(backend.files.get(OTHER_SUB)).toBe(refuse ? undefined : "the other subagent's line\n");
		return { here, said, there, flush, failure };
	} finally {
		lines.stop();
	}
}

// A refusal on another session's path, handed to this close by its drain of the file it closes, is said and not held
// against this close, which does not cover that path: it stays in the store's record of that path, and the other
// session's own manager refuses on it, so the write's owner is told and the line here is not its only report. The
// control lands the write.
for (const refuse of [false, true]) {
	test(`another session's manager refuses on the refusal this close only said (${refuse ? "refused" : "control: it lands"})`, async () => {
		const { here, said, there, flush, failure } = await otherSessionsRefusal(true, refuse);
		expect(here).toMatchObject(OK);
		expect(said).toBe(refuse);
		const owed = { refused: [OTHER_SUB], cause: failure.message };
		const told = { there: { kind: "close", ...owed }, flush: { kind: "flush", ...owed } };
		expect({ there, flush }).toMatchObject(refuse ? told : { there: OK, flush: OK });
	}, 30_000);
}

// On a store with no scan, the close drains the whole store, which takes every failure out of the store's record:
// the other session's manager can no longer hear it from a drain of its own, so this close holds it, and refuses on
// that path until the write lands. Said only, it was a line the store does not hold that no close or flush refused
// on. The control lands the write.
for (const refuse of [false, true]) {
	test(`a refusal of another session's write the whole-store drain takes is held by this close (${refuse ? "refused" : "control: it lands"})`, async () => {
		const { here, said, failure } = await otherSessionsRefusal(false, refuse);
		expect(said).toBe(refuse);
		expect(here).toMatchObject(refuse ? { kind: "close", refused: [OTHER_SUB], cause: failure.message } : OK);
	}, 30_000);
}
