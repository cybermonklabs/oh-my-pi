/**
 * A drain of one session's file waits for that file's writes alone, and reports that file's failures
 * alone. Every in-process session writes through one IndexedSessionStorage (the Redis and SQL stores),
 * so another session has a write in flight at almost every moment: a flush that waited for the whole
 * store held its caller for as long as any session wrote, and reported another session's refused write
 * as its own. A close still waits for the whole store (a subagent may still write into a session its
 * manager left), and says so while it waits.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionWriteConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { logger } from "@oh-my-pi/pi-utils";

/** Another in-process session's transcript in the same store. */
const OTHER = "/sessions/other-session.jsonl";
/** How long a wait may take before the case calls it held. */
const STEP_MS = 1_000;

async function within<T>(promise: Promise<T>, ms = STEP_MS): Promise<T | "held"> {
	const timer = Promise.withResolvers<"held">();
	const handle = setTimeout(() => timer.resolve("held"), ms);
	try {
		return await Promise.race([promise, timer.promise]);
	} finally {
		clearTimeout(handle);
	}
}

/** How a promise ended: "settled", "rejected: <message>", or "held" past the step deadline. */
function outcome(promise: Promise<unknown>, ms = STEP_MS): Promise<string> {
	return within(
		promise.then(
			() => "settled",
			(error: unknown) => `rejected: ${error instanceof Error ? error.message : String(error)}`,
		),
		ms,
	);
}

/** In-memory store backend whose writes to a path can be held until released, or refused. */
class GateBackend implements SessionStorageBackend {
	readonly files = new Map<string, string>();
	readonly #holds = new Map<string, PromiseWithResolvers<void>>();
	readonly #refusals = new Map<string, Error>();

	/** Hold every write to `target` until the returned release runs. */
	hold(target: string): () => void {
		const gate = Promise.withResolvers<void>();
		this.#holds.set(target, gate);
		return () => {
			if (this.#holds.get(target) === gate) this.#holds.delete(target);
			gate.resolve();
		};
	}

	/** Refuse the next write to `target`. */
	refuse(target: string, error: Error): void {
		this.#refusals.set(target, error);
	}

	readonly #writeStarts = new Map<string, PromiseWithResolvers<void>>();

	/** Settles once a write to `target` has started. */
	writeStarted(target: string): Promise<void> {
		let started = this.#writeStarts.get(target);
		if (!started) {
			started = Promise.withResolvers<void>();
			this.#writeStarts.set(target, started);
		}
		return started.promise;
	}

	async #gate(target: string): Promise<void> {
		void this.writeStarted(target);
		this.#writeStarts.get(target)?.resolve();
		await this.#holds.get(target)?.promise;
		const refusal = this.#refusals.get(target);
		if (refusal) {
			this.#refusals.delete(target);
			throw refusal;
		}
	}

	async init(): Promise<void> {}
	async loadIndex(): Promise<[]> {
		return [];
	}
	async readFull(target: string): Promise<string | null> {
		return this.files.get(target) ?? null;
	}
	async readSlices(target: string, prefixBytes: number, suffixBytes: number): Promise<[string, string]> {
		const body = Buffer.from(this.files.get(target) ?? "", "utf8");
		const tail = suffixBytes > 0 ? body.subarray(Math.max(0, body.length - suffixBytes)) : Buffer.alloc(0);
		return [body.subarray(0, prefixBytes).toString("utf8"), tail.toString("utf8")];
	}
	async writeFull(target: string, content: string, _mtimeMs: number, _title?: unknown, expectedSize?: number | null) {
		await this.#gate(target);
		const current = this.files.get(target);
		const actualSize = current === undefined ? null : Buffer.byteLength(current, "utf8");
		if (expectedSize !== undefined && actualSize !== expectedSize) {
			throw new SessionWriteConflictError(target, expectedSize, actualSize);
		}
		this.files.set(target, content);
	}
	async append(target: string, line: string): Promise<void> {
		await this.#gate(target);
		this.files.set(target, (this.files.get(target) ?? "") + line);
	}
	async updateSessionTitle(): Promise<void> {}
	async truncate(target: string): Promise<void> {
		this.files.set(target, "");
	}
	async remove(paths: string[]): Promise<void> {
		for (const target of paths) this.files.delete(target);
	}
	async move(src: string, dst: string): Promise<void> {
		const body = this.files.get(src);
		if (body === undefined) throw new Error(`missing ${src}`);
		this.files.delete(src);
		this.files.set(dst, body);
	}
}

async function store() {
	const backend = new GateBackend();
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	return { backend, storage };
}

/** A manager whose session file is on the store, so its flush and close have a file to drain. */
async function managerOn(storage: IndexedSessionStorage) {
	const manager = SessionManager.create("/cwd", "/sessions", storage);
	await manager.ensureOnDisk();
	await manager.flush();
	const sessionFile = manager.getSessionFile();
	if (!sessionFile) throw new Error("Expected a session file");
	return { manager, sessionFile };
}

/** Records every logger line the store's drain says, with its fields. */
function drainLog() {
	const lines: Array<{ level: string; message: string; fields: Record<string, unknown> }> = [];
	for (const level of ["debug", "warn"] as const) {
		const original = logger[level].bind(logger);
		vi.spyOn(logger, level).mockImplementation(((message: string, fields?: Record<string, unknown>) => {
			if (message.startsWith("Session store drain")) lines.push({ level, message, fields: fields ?? {} });
			return (original as (...args: unknown[]) => unknown)(message, fields);
		}) as typeof logger.debug);
	}
	return lines;
}

const statics = IndexedSessionStorage as unknown as { storeWaitLogIntervalMs: number };
const defaultInterval = statics.storeWaitLogIntervalMs;
const releases: Array<() => void> = [];

afterEach(() => {
	for (const release of releases.splice(0)) release();
	statics.storeWaitLogIntervalMs = defaultInterval;
	vi.restoreAllMocks();
});

describe("IndexedSessionStorage.drain(path) waits for and reports its own path alone", () => {
	it("settles while another path's write is held", async () => {
		const { backend, storage } = await store();
		storage.writeTextSync("/sessions/own.jsonl", "own\n");
		releases.push(backend.hold(OTHER));
		storage.writeTextSync(OTHER, "other\n");

		expect(await outcome(storage.drain("/sessions/own.jsonl"))).toBe("settled");
		expect(backend.files.get("/sessions/own.jsonl")).toBe("own\n");
	});

	it("control: still waits for its own path's held write, and a drain of the store waits for both", async () => {
		const { backend, storage } = await store();
		const releaseOwn = backend.hold("/sessions/own.jsonl");
		releases.push(releaseOwn);
		storage.writeTextSync("/sessions/own.jsonl", "own\n");

		expect(await outcome(storage.drain("/sessions/own.jsonl"), 200)).toBe("held");
		expect(await outcome(storage.drain(), 200)).toBe("held");
		releaseOwn();
		expect(await outcome(storage.drain("/sessions/own.jsonl"))).toBe("settled");
		expect(backend.files.get("/sessions/own.jsonl")).toBe("own\n");
	});

	it("waits for another path only with wholeStore", async () => {
		const { backend, storage } = await store();
		const releaseOther = backend.hold(OTHER);
		releases.push(releaseOther);
		storage.writeTextSync(OTHER, "other\n");

		const whole = storage.drain("/sessions/own.jsonl", { wholeStore: true });
		expect(await outcome(whole, 200)).toBe("held");
		releaseOther();
		expect(await outcome(whole)).toBe("settled");
	});

	it("never reports another path's failed write; that path's drain and a drain of the store do", async () => {
		const { backend, storage } = await store();
		const refused = new Error("other session's write refused");
		backend.refuse(OTHER, refused);
		storage.writeTextSync(OTHER, "other\n");
		storage.writeTextSync("/sessions/own.jsonl", "own\n");

		expect(await outcome(storage.drain("/sessions/own.jsonl"))).toBe("settled");
		expect(await outcome(storage.drain("/sessions/own.jsonl", { wholeStore: true }))).toBe("settled");
		expect(await outcome(storage.drain(OTHER))).toBe(`rejected: ${refused.message}`);
		// Reported once: the next drain of the path finds nothing.
		expect(await outcome(storage.drain(OTHER))).toBe("settled");

		backend.refuse(OTHER, refused);
		storage.writeTextSync(OTHER, "other again\n");
		expect(await outcome(storage.drain("/sessions/own.jsonl"))).toBe("settled");
		expect(await outcome(storage.drain())).toBe(`rejected: ${refused.message}`);
		expect(await outcome(storage.drain())).toBe("settled");
	});

	it("reports its own path's failed write once", async () => {
		const { backend, storage } = await store();
		const refused = new Error("own write refused");
		backend.refuse("/sessions/own.jsonl", refused);
		storage.writeTextSync("/sessions/own.jsonl", "own\n");

		expect(await outcome(storage.drain("/sessions/own.jsonl"))).toBe(`rejected: ${refused.message}`);
		expect(await outcome(storage.drain())).toBe("settled");
	});

	it("says what it waits for, again at the interval, and nothing when nothing is pending", async () => {
		statics.storeWaitLogIntervalMs = 25;
		const { backend, storage } = await store();
		const lines = drainLog();
		await storage.drain("/sessions/own.jsonl");
		await storage.drain();
		expect(lines).toEqual([]);

		const releaseOwn = backend.hold("/sessions/own.jsonl");
		releases.push(releaseOwn);
		storage.writeTextSync("/sessions/own.jsonl", "own\n");
		const drained = storage.drain("/sessions/own.jsonl");
		await Bun.sleep(80);
		releaseOwn();
		await drained;

		const waits = { path: "/sessions/own.jsonl", waitsFor: "the writes queued for this path" };
		expect(lines[0]).toMatchObject({
			level: "debug",
			message: "Session store drain waits",
			fields: { ...waits, pendingPaths: 1, firstPendingPaths: ["/sessions/own.jsonl"] },
		});
		const again = lines.filter(line => line.message === "Session store drain still waiting");
		expect(again.length).toBeGreaterThanOrEqual(1);
		expect(again[0]).toMatchObject({ level: "warn", fields: waits });
		expect(typeof again[0]?.fields.waitedMs).toBe("number");
		expect(lines.at(-1)).toMatchObject({ level: "debug", message: "Session store drain waited", fields: waits });
	});
});

describe("SessionManager drains its own file", () => {
	it("flush() settles while another session's write to the store is held", async () => {
		const { backend, storage } = await store();
		const { manager } = await managerOn(storage);
		releases.push(backend.hold(OTHER));
		storage.writeTextSync(OTHER, "other\n");
		manager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });

		expect(await outcome(manager.flush())).toBe("settled");
	});

	it("flush() does not reject with another session's failed write", async () => {
		const { backend, storage } = await store();
		const { manager } = await managerOn(storage);
		const observed: Error[] = [];
		manager.onPersistenceError(error => observed.push(error));
		backend.refuse(OTHER, new Error("other session's write refused"));
		storage.writeTextSync(OTHER, "other\n");

		expect(await outcome(manager.flush())).toBe("settled");
		expect(observed).toEqual([]);
		// The failure stays for a drain that owns it.
		expect(await outcome(storage.drain())).toBe("rejected: other session's write refused");
	});

	it("close() still waits for every write of the store, says so, and reports only its own failures", async () => {
		statics.storeWaitLogIntervalMs = 25;
		const { backend, storage } = await store();
		const { manager, sessionFile } = await managerOn(storage);
		const lines = drainLog();
		const releaseOther = backend.hold(OTHER);
		releases.push(releaseOther);
		backend.refuse(OTHER, new Error("other session's write refused"));
		storage.writeTextSync(OTHER, "other\n");

		const closed = manager.close();
		expect(await outcome(closed, 200)).toBe("held");
		releaseOther();
		expect(await outcome(closed)).toBe("settled");

		const waits = { path: sessionFile, waitsFor: "every write of the store" };
		expect(lines.find(line => line.message === "Session store drain waits")).toMatchObject({
			level: "debug",
			fields: { ...waits, pendingPaths: 1, firstPendingPaths: [OTHER] },
		});
		expect(lines.find(line => line.message === "Session store drain still waiting")).toMatchObject({
			level: "warn",
			fields: waits,
		});
		expect(lines.find(line => line.message === "Session store drain waited")).toMatchObject({ fields: waits });
		expect(await outcome(storage.drain())).toBe("rejected: other session's write refused");
	});

	it("flush() during a move waits for the entries written at the destination, and reports their failure", async () => {
		// If this regresses, a flush while a move is part-way through drains only the file the session is still
		// named by (the source): it returns while the entries the move wrote at the destination are still queued,
		// and their failure reaches no one.
		const { backend, storage } = await store();
		const manager = SessionManager.create("/cwd", "/sessions", storage);
		// No reply yet, so the session has no file on the store: an entry recorded while the move is part-way
		// through is written at the destination (SessionManager's live relocation path).
		manager.appendMessage({ role: "user", content: "a question", timestamp: Date.now() });
		const source = manager.getSessionFile();
		if (!source) throw new Error("Expected a session file");
		expect(storage.existsSync(source)).toBe(false);
		const dest = `/sessions/moved/${path.basename(source)}`;
		// Between its start and its repoint the move looks for the session's artifacts directory; this case holds it there.
		const artifactsDir = source.slice(0, -".jsonl".length);
		const statReached = Promise.withResolvers<void>();
		const statGate = Promise.withResolvers<void>();
		releases.push(() => statGate.resolve());
		const stat = fs.promises.stat;
		vi.spyOn(fs.promises, "stat").mockImplementation((async (target: fs.PathLike, ...rest: unknown[]) => {
			if (String(target) === artifactsDir) {
				statReached.resolve();
				await statGate.promise;
			}
			return (stat as (...args: unknown[]) => Promise<fs.Stats>)(target, ...rest);
		}) as typeof fs.promises.stat);
		const moving = manager.moveTo("/cwd/moved", "/sessions/moved");
		expect(await within(statReached.promise.then(() => "reached" as const))).toBe("reached");
		expect(manager.getSessionFile()).toBe(source);

		const releaseDest = backend.hold(dest);
		releases.push(releaseDest);
		backend.refuse(dest, new Error("the destination write was refused"));
		manager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "written at the destination" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		});
		expect(await within(backend.writeStarted(dest).then(() => "started" as const))).toBe("started");
		const flushed = manager.flush();
		expect(await outcome(flushed, 200)).toBe("held");
		releaseDest();
		expect(await outcome(flushed)).toBe("rejected: the destination write was refused");

		statGate.resolve();
		await moving.catch(() => undefined);
		await manager.close().catch(() => undefined);
	});
});
