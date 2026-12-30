/**
 * Which failed queued writes a drain of an indexed session store (the base of the Redis and SQL stores)
 * reports. A failure on one path is reported to the drain of every path while no write has landed on the
 * store since it: the store may be refusing every write (session-manager-close-drain-latch.test.ts holds a
 * session to that). Once a later write lands the store accepts writes, and the failure is reported only to
 * its own path's drain: a subagent's failed append on a store its parent shares does not fail the parent's
 * flush or close. A drain with no path reports the first failure of any path. Also which queued writes a drain of one
 * path and a session manager's close wait for, and how long a close waits for a write that never settles.
 */
import { describe, expect, it, spyOn } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
	type SessionStorageFullRead,
	type SessionStorageIndexEntry,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import {
	SESSION_CLOSE_DRAIN_BOUND_MS,
	sessionCloseDrainBound,
	SessionCloseNotDrainedError,
	SessionManager,
	setSessionCloseDrainBoundMs,
	setSessionSwitchDrainBoundMs,
} from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { logger } from "@oh-my-pi/pi-utils";
import { nextTurn, until } from "../helpers/refusing-session-stores";

/**
 * An in-memory backend whose writes to `failing` fail while it is set, and whose appends to `held` wait for
 * `release()`. {@link hold} holds further paths, each with a release of its own.
 */
class PathFailingBackend implements SessionStorageBackend {
	failing: string | undefined;
	/** Writes it failed. */
	refused = 0;
	/** Appends to this path wait until {@link release}; with {@link holdsFull}, its whole-body writes too. */
	held: string | undefined;
	/** Whether a whole-body write to {@link held} waits as an append to it does. */
	holdsFull = false;
	/** Writes to `held` waiting now. */
	holding = 0;
	/** Whole-body writes to `held` that waited. */
	heldFulls = 0;
	readonly #gate = Promise.withResolvers<void>();
	readonly #holds = new Map<string, { gate: PromiseWithResolvers<void>; waiting: number }>();
	readonly files = new Map<string, string>();

	#write(path: string): void {
		if (path !== this.failing) return;
		this.refused++;
		throw new Error(`the store refused a write to ${path}`);
	}

	/** Let the held appends land. */
	release(): void {
		this.held = undefined;
		this.#gate.resolve();
	}

	/** Hold the appends to `path` until the returned `release()`; `waiting()` counts those that wait now. */
	hold(path: string): { waiting: () => number; release: () => void } {
		const hold = { gate: Promise.withResolvers<void>(), waiting: 0 };
		this.#holds.set(path, hold);
		return {
			waiting: () => hold.waiting,
			release: () => {
				// Only its own hold: a chain takes the next hold on the path before it lets this one go.
				if (this.#holds.get(path) === hold) this.#holds.delete(path);
				hold.gate.resolve();
			},
		};
	}

	/** When set, the store's open waits for it: a storage that opens on its first use. */
	openGate: PromiseWithResolvers<void> | undefined;

	init(): Promise<void> {
		return this.openGate ? this.openGate.promise : Promise.resolve();
	}

	loadIndex(): Promise<Iterable<SessionStorageIndexEntry>> {
		return Promise.resolve([]);
	}

	readFull(path: string): Promise<SessionStorageFullRead | null> {
		const text = this.files.get(path);
		return Promise.resolve(text === undefined ? null : { text, title: undefined });
	}

	readSlices(): Promise<[string, string, undefined]> {
		return Promise.resolve(["", "", undefined]);
	}

	async writeFull(path: string, content: string): Promise<void> {
		if (this.holdsFull && path === this.held) {
			this.holding++;
			this.heldFulls++;
			await this.#gate.promise;
			this.holding--;
		}
		// A hold on the path holds a whole-body write as it holds an append: a chain of atomic writes waits here.
		const hold = this.#holds.get(path);
		if (hold) {
			hold.waiting++;
			await hold.gate.promise;
			hold.waiting--;
		}
		this.#write(path);
		this.files.set(path, content);
	}

	async append(path: string, line: string): Promise<void> {
		if (path === this.held) {
			this.holding++;
			await this.#gate.promise;
			this.holding--;
		}
		const hold = this.#holds.get(path);
		if (hold) {
			hold.waiting++;
			await hold.gate.promise;
			hold.waiting--;
		}
		this.#write(path);
		this.files.set(path, (this.files.get(path) ?? "") + line);
	}

	updateSessionTitle(): Promise<void> {
		return Promise.resolve();
	}

	truncate(): Promise<void> {
		return Promise.resolve();
	}

	remove(): Promise<void> {
		return Promise.resolve();
	}

	move(): Promise<void> {
		return Promise.resolve();
	}
}

function assistant(text: string): AssistantMessage {
	return {
		role: "assistant",
		provider: "anthropic",
		model: "claude-3-7-sonnet",
		content: [{ type: "text", text }],
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		},
		api: "anthropic-messages",
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

async function indexedStore(): Promise<{ backend: PathFailingBackend; storage: IndexedSessionStorage }> {
	const backend = new PathFailingBackend();
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	return { backend, storage };
}

/** A store holding `a` and `b`, after an append to `a` the store refused. */
async function storeWithRefusedAppend(): Promise<{
	backend: PathFailingBackend;
	storage: IndexedSessionStorage;
	a: string;
	b: string;
}> {
	const { backend, storage } = await indexedStore();
	const a = "/sessions/a.jsonl";
	const b = "/sessions/b.jsonl";
	await storage.writeTextAtomic(a, "a\n");
	await storage.writeTextAtomic(b, "b\n");
	backend.failing = a;
	const writer = storage.openWriter(a);
	writer.appendSync?.("refused\n");
	await writer.flush().catch(() => undefined);
	backend.failing = undefined;
	expect(backend.refused).toBe(1);
	return { backend, storage, a, b };
}

describe("IndexedSessionStorage.drain", () => {
	it("while no write has landed since a failure, reports it to the drain of every path, once each", async () => {
		const { storage, a, b } = await storeWithRefusedAppend();

		await expect(storage.drain(b)).rejects.toThrow(`the store refused a write to ${a}`);
		await expect(storage.drain(b)).resolves.toBeUndefined();
		await expect(storage.drain(a)).rejects.toThrow(`the store refused a write to ${a}`);
		await expect(storage.drain(a)).resolves.toBeUndefined();
	});

	it("once a later write lands, reports a failure only to its own path's drain", async () => {
		const { storage, a, b } = await storeWithRefusedAppend();
		await storage.writeTextAtomic(b, "b, later\n");

		await expect(storage.drain(b)).resolves.toBeUndefined();
		await expect(storage.drain(a)).rejects.toThrow(`the store refused a write to ${a}`);
		await expect(storage.drain(a)).resolves.toBeUndefined();
	});

	it("kept as before: a drain with no path reports the first failure of any path, once", async () => {
		const { storage, a, b } = await storeWithRefusedAppend();
		await storage.writeTextAtomic(b, "b, later\n");

		await expect(storage.drain()).rejects.toThrow(`the store refused a write to ${a}`);
		await expect(storage.drain()).resolves.toBeUndefined();
		await expect(storage.drain(a)).resolves.toBeUndefined();
	});

	it("a parent's close lands when its own write landed after a subagent's refused append, and the subagent's own close still reports it", async () => {
		const { backend, storage } = await indexedStore();
		const child = await SessionManager.open("/sessions/parent/Child.jsonl", undefined, storage, {
			initialCwd: "/cwd",
		});
		child.appendMessage(assistant("the child's first answer"));
		await child.flush();
		backend.failing = child.getSessionFile();
		child.appendMessage(assistant("the child's refused answer"));
		// Let the refusal settle without any drain, which could take the child's failure: one event-loop
		// turn after the backend refused runs the store's handler for it.
		for (let turn = 0; turn < 1000 && backend.refused === 0; turn++)
			await new Promise(resolve => setImmediate(resolve));
		await new Promise(resolve => setImmediate(resolve));
		expect(backend.refused).toBeGreaterThan(0);

		const parent = SessionManager.create("/cwd", "/sessions/main", storage);
		parent.appendMessage({ role: "user", content: "the parent's question", timestamp: Date.now() });
		parent.appendMessage(assistant("the parent's answer"));
		await expect(parent.close()).resolves.toBeUndefined();
		expect(backend.files.has(parent.getSessionFile() as string)).toBe(true);

		await expect(child.close()).rejects.toThrow("the store refused a write");
		backend.failing = undefined;
	});

	it("a parent's exit wait after a size conflict leaves a subagent's refused append to the subagent's own drain", async () => {
		// If this regresses, the exit wait of a parent whose rewrite met another writer (flushSyncThenConfirm,
		// as a signalled exit records it) takes the failure of a subagent sharing the store: the subagent's
		// own drain no longer reports that its append failed.
		const { backend, storage } = await indexedStore();
		const child = await SessionManager.open("/sessions/parent/Child.jsonl", undefined, storage, {
			initialCwd: "/cwd",
		});
		child.appendMessage(assistant("the child's first answer"));
		await child.flush();
		const childFile = child.getSessionFile() as string;
		backend.failing = childFile;
		child.appendMessage(assistant("the child's refused answer"));
		// Let the refusal settle without any drain, which could take the child's failure: one event-loop
		// turn after the backend refused runs the store's handler for it.
		await until(() => backend.refused > 0, "the child's refused append");
		await nextTurn();

		// Another writer's body lands at the parent's path first, so the parent's own rewrite fails the
		// store's size check, and the child's failure counts only against the child's path from here on.
		const parent = SessionManager.create("/cwd", "/sessions/main", storage);
		await storage.writeTextAtomic(parent.getSessionFile() as string, "another writer's line\n");
		parent.appendMessage({ role: "user", content: "the parent's question", timestamp: Date.now() });
		parent.appendMessage(assistant("the parent's answer"));
		await parent.flushSyncThenConfirm()?.catch(() => undefined);

		await expect(storage.drain(childFile)).rejects.toThrow(`the store refused a write to ${childFile}`);
		backend.failing = undefined;
	});
});

describe("IndexedSessionStorage.drain of one path", () => {
	it("waits for that path's writes only, never for another path's write still on the wire", async () => {
		// If this regresses, a drain of one session waits until no session of the store has a write in flight. With
		// many sessions writing to one store, each write retried after the server ended it for idleness, that moment
		// need not come, and a read or an open that drains its own session never returns.
		const { backend, storage } = await indexedStore();
		const a = "/sessions/a.jsonl";
		const b = "/sessions/b.jsonl";
		await storage.writeTextAtomic(a, "a\n");
		await storage.writeTextAtomic(b, "b\n");
		backend.held = b;
		storage.openWriter(b).appendSync?.("b, held\n");
		await until(() => backend.holding > 0, "the append to b reaching the backend");
		await storage.openWriter(a).append("a, later\n");

		const settled = new Set<string>();
		const drainA = storage.drain(a).then(() => settled.add("a"));
		const drainB = storage.drain(b).then(() => settled.add("b"));
		const drainAll = storage.drain().then(() => settled.add("all"));
		try {
			await until(() => settled.has("a"), "the drain of a while b's append is on the wire");
			// b's own drain, and a drain of every path, still wait for b's append.
			await nextTurn();
			expect([...settled]).toEqual(["a"]);
		} finally {
			backend.release();
			await Promise.all([drainA, drainB, drainAll]);
		}
		expect([...settled].sort()).toEqual(["a", "all", "b"]);
		expect(backend.files.get(a)).toBe("a\na, later\n");
		expect(backend.files.get(b)).toBe("b\nb, held\n");
	});

	it("a session's flush returns while another session of the store has an append on the wire", async () => {
		// If this regresses, a session's flush waits until no session of the store has a write in flight. A
		// compaction awaits one (its entry patch flushes): on 2026-12-28 the LEGION daemon's compaction waited 48
		// minutes for that moment among about 70 sessions writing to one SQL store.
		const { backend, storage } = await indexedStore();
		const child = await SessionManager.open("/sessions/parent/Child.jsonl", undefined, storage, {
			initialCwd: "/cwd",
		});
		child.appendMessage(assistant("the child's first answer"));
		await child.flush();
		const childFile = child.getSessionFile() as string;
		backend.held = childFile;
		child.appendMessage(assistant("the child's answer still on the wire"));
		await until(() => backend.holding > 0, "the child's append reaching the backend");

		const parent = SessionManager.create("/cwd", "/sessions/main", storage);
		parent.appendMessage({ role: "user", content: "the parent's question", timestamp: Date.now() });
		parent.appendMessage(assistant("the parent's answer"));
		let flushed = false;
		const flush = parent.flush().then(() => {
			flushed = true;
		});
		try {
			await until(() => flushed, "the parent's flush while the child's append is on the wire");
			expect(backend.holding).toBe(1);
		} finally {
			backend.release();
			await flush;
			await child.flush();
		}
		expect(backend.files.get(parent.getSessionFile() as string)).toContain("the parent's answer");
		expect(backend.files.get(childFile)).toContain("the child's answer still on the wire");
	});

	it("a close after dropSession returns while another session of the store has an append on the wire", async () => {
		// If this regresses, a manager whose current file dropSession deleted drains the whole store when it closes, and
		// waits for every other session's writes as the drain of every path does.
		const { backend, storage } = await indexedStore();
		const other = "/sessions/other.jsonl";
		await storage.writeTextAtomic(other, "other\n");
		const dropped = SessionManager.create("/cwd", "/sessions/main", storage);
		dropped.appendMessage({ role: "user", content: "a question", timestamp: Date.now() });
		dropped.appendMessage(assistant("an answer"));
		await dropped.flush();
		const droppedFile = dropped.getSessionFile() as string;
		await dropped.dropSession(droppedFile);
		expect(dropped.getSessionFile()).toBeUndefined();

		backend.held = other;
		storage.openWriter(other).appendSync?.("other, held\n");
		await until(() => backend.holding > 0, "the other session's append reaching the backend");
		let closed = false;
		const close = dropped.close().then(() => {
			closed = true;
		});
		try {
			await until(() => closed, "the dropped session's close while another session's append is on the wire");
		} finally {
			backend.release();
			await close;
		}
		expect(backend.files.get(other)).toBe("other\nother, held\n");
	});

	it("a switch returns while another session of the store has an append on the wire", async () => {
		// If this regresses, a session switch waits for every path of the store before it returns, so a switch on a busy
		// store waits on writes that are not its own.
		const { backend, storage } = await indexedStore();
		const other = "/sessions/other.jsonl";
		await storage.writeTextAtomic(other, "other\n");
		const target = SessionManager.create("/cwd", "/sessions/target", storage);
		target.appendMessage({ role: "user", content: "the target's question", timestamp: Date.now() });
		target.appendMessage(assistant("the target's answer"));
		await target.flush();
		const targetFile = target.getSessionFile() as string;
		await target.close();
		const manager = SessionManager.create("/cwd", "/sessions/main", storage);
		manager.appendMessage({ role: "user", content: "a question", timestamp: Date.now() });
		manager.appendMessage(assistant("an answer"));
		await manager.flush();

		backend.held = other;
		storage.openWriter(other).appendSync?.("other, held\n");
		await until(() => backend.holding > 0, "the other session's append reaching the backend");
		let switched = false;
		const switching = manager.setSessionFile(targetFile).then(() => {
			switched = true;
		});
		try {
			await until(() => switched, "the switch while another session's append is on the wire");
		} finally {
			backend.release();
			await switching;
		}
		expect(manager.getSessionFile()).toBe(targetFile);
		await manager.close();
	});

	it("a close after createBranchedSession waits for the append to the file the branch left", async () => {
		// If this regresses, a close after a branch drains the branch's file alone: an append to the file the manager
		// branched from is still on the wire when the close returns, and an exit right after the close ends it there.
		const { backend, storage } = await indexedStore();
		const manager = SessionManager.create("/cwd", "/sessions/main", storage);
		manager.appendMessage({ role: "user", content: "a question", timestamp: Date.now() });
		manager.appendMessage(assistant("an answer"));
		await manager.flush();
		const source = manager.getSessionFile() as string;
		backend.held = source;
		manager.appendMessage(assistant("the answer still on the wire"));
		await until(() => backend.holding > 0, "the append to the source reaching the backend");
		const branch = manager.createBranchedSession(manager.getLeafId() as string);
		let closed = false;
		const close = manager.close().then(() => {
			closed = true;
		});
		let closedWhileHeld = true;
		try {
			closedWhileHeld = await until(() => closed, "the close while the append to the source is on the wire").then(
				() => true,
				() => false,
			);
		} finally {
			backend.release();
			await close;
		}
		expect({
			branched: branch !== undefined && branch !== source,
			closedWhileHeld,
			stored: backend.files.get(source)?.includes("the answer still on the wire"),
		}).toEqual({ branched: true, closedWhileHeld: false, stored: true });
	});

	it("a close after createBranchedSession waits for the whole-body write of the file the branch left", async () => {
		// The append above reaches the close through the manager's record of appends in flight. A republished whole
		// body is another write of that file: if this regresses, a close after a branch returns while the body of the
		// file the branch left is on the wire, and an exit right after the close ends it there.
		const { backend, storage } = await indexedStore();
		const manager = SessionManager.create("/cwd", "/sessions/main", storage);
		manager.appendMessage({ role: "user", content: "a question", timestamp: Date.now() });
		manager.appendMessage(assistant("an answer the republished body carries"));
		await manager.flush();
		const source = manager.getSessionFile() as string;
		backend.held = source;
		backend.holdsFull = true;
		const rewriting = manager.rewriteEntries().catch(() => undefined);
		await until(() => backend.holding > 0, "the whole-body write of the source reaching the backend");
		const branch = manager.createBranchedSession(manager.getLeafId() as string);
		let closed = false;
		const close = manager.close().then(() => {
			closed = true;
		});
		let closedWhileHeld = true;
		try {
			closedWhileHeld = await until(
				() => closed,
				"the close while the whole-body write of the source is on the wire",
			).then(
				() => true,
				() => false,
			);
		} finally {
			backend.release();
			await Promise.all([close, rewriting]);
		}
		expect({
			branched: branch !== undefined && branch !== source,
			heldWholeWrites: backend.heldFulls > 0,
			closedWhileHeld,
			stored: backend.files.get(source)?.includes("an answer the republished body carries"),
		}).toEqual({ branched: true, heldWholeWrites: true, closedWhileHeld: false, stored: true });
	});

	it("a close after createBranchedSession waits for the queued publish of the file the branch left", async () => {
		// The whole body above is an atomic rewrite; a store that publishes later takes a synchronous whole-body
		// write as a queued publish instead (the first body of a session is one). It is this manager's write just
		// as the rewrite is, and the close waits for it on the file the branch left, where no drain of the file the
		// manager holds would reach it.
		const { backend, storage } = await indexedStore();
		const manager = SessionManager.create("/cwd", "/sessions/main", storage, { suppressBreadcrumb: true });
		manager.appendMessage({ role: "user", content: "a question", timestamp: Date.now() });
		manager.appendMessage(assistant("an answer the first published body carries"));
		// The append queued the body; nothing has reached the backend yet, so the hold catches that publish.
		const source = manager.getSessionFile() as string;
		backend.held = source;
		backend.holdsFull = true;
		await until(() => backend.holding > 0, "the queued whole-body publish of the source reaching the backend");
		const branch = manager.createBranchedSession(manager.getLeafId() as string);
		let closed = false;
		const close = manager.close().then(() => {
			closed = true;
		});
		let closedWhileHeld: boolean;
		try {
			closedWhileHeld = await until(() => closed, "the close while the queued publish of the source is held").then(
				() => true,
				() => false,
			);
		} finally {
			backend.release();
			await close;
		}
		expect({
			branched: branch !== undefined && branch !== source,
			heldWholeWrites: backend.heldFulls > 0,
			closedWhileHeld,
			stored: backend.files.get(source)?.includes("an answer the first published body carries"),
		}).toEqual({ branched: true, heldWholeWrites: true, closedWhileHeld: false, stored: true });
	});

	for (const held of ["the file it left", "the file it holds"] as const) {
		it(`a close ${held === "the file it left" ? "returns past" : "waits for"} a held whole-body write of ${held}`, async () => {
			// The file this manager LEFT is whoever writes it now; the file it HOLDS is its own. The bound the
			// close gives a left file is set here, in the test, since the preload strips every `OMP_*` name that
			// is not `OMP_TEST_*`: at zero the close does not stand behind that writer at all.
			if (held === "the file it left") setSessionSwitchDrainBoundMs(0);
			// The close waits for every write queued on the sessions this manager had, whichever writer began it: the
			// store knows a write by its path, and a subagent of the left session writes under it with no claim of
			// its own. The limit this states: another manager of this process that opened the left session again
			// holds the close for as long as it holds that file, up to the close's bound (see
			// SESSION_CLOSE_DRAIN_BOUND_MS, which the row below reads). The second case is the control: the same
			// held write, made by the closing manager itself on the file it holds, holds its close as it always did.
			const { backend, storage } = await indexedStore();
			const manager = SessionManager.create("/cwd", "/sessions/main", storage, { suppressBreadcrumb: true });
			manager.appendMessage({ role: "user", content: "a question", timestamp: Date.now() });
			manager.appendMessage(assistant("an answer"));
			await manager.flush();
			const former = manager.getSessionFile() as string;
			const target = SessionManager.create("/cwd", "/sessions/target", storage, { suppressBreadcrumb: true });
			target.appendMessage({ role: "user", content: "the target's question", timestamp: Date.now() });
			target.appendMessage(assistant("the target's answer"));
			await target.flush();
			const current = target.getSessionFile() as string;
			await target.close();
			await manager.setSessionFile(current);
			const left = manager.getLeftSessions().map(entry => entry.file);
			const writer =
				held === "the file it left"
					? await SessionManager.open(former, "/sessions/main", storage, { suppressBreadcrumb: true })
					: manager;
			backend.held = writer.getSessionFile() as string;
			backend.holdsFull = true;
			const rewriting = writer.rewriteEntries().catch(() => undefined);
			await until(() => backend.holding > 0, "the whole-body write reaching the backend");
			let closed = false;
			const close = manager.close().then(() => {
				closed = true;
			});
			let closedWhileHeld: boolean;
			try {
				closedWhileHeld = await until(() => closed, "the close while that whole-body write is on the wire").then(
					() => true,
					() => false,
				);
			} finally {
				backend.release();
				await Promise.all([close, rewriting]);
				if (writer !== manager) await writer.close();
				setSessionSwitchDrainBoundMs(undefined);
			}
			expect({ switchedAwayFrom: left, heldWholeWrites: backend.heldFulls, closedWhileHeld }).toEqual({
				switchedAwayFrom: [former],
				heldWholeWrites: 1,
				// The file this manager LEFT belongs to whoever writes it now: the close reports that path and
				// returns. The file it HOLDS is its own, and it waits for every write on it.
				closedWhileHeld: held === "the file it left",
			});
		});
	}

	it("a close already draining returns past a new writer of the file it left, and that write still lands", async () => {
		setSessionSwitchDrainBoundMs(0);
		// The same new writer, starting after the close has entered its first drain of the file it holds. The file
		// this manager LEFT is that writer's now: the close reports it and returns, rather than standing behind a
		// writer whose work is its own. The write lands all the same, in its own time.
		const { backend, storage } = await indexedStore();
		const manager = SessionManager.create("/cwd", "/sessions/main", storage, { suppressBreadcrumb: true });
		manager.appendMessage({ role: "user", content: "a question", timestamp: Date.now() });
		manager.appendMessage(assistant("an answer"));
		await manager.flush();
		const former = manager.getSessionFile() as string;
		const target = SessionManager.create("/cwd", "/sessions/target", storage, { suppressBreadcrumb: true });
		target.appendMessage({ role: "user", content: "the target's question", timestamp: Date.now() });
		target.appendMessage(assistant("the target's answer"));
		await target.flush();
		const current = target.getSessionFile() as string;
		await target.close();
		await manager.setSessionFile(current);
		const writer = await SessionManager.open(former, "/sessions/main", storage, { suppressBreadcrumb: true });
		const drain = storage.drain.bind(storage);
		let draining = false;
		const proceed = Promise.withResolvers<void>();
		storage.drain = async path => {
			if (path === current && !draining) {
				draining = true;
				await proceed.promise;
			}
			return await drain(path);
		};
		let closed = false;
		const close = manager.close().then(() => {
			closed = true;
		});
		let rewriting: Promise<void> | undefined;
		let closedWhileHeld: boolean;
		try {
			await until(() => draining, "the close reaching its first drain of the file it holds");
			backend.held = former;
			backend.holdsFull = true;
			rewriting = writer.rewriteEntries().catch(() => undefined);
			await until(() => backend.holding > 0, "the new writer's whole-body write reaching the backend");
			proceed.resolve();
			closedWhileHeld = await until(() => closed, "the close while the new writer holds the file it left").then(
				() => true,
				() => false,
			);
		} finally {
			proceed.resolve();
			backend.release();
			await Promise.all([close, rewriting]);
			await writer.close();
			storage.drain = drain;
			setSessionSwitchDrainBoundMs(undefined);
		}
		expect({ closedWhileHeld, heldWholeWrites: backend.heldFulls }).toEqual({
			closedWhileHeld: true,
			heldWholeWrites: 1,
		});
	});
});

describe("SessionManager.close and the sessions its manager had", () => {
	const ANSWER = "the subagent's last line";

	/** A subagent's stored transcript whose next line, once queued, stays on the wire until `release()`. */
	interface HeldWorker {
		queue(): Promise<void>;
		release(): void;
		/** Whether the store has that line. */
		stored(): boolean;
	}

	/** A subagent of the session at `file`. */
	async function workerOf(
		backend: PathFailingBackend,
		storage: IndexedSessionStorage,
		file: string,
	): Promise<HeldWorker> {
		const worker = `${file.slice(0, -".jsonl".length)}/Worker.jsonl`;
		await storage.writeTextAtomic(worker, "worker\n");
		const { waiting, release } = backend.hold(worker);
		const queue = async () => {
			storage.openWriter(worker).appendSync?.(`${ANSWER}\n`);
			await until(() => waiting() > 0, "the subagent's append reaching the backend");
		};
		return { queue, release, stored: () => (backend.files.get(worker) ?? "").includes(ANSWER) };
	}

	/** Give the manager's current session one turn, and wait until the store has it. */
	async function answered(manager: SessionManager): Promise<{ file: string; question: string }> {
		const question = manager.appendMessage({ role: "user", content: "a question", timestamp: Date.now() });
		manager.appendMessage(assistant("an answer"));
		await manager.flush();
		return { file: manager.getSessionFile() as string, question };
	}

	/** Start the manager's close. `returned()` reads whether it is over after more turns than one that waits for nothing takes. */
	function closing(manager: SessionManager) {
		let closed = false;
		let failure: unknown;
		const done = manager.close().then(
			() => {
				closed = true;
			},
			(err: unknown) => {
				closed = true;
				failure = err;
			},
		);
		const returned = async () => {
			for (let turn = 0; turn < 400; turn++) await nextTurn();
			return closed;
		};
		return { done, returned, failure: () => failure };
	}

	const leaves: Array<{
		how: string;
		leave: (manager: SessionManager, question: string, target: string) => unknown;
	}> = [
		{ how: "/new", leave: manager => manager.newSession() },
		{ how: "a fork", leave: manager => manager.fork() },
		{ how: "a branch", leave: (manager, question) => manager.createBranchedSession(question) },
		{ how: "a switch", leave: (manager, _question, target) => manager.setSessionFile(target) },
	];
	for (const { how, leave } of leaves) {
		for (const when of ["open when", "queued after"] as const) {
			it(`waits for a subagent's write ${when} ${how} left its session, and a flush does not`, async () => {
				// If this regresses, a process that exits once its session closed loses the subagent's last lines: this
				// store has no claims whose release would wait for them.
				const { backend, storage } = await indexedStore();
				const other = SessionManager.create("/cwd", "/sessions/target", storage, { suppressBreadcrumb: true });
				const target = await answered(other);
				await other.close();
				const manager = SessionManager.create("/cwd", "/sessions/main", storage, { suppressBreadcrumb: true });
				const { file, question } = await answered(manager);
				const worker = await workerOf(backend, storage, file);
				let close: Promise<void> | undefined;
				try {
					if (when === "open when") await worker.queue();
					await leave(manager, question, target.file);
					expect(manager.getSessionFile()).not.toBe(file);
					if (when === "queued after") await worker.queue();
					let flushed = false;
					const flush = answered(manager).then(() => {
						flushed = true;
					});
					await until(() => flushed, "the new session's flush while the left one's write is on the wire");
					await flush;
					const { done, returned } = closing(manager);
					close = done;
					expect(await returned()).toBe(false);
				} finally {
					worker.release();
					await close;
				}
				expect(worker.stored()).toBe(true);
			});
		}
	}

	const [FIRST, SECOND, CURRENT] = ["the session left first", "the session left second", "the current session"];
	for (const { held, later } of [
		{ held: CURRENT, later: FIRST },
		{ held: FIRST, later: CURRENT },
		{ held: SECOND, later: FIRST },
		{ held: FIRST, later: SECOND },
	]) {
		it(`waits for a write in ${later} that a subagent queues while the close waits for one in ${held}`, async () => {
			// If this regresses, the close looks at each session once: a subagent that still works queues a line after
			// its session's turn, and the process that exits after the close loses it.
			const { backend, storage } = await indexedStore();
			const manager = SessionManager.create("/cwd", "/sessions/main", storage, { suppressBreadcrumb: true });
			const workers = new Map<string, HeldWorker>();
			for (const session of [FIRST, SECOND, CURRENT]) {
				if (session !== FIRST) await manager.newSession();
				workers.set(session, await workerOf(backend, storage, (await answered(manager)).file));
			}
			const before = workers.get(held);
			const after = workers.get(later);
			if (!before || !after) throw new Error("a session has no subagent");
			let close: Promise<void> | undefined;
			try {
				await before.queue();
				const { done, returned } = closing(manager);
				close = done;
				expect(await returned()).toBe(false);
				await after.queue();
				before.release();
				expect(await returned()).toBe(false);
			} finally {
				before.release();
				after.release();
				await close;
			}
			expect([before.stored(), after.stored()]).toEqual([true, true]);
		});
	}

	for (const left of [false, true]) {
		it(`waits for a subagent's write under a session file named otherwise than by its id${left ? ", once the manager left it" : ""}`, async () => {
			// If this regresses, the subagents of a session resumed from a file such as `current.jsonl` are not found
			// by the session's id, and a process that exits after the close loses their last lines.
			const { backend, storage } = await indexedStore();
			const manager = await SessionManager.open("/sessions/current.jsonl", undefined, storage, {
				initialCwd: "/cwd",
				suppressBreadcrumb: true,
			});
			const { file } = await answered(manager);
			expect(file).toBe("/sessions/current.jsonl");
			const worker = await workerOf(backend, storage, file);
			if (left) await manager.newSession();
			await worker.queue();
			const { done, returned } = closing(manager);
			try {
				expect(await returned()).toBe(false);
			} finally {
				worker.release();
				await done;
			}
			expect(worker.stored()).toBe(true);
		});
	}

	it("drains the whole of a store without drainSessions, and holds the failure it takes of another session's write", async () => {
		// If this regresses, a session on a user's storage module that has no `drainSessions`, and whose drain of a
		// path waits for that path alone, closes while its subagent's line is on the wire. The whole-store drain
		// takes the other session's refusal out of the store's record, so no other session's drain can report it:
		// the close holds it, and refuses on that path, whose refused line no write has carried since.
		const { backend, storage } = await indexedStore();
		Object.defineProperty(storage, "drainSessions", { value: undefined });
		const manager = SessionManager.create("/cwd", "/sessions/main", storage, { suppressBreadcrumb: true });
		const { file } = await answered(manager);
		const worker = await workerOf(backend, storage, file);
		const other = "/sessions/other.jsonl";
		backend.failing = other;
		storage.openWriter(other).appendSync?.("refused\n");
		await until(() => backend.refused > 0, "the other session's refused append");
		await nextTurn();
		backend.failing = undefined;
		// A write lands, so the failure counts against its own path alone.
		await storage.writeTextAtomic(other, "other\n");
		await worker.queue();
		const { done, returned, failure } = closing(manager);
		try {
			expect(await returned()).toBe(false);
		} finally {
			worker.release();
			await done;
		}
		const refused = failure();
		expect({
			stored: worker.stored(),
			refused: refused instanceof SessionCloseNotDrainedError ? refused.refused?.paths : refused,
		}).toEqual({ stored: true, refused: [other] });
	});

	it("returns while sessions it never had have writes on the wire", async () => {
		// If this regresses, a close waits for the other sessions of its store, and among many that write a moment
		// with nothing queued need not come.
		const { backend, storage } = await indexedStore();
		const manager = await SessionManager.open("/sessions/current.jsonl", undefined, storage, {
			initialCwd: "/cwd",
			suppressBreadcrumb: true,
		});
		await answered(manager);
		await manager.newSession();
		await answered(manager);
		const other = SessionManager.create("/cwd", "/sessions/main", storage, { suppressBreadcrumb: true });
		const others = [
			await workerOf(backend, storage, "/sessions/current-2.jsonl"),
			await workerOf(backend, storage, (await answered(other)).file),
		];
		for (const worker of others) await worker.queue();
		const { done, returned } = closing(manager);
		try {
			expect(await returned()).toBe(true);
		} finally {
			for (const worker of others) worker.release();
			await done;
		}
		await other.close();
	});

	it("of a subagent returns while another subagent of its session has a write on the wire", async () => {
		// If this regresses, each subagent that ends waits for a moment in which its session and all its other
		// subagents write nothing, though each of them closes its own transcript.
		const { backend, storage } = await indexedStore();
		const parent = SessionManager.create("/cwd", "/sessions/main", storage, { suppressBreadcrumb: true });
		const { file } = await answered(parent);
		const sibling = await workerOf(backend, storage, file);
		const child = await SessionManager.open(`${file.slice(0, -".jsonl".length)}/Child.jsonl`, undefined, storage, {
			initialCwd: "/cwd",
			suppressBreadcrumb: true,
		});
		await answered(child);
		await sibling.queue();
		const { done, returned } = closing(child);
		try {
			expect(await returned()).toBe(true);
		} finally {
			sibling.release();
			await done;
		}
		await parent.close();
	});
});

describe("SessionManager.close's bound on what it waits for", () => {
	const BOUND_MS = 300;
	/** A ceiling far above the bound and far below a wait with no bound at all, which this file's timeout ends. */
	const CEILING_MS = 5_000;

	/** Run `row` with the close bound at `BOUND_MS`, and give the setting back whatever it held. */
	async function withBound(row: () => Promise<void>): Promise<void> {
		const before = process.env.OMP_SESSION_CLOSE_DRAIN_MS;
		process.env.OMP_SESSION_CLOSE_DRAIN_MS = String(BOUND_MS);
		try {
			await row();
		} finally {
			if (before === undefined) delete process.env.OMP_SESSION_CLOSE_DRAIN_MS;
			else process.env.OMP_SESSION_CLOSE_DRAIN_MS = before;
		}
	}

	/** `close`'s rejection, or `undefined` when it landed. */
	async function failureOf(close: Promise<void>): Promise<unknown> {
		return await close.then(
			() => undefined,
			(err: unknown) => err,
		);
	}

	it("is 30 s by default, and the environment wins over a bound code set", () => {
		// If this regresses, a module that sets the bound at load keeps a deployment from raising it (a bound
		// nobody can raise is worse than one nobody can lower), or a bench sets a bound the close does not read
		// and every row below passes while the close waits as long as the default allows.
		const before = process.env.OMP_SESSION_CLOSE_DRAIN_MS;
		try {
			delete process.env.OMP_SESSION_CLOSE_DRAIN_MS;
			setSessionCloseDrainBoundMs(undefined);
			const byDefault = sessionCloseDrainBound();
			setSessionCloseDrainBoundMs(1_000);
			const bySetting = sessionCloseDrainBound();
			process.env.OMP_SESSION_CLOSE_DRAIN_MS = "60000";
			const byEnvironmentOverSetting = sessionCloseDrainBound();
			process.env.OMP_SESSION_CLOSE_DRAIN_MS = "not a number";
			const nonsense = sessionCloseDrainBound();
			setSessionCloseDrainBoundMs(undefined);
			delete process.env.OMP_SESSION_CLOSE_DRAIN_MS;
			expect({
				production: SESSION_CLOSE_DRAIN_BOUND_MS,
				byDefault,
				bySetting,
				byEnvironmentOverSetting,
				nonsense: nonsense.ms,
			}).toEqual({
				production: 30_000,
				byDefault: { ms: 30_000, from: "default" },
				bySetting: { ms: 1_000, from: "setting" },
				byEnvironmentOverSetting: { ms: 60_000, from: "environment" },
				nonsense: 1_000,
			});
		} finally {
			setSessionCloseDrainBoundMs(undefined);
			if (before === undefined) delete process.env.OMP_SESSION_CLOSE_DRAIN_MS;
			else process.env.OMP_SESSION_CLOSE_DRAIN_MS = before;
		}
	});

	it("reports what it gave up on: the rejection names the paths and an error line says so", async () => {
		// The report, not the timeout, is what makes a bounded close safe to ship: a close that returns inside the
		// bound with the write gone and says nothing is a silent loss. If this regresses, a caller cannot tell a
		// close that stored everything from one that gave up.
		await withBound(async () => {
			const { backend, storage } = await indexedStore();
			const manager = SessionManager.create("/cwd", "/sessions/main", storage, { suppressBreadcrumb: true });
			manager.appendMessage({ role: "user", content: "a question", timestamp: Date.now() });
			manager.appendMessage(assistant("an answer"));
			await manager.flush();
			const file = manager.getSessionFile() as string;
			backend.held = file;
			backend.holdsFull = true;
			const rewriting = manager.rewriteEntries().catch(() => undefined);
			await until(() => backend.holding > 0, "this manager's own whole-body write reaching the backend");
			const errors: string[] = [];
			const logged = spyOn(logger, "error").mockImplementation((...args: unknown[]) => {
				errors.push(args.map(arg => String(arg)).join(" "));
			});
			let failure: unknown;
			try {
				failure = await failureOf(manager.close());
			} finally {
				logged.mockRestore();
				backend.release();
				await rewriting;
			}
			expect({
				rejected: failure instanceof SessionCloseNotDrainedError,
				namesPath: failure instanceof SessionCloseNotDrainedError ? failure.paths.includes(file) : [],
				saysSoAtErrorLevel: errors.filter(line => line.includes(file) && line.includes("gave up")).length,
			}).toEqual({ rejected: true, namesPath: true, saysSoAtErrorLevel: 1 });
		});
	});

	it("waits for a write that never settles while the claim is valid, and ends at the bound", async () => {
		// The shape of the hold this fixes: the session's claim was valid the whole time, the write never settled,
		// and nothing ended the wait. If this regresses, that close waits for as long as the store does.
		await withBound(async () => {
			const { backend, storage } = await indexedStore();
			// A store that answers "the claim is still ours" at every look, as a heartbeat that keeps succeeding does.
			Object.defineProperty(storage, "sessionClaimLost", { value: () => false, configurable: true });
			const manager = SessionManager.create("/cwd", "/sessions/main", storage, { suppressBreadcrumb: true });
			manager.appendMessage({ role: "user", content: "a question", timestamp: Date.now() });
			manager.appendMessage(assistant("an answer"));
			await manager.flush();
			const file = manager.getSessionFile() as string;
			backend.held = file;
			backend.holdsFull = true;
			const rewriting = manager.rewriteEntries().catch(() => undefined);
			await until(() => backend.holding > 0, "this manager's own whole-body write reaching the backend");
			const started = Date.now();
			const failure = await failureOf(manager.close());
			const tookMs = Date.now() - started;
			backend.release();
			await rewriting;
			expect({
				named: failure instanceof SessionCloseNotDrainedError ? failure.paths.includes(file) : failure,
				waitedForTheBound: tookMs >= BOUND_MS,
				withinCeiling: tookMs < CEILING_MS,
			}).toEqual({ named: true, waitedForTheBound: true, withinCeiling: true });
		});
	});

	it("gives up before the bound once the store says this session's claim is gone", async () => {
		// No write of a session whose claim another process took can land validly, so waiting out the bound only
		// delays the exit. If this regresses, every lost claim costs a whole bound.
		const before = process.env.OMP_SESSION_CLOSE_DRAIN_MS;
		process.env.OMP_SESSION_CLOSE_DRAIN_MS = String(CEILING_MS * 4);
		try {
			const { backend, storage } = await indexedStore();
			let lost = false;
			Object.defineProperty(storage, "sessionClaimLost", { value: () => lost, configurable: true });
			const manager = SessionManager.create("/cwd", "/sessions/main", storage, { suppressBreadcrumb: true });
			manager.appendMessage({ role: "user", content: "a question", timestamp: Date.now() });
			manager.appendMessage(assistant("an answer"));
			await manager.flush();
			const file = manager.getSessionFile() as string;
			backend.held = file;
			backend.holdsFull = true;
			const rewriting = manager.rewriteEntries().catch(() => undefined);
			await until(() => backend.holding > 0, "this manager's own whole-body write reaching the backend");
			const started = Date.now();
			const closing = failureOf(manager.close());
			lost = true;
			const failure = await closing;
			const tookMs = Date.now() - started;
			backend.release();
			await rewriting;
			expect({
				named: failure instanceof SessionCloseNotDrainedError ? failure.paths.includes(file) : failure,
				wellInsideTheBound: tookMs < CEILING_MS,
			}).toEqual({ named: true, wellInsideTheBound: true });
		} finally {
			if (before === undefined) delete process.env.OMP_SESSION_CLOSE_DRAIN_MS;
			else process.env.OMP_SESSION_CLOSE_DRAIN_MS = before;
		}
	});

	it("ends at the bound although a writer of a matching path queues a new write before each one settles", async () => {
		// Scan starvation: a writer that always has one write in flight on a path the close's scan matches keeps
		// that scan busy for ever. If this regresses, one busy writer holds every close of this process.
		await withBound(async () => {
			const { backend, storage } = await indexedStore();
			const manager = SessionManager.create("/cwd", "/sessions/main", storage, { suppressBreadcrumb: true });
			manager.appendMessage({ role: "user", content: "a question", timestamp: Date.now() });
			manager.appendMessage(assistant("an answer"));
			await manager.flush();
			const file = manager.getSessionFile() as string;
			const worker = `${file.slice(0, -".jsonl".length)}/Busy.jsonl`;
			await storage.writeTextAtomic(worker, "busy\n");
			let chaining = true;
			let queued = 0;
			// Each write takes its place in the path's write order as it is called, and the next is queued while the
			// one before it is still held: no look the close takes finds the path empty, so only the bound ends it.
			// (A writer's append would not do: it sits in the writer until it is flushed, so a look between two of
			// them can find the path idle and the close can land, which is this row passing for the wrong reason.)
			const queuedWrites: Array<Promise<unknown>> = [];
			const queue = () => {
				queued += 1;
				queuedWrites.push(storage.writeTextAtomic(worker, `line ${queued}\n`).catch(() => undefined));
			};
			const chain = (async () => {
				let hold = backend.hold(worker);
				queue();
				await until(() => hold.waiting() > 0, "the busy writer's first write reaching the backend");
				while (chaining) {
					const next = backend.hold(worker);
					queue();
					hold.release();
					hold = next;
					await until(
						() => hold.waiting() > 0 || !chaining,
						"the next write of the busy writer reaching the backend",
					);
				}
				hold.release();
				await Promise.allSettled(queuedWrites);
			})();
			const errors = spyOn(logger, "error").mockImplementation(() => undefined);
			const started = Date.now();
			const failure = await failureOf(manager.close());
			const tookMs = Date.now() - started;
			chaining = false;
			await chain;
			const lines = errors.mock.calls.map(call => String(call[0]));
			errors.mockRestore();
			expect({
				chained: queued >= 8,
				named: failure instanceof SessionCloseNotDrainedError ? failure.paths.includes(worker) : failure,
				logged: lines.some(line => line.includes(worker)),
				withinCeiling: tookMs < CEILING_MS,
			}).toEqual({ chained: true, named: true, logged: true, withinCeiling: true });
		});
	});

	it("returns within the bound and names its own write that never settles", async () => {
		// If this regresses, a store that stops answering holds the close for ever: the process never exits, and
		// nothing tells its operator which session's last write is the one that never landed.
		await withBound(async () => {
			const { backend, storage } = await indexedStore();
			const manager = SessionManager.create("/cwd", "/sessions/main", storage, { suppressBreadcrumb: true });
			manager.appendMessage({ role: "user", content: "a question", timestamp: Date.now() });
			manager.appendMessage(assistant("an answer"));
			await manager.flush();
			const file = manager.getSessionFile() as string;
			backend.held = file;
			backend.holdsFull = true;
			const rewriting = manager.rewriteEntries().catch(() => undefined);
			await until(() => backend.holding > 0, "this manager's own whole-body write reaching the backend");
			const started = Date.now();
			const failure = await failureOf(manager.close());
			const tookMs = Date.now() - started;
			backend.release();
			await rewriting;
			expect({
				named: failure instanceof SessionCloseNotDrainedError ? failure.paths.includes(file) : failure,
				bound: failure instanceof SessionCloseNotDrainedError ? failure.boundMs : undefined,
				withinCeiling: tookMs < CEILING_MS,
			}).toEqual({ named: true, bound: BOUND_MS, withinCeiling: true });
		});
	});

	it("returns while another writer holds a session it left, and reports that path", async () => {
		// A switch away is not an exit: a writer that holds a file this manager LEFT is that writer's to finish,
		// and a user who switched away may not be held behind it. If this regresses, one such writer holds every
		// close of this process. The path is reported through the wait notice, and the close lands.
		await withBound(async () => {
			const { backend, storage } = await indexedStore();
			const manager = SessionManager.create("/cwd", "/sessions/main", storage, { suppressBreadcrumb: true });
			manager.appendMessage({ role: "user", content: "a question", timestamp: Date.now() });
			manager.appendMessage(assistant("an answer"));
			await manager.flush();
			const former = manager.getSessionFile() as string;
			await manager.newSession();
			manager.appendMessage({ role: "user", content: "in the new session", timestamp: Date.now() });
			manager.appendMessage(assistant("the new session's answer"));
			await manager.flush();
			const { waiting, release } = backend.hold(former);
			storage.openWriter(former).appendSync?.("another writer's line\n");
			await until(() => waiting() > 0, "the other writer's append reaching the backend");
			const said: string[] = [];
			const stopSaying = manager.onWaitNotice(line => said.push(line));
			const started = Date.now();
			const failure = await failureOf(manager.close());
			const tookMs = Date.now() - started;
			release();
			stopSaying();
			expect({
				landed: failure === undefined,
				reported: said.some(line => line.includes(former)),
				withinCeiling: tookMs < CEILING_MS,
			}).toEqual({ landed: true, reported: true, withinCeiling: true });
		});
	});

	it("ends at the bound when a store with no session scan never settles a write", async () => {
		// The whole-store drain a store without `drainSessions` falls back to is a wait like any other: unbounded,
		// it holds the close for as long as that store does. If this regresses, one such store hangs every exit.
		await withBound(async () => {
			const { backend, storage } = await indexedStore();
			Object.defineProperty(storage, "drainSessions", { configurable: true, value: undefined });
			const manager = SessionManager.create("/cwd", "/sessions/main", storage, { suppressBreadcrumb: true });
			manager.appendMessage({ role: "user", content: "a question", timestamp: Date.now() });
			manager.appendMessage(assistant("an answer"));
			await manager.flush();
			const file = manager.getSessionFile() as string;
			const worker = `${file.slice(0, -".jsonl".length)}/Busy.jsonl`;
			const { waiting, release } = backend.hold(worker);
			storage.openWriter(worker).appendSync?.("a line that never settles\n");
			await until(() => waiting() > 0, "the subagent's append reaching the backend");
			const started = Date.now();
			const failure = await failureOf(manager.close());
			const tookMs = Date.now() - started;
			release();
			expect({
				rejected: failure instanceof SessionCloseNotDrainedError,
				namesTheWait: failure instanceof SessionCloseNotDrainedError ? (failure.wait ?? "") : "",
				withinCeiling: tookMs < CEILING_MS,
			}).toEqual({
				rejected: true,
				namesTheWait: expect.stringContaining("whole-store drain of a store with no session scan"),
				withinCeiling: true,
			});
		});
	});

	it("ends at the bound when the session scan stops and the whole-store drain after it never settles", async () => {
		// A scan that rejects has established nothing, so the close drains the store whole after it. That second
		// drain is the wait this row covers: bounded, or a refusing scan trades one unbounded wait for another.
		await withBound(async () => {
			const { backend, storage } = await indexedStore();
			Object.defineProperty(storage, "drainSessions", {
				configurable: true,
				value: () => Promise.reject(new Error("the scan stopped")),
			});
			const manager = SessionManager.create("/cwd", "/sessions/main", storage, { suppressBreadcrumb: true });
			manager.appendMessage({ role: "user", content: "a question", timestamp: Date.now() });
			manager.appendMessage(assistant("an answer"));
			await manager.flush();
			const file = manager.getSessionFile() as string;
			const worker = `${file.slice(0, -".jsonl".length)}/Busy.jsonl`;
			const { waiting, release } = backend.hold(worker);
			storage.openWriter(worker).appendSync?.("a line that never settles\n");
			await until(() => waiting() > 0, "the subagent's append reaching the backend");
			const started = Date.now();
			const failure = await failureOf(manager.close());
			const tookMs = Date.now() - started;
			release();
			expect({
				rejected: failure instanceof SessionCloseNotDrainedError,
				namesTheWait: failure instanceof SessionCloseNotDrainedError ? (failure.wait ?? "") : "",
				withinCeiling: tookMs < CEILING_MS,
			}).toEqual({
				rejected: true,
				namesTheWait: expect.stringContaining("after a session scan that stopped"),
				withinCeiling: true,
			});
		});
	});

	it("returns with every write on disk when no wait is stuck, and a second close after one that gave up waits for the same work", async () => {
		// The control for every row above: with nothing held, the close lands inside the bound and the store has
		// the lines. And the second half of the bound's contract: a close after one that gave up does not close
		// again, it waits for the work the first gave up on, under a bound of its own, and lands when it settles.
		await withBound(async () => {
			const { backend, storage } = await indexedStore();
			const manager = SessionManager.create("/cwd", "/sessions/main", storage, { suppressBreadcrumb: true });
			manager.appendMessage({ role: "user", content: "a question", timestamp: Date.now() });
			manager.appendMessage(assistant("an answer"));
			await manager.flush();
			const file = manager.getSessionFile() as string;
			const worker = `${file.slice(0, -".jsonl".length)}/Busy.jsonl`;
			const hold = backend.hold(worker);
			storage.openWriter(worker).appendSync?.("the subagent's last line\n");
			await until(() => hold.waiting() > 0, "the subagent's append reaching the backend");
			const gaveUp = await failureOf(manager.close());
			hold.release();
			// The write the first close gave up on lands now; the second close waits for it rather than redoing
			// the close, and returns.
			const again = await failureOf(manager.close());
			expect({
				first: gaveUp instanceof SessionCloseNotDrainedError,
				second: again,
				stored: backend.files.get(worker)?.includes("the subagent's last line") ?? false,
				journal: (backend.files.get(file) ?? "").includes("an answer"),
			}).toEqual({ first: true, second: undefined, stored: true, journal: true });
		});
	});

	it("waits for a write begun while the store's first open was still pending", async () => {
		// A write called before the store opened waits for that open. If it takes its place in the path's write
		// order only after the wait, a look meanwhile finds neither queue holding it, reports the path drained and
		// lets a close land with the write still to come: the loss this close is for, one step earlier.
		const backend = new PathFailingBackend();
		backend.openGate = Promise.withResolvers<void>();
		const storage = new IndexedSessionStorage(backend);
		storage.openOnFirstUse();
		const file = "/sessions/2026-12-29T00-00-00-000Z_01a2f000-0000-7000-8000-00000000000b.jsonl";
		const write = storage.writeTextAtomic(file, "a body the open still holds\n").catch(() => undefined);
		const beforeOpen = backend.files.has(file);
		// The look happens while the open is still pending: what it reads now is what a close would read.
		const draining = storage.drainSessions(() => [file], { boundMs: CEILING_MS });
		backend.openGate.resolve();
		const unsettled = await draining;
		await write;
		expect({ beforeOpen, unsettled, stored: backend.files.get(file) }).toEqual({
			beforeOpen: false,
			unsettled: [],
			stored: "a body the open still holds\n",
		});
	});
});
