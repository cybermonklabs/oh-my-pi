/**
 * A drain of one session's file waits only for that file's writes, and reports only that file's failures.
 * Every in-process session writes through one indexed store (SQL, Redis), so on a busy process another
 * session has a write in flight at almost every moment: a drain that waited until the whole store was idle
 * could wait without end, and a flush that reported another session's refused write failed a session whose
 * own writes had all landed. A close waits for its own sessions only ({@link IndexedSessionStorage.drainSessions}),
 * and says so while it waits.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import {
	IndexedSessionStorage,
	type SessionStorageIndexEntry,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { logger } from "@oh-my-pi/pi-utils";
import { MemoryBackend } from "../helpers/memory-session-backend";

const OWN = "/sessions/own.jsonl";
const PEER = "/sessions/peer.jsonl";
const BUSY_PREFIX = "/sessions/busy-";
/** How long a step may take before the case calls it held. */
const STEP_MS = 1_500;

/**
 * A memory backend whose writes to a held path wait until `release()`, whose writes under the busy prefix each
 * take `busyMs`, and whose writes to a failing path fail.
 */
class GatedBackend extends MemoryBackend {
	readonly held = new Set<string>();
	failing: string | undefined;
	/** Writes to this path fail as a full store does (an outage: a closed session keeps its transcript). */
	outage: string | undefined;
	busyMs = 0;
	writesStarted = new Map<string, number>();
	#gate = Promise.withResolvers<void>();

	release(): void {
		this.held.clear();
		this.#gate.resolve();
		this.#gate = Promise.withResolvers<void>();
	}

	readonly #starts = new Map<string, PromiseWithResolvers<void>>();

	/** Settles once a write to `path` (`"write"`) or a move from it (`"move"`) has started. */
	started(kind: "write" | "move", path: string): Promise<void> {
		const key = `${kind} ${path}`;
		let started = this.#starts.get(key);
		if (!started) {
			started = Promise.withResolvers<void>();
			this.#starts.set(key, started);
		}
		return started.promise;
	}

	#start(kind: "write" | "move", path: string): void {
		void this.started(kind, path);
		this.#starts.get(`${kind} ${path}`)?.resolve();
	}

	async #wait(path: string): Promise<void> {
		this.writesStarted.set(path, (this.writesStarted.get(path) ?? 0) + 1);
		this.#start("write", path);
		if (this.held.has(path)) await this.#gate.promise;
		if (path.startsWith(BUSY_PREFIX) && this.busyMs > 0) await Bun.sleep(this.busyMs);
		if (path === this.failing) throw new Error(`the store refused a write to ${path}`);
		if (path === this.outage) throw Object.assign(new Error(`no space left for ${path}`), { code: "ENOSPC" });
	}

	override async writeFull(path: string, content: string): Promise<void> {
		await this.#wait(path);
		return super.writeFull(path, content);
	}

	override async append(path: string, line: string): Promise<void> {
		await this.#wait(path);
		return super.append(path, line);
	}

	/** Moves whose source is here wait until {@link releaseMoves}. */
	readonly heldMoves = new Set<string>();
	#moveGate = Promise.withResolvers<void>();

	releaseMoves(): void {
		this.heldMoves.clear();
		this.#moveGate.resolve();
		this.#moveGate = Promise.withResolvers<void>();
	}

	/** Lists what it holds when the store loads paths: a move to another directory loads both of its paths first. */
	override loadIndex(): Promise<Iterable<SessionStorageIndexEntry>> {
		return Promise.resolve(
			[...this.sessions].map(([path, text]) => ({ path, size: Buffer.byteLength(text), mtimeMs: 1 })),
		);
	}

	override async move(src: string, dst: string): Promise<void> {
		this.#start("move", src);
		if (this.heldMoves.has(src)) await this.#moveGate.promise;
		return super.move(src, dst);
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

async function within<T>(promise: Promise<T>, ms = STEP_MS): Promise<T | "held"> {
	const timer = Promise.withResolvers<"held">();
	const handle = setTimeout(() => timer.resolve("held"), ms);
	try {
		return await Promise.race([promise, timer.promise]);
	} finally {
		clearTimeout(handle);
	}
}

const settled = (promise: Promise<unknown>) =>
	within(
		promise.then(
			() => "settled" as const,
			(error: unknown) => `rejected: ${error instanceof Error ? error.message : String(error)}`,
		),
	);

/** One turn of the event loop: a send the landed write started runs in turns, not in one microtask chain. */
function nextTurn(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

async function store(): Promise<{ backend: GatedBackend; storage: IndexedSessionStorage }> {
	const backend = new GatedBackend();
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	return { backend, storage };
}

/** Eight other sessions, each landing a write that takes 20 ms about every 40 ms: some write is always in flight. */
function keepBusy(backend: GatedBackend, storage: IndexedSessionStorage): () => void {
	backend.busyMs = 20;
	let n = 0;
	const write = () => {
		storage.writeTextSync(`${BUSY_PREFIX}${n % 8}.jsonl`, `{"type":"session","n":${n}}\n`);
		n++;
	};
	write();
	const timer = setInterval(write, 5);
	return () => clearInterval(timer);
}

function captureLogs(): Array<{ level: "debug" | "warn"; message: string; fields: Record<string, unknown> }> {
	const lines: Array<{ level: "debug" | "warn"; message: string; fields: Record<string, unknown> }> = [];
	for (const level of ["debug", "warn"] as const) {
		vi.spyOn(logger, level).mockImplementation(((message: string, fields?: Record<string, unknown>) => {
			lines.push({ level, message, fields: fields ?? {} });
		}) as never);
	}
	return lines;
}

describe("IndexedSessionStorage.drain of one path", () => {
	const interval = IndexedSessionStorage.storeWaitLogIntervalMs;
	afterEach(() => {
		IndexedSessionStorage.storeWaitLogIntervalMs = interval;
		vi.restoreAllMocks();
	});

	it("settles while another path's write is held, and waits for that write only without a path", async () => {
		const { backend, storage } = await store();
		storage.writeTextSync(OWN, "own\n");
		backend.held.add(PEER);
		storage.writeTextSync(PEER, "peer\n");

		expect(await settled(storage.drain(OWN))).toBe("settled");
		expect(await settled(storage.drainSessions(() => [OWN]))).toBe("settled");
		expect(await settled(storage.drain())).toBe("held");
		backend.release();
		expect(await settled(storage.drain())).toBe("settled");
	});

	it("settles while other sessions keep the store busy", async () => {
		const { backend, storage } = await store();
		const stop = keepBusy(backend, storage);
		try {
			await Bun.sleep(50);
			storage.writeTextSync(OWN, "own\n");
			expect(await settled(storage.drain(OWN))).toBe("settled");
			expect(backend.sessions.get(OWN)).toBe("own\n");
		} finally {
			stop();
			await storage.drain();
		}
	});

	it("waits for its own path's queued write and its own asynchronous write", async () => {
		const { backend, storage } = await store();
		backend.held.add(OWN);
		storage.writeTextSync(OWN, "queued\n");
		expect(await settled(storage.drain(OWN))).toBe("held");
		backend.release();
		expect(await settled(storage.drain(OWN))).toBe("settled");
		expect(backend.sessions.get(OWN)).toBe("queued\n");

		// An asynchronous write holds its place in the path's write order before it queues anything.
		backend.held.add(OWN);
		const atomic = storage.writeTextAtomic(OWN, "atomic\n");
		expect(await settled(storage.drain(OWN))).toBe("held");
		backend.release();
		await atomic;
		expect(await settled(storage.drain(OWN))).toBe("settled");
		expect(backend.sessions.get(OWN)).toBe("atomic\n");
	});

	it("reports only its own path's failure; a drain with no path reports the first of any path", async () => {
		const { backend, storage } = await store();
		backend.failing = PEER;
		storage.writeTextSync(PEER, "refused\n");
		storage.writeTextSync(OWN, "own\n");

		// No write has landed since the refusal on another path: still not this path's failure.
		expect(await settled(storage.drain(OWN))).toBe("settled");
		expect(await settled(storage.drainSessions(() => [OWN]))).toBe("settled");
		expect(await settled(storage.drain())).toBe(`rejected: the store refused a write to ${PEER}`);
		expect(await settled(storage.drain(PEER))).toBe("settled");

		storage.writeTextSync(PEER, "refused again\n");
		expect(await settled(storage.drain(PEER))).toBe(`rejected: the store refused a write to ${PEER}`);
		expect(await settled(storage.drain(PEER))).toBe("settled");
	});

	it("says when it waits, with the path and what it waits for, and again at an interval", async () => {
		IndexedSessionStorage.storeWaitLogIntervalMs = 20;
		const { backend, storage } = await store();
		const lines = captureLogs();

		// Nothing to wait for: nothing said.
		await storage.drain(OWN);
		expect(lines.filter(line => line.message.startsWith("Session store drain"))).toEqual([]);

		backend.held.add(OWN);
		storage.writeTextSync(OWN, "own\n");
		const draining = storage.drain(OWN);
		await Bun.sleep(90);
		backend.release();
		await draining;
		const said = lines.filter(line => line.message.startsWith("Session store drain"));
		expect(said[0]).toMatchObject({
			level: "debug",
			message: "Session store drain waits",
			fields: { path: OWN, waitsFor: "the writes queued for this path" },
		});
		const again = said.filter(line => line.message === "Session store drain still waiting");
		expect(again.length).toBeGreaterThanOrEqual(2);
		expect(again[0]).toMatchObject({
			level: "warn",
			fields: { path: OWN, waitsFor: "the writes queued for this path" },
		});
		expect(again[0]?.fields.waitedMs).toBeGreaterThanOrEqual(15);
		expect(said.at(-1)).toMatchObject({ message: "Session store drain waited", fields: { path: OWN } });

		// A close's wait for its own sessions says so under the first of its files.
		lines.length = 0;
		const subagent = `${OWN.slice(0, -".jsonl".length)}/Worker.jsonl`;
		backend.held.add(subagent);
		storage.writeTextSync(subagent, "worker\n");
		const closing = storage.drainSessions(() => [OWN]);
		await Bun.sleep(50);
		backend.release();
		await closing;
		const closed = lines.filter(line => line.message.startsWith("Session store drain"));
		expect(closed[0]).toMatchObject({
			message: "Session store drain waits",
			fields: {
				path: OWN,
				waitsFor: "the writes of the closing session, the sessions it left and their subagents",
				firstPendingPaths: [subagent],
			},
		});
		expect(closed.some(line => line.message === "Session store drain still waiting")).toBe(true);
	});
});

describe("SessionManager on a store other sessions write to", () => {
	const interval = IndexedSessionStorage.storeWaitLogIntervalMs;
	afterEach(() => {
		IndexedSessionStorage.storeWaitLogIntervalMs = interval;
		vi.restoreAllMocks();
	});

	function session(storage: IndexedSessionStorage): SessionManager {
		const manager = SessionManager.create("/cwd", "/sessions/own", storage);
		manager.appendMessage({ role: "user", content: "a question", timestamp: Date.now() });
		manager.appendMessage(assistant("an answer"));
		return manager;
	}

	it("a flush and an exit wait settle while another session's write is held", async () => {
		const { backend, storage } = await store();
		const manager = session(storage);
		await manager.flush();
		backend.held.add(PEER);
		storage.writeTextSync(PEER, "peer\n");

		manager.appendMessage(assistant("another answer"));
		expect(await settled(manager.flush())).toBe("settled");
		expect(backend.sessions.get(manager.getSessionFile() as string)).toContain("another answer");
		manager.appendMessage({ role: "user", content: "a question before exit", timestamp: Date.now() });
		expect(await settled(manager.flushSyncThenConfirm() ?? Promise.resolve())).toBe("settled");
		expect(backend.sessions.get(manager.getSessionFile() as string)).toContain("a question before exit");
		backend.release();
		await manager.close();
	});

	it("a flush settles while other sessions keep the store busy", async () => {
		const { backend, storage } = await store();
		const manager = session(storage);
		const stop = keepBusy(backend, storage);
		try {
			await Bun.sleep(50);
			expect(await settled(manager.flush())).toBe("settled");
		} finally {
			stop();
			await manager.close();
		}
	});

	it("a flush does not take another session's refused write as its own", async () => {
		const { backend, storage } = await store();
		const manager = session(storage);
		const errors: Error[] = [];
		manager.onPersistenceError(error => errors.push(error));
		backend.failing = PEER;
		storage.writeTextSync(PEER, "refused\n");

		expect(await settled(manager.flush())).toBe("settled");
		expect(errors).toEqual([]);
		expect(await settled(manager.close())).toBe("settled");
		expect(errors).toEqual([]);
		// The failure stays with its own path.
		expect(await settled(storage.drain(PEER))).toBe(`rejected: the store refused a write to ${PEER}`);
	});

	it("a close returns while another session's write is held, and waits for its subagent's", async () => {
		// If this regresses, a close waits until no session of the process has a write open, which on a busy
		// process need not happen (on 2026-12-31 LEGION had 91 closes waiting, the longest 6,349 s).
		IndexedSessionStorage.storeWaitLogIntervalMs = 20;
		const { backend, storage } = await store();
		const manager = session(storage);
		await manager.flush();
		const lines = captureLogs();
		backend.held.add(PEER);
		storage.writeTextSync(PEER, "peer\n");
		const file = manager.getSessionFile() as string;
		const subagent = `${file.slice(0, -".jsonl".length)}/Worker.jsonl`;
		backend.held.add(subagent);
		storage.writeTextSync(subagent, "the subagent's last line\n");

		const closing = manager.close();
		expect(
			await within(
				closing.then(() => "settled" as const),
				300,
			),
		).toBe("held");
		backend.held.delete(subagent);
		backend.release();
		backend.held.add(PEER);
		storage.writeTextSync(PEER, "peer again\n");
		expect(await within(closing.then(() => "settled" as const))).toBe("settled");
		expect(backend.sessions.get(subagent)).toBe("the subagent's last line\n");
		const waits = lines.filter(line => line.message.startsWith("Session store drain"));
		expect(waits.find(line => line.message === "Session store drain waits")).toMatchObject({
			fields: {
				path: file,
				waitsFor: "the writes of the closing session, the sessions it left and their subagents",
			},
		});
		expect(waits.some(line => line.message === "Session store drain still waiting")).toBe(true);
		backend.release();
		await storage.drain();
	});

	it("a flush during a move waits for the entries written at the destination, and reports their failure", async () => {
		// If this regresses, a flush that runs after a move's rename landed, while the move still carries the
		// subagent transcripts, drains only the file the session is still named by (the source): it returns
		// while the entries the move wrote at the destination are still queued, and their failure reaches no one.
		const { backend, storage } = await store();
		const manager = session(storage);
		await manager.flush();
		const source = manager.getSessionFile() as string;
		const dest = `/sessions/moved/${source.slice(source.lastIndexOf("/") + 1)}`;
		const child = `${source.slice(0, -".jsonl".length)}/Child.jsonl`;
		await storage.writeTextAtomic(child, '{"type":"session"}\n');
		backend.heldMoves.add(child);
		const moving = manager.moveTo("/cwd/moved", "/sessions/moved");
		// The move's rename landed and it now carries the subagent transcripts, which this case holds.
		expect(await within(backend.started("move", child).then(() => "started" as const))).toBe("started");
		expect(manager.getSessionFile()).toBe(source);
		expect(backend.sessions.has(dest)).toBe(true);

		backend.held.add(dest);
		backend.failing = dest;
		manager.appendMessage(assistant("written at the destination"));
		// While the move is part-way through, the entry is written at the destination, where this case holds it.
		expect(await within(backend.started("write", dest).then(() => "started" as const))).toBe("started");
		const flushing = manager.flush().then(
			() => "settled" as const,
			(error: unknown) => `rejected: ${error instanceof Error ? error.message : String(error)}`,
		);
		expect(await within(flushing, 300)).toBe("held");
		backend.release();
		expect(await within(flushing)).toBe(`rejected: the store refused a write to ${dest}`);
		backend.failing = undefined;
		backend.releaseMoves();
		await moving.catch(() => undefined);
		await manager.close().catch(() => undefined);
	});

	/** A stored session of another id at `/sessions/other/<name>.jsonl`, for a switch to open. */
	async function storedSession(storage: IndexedSessionStorage, name: string): Promise<string> {
		const file = `/sessions/other/${name}.jsonl`;
		const timestamp = new Date().toISOString();
		const lines = [
			{ type: "session", version: 3, id: crypto.randomUUID(), cwd: "/cwd", timestamp },
			{
				type: "message",
				id: "o1",
				parentId: null,
				timestamp,
				message: { role: "user", content: name, timestamp: 1 },
			},
		];
		await storage.writeTextAtomic(file, `${lines.map(line => JSON.stringify(line)).join("\n")}\n`);
		return file;
	}

	/** Settles once `count` writes to `path` have started. */
	async function writesStarted(backend: GatedBackend, path: string, count: number): Promise<"started" | "held"> {
		for (let turn = 0; turn < 2_000; turn++) {
			if ((backend.writesStarted.get(path) ?? 0) >= count) return "started";
			await nextTurn();
		}
		return "held";
	}

	it("a flush right after a switch waits for the turn queued to the file the switch left, and reports its failure", async () => {
		// If this regresses, a flush after a switch drains only the file switched to: it returns while the turn still
		// queued to the file the switch left is not stored, and that write's failure reaches no one before it returns.
		const { backend, storage } = await store();
		const target = await storedSession(storage, "target");
		const manager = SessionManager.create("/cwd", "/sessions/own", storage);
		const left = manager.getSessionFile() as string;
		const errors: Error[] = [];
		manager.onPersistenceError(error => errors.push(error));
		backend.held.add(left);
		backend.failing = left;
		manager.appendMessage({ role: "user", content: "a question", timestamp: Date.now() });
		manager.appendMessage(assistant("an answer queued to the file left"));
		expect(await writesStarted(backend, left, 1)).toBe("started");
		expect(await settled(manager.setSessionFile(target))).toBe("settled");
		expect(manager.getSessionFile()).toBe(target);

		const flushing = manager.flush().then(
			() => ({ outcome: "settled", errors: errors.map(error => error.message) }),
			(error: unknown) => ({ outcome: `rejected: ${error instanceof Error ? error.message : String(error)}` }),
		);
		expect(await within(flushing, 300)).toBe("held");
		backend.release();
		expect(await within(flushing)).toEqual({
			outcome: "settled",
			errors: [`the store refused a write to ${left}`],
		});
		backend.failing = undefined;
		await manager.close();
	});

	it("a flush right after a switch reports a failure of the file left that only the store's drain reports", async () => {
		// If this regresses, a fire-and-forget publish of the session's file (a `writeTextSync`, whose refusal only a
		// drain reports; see session-manager-close-drain-latch) is refused after a switch left that file, and no flush
		// reports it: nothing else ever drains the file left, so the refusal reaches no one.
		const { backend, storage } = await store();
		const target = await storedSession(storage, "target");
		const manager = session(storage);
		await manager.flush();
		const left = manager.getSessionFile() as string;
		const errors: Error[] = [];
		manager.onPersistenceError(error => errors.push(error));
		const before = backend.writesStarted.get(left) ?? 0;
		backend.held.add(left);
		backend.failing = left;
		storage.writeTextSync(left, '{"type":"session"}\n');
		expect(await writesStarted(backend, left, before + 1)).toBe("started");
		expect(await settled(manager.setSessionFile(target))).toBe("settled");

		const flushing = manager.flush().then(
			() => ({ outcome: "settled", errors: errors.map(error => error.message) }),
			(error: unknown) => ({ outcome: `rejected: ${error instanceof Error ? error.message : String(error)}` }),
		);
		expect(await within(flushing, 300)).toBe("held");
		backend.release();
		expect(await within(flushing)).toEqual({
			outcome: "settled",
			errors: [`the store refused a write to ${left}`],
		});
		backend.failing = undefined;
		await manager.close();
	});

	it("a flush after a switch waits for no later write another manager makes to the file left", async () => {
		// If this regresses, a manager drains every file it ever left at every flush: another manager's write to one
		// of them that never settles holds each later flush of this session, which wrote nothing there since.
		const { backend, storage } = await store();
		const target = await storedSession(storage, "target");
		const manager = SessionManager.create("/cwd", "/sessions/own", storage);
		const left = manager.getSessionFile() as string;
		backend.held.add(left);
		manager.appendMessage({ role: "user", content: "a question", timestamp: Date.now() });
		manager.appendMessage(assistant("an answer queued to the file left"));
		expect(await writesStarted(backend, left, 1)).toBe("started");
		await manager.setSessionFile(target);
		backend.release();
		// The flush after the switch, then the store's own drain of the file left: its turn is stored either way.
		expect(await settled(manager.flush())).toBe("settled");
		await storage.drain(left);
		expect(backend.sessions.get(left)).toContain("an answer queued to the file left");

		// Another manager writes to the file left, and its write never settles while this case runs.
		const other = await SessionManager.open(left, undefined, storage, { initialCwd: "/cwd" });
		const before = backend.writesStarted.get(left) ?? 0;
		backend.held.add(left);
		other.appendMessage(assistant("another manager's answer"));
		expect(await writesStarted(backend, left, before + 1)).toBe("started");

		manager.appendMessage(assistant("an answer at the target"));
		expect(await settled(manager.flush())).toBe("settled");
		expect(backend.sessions.get(target)).toContain("an answer at the target");
		backend.release();
		await other.close();
		await manager.close();
	});

	it("a held transcript's send settles on its own landed write, and another session's refused write does not drop it", async () => {
		// If this regresses, the send of a transcript a refused close kept (SessionManager#sendHeld) waits after its own
		// write landed for every write of the store, and when another session's write in flight is then refused, takes
		// that refusal as its own: it drops the hold and reports a failure, though its own write landed.
		const { backend, storage } = await store();
		const child = await SessionManager.open("/sessions/parent/Held.jsonl", undefined, storage, {
			initialCwd: "/cwd",
		});
		const childFile = child.getSessionFile() as string;
		child.appendMessage({ role: "user", content: "a question", timestamp: Date.now() });
		child.appendMessage(assistant("an answer"));
		await child.flush();
		backend.outage = childFile;
		child.appendMessage(assistant("an answer the full store refused"));
		await storage.drain(childFile).catch(() => undefined);
		child.seal();
		await expect(child.close()).rejects.toThrow();
		expect(child.holdsTranscript()).toBe(true);
		const errors: Error[] = [];
		child.onPersistenceError(error => errors.push(error));
		const lines = captureLogs();

		// The store has room again. Another session's write is in flight, and refused once let go.
		backend.outage = undefined;
		backend.held.add(PEER);
		backend.failing = PEER;
		storage.writeTextSync(PEER, "peer\n");
		expect(await within(backend.started("write", PEER).then(() => "started" as const))).toBe("started");

		// A write that lands sends the held transcript.
		const parent = session(storage);
		await parent.flush();
		for (let turn = 0; turn < 2_000 && child.holdsTranscript(); turn++) await nextTurn();
		expect(child.holdsTranscript()).toBe(false);
		expect(backend.sessions.get(childFile)).toContain("an answer the full store refused");

		backend.release();
		expect(await settled(storage.drain(PEER))).toBe(`rejected: the store refused a write to ${PEER}`);
		// The child's own refused close may still say so; the peer's refusal is never the child's.
		expect(errors.filter(error => error.message.includes(PEER))).toEqual([]);
		expect(lines.some(line => line.message === "Dropped a held session transcript")).toBe(false);
		backend.failing = undefined;
		await parent.close();
	});

	for (const refuses of [false, true]) {
		it(`the first flush after a read-only visit ignores its former file's new writer (refuses: ${refuses})`, async () => {
			const { backend, storage } = await store();
			const left = await storedSession(storage, "review-left");
			const target = await storedSession(storage, "review-target");
			const manager = await SessionManager.open(left, undefined, storage, { initialCwd: "/cwd" });
			const beforeSwitch = backend.writesStarted.get(left);
			await manager.setSessionFile(target);
			expect(manager.getSessionFile()).toBe(target);
			expect(backend.writesStarted.get(left)).toBe(beforeSwitch);
			const other = await SessionManager.open(left, undefined, storage, { initialCwd: "/cwd" });
			const beforeOther = backend.writesStarted.get(left) ?? 0;
			backend.held.add(left);
			if (refuses) backend.failing = left;
			other.appendMessage(assistant("only the other manager wrote this"));
			expect(await writesStarted(backend, left, beforeOther + 1)).toBe("started");
			expect(backend.sessions.get(left)).not.toContain("only the other manager wrote this");

			const errors: string[] = [];
			manager.onPersistenceError(error => errors.push(error.message));
			manager.appendMessage(assistant("the current session wrote this"));
			await storage.confirmWrites(target);
			expect(backend.sessions.get(target)).toContain("the current session wrote this");
			const flushing = manager.flush();
			const whileHeld = await within(
				flushing.then(() => "settled"),
				300,
			);
			backend.release();
			await flushing;
			backend.failing = undefined;
			await other.close().catch(() => undefined);
			await manager.close();
			if (refuses) expect(errors).toEqual([]);
			else expect(whileHeld).toBe("settled");
		});
	}
});
