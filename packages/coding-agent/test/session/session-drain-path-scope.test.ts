/**
 * A drain of one session's file waits only for that file's writes, and reports only that file's failures.
 * Every in-process session writes through one indexed store (SQL, Redis), so on a busy process another
 * session has a write in flight at almost every moment: a drain that waited until the whole store was idle
 * could wait without end, and a flush that reported another session's refused write failed a session whose
 * own writes had all landed. A close waits for the writes of its own session, the sessions its manager left and
 * their subagents (`SessionStorage.drainSessions`), never for an unrelated session's, and says so. Every store
 * wait says what it waits for, and again at an interval while it lasts.
 */
import { afterEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import {
	IndexedSessionStorage,
	type SessionStorageIndexEntry,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { type SessionIdCreation, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { defaultSessionStorage, setDefaultSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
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
		const deadline = Date.now() + 5_000;
		while (
			lines.filter(line => line.message === "Session store drain still waiting").length < 2 &&
			Date.now() < deadline
		) {
			await Bun.sleep(5);
		}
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

		lines.length = 0;
		backend.held.add(PEER);
		storage.writeTextSync(PEER, "peer\n");
		const wholeStore = storage.drain();
		await Bun.sleep(50);
		backend.release();
		await wholeStore;
		const store_ = lines.filter(line => line.message.startsWith("Session store drain"));
		expect(store_[0]).toMatchObject({
			message: "Session store drain waits",
			fields: { path: undefined, waitsFor: "every write of the store", pendingPaths: 1, firstPendingPaths: [PEER] },
		});
		expect(store_.some(line => line.message === "Session store drain still waiting")).toBe(true);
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

	it("a close waits for its own session's writes and says so, but not for another session's", async () => {
		// If this regresses, a close waits for every write of the store (no session closes while another writes),
		// or waits for its own subagents' writes without a line that says what holds it.
		IndexedSessionStorage.storeWaitLogIntervalMs = 20;
		const { backend, storage } = await store();
		const other = session(storage);
		await other.flush();
		backend.held.add(PEER);
		storage.writeTextSync(PEER, "peer\n");
		expect(await settled(other.close())).toBe("settled");

		const manager = session(storage);
		await manager.flush();
		const file = manager.getSessionFile() as string;
		const child = `${file.slice(0, -".jsonl".length)}/Child.jsonl`;
		const lines = captureLogs();
		backend.held.add(child);
		storage.writeTextSync(child, '{"type":"session"}\n');
		const closing = manager.close();
		expect(
			await within(
				closing.then(() => "settled" as const),
				300,
			),
		).toBe("held");
		backend.release();
		await closing;
		expect(backend.sessions.get(child)).toBe('{"type":"session"}\n');
		const waits = lines.filter(line => line.message.startsWith("Session store drain"));
		expect(waits.find(line => line.message === "Session store drain waits")).toMatchObject({
			fields: { files: [file], waitsFor: "the writes of these sessions and their subagents" },
		});
		expect(waits.some(line => line.message === "Session store drain still waiting")).toBe(true);
		expect(waits.at(-1)).toMatchObject({ message: "Session store drain waited", fields: { files: [file] } });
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

	it("a launch that loses its explicit id to a racing launch refuses without waiting for another session's write", async () => {
		// If this regresses, the refused launch waits for every write of the store after it deleted its copy, so a
		// write of any other session holds the launch that goes on.
		const { backend, storage } = await store();
		const previous = defaultSessionStorage();
		setDefaultSessionStorage(storage);
		const id = "01a2f000-0000-7000-8000-0000000000e1";
		const dir = "/sessions/explicit-id";
		let first: SessionIdCreation | "held" | undefined;
		let second: SessionIdCreation | undefined;
		// The second launch runs whole as the first is about to publish: both passed the check for a stored copy,
		// so the first finds the second's copy after it published its own, and refuses: it closes, deletes its copy
		// and drains. Another session's write is in flight meanwhile. The store publishes a new session with
		// writeLinesAtomic, which createWithSessionId prefers.
		const publishName = "writeLinesAtomic";
		const publish = (storage[publishName] as (...args: unknown[]) => Promise<void>).bind(storage);
		let racing = true;
		let firstFile: unknown;
		vi.spyOn(storage, publishName).mockImplementation((async (...args: unknown[]) => {
			if (racing) {
				racing = false;
				firstFile = args[0];
				// A file name carries its launch's millisecond. Two launches in one millisecond name one file, and
				// the first then fails its publish before it can see the other copy, so this row would not reach
				// the refusal it is about. The second launch names its file before its first wait, so the clock is
				// a second later only while it does.
				setSystemTime(new Date(Date.now() + 1_000));
				const launching = SessionManager.createWithSessionId("/cwd", dir, id, async () => false);
				setSystemTime();
				second = await launching;
				backend.held.add(PEER);
				storage.writeTextSync(PEER, "peer\n");
			}
			return await publish(...args);
		}) as never);
		try {
			first = await within(SessionManager.createWithSessionId("/cwd", dir, id, async () => false));
			expect(second?.status === "created" ? second.manager.getSessionFile() : undefined).not.toBe(firstFile);
			expect([first === "held" ? "held" : first.status, second?.status]).toEqual(["owned-elsewhere", "created"]);
			expect(storage.listAllSync().filter(file => file.includes(id))).toHaveLength(1);
		} finally {
			backend.release();
			if (second?.status === "created") await second.manager.close();
			setDefaultSessionStorage(previous);
		}
	});
});
