/**
 * Which failed queued writes a drain of an indexed session store (the base of the Redis and SQL stores)
 * reports. A failure on one path is reported to the drain of every path while no write has landed on the
 * store since it: the store may be refusing every write (session-manager-close-drain-latch.test.ts holds a
 * session to that). Once a later write lands the store accepts writes, and the failure is reported only to
 * its own path's drain: a subagent's failed append on a store its parent shares does not fail the parent's
 * flush or close. A drain with no path reports the first failure of any path.
 */
import { describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
	type SessionStorageFullRead,
	type SessionStorageIndexEntry,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { nextTurn, until } from "../helpers/refusing-session-stores";

/** An in-memory backend whose writes to `failing` fail while it is set, and whose appends to `held` wait for `release()`. */
class PathFailingBackend implements SessionStorageBackend {
	failing: string | undefined;
	/** Writes it failed. */
	refused = 0;
	/** Appends to this path wait until {@link release}. */
	held: string | undefined;
	/** Appends to `held` waiting now. */
	holding = 0;
	readonly #gate = Promise.withResolvers<void>();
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

	init(): Promise<void> {
		return Promise.resolve();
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
		this.#write(path);
		this.files.set(path, content);
	}

	async append(path: string, line: string): Promise<void> {
		if (path === this.held) {
			this.holding++;
			await this.#gate.promise;
			this.holding--;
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

	it("a session's close waits for its subagent's append on the wire", async () => {
		// If this regresses, a session of a store without claims (Redis) closes while a transcript under its artifacts
		// directory is still queued, and a process that exits after the close loses that write.
		const { backend, storage } = await indexedStore();
		const parent = SessionManager.create("/cwd", "/sessions/main", storage);
		parent.appendMessage({ role: "user", content: "the parent's question", timestamp: Date.now() });
		parent.appendMessage(assistant("the parent's answer"));
		await parent.flush();
		const child = `${(parent.getSessionFile() as string).slice(0, -".jsonl".length)}/Child.jsonl`;
		await storage.writeTextAtomic(child, "child\n");
		backend.held = child;
		storage.openWriter(child).appendSync?.("child, held\n");
		await until(() => backend.holding > 0, "the subagent's append reaching the backend");
		const atClose: (string | undefined)[] = [];
		const close = parent.close().then(() => atClose.push(backend.files.get(child)));
		// More turns than a close that waits for nothing takes.
		for (let turn = 0; turn < 200; turn++) await nextTurn();
		backend.release();
		await close;
		expect(atClose).toEqual(["child\nchild, held\n"]);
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
});

describe("SessionManager.close after the manager left a session", () => {
	const ANSWER = "the subagent's last line";

	/** A manager on session A with one turn, the transcript of a subagent of A, and a stored session to switch to. */
	async function onSessionA() {
		const { backend, storage } = await indexedStore();
		const target = SessionManager.create("/cwd", "/sessions/target", storage);
		target.appendMessage({ role: "user", content: "the target's question", timestamp: Date.now() });
		target.appendMessage(assistant("the target's answer"));
		await target.flush();
		const targetFile = target.getSessionFile() as string;
		await target.close();
		const manager = SessionManager.create("/cwd", "/sessions/main", storage);
		const question = manager.appendMessage({ role: "user", content: "a question", timestamp: Date.now() });
		manager.appendMessage(assistant("an answer"));
		await manager.flush();
		const worker = `${(manager.getSessionFile() as string).slice(0, -".jsonl".length)}/Worker.jsonl`;
		await storage.writeTextAtomic(worker, "worker\n");
		/** Queue the subagent's next line, which stays on the wire until `backend.release()`. */
		const queueWorker = async () => {
			backend.held = worker;
			storage.openWriter(worker).appendSync?.(`${ANSWER}\n`);
			await until(() => backend.holding > 0, "the subagent's append reaching the backend");
		};
		return { backend, manager, question, targetFile, worker, queueWorker };
	}

	const leaves: Array<{
		how: string;
		leave: (on: { manager: SessionManager; question: string; targetFile: string }) => unknown;
	}> = [
		{ how: "/new", leave: ({ manager }) => manager.newSession() },
		{ how: "a fork", leave: ({ manager }) => manager.fork() },
		{ how: "a branch", leave: ({ manager, question }) => manager.createBranchedSession(question) },
		{ how: "a switch", leave: ({ manager, targetFile }) => manager.setSessionFile(targetFile) },
	];
	for (const { how, leave } of leaves) {
		for (const when of ["open when", "queued after"] as const) {
			it(`waits for a subagent's write ${when} ${how} left its session, and a flush does not`, async () => {
				// If this regresses, a process that exits once its session closed loses the subagent's last lines: this
				// store has no claims whose release would wait for them.
				const on = await onSessionA();
				const { backend, manager, worker, queueWorker } = on;
				const left = manager.getSessionFile();
				let closed = false;
				let close: Promise<void> | undefined;
				try {
					if (when === "open when") await queueWorker();
					await leave(on);
					expect(manager.getSessionFile()).not.toBe(left);
					if (when === "queued after") await queueWorker();
					manager.appendMessage({ role: "user", content: "in the new session", timestamp: Date.now() });
					let flushed = false;
					const flush = manager.flush().then(() => {
						flushed = true;
					});
					await until(() => flushed, "the new session's flush while the left one's write is on the wire");
					await flush;
					close = manager.close().then(() => {
						closed = true;
					});
					for (let turn = 0; turn < 400; turn++) await nextTurn();
					expect(closed).toBe(false);
				} finally {
					backend.release();
					await close;
				}
				expect(backend.files.get(worker)).toBe(`worker\n${ANSWER}\n`);
			});
		}
	}
});
