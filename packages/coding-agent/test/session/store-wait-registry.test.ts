/**
 * The session-store wait lines (Part W, timers): every pending flush, close, rewrite or standalone store wait says
 * what it waits for at the configured interval, under one timer and id, with the phase it is in and the work its
 * own step still waits on. Which writes a flush or close waits for, and which failure it reports, are unchanged:
 * the rows here are about what is said, not about what is waited for.
 *
 * The rows under "review round 1", "review round 2" and "review round 3" are the probes of the code reviews of
 * 057feb5b, 7ef6eb37 and 1d9c70a9 that concern the timers.
 *
 * Production: on 2026-12-29 the flushes of thirteen sessions in one pod waited about 96 minutes behind one
 * shared barrier with no line, and were released together by another session's persistence error.
 *
 * The interval knob is looked up at run time, so a base without it still reaches each assertion instead of
 * failing at import: a base with no timer at all says nothing at any interval.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
	type SessionStorageIndexEntry,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as sessionStorageModule from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { logger } from "@oh-my-pi/pi-utils";

const INTERVAL_MS = 40;
// Long enough for several intervals, far below the 5 s a default interval would need.
const WINDOW_MS = 400;
const WAIT_LINE = /still waiting/i;

const setWaitInterval = (Reflect.get(sessionStorageModule, "setSessionWaitSaysAfterMs") ?? (() => {})) as (
	ms?: number,
) => void;

const unused = async (): Promise<never> => {
	throw new Error("not exercised by these rows");
};

type Kind = "append" | "full" | "read" | "move" | "remove" | "title" | "init" | "index";

type Gate = {
	readonly reached: PromiseWithResolvers<void>;
	readonly opened: PromiseWithResolvers<Error | undefined>;
	open(error?: Error): void;
};

/**
 * In-memory backend whose appends and full writes on a held path wait until that path is released, and on a
 * failing path throw once they are reached. `holdNext` gates one call of one kind.
 */
class HeldBackend implements SessionStorageBackend {
	readonly files = new Map<string, string>();
	readonly #held = new Map<string, PromiseWithResolvers<void>>();
	readonly reached = new Map<string, PromiseWithResolvers<void>>();
	readonly #failing = new Map<string, Error>();
	readonly failed = new Map<string, PromiseWithResolvers<void>>();
	readonly #next = new Map<string, Gate[]>();
	readonly #anyFull: (Gate & { path?: string })[] = [];

	hold(path: string): void {
		this.#held.set(path, Promise.withResolvers<void>());
		this.reached.set(path, Promise.withResolvers<void>());
	}
	release(path: string): void {
		this.#held.get(path)?.resolve();
		this.#held.delete(path);
	}
	fail(path: string, error: Error): void {
		this.#failing.set(path, error);
		this.failed.set(path, Promise.withResolvers<void>());
	}
	/** The next append or full write on `path` waits at this gate until it opens, and throws the error it opens with. */
	holdNext(kind: Kind, path: string): Gate {
		const gate: Gate = {
			reached: Promise.withResolvers<void>(),
			opened: Promise.withResolvers<Error | undefined>(),
			open(error?: Error) {
				gate.opened.resolve(error);
			},
		};
		const key = `${kind}\n${path}`;
		this.#next.set(key, [...(this.#next.get(key) ?? []), gate]);
		return gate;
	}
	/** The next full write on any path waits at this gate; `path` names the path it writes once it is reached. */
	holdNextFullAnywhere(): Gate & { path?: string } {
		const gate: Gate & { path?: string } = {
			reached: Promise.withResolvers<void>(),
			opened: Promise.withResolvers<Error | undefined>(),
			open(error?: Error) {
				gate.opened.resolve(error);
			},
		};
		this.#anyFull.push(gate);
		return gate;
	}
	async #takeNext(kind: Kind, path: string): Promise<void> {
		const gate = this.#next.get(`${kind}\n${path}`)?.shift();
		if (!gate) return;
		gate.reached.resolve();
		const error = await gate.opened.promise;
		if (error) throw error;
	}
	/** Whether a gate waits for the next call of `kind` on `path`: an ungated call takes no extra turn. */
	#gated(kind: Kind, path: string): boolean {
		return (this.#next.get(`${kind}\n${path}`)?.length ?? 0) > 0;
	}
	async #gate(path: string): Promise<void> {
		const failure = this.#failing.get(path);
		if (failure) {
			this.failed.get(path)?.resolve();
			throw failure;
		}
		const hold = this.#held.get(path);
		if (!hold) return;
		this.reached.get(path)?.resolve();
		await hold.promise;
	}

	async init(): Promise<void> {
		if (this.#gated("init", "")) await this.#takeNext("init", "");
	}
	async loadIndex(): Promise<SessionStorageIndexEntry[]> {
		if (this.#gated("index", "")) await this.#takeNext("index", "");
		return [];
	}
	async readFull(path: string): Promise<string | null> {
		if (this.#gated("read", path)) await this.#takeNext("read", path);
		return this.files.get(path) ?? null;
	}
	// Calls the earlier rows never made stay unused unless a gate is set, so those rows take the same path as before.
	async readSlices(path: string, prefixBytes: number): Promise<[string, string]> {
		if (!this.#gated("read", path)) return unused();
		await this.#takeNext("read", path);
		return [(this.files.get(path) ?? "").slice(0, prefixBytes), ""];
	}
	async append(path: string, line: string): Promise<void> {
		await this.#takeNext("append", path);
		await this.#gate(path);
		this.files.set(path, (this.files.get(path) ?? "") + line);
	}
	async writeFull(path: string, content: string): Promise<void> {
		const anywhere = this.#anyFull.shift();
		if (anywhere) {
			anywhere.path = path;
			anywhere.reached.resolve();
			const error = await anywhere.opened.promise;
			if (error) throw error;
		}
		await this.#takeNext("full", path);
		await this.#gate(path);
		this.files.set(path, content);
	}
	async updateSessionTitle(path: string): Promise<void> {
		if (!this.#gated("title", path)) return unused();
		await this.#takeNext("title", path);
	}
	truncate = unused;
	async remove(paths: string[]): Promise<void> {
		const gated = paths.find(path => this.#gated("remove", path));
		if (gated !== undefined) await this.#takeNext("remove", gated);
		for (const path of paths) this.files.delete(path);
	}
	async move(src: string, dst: string): Promise<void> {
		if (!this.#gated("move", src)) return unused();
		await this.#takeNext("move", src);
		this.files.set(dst, this.files.get(src) ?? "");
		this.files.delete(src);
	}
}

async function openSession(storage: IndexedSessionStorage, dir: string) {
	const manager = SessionManager.create("/cwd", dir, storage);
	await manager.ensureOnDisk();
	await manager.flush();
	return { manager, file: manager.getSessionFile()! };
}

function say(manager: SessionManager, text: string): void {
	manager.appendMessage({ role: "user", content: text, timestamp: Date.now() });
}

type Line = { message: string; context: Record<string, unknown> };

function waitLines(warn: { mock: { calls: unknown[][] } }): Line[] {
	return warn.mock.calls
		.filter(([message]) => WAIT_LINE.test(String(message)))
		.map(([message, context]) => ({ message: String(message), context: (context ?? {}) as Record<string, unknown> }));
}

/** Settles with "pending" when `promise` has not settled within `ms`. */
async function within<T>(promise: Promise<T>, ms: number): Promise<"settled" | "pending"> {
	const timer = Promise.withResolvers<"pending">();
	const handle = setTimeout(() => timer.resolve("pending"), ms);
	try {
		return await Promise.race([promise.then(() => "settled" as const), timer.promise]);
	} finally {
		clearTimeout(handle);
	}
}

/** A line names `path` in one of the fields a wait line carries it under. */
function namesPath(line: Line, path: string): boolean {
	return JSON.stringify(line.context).includes(path);
}

/**
 * One line carries everything a reader needs: its wait, the path, the phase and the elapsed time, and with
 * `session` the session whose flush, close or rewrite it is (a store step alone does not know it).
 */
function isComplete(line: Line, path: string, session?: string): boolean {
	return (
		line.context.waitId !== undefined &&
		namesPath(line, path) &&
		typeof line.context.phase === "string" &&
		// Timers may fire a fraction early against the monotonic clock.
		Number(line.context.waitedMs) >= INTERVAL_MS * 0.9 &&
		(session === undefined || line.context.session === session)
	);
}

afterEach(() => {
	setWaitInterval(undefined);
	vi.restoreAllMocks();
});

describe("W1: a flush, close or rewrite held on the store says what it waits for", () => {
	it("a rewrite queued behind held disk work says so under its own wait", async () => {
		setWaitInterval(INTERVAL_MS);
		const backend = new HeldBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const subject = await openSession(storage, "/sessions/subject");
		backend.hold(subject.file);
		say(subject.manager, "held");
		await backend.reached.get(subject.file)!.promise;
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		// The flush holds the session's disk queue on the held append.
		const flushing = subject.manager.flush();
		const rewriting = subject.manager.rewriteEntries();
		try {
			expect(await within(rewriting, WINDOW_MS)).toBe("pending");
			const ids = new Set(
				waitLines(warn)
					.filter(line => isComplete(line, subject.file, subject.manager.getSessionId()))
					.map(line => line.context.waitId),
			);
			// One wait for the flush, one for the rewrite behind it.
			expect(ids.size).toBeGreaterThanOrEqual(2);
		} finally {
			backend.release(subject.file);
			await flushing.catch(() => {});
			await rewriting.catch(() => {});
		}
	});

	it("a flush held on its own write says so at each interval, with its path, phase and elapsed time", async () => {
		setWaitInterval(INTERVAL_MS);
		const backend = new HeldBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const subject = await openSession(storage, "/sessions/subject");
		backend.hold(subject.file);
		say(subject.manager, "held");
		await backend.reached.get(subject.file)!.promise;
		for (let n = 0; n < 5; n++) say(subject.manager, `queued ${n}`);
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const flushing = subject.manager.flush();
		try {
			expect(await within(flushing, WINDOW_MS)).toBe("pending");
			const lines = waitLines(warn);
			expect(lines.length).toBeGreaterThan(0);
			const last = lines.at(-1)!;
			expect(namesPath(last, subject.file)).toBe(true);
			// The flush's own line names the step it is held in, not only its root, and the work that step waits for.
			const flushLine = lines.findLast(line => line.context.session === subject.manager.getSessionId())!;
			expect(flushLine.context.wait).toBe("the flush of the session");
			expect(flushLine.context.phase).toBe(`the writer flush of ${subject.file}`);
			expect(flushLine.context.phasePath).toBe(subject.file);
			expect(flushLine.context.pending).toBe(1);
			expect(flushLine.context.pendingPaths).toEqual([subject.file]);
			expect(lines.some(line => isComplete(line, subject.file, subject.manager.getSessionId()))).toBe(true);
			expect(typeof last.context.phase).toBe("string");
			expect(Number(last.context.waitedMs)).toBeGreaterThanOrEqual(INTERVAL_MS);
			// One line per interval for each wait: a nested store wait adds detail, not a second line.
			const perWait = Map.groupBy(lines, line => line.context.waitId);
			for (const group of perWait.values()) {
				expect(group.length).toBeLessThanOrEqual(Math.ceil(WINDOW_MS / INTERVAL_MS) + 1);
			}
			// The flush, and at most one wait for the appends the manager confirms in the background however many
			// are queued: not one wait per append.
			expect(perWait.size).toBeLessThanOrEqual(2);
		} finally {
			backend.release(subject.file);
			await flushing.catch(() => {});
		}
		// The timer ends with the flush.
		const after = waitLines(warn).length;
		await Bun.sleep(INTERVAL_MS * 4);
		expect(waitLines(warn).length).toBe(after);
	});

	it("a close held on its own write says so, with its path and phase", async () => {
		setWaitInterval(INTERVAL_MS);
		const backend = new HeldBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const subject = await openSession(storage, "/sessions/subject");
		backend.hold(subject.file);
		say(subject.manager, "held");
		await backend.reached.get(subject.file)!.promise;
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const closing = subject.manager.close();
		try {
			expect(await within(closing, WINDOW_MS)).toBe("pending");
			const lines = waitLines(warn);
			expect(lines.length).toBeGreaterThan(0);
			expect(lines.some(line => isComplete(line, subject.file, subject.manager.getSessionId()))).toBe(true);
			const closeLine = lines.findLast(line => line.context.session === subject.manager.getSessionId())!;
			expect(closeLine.context.wait).toBe("the close of the session");
			expect(closeLine.context.phase).toBe(`the writer flush of ${subject.file}`);
			expect(closeLine.context.phasePath).toBe(subject.file);
			expect(closeLine.context.pendingPaths).toEqual([subject.file]);
		} finally {
			backend.release(subject.file);
			await closing.catch(() => {});
		}
	});

	// The pod's stalled path dropped a refused turn with discardEntryDurably; on v19.9 that ends in rewriteEntries.
	it("a dropped turn's durable discard held on its own write says so", async () => {
		setWaitInterval(INTERVAL_MS);
		const backend = new HeldBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const subject = await openSession(storage, "/sessions/subject");
		say(subject.manager, "kept");
		await subject.manager.flush();
		const dropped = subject.manager.appendMessage({ role: "user", content: "dropped", timestamp: Date.now() });
		await subject.manager.flush();
		backend.hold(subject.file);
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const discarding = subject.manager.discardEntryDurably(dropped);
		try {
			await backend.reached.get(subject.file)!.promise;
			expect(await within(discarding, WINDOW_MS)).toBe("pending");
			const lines = waitLines(warn);
			expect(lines.length).toBeGreaterThan(0);
			expect(lines.some(line => isComplete(line, subject.file, subject.manager.getSessionId()))).toBe(true);
			const last = lines.findLast(line => line.context.session === subject.manager.getSessionId())!;
			expect(last.context.wait).toBe("the rewrite of the session");
			// The rewrite's publish closes the writer first, and the held append is where it waits.
			expect(last.context.phase).toBe(`the writer flush of ${subject.file}`);
			expect(last.context.phasePath).toBe(subject.file);
		} finally {
			backend.release(subject.file);
			await discarding.catch(() => {});
		}
	});

	it("a writer flush with no manager says so", async () => {
		setWaitInterval(INTERVAL_MS);
		const backend = new HeldBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const file = "/sessions/raw/raw.jsonl";
		storage.writeTextSync(file, "header\n");
		await storage.drain();
		const writer = storage.openWriter(file);
		backend.hold(file);
		writer.appendSync!("held\n");
		await backend.reached.get(file)!.promise;
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const flushing = writer.flush();
		try {
			expect(await within(flushing, WINDOW_MS)).toBe("pending");
			expect(waitLines(warn).some(line => namesPath(line, file))).toBe(true);
		} finally {
			backend.release(file);
			await flushing.catch(() => {});
			await writer.close().catch(() => {});
		}
	});

	it("a writer flush with no manager names only the work queued on its own path", async () => {
		setWaitInterval(INTERVAL_MS);
		const backend = new HeldBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const mine = "/sessions/writer-scope/mine.jsonl";
		const other = "/sessions/writer-scope/other.jsonl";
		backend.hold(other);
		storage.writeTextSync(other, "held on another path\n");
		await backend.reached.get(other)!.promise;
		backend.hold(mine);
		const writer = storage.openWriter(mine);
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		writer.appendSync!("held on this writer's path\n");
		const flushing = writer.flush();
		try {
			expect(await within(flushing, WINDOW_MS)).toBe("pending");
			const lines = waitLines(warn).filter(line => line.context.wait === `the writer flush of ${mine}`);
			expect(lines.length).toBeGreaterThan(0);
			for (const line of lines) {
				const named = line.context.pendingPaths as string[] | undefined;
				expect(named).toContain(mine);
				expect(named).not.toContain(other);
			}
		} finally {
			backend.release(mine);
			backend.release(other);
			await flushing;
			await writer.close();
		}
	});
});

describe("R3.5: a store subclass that waits after its base drain cannot silence the close", () => {
	/** A store whose first drain after `arm()` holds a tail after its base drain returned: the drain close calls. */
	async function tailStore() {
		const hit = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		let armed = false;
		class TailStore extends IndexedSessionStorage {
			override async drain(...args: Parameters<IndexedSessionStorage["drain"]>): Promise<void> {
				await super.drain(...args);
				if (!armed) return;
				armed = false;
				hit.resolve();
				await finish.promise;
			}
		}
		const backend = new HeldBackend();
		const storage = new TailStore(backend);
		await storage.initialize();
		const subject = await openSession(storage, "/sessions/subject");
		return { backend, storage, subject, hit, finish, arm: () => (armed = true) };
	}

	async function expectNoMoreLines(warn: { mock: { calls: unknown[][] } }): Promise<void> {
		const after = waitLines(warn).length;
		await Bun.sleep(INTERVAL_MS * 4);
		expect(waitLines(warn).length).toBe(after);
	}

	it("the close says the outer phase while the subclass's tail waits", async () => {
		setWaitInterval(INTERVAL_MS);
		const { subject, hit, finish, arm } = await tailStore();
		arm();
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const closing = subject.manager.close();
		try {
			expect(await within(hit.promise, WINDOW_MS)).toBe("settled");
			expect(await within(closing, WINDOW_MS)).toBe("pending");
			expect(waitLines(warn).some(line => isComplete(line, subject.file, subject.manager.getSessionId()))).toBe(
				true,
			);
		} finally {
			finish.resolve();
			await closing.catch(() => {});
		}
		await expectNoMoreLines(warn);
	});

	it("lines go on under the same wait after a held base drain gives way to the tail", async () => {
		setWaitInterval(INTERVAL_MS);
		const { backend, storage, subject, hit, finish, arm } = await tailStore();
		// A write the close's drain waits for, so the base drain itself is said before the tail starts.
		const side = "/sessions/side/side.jsonl";
		backend.hold(side);
		storage.writeTextSync(side, "side\n");
		await backend.reached.get(side)!.promise;
		arm();
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const closing = subject.manager.close();
		try {
			expect(await within(closing, WINDOW_MS)).toBe("pending");
			const before = waitLines(warn).filter(line => isComplete(line, subject.file, subject.manager.getSessionId()));
			expect(before.length).toBeGreaterThan(0);
			// Held in the base drain: the line names that drain and the write it waits for.
			expect(before.at(-1)!.context.phase).toBe("the drain of the whole store");
			expect(before.at(-1)!.context.pendingPaths).toContain(side);
			const ids = new Set(before.map(line => line.context.waitId));
			const seen = waitLines(warn).length;
			backend.release(side);
			expect(await within(hit.promise, WINDOW_MS)).toBe("settled");
			expect(await within(closing, WINDOW_MS)).toBe("pending");
			const tail = waitLines(warn).slice(seen);
			expect(
				tail.some(
					line => isComplete(line, subject.file, subject.manager.getSessionId()) && ids.has(line.context.waitId),
				),
			).toBe(true);
			// The base drain returned, so the tail is said as the close's outer phase.
			expect(tail.at(-1)!.context.phase).toBe("the session's disk work, then the store drain");
		} finally {
			backend.release(side);
			finish.resolve();
			await closing.catch(() => {});
		}
		await expectNoMoreLines(warn);
	});

	it("the lines stop when the tail rejects and the close fails", async () => {
		setWaitInterval(INTERVAL_MS);
		const { subject, hit, finish, arm } = await tailStore();
		arm();
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const closing = subject.manager.close();
		try {
			expect(await within(hit.promise, WINDOW_MS)).toBe("settled");
			expect(await within(closing, WINDOW_MS)).toBe("pending");
			expect(waitLines(warn).some(line => isComplete(line, subject.file, subject.manager.getSessionId()))).toBe(
				true,
			);
		} finally {
			finish.reject(new Error("the tail failed"));
			await expect(closing).rejects.toThrow("the tail failed");
		}
		await expectNoMoreLines(warn);
	});
});

// The base drain, called past a test subclass's override so the call does not re-enter its hook.
const drainOf: (this: IndexedSessionStorage) => Promise<void> = IndexedSessionStorage.prototype.drain;

describe("review round 1: the owner of each timer, and what a line names", () => {
	it("a drain started from the context of a settled wait has a timer of its own", async () => {
		const start = Promise.withResolvers<void>();
		const backend = new HeldBackend();
		const file = "/sessions/review-drain/held.jsonl";
		let later: Promise<void> | undefined;
		let armed = false;
		class HookStore extends IndexedSessionStorage {
			override async drain(...args: Parameters<IndexedSessionStorage["drain"]>) {
				await super.drain(...args);
				// Registered inside the refresh's wait; it runs after that wait settled.
				if (armed) later = start.promise.then(() => drainOf.call(this));
			}
		}
		setWaitInterval(INTERVAL_MS);
		const storage = new HookStore(backend);
		await storage.initialize();
		armed = true;
		await storage.refresh();
		armed = false;
		expect(later).toBeDefined();
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		backend.hold(file);
		storage.writeTextSync(file, "held\n");
		await backend.reached.get(file)!.promise;
		// The control: the same whole-store drain while the path is held, with no inherited context.
		const outside = drainOf.call(storage);
		start.resolve();
		try {
			expect(await within(later!, WINDOW_MS)).toBe("pending");
			expect(await within(outside, INTERVAL_MS)).toBe("pending");
			const ids = new Set(
				waitLines(warn)
					.filter(line => isComplete(line, file))
					.map(line => line.context.waitId),
			);
			expect(ids.size).toBe(2);
		} finally {
			backend.release(file);
			await Promise.all([later!, outside]);
		}
	});

	it("another session's flush started inside this session's wait has its own timer and names its session", async () => {
		setWaitInterval(INTERVAL_MS);
		// Bound once session B exists; the store override reads it.
		const nested: { runB?: () => Promise<void> } = {};
		let armHook = false;
		let bFlush: Promise<void> | undefined;
		const entered = Promise.withResolvers<void>();
		class Hook extends IndexedSessionStorage {
			override async drain() {
				if (armHook && nested.runB) {
					armHook = false;
					entered.resolve();
					await nested.runB();
				}
				await drainOf.call(this);
			}
		}
		const backend = new HeldBackend();
		const storage = new Hook(backend);
		await storage.initialize();
		const a = await openSession(storage, "/sessions/review-nested-a");
		const b = await openSession(storage, "/sessions/review-nested-b");
		nested.runB = () => {
			bFlush = b.manager.flush();
			return bFlush;
		};
		backend.hold(b.file);
		storage.writeTextSync(b.file, "held\n");
		await backend.reached.get(b.file)!.promise;
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		armHook = true;
		const flushing = a.manager.flush();
		try {
			expect(await within(entered.promise, WINDOW_MS)).toBe("settled");
			expect(bFlush).toBeDefined();
			expect(await within(bFlush!, WINDOW_MS)).toBe("pending");
			expect(await within(flushing, INTERVAL_MS)).toBe("pending");
			const rows = waitLines(warn).map(line => line.context);
			const bLine = rows.find(row => row.session === b.manager.getSessionId() && row.path === b.file);
			expect(bLine?.waitId).toBeDefined();
			expect(
				rows.some(
					row =>
						row.session === a.manager.getSessionId() &&
						row.path === a.file &&
						row.waitId !== undefined &&
						row.waitId !== bLine?.waitId,
				),
			).toBe(true);
		} finally {
			backend.release(b.file);
			await flushing;
		}
	});

	it("a rewrite says its queue behind earlier work apart from its held publish", async () => {
		const entered = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		let armed = false;
		class RewriteGate extends HeldBackend {
			override async writeFull(file: string, body: string) {
				if (armed) {
					entered.resolve();
					await finish.promise;
				}
				await super.writeFull(file, body);
			}
		}
		setWaitInterval(INTERVAL_MS);
		const backend = new RewriteGate();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const subject = await openSession(storage, "/sessions/review-rewrite");
		backend.hold(subject.file);
		say(subject.manager, "queued before the rewrite");
		await backend.reached.get(subject.file)!.promise;
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const flushing = subject.manager.flush();
		const rewriting = subject.manager.rewriteEntries();
		const rewriteLines = () => waitLines(warn).filter(line => line.context.wait === "the rewrite of the session");
		try {
			expect(await within(rewriting, WINDOW_MS)).toBe("pending");
			const queued = rewriteLines();
			expect(queued.length).toBeGreaterThan(0);
			expect(queued.at(-1)!.context.phase).toBe("the disk work queued before the rewrite");
			expect(queued.at(-1)!.context.phasePath).toBe(subject.file);
			armed = true;
			backend.release(subject.file);
			expect(await within(entered.promise, WINDOW_MS)).toBe("settled");
			expect(await within(rewriting, WINDOW_MS)).toBe("pending");
			const publishing = rewriteLines().slice(queued.length);
			expect(publishing.length).toBeGreaterThan(0);
			expect(publishing.at(-1)!.context.phase).toBe("the atomic publish of the rewrite");
			expect(publishing.at(-1)!.context.phasePath).toBe(subject.file);
			expect(new Set([...queued, ...publishing].map(line => line.context.waitId)).size).toBe(1);
		} finally {
			backend.release(subject.file);
			finish.resolve();
			await Promise.all([rewriting, flushing]);
		}
	});
});

describe("review round 2: steps and calls that outlive the wait they started in", () => {
	it("a store step that outlives the wait it started in goes on being said", async () => {
		expect(waitModule).toBeDefined();
		setWaitInterval(INTERVAL_MS);
		const backend = new HeldBackend();
		const side = "/sessions/review-orphan/side.jsonl";
		const sideHeld = Promise.withResolvers<void>();
		const started: { step?: Promise<void> } = {};
		let armed = false;
		class OrphanStore extends IndexedSessionStorage {
			override async drain() {
				if (armed) {
					armed = false;
					// Started inside the flush's wait and not awaited by it.
					started.step = waitModule!.timeSessionStoreWait(
						{ wait: "a side step the flush does not wait for", path: side },
						() => sideHeld.promise,
					);
				}
				await drainOf.call(this);
			}
		}
		const storage = new OrphanStore(backend);
		await storage.initialize();
		const subject = await openSession(storage, "/sessions/review-orphan");
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		armed = true;
		await subject.manager.flush();
		expect(started.step).toBeDefined();
		const seen = waitLines(warn).length;
		try {
			expect(await within(started.step!, WINDOW_MS)).toBe("pending");
			const after = waitLines(warn).slice(seen);
			expect(
				after.some(
					line =>
						line.context.phase === "a side step the flush does not wait for" &&
						line.context.session === subject.manager.getSessionId() &&
						isComplete(line, side),
				),
			).toBe(true);
		} finally {
			sideHeld.resolve();
			await started.step;
		}
		const settled = waitLines(warn).length;
		await Bun.sleep(INTERVAL_MS * 4);
		expect(waitLines(warn).length).toBe(settled);
	});
});

describe("review round 2: a manager call owns its timer inside a wait of the same session", () => {
	/** A store whose drain, once armed, starts the manager's rewriteEntries() and does not await it. */
	async function rewriteFromDrain(dir: string) {
		const holder: { manager?: SessionManager; rewrite?: Promise<void> } = {};
		const arm = { armed: false };
		class RewriteFromDrain extends IndexedSessionStorage {
			override async drain() {
				if (arm.armed && holder.manager) {
					arm.armed = false;
					holder.rewrite = holder.manager.rewriteEntries();
				}
				await drainOf.call(this);
			}
		}
		const backend = new HeldBackend();
		const storage = new RewriteFromDrain(backend);
		await storage.initialize();
		const subject = await openSession(storage, dir);
		holder.manager = subject.manager;
		return { backend, storage, subject, holder, arm };
	}

	it("a rewrite started inside the flush and left running is said after the flush settles", async () => {
		setWaitInterval(INTERVAL_MS);
		const { backend, subject, holder, arm } = await rewriteFromDrain("/sessions/review2-rewrite-after");
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		backend.hold(subject.file);
		arm.armed = true;
		await subject.manager.flush();
		expect(holder.rewrite).toBeDefined();
		try {
			expect(await within(holder.rewrite!, WINDOW_MS)).toBe("pending");
			const rewriteLines = waitLines(warn).filter(
				line => line.context.wait === "the rewrite of the session" && isComplete(line, subject.file),
			);
			expect(rewriteLines.length).toBeGreaterThan(0);
			expect(rewriteLines.at(-1)!.context.session).toBe(subject.manager.getSessionId());
		} finally {
			backend.release(subject.file);
			await holder.rewrite;
		}
	});

	it("a rewrite started inside a held flush is said as its own wait while the flush still waits", async () => {
		setWaitInterval(INTERVAL_MS);
		const { backend, storage, subject, holder, arm } = await rewriteFromDrain("/sessions/review2-rewrite-during");
		// A raw write on the journal holds the flush's drain, and the rewrite queues behind the flush.
		backend.hold(subject.file);
		storage.writeTextSync(subject.file, "held\n");
		await backend.reached.get(subject.file)!.promise;
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		arm.armed = true;
		const flushing = subject.manager.flush();
		try {
			expect(await within(flushing, WINDOW_MS)).toBe("pending");
			expect(holder.rewrite).toBeDefined();
			const lines = waitLines(warn).filter(line => isComplete(line, subject.file, subject.manager.getSessionId()));
			const flushIds = new Set(
				lines.filter(line => line.context.wait === "the flush of the session").map(line => line.context.waitId),
			);
			const rewriteIds = new Set(
				lines.filter(line => line.context.wait === "the rewrite of the session").map(line => line.context.waitId),
			);
			expect(flushIds.size).toBe(1);
			expect(rewriteIds.size).toBe(1);
			expect(flushIds.has([...rewriteIds][0])).toBe(false);
		} finally {
			backend.release(subject.file);
			await flushing.catch(() => {});
			await holder.rewrite?.catch(() => {});
		}
	});
});

/**
 * The wait registry module, loaded at run time so a base without it still reaches each row's assertions instead of
 * failing the whole file at import.
 */
// The module's own types; `undefined` on a base without it, so each row reaches its assertion instead of failing
// at import.
const waitModule = (await import("@oh-my-pi/pi-coding-agent/session/session-store-wait").catch(() => undefined)) as
	| typeof import("@oh-my-pi/pi-coding-agent/session/session-store-wait")
	| undefined;

describe("review round 3: a step that outlives its wait's root", () => {
	it("a line of a surviving step reads pending work from that step only, never from a finished sibling", async () => {
		expect(waitModule).toBeDefined();
		setWaitInterval(INTERVAL_MS);
		const backend = new HeldBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const first = "/sessions/review3-siblings/first.jsonl";
		const second = "/sessions/review3-siblings/second.jsonl";
		backend.hold(first);
		storage.writeTextSync(first, "first\n");
		await backend.reached.get(first)!.promise;
		const finish = Promise.withResolvers<void>();
		let drain: Promise<void> | undefined;
		let opaque: Promise<void> | undefined;
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		await waitModule!.timeSessionStoreWait({ wait: "a wait that starts two steps", session: "siblings" }, () => {
			drain = storage.drain();
			opaque = waitModule!.timeSessionStoreWait(
				{ wait: "a step with no reader", path: second },
				() => finish.promise,
			);
		});
		try {
			backend.release(first);
			await drain;
			const cutoff = waitLines(warn).length;
			expect(await within(opaque!, WINDOW_MS)).toBe("pending");
			const later = waitLines(warn).slice(cutoff);
			const line = later.find(each => each.context.phasePath === second)?.context;
			expect(line).toBeDefined();
			expect(line!.pending).toBe("unknown");
			expect(line!.wait).toBe("a step with no reader");
			expect(line!.path).toBe(second);
			expect(later.some(each => namesPath(each, first))).toBe(false);
		} finally {
			finish.resolve();
			await Promise.all([drain, opaque]);
		}
		const after = waitLines(warn).length;
		await Bun.sleep(INTERVAL_MS * 3);
		expect(waitLines(warn).length).toBe(after);
	});

	it("a drain nested in a surviving step is a phase of the same wait, not a second wait", async () => {
		expect(waitModule).toBeDefined();
		setWaitInterval(INTERVAL_MS);
		const backend = new HeldBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const path = "/sessions/review3-nested/held.jsonl";
		const start = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		backend.hold(path);
		storage.writeTextSync(path, "held\n");
		await backend.reached.get(path)!.promise;
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		let surviving: Promise<void> | undefined;
		await waitModule!.timeSessionStoreWait({ wait: "a wait that leaves a step running", session: "nested" }, () => {
			surviving = waitModule!.timeSessionStoreWait({ wait: "a step that outlives its wait", path }, async () => {
				await start.promise;
				entered.resolve();
				await storage.drain();
			});
		});
		try {
			start.resolve();
			await entered.promise;
			expect(await within(surviving!, WINDOW_MS)).toBe("pending");
			const lines = waitLines(warn);
			expect(new Set(lines.map(line => line.context.waitId)).size).toBe(1);
			expect(lines.some(line => line.context.phase === "the drain of the whole store")).toBe(true);
			expect(lines.at(-1)!.context.session).toBe("nested");
		} finally {
			backend.release(path);
			await surviving;
		}
	});
});

describe("review round 3: which wait says a step, and what its line reads", () => {
	it("a step with no reader says pending unknown while a sibling with a reader runs beside it", async () => {
		expect(waitModule).toBeDefined();
		setWaitInterval(INTERVAL_MS);
		const backend = new HeldBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const held = "/sessions/review3-live-siblings/held.jsonl";
		const opaquePath = "/sessions/review3-live-siblings/opaque.jsonl";
		backend.hold(held);
		storage.writeTextSync(held, "held\n");
		await backend.reached.get(held)!.promise;
		const finish = Promise.withResolvers<void>();
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		let drain: Promise<void> | undefined;
		let opaque: Promise<void> | undefined;
		const outer = waitModule!.timeSessionStoreWait(
			{ wait: "a wait with two live steps", session: "siblings" },
			async () => {
				drain = storage.drain();
				opaque = waitModule!.timeSessionStoreWait(
					{ wait: "a newer step with no reader", path: opaquePath },
					() => finish.promise,
				);
				await Promise.all([drain, opaque]);
			},
		);
		try {
			expect(await within(outer, WINDOW_MS)).toBe("pending");
			const lines = waitLines(warn).filter(line => line.context.phase === "a newer step with no reader");
			expect(lines.length).toBeGreaterThan(0);
			expect(lines.every(line => line.context.pending === "unknown")).toBe(true);
		} finally {
			finish.resolve();
			backend.release(held);
			await outer;
		}
	});

	it("a step with no reader says pending unknown when the ancestor that had a reader has ended", async () => {
		expect(waitModule).toBeDefined();
		setWaitInterval(INTERVAL_MS);
		const parentPath = "/sessions/review3-ended-ancestor/parent.jsonl";
		const childPath = "/sessions/review3-ended-ancestor/child.jsonl";
		const finishChild = Promise.withResolvers<void>();
		const finishRoot = Promise.withResolvers<void>();
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		let child: Promise<void> | undefined;
		const root = waitModule!.timeSessionStoreWait(
			{ wait: "a root with no reader", session: "ancestor" },
			async () => {
				await waitModule!.timeSessionStoreWait(
					{
						wait: "a parent with a reader",
						path: parentPath,
						pending: () => ({ count: 1, sample: [parentPath] }),
					} as never,
					() => {
						child = waitModule!.timeSessionStoreWait(
							{ wait: "a child with no reader", path: childPath },
							() => finishChild.promise,
						);
					},
				);
				await finishRoot.promise;
			},
		);
		try {
			expect(await within(child!, WINDOW_MS)).toBe("pending");
			const lines = waitLines(warn).filter(line => line.context.phase === "a child with no reader");
			expect(lines.length).toBeGreaterThan(0);
			expect(lines.every(line => line.context.pending === "unknown")).toBe(true);
		} finally {
			finishChild.resolve();
			finishRoot.resolve();
			await Promise.all([root, child]);
		}
	});

	it("a grandchild whose parent ended before the wait's root settled is still said, under the same wait", async () => {
		expect(waitModule).toBeDefined();
		setWaitInterval(INTERVAL_MS);
		const finishGrandchild = Promise.withResolvers<void>();
		const finishRoot = Promise.withResolvers<void>();
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		let grandchild: Promise<void> | undefined;
		const root = waitModule!.timeSessionStoreWait(
			{ wait: "a root that ends second", session: "grandchild" },
			async () => {
				await waitModule!.timeSessionStoreWait({ wait: "a child that ends first" }, () => {
					grandchild = waitModule!.timeSessionStoreWait(
						{ wait: "a grandchild that outlives both" },
						() => finishGrandchild.promise,
					);
				});
				await finishRoot.promise;
			},
		);
		try {
			await Bun.sleep(INTERVAL_MS * 3);
			finishRoot.resolve();
			await root;
			const cutoff = waitLines(warn).length;
			expect(await within(grandchild!, WINDOW_MS)).toBe("pending");
			const before = waitLines(warn).slice(0, cutoff);
			const after = waitLines(warn).slice(cutoff);
			expect(before.length).toBeGreaterThan(0);
			expect(after.some(line => line.context.phase === "a grandchild that outlives both")).toBe(true);
			expect(new Set([...before, ...after].map(line => line.context.waitId)).size).toBe(1);
			expect(after.every(line => line.context.session === "grandchild")).toBe(true);
		} finally {
			finishRoot.resolve();
			finishGrandchild.resolve();
			await Promise.all([root, grandchild]);
		}
		const end = waitLines(warn).length;
		await Bun.sleep(INTERVAL_MS * 3);
		expect(waitLines(warn).length).toBe(end);
	});

	it.each([
		["while the root still runs", false],
		["after the root settled", true],
	])(
		"a callback an ended step registered follows that step's ancestry, never a live sibling (%s)",
		async (_label, rootEnded) => {
			expect(waitModule).toBeDefined();
			setWaitInterval(INTERVAL_MS);
			const runLate = Promise.withResolvers<void>();
			const finishLate = Promise.withResolvers<void>();
			const finishRoot = Promise.withResolvers<void>();
			const finishSibling = Promise.withResolvers<void>();
			const enteredLate = Promise.withResolvers<void>();
			const scheduled = Promise.withResolvers<void>();
			let sibling: Promise<void> | undefined;
			let late: Promise<void> | undefined;
			const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
			const outer = waitModule!.timeSessionStoreWait({ wait: "outer", session: "callbacks" }, async () => {
				sibling = waitModule!.timeSessionStoreWait({ wait: "a sibling that stays" }, () => finishSibling.promise);
				await waitModule!.timeSessionStoreWait({ wait: "a step that ends" }, () => {
					late = runLate.promise.then(() =>
						waitModule!.timeSessionStoreWait({ wait: "a late callback" }, () => {
							enteredLate.resolve();
							return finishLate.promise;
						}),
					);
				});
				scheduled.resolve();
				if (!rootEnded) await finishRoot.promise;
			});
			try {
				await scheduled.promise;
				if (rootEnded) await outer;
				// The outer wait's id, read from lines said before the callback runs: a line names the newest live frame,
				// so once the callback runs inside the outer wait its lines carry the callback's phase, not the sibling's.
				await Bun.sleep(INTERVAL_MS * 3);
				const outerIds = new Set(waitLines(warn).map(line => line.context.waitId));
				expect(outerIds.size).toBe(1);
				runLate.resolve();
				await enteredLate.promise;
				expect(await within(late!, WINDOW_MS)).toBe("pending");
				const callbackIds = new Set(
					waitLines(warn)
						.filter(line => line.context.phase === "a late callback")
						.map(line => line.context.waitId),
				);
				expect(callbackIds.size).toBe(1);
				// Under a running root the callback joins it; once the root settled it has no live ancestor, and joining
				// the wait the live sibling keeps going would say it under a step it is not part of.
				expect(outerIds.has([...callbackIds][0])).toBe(!rootEnded);
			} finally {
				runLate.resolve();
				finishLate.resolve();
				finishSibling.resolve();
				finishRoot.resolve();
				await Promise.all([outer, sibling, late]);
			}
		},
	);

	it("a named step of another session inside this session's wait is a wait of its own, under its own session", async () => {
		expect(waitModule).toBeDefined();
		setWaitInterval(INTERVAL_MS);
		const finish = Promise.withResolvers<void>();
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		let other: Promise<void> | undefined;
		const outer = waitModule!.timeSessionStoreWait(
			{ wait: "a wait of session A", session: "session-a" },
			async () => {
				other = (
					waitModule as unknown as {
						inSessionStorePhase: (
							what: { wait: string; session?: string; path?: string },
							step: () => Promise<void>,
						) => Promise<void>;
					}
				).inSessionStorePhase(
					{ wait: "a rewrite of session B", session: "session-b", path: "/sessions/b.jsonl" },
					() => finish.promise,
				);
				await finish.promise;
			},
		);
		try {
			await Bun.sleep(INTERVAL_MS * 3);
			const lines = waitLines(warn);
			const ofB = lines.filter(line => line.context.wait === "a rewrite of session B");
			expect(ofB.length).toBeGreaterThan(0);
			expect(ofB.every(line => line.context.session === "session-b")).toBe(true);
			const idsOfA = new Set(
				lines.filter(line => line.context.session === "session-a").map(line => line.context.waitId),
			);
			expect(ofB.some(line => idsOfA.has(line.context.waitId))).toBe(false);
		} finally {
			finish.resolve();
			await Promise.all([outer, other]);
		}
	});

	it("overlapping standalone writer flushes share one timer that follows the newest chain", async () => {
		setWaitInterval(INTERVAL_MS);
		const first = Promise.withResolvers<void>();
		const second = Promise.withResolvers<void>();
		const firstReached = Promise.withResolvers<void>();
		const secondReached = Promise.withResolvers<void>();
		class TwoGates extends HeldBackend {
			override async append(path: string, line: string): Promise<void> {
				const gate = line === "first" ? first : second;
				(line === "first" ? firstReached : secondReached).resolve();
				await gate.promise;
				await super.append(path, line);
			}
		}
		const storage = new IndexedSessionStorage(new TwoGates());
		await storage.initialize();
		const path = "/sessions/review3-standalone/path.jsonl";
		const writer = storage.openWriter(path);
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const idsSince = (from = 0) =>
			new Set(
				waitLines(warn)
					.slice(from)
					.filter(line => line.context.wait === `the writer flush of ${path}`)
					.map(line => line.context.waitId),
			);
		let one: Promise<void> | undefined;
		let two: Promise<void> | undefined;
		try {
			writer.appendSync!("first");
			await firstReached.promise;
			one = writer.flush();
			writer.appendSync!("second");
			two = writer.flush();
			await Bun.sleep(INTERVAL_MS * 3);
			const ids = idsSince();
			expect(ids.size).toBe(1);
			first.resolve();
			await one;
			await secondReached.promise;
			const cutoff = waitLines(warn).length;
			await Bun.sleep(INTERVAL_MS * 3);
			expect(idsSince(cutoff)).toEqual(ids);
			second.resolve();
			await two;
			const end = waitLines(warn).length;
			await Bun.sleep(INTERVAL_MS * 2);
			expect(waitLines(warn).length).toBe(end);
		} finally {
			first.resolve();
			second.resolve();
			await Promise.all([one, two]);
			await writer.close();
		}
	});

	it("a rewrite no wait covers (a session's first write to disk) is said", async () => {
		setWaitInterval(INTERVAL_MS);
		const backend = new HeldBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const manager = SessionManager.create("/cwd", "/sessions/review3-standalone-rewrite", storage);
		const file = manager.getSessionFile()!;
		expect(file).toBeDefined();
		backend.hold(file);
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const writing = manager.ensureOnDisk();
		try {
			expect(await within(writing, WINDOW_MS)).toBe("pending");
			expect(waitLines(warn).some(line => isComplete(line, file, manager.getSessionId()))).toBe(true);
			// The rewrite's own wait, not only its publish said as a wait of its own: before and after the publish
			// (its queue, its read-back) only the rewrite's wait carries the session.
			expect(
				waitLines(warn).some(
					line =>
						line.context.wait === "the rewrite of the session" && line.context.session === manager.getSessionId(),
				),
			).toBe(true);
		} finally {
			backend.release(file);
			await writing;
		}
	});
});

/** Run `k` microtasks. */
async function turns(k: number): Promise<void> {
	for (let i = 0; i < k; i++) await Promise.resolve();
}

/** Whether `promise` settled within `ms`, either way, without handling its rejection for anyone else. */
async function settledWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
	let done = false;
	promise.then(
		() => {
			done = true;
		},
		() => {
			done = true;
		},
	);
	await Bun.sleep(ms);
	return done;
}

describe("review round 4: timing changes nothing a caller can observe", () => {
	it("a timed step returns its step's own result, attaches nothing to it, and lets a throw through", async () => {
		expect(waitModule).toBeDefined();
		setWaitInterval(INTERVAL_MS);
		const held = Promise.withResolvers<void>();
		let thens = 0;
		const then = held.promise.then.bind(held.promise);
		held.promise.then = ((...args: Parameters<typeof then>) => {
			thens++;
			return then(...args);
		}) as typeof held.promise.then;
		const { timeSessionStoreWait, inSessionStorePhase } = waitModule!;
		expect(timeSessionStoreWait({ wait: "a wait", session: "identity" }, () => held.promise)).toBe(held.promise);
		let phase: Promise<void> | undefined;
		let named: Promise<void> | undefined;
		const root = timeSessionStoreWait({ wait: "a root", session: "identity" }, () => {
			phase = timeSessionStoreWait({ wait: "a phase" }, () => held.promise);
			named = inSessionStorePhase({ wait: "a named phase", session: "identity" }, () => held.promise);
			return held.promise;
		});
		expect(root).toBe(held.promise);
		expect(phase).toBe(held.promise);
		expect(named).toBe(held.promise);
		expect(inSessionStorePhase({ wait: "a named wait", session: "other" }, () => held.promise)).toBe(held.promise);
		// A handler would mark a rejection nobody awaits as handled; an extra await would move every caller a turn.
		expect(thens).toBe(0);
		expect(timeSessionStoreWait({ wait: "a value", session: "identity" }, () => 7)).toBe(7);
		const boom = new Error("thrown before it returned");
		// Read directly: bun's toThrow also passes for a function that returns a rejected promise.
		let thrown: unknown;
		let returned: unknown = "nothing";
		try {
			returned = timeSessionStoreWait({ wait: "a throw", session: "identity" }, () => {
				throw boom;
			});
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBe(boom);
		expect(returned).toBe("nothing");
		held.resolve();
		await held.promise;
	});

	it("a flush queues its steps at the turns it did without the timer: a rewrite started after it holds it as before", async () => {
		// Measured on b07ddb6ca524 (2026-12-30, bun 1.5.0) with this schedule: a flush, then a rewrite whose publish
		// holds, started k = 0..16 microtasks later. "w": the flush waits for the rewrite (the rewrite was queued
		// before the flush's drain); "F": the flush settles. 138abe7e gave wwwwwwwwwwwwwwwww: its timer added turns
		// before the drain was queued, so every rewrite in the range landed ahead of it.
		const vector: string[] = [];
		for (let k = 0; k <= 16; k++) {
			const backend = new HeldBackend();
			const storage = new IndexedSessionStorage(backend);
			await storage.initialize();
			const subject = await openSession(storage, `/sessions/review4-order-${k}`);
			say(subject.manager, "flushed");
			const gate = backend.holdNext("full", subject.file);
			const flushing = subject.manager.flush();
			await turns(k);
			const rewriting = subject.manager.rewriteEntries();
			vector.push((await settledWithin(flushing, 30)) ? "F" : "w");
			gate.open();
			await flushing.catch(() => {});
			await rewriting.catch(() => {});
		}
		expect(vector.join("")).toBe("wwwwwwwwwwwwwwwFF");
	});

	it("the flush, not a drain started after it, takes a failed write, at the turns it did without the timer", async () => {
		// Measured on b07ddb6ca524 with this schedule: a fire-and-forget write fails, then a flush, then a direct
		// drain k = 0..16 microtasks later. "F": the flush rejects and the drain resolves; "d": the drain took the
		// error. 138abe7e gave ddddddddFFFFFFFFF: it handed the flush's error to the other caller at two more offsets.
		const vector: string[] = [];
		for (let k = 0; k <= 16; k++) {
			const backend = new HeldBackend();
			const storage = new IndexedSessionStorage(backend);
			await storage.initialize();
			const subject = await openSession(storage, `/sessions/review4-error-${k}`);
			const side = `/sessions/review4-error-${k}/side.jsonl`;
			backend.fail(side, new Error(`lost at ${k}`));
			storage.writeTextSync(side, "lost\n");
			const flushing = subject.manager.flush();
			await turns(k);
			const draining = storage.drain();
			const [flushed, drained] = await Promise.allSettled([flushing, draining]);
			vector.push(
				flushed.status === "rejected"
					? drained.status === "rejected"
						? "B"
						: "F"
					: drained.status === "rejected"
						? "d"
						: "-",
			);
		}
		expect(vector.join("")).toBe("dddddFdFFFFFFFFFF");
	});
});

describe("review round 4: waits the timers did not cover, and what a line names", () => {
	it("a title change held in its fallback rewrite says so, with the path the rewrite writes", async () => {
		setWaitInterval(INTERVAL_MS);
		const backend = new HeldBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const subject = await openSession(storage, "/sessions/review4-title");
		// The backend refuses title slots, so the title change falls back to a fenced rewrite: held here.
		const gate = backend.holdNext("full", subject.file);
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const naming = subject.manager.setSessionName("a held title", "user");
		try {
			await gate.reached.promise;
			expect(await within(naming, WINDOW_MS)).toBe("pending");
			const lines = waitLines(warn).filter(line => line.context.wait === "the title update of the session");
			expect(lines.length).toBeGreaterThan(0);
			expect(lines.every(line => line.context.session === subject.manager.getSessionId())).toBe(true);
			expect(
				lines.some(
					line =>
						line.context.phase === "the atomic publish of the rewrite" && line.context.phasePath === subject.file,
				),
			).toBe(true);
		} finally {
			gate.open();
			await naming.catch(() => {});
		}
	});

	it("a rewrite moved off a refused claim names the journal it writes, not the one it was queued for", async () => {
		setWaitInterval(INTERVAL_MS);
		// The store refuses the claim of the first session it is asked for (another process holds it), so that
		// session's first rewrite moves to a sibling before it publishes.
		let refused: string | undefined;
		class RefusingClaims extends IndexedSessionStorage {
			claimSession(sessionId: string): (() => void) | null {
				refused ??= sessionId;
				return sessionId === refused ? null : () => {};
			}
		}
		const backend = new HeldBackend();
		const storage = new RefusingClaims(backend);
		await storage.initialize();
		const manager = SessionManager.create("/cwd", "/sessions/review4-moved", storage);
		const original = manager.getSessionFile()!;
		const gate = backend.holdNextFullAnywhere();
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const writing = manager.ensureOnDisk();
		try {
			await gate.reached.promise;
			expect(gate.path).toBeDefined();
			expect(gate.path).not.toBe(original);
			expect(await within(writing, WINDOW_MS)).toBe("pending");
			const publish = waitLines(warn).filter(line => line.context.phase === "the atomic publish of the rewrite");
			expect(publish.length).toBeGreaterThan(0);
			expect(publish.every(line => line.context.phasePath === gate.path)).toBe(true);
		} finally {
			gate.open();
			await writing.catch(() => {});
		}
	});

	it("a writer flush never names a path that an operation queued after it covers", async () => {
		setWaitInterval(INTERVAL_MS);
		const backend = new HeldBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const mine = "/sessions/review4-writer/mine.jsonl";
		const dest = "/sessions/review4-writer/dest.jsonl";
		storage.writeTextSync(mine, "header\n");
		await storage.drain();
		const writer = storage.openWriter(mine);
		const first = backend.holdNext("append", mine);
		const second = backend.holdNext("append", mine);
		writer.appendSync!("first\n");
		await first.reached.promise;
		// The rename waits for the first append, then queues behind the second: the newest operation on this path
		// then covers `dest`, while the flush waits only for its own chain, the second append.
		const renaming = storage.rename(mine, dest);
		writer.appendSync!("second\n");
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const flushing = writer.flush();
		try {
			first.open();
			await second.reached.promise;
			await turns(10);
			const cutoff = waitLines(warn).length;
			expect(await within(flushing, WINDOW_MS)).toBe("pending");
			const lines = waitLines(warn)
				.slice(cutoff)
				.filter(line => line.context.wait === `the writer flush of ${mine}`);
			expect(lines.length).toBeGreaterThan(0);
			expect(lines.some(line => namesPath(line, dest))).toBe(false);
		} finally {
			first.open();
			second.open();
			await flushing.catch(() => {});
			await renaming.catch(() => {});
			await writer.close().catch(() => {});
		}
	});

	it("a new session held behind the old session's queued writes says so, under the old session", async () => {
		setWaitInterval(INTERVAL_MS);
		const backend = new HeldBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const subject = await openSession(storage, "/sessions/review4-switch");
		const oldId = subject.manager.getSessionId();
		backend.hold(subject.file);
		say(subject.manager, "held");
		await backend.reached.get(subject.file)!.promise;
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const switching = subject.manager.newSession();
		try {
			expect(await within(switching, WINDOW_MS)).toBe("pending");
			const lines = waitLines(warn).filter(
				line => line.context.wait === "the session's disk work, then the writer close",
			);
			expect(lines.length).toBeGreaterThan(0);
			expect(lines.every(line => line.context.session === oldId && line.context.path === subject.file)).toBe(true);
		} finally {
			backend.release(subject.file);
			await switching.catch(() => {});
		}
	});
});

describe("review round 4: rows that make each part of a line and of the timer necessary", () => {
	it("a held flush says its wait again at each interval, not once", async () => {
		setWaitInterval(INTERVAL_MS);
		const backend = new HeldBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const subject = await openSession(storage, "/sessions/review4-repeat");
		backend.hold(subject.file);
		say(subject.manager, "held");
		await backend.reached.get(subject.file)!.promise;
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const flushing = subject.manager.flush();
		try {
			await Bun.sleep(INTERVAL_MS * 4);
			const counts = new Map<unknown, number>();
			for (const line of waitLines(warn).filter(each => each.context.wait === "the flush of the session")) {
				counts.set(line.context.waitId, (counts.get(line.context.waitId) ?? 0) + 1);
			}
			expect(Math.max(0, ...counts.values())).toBeGreaterThanOrEqual(2);
		} finally {
			backend.release(subject.file);
			await flushing.catch(() => {});
		}
	});

	it("the scheduler's interval is cleared once every wait is over", async () => {
		// One interval serves every wait, so it starts with the first wait of this row only if the waits of earlier
		// rows are gone: give the scheduler a few looks to drop them and stop.
		await Bun.sleep(250);
		setWaitInterval(INTERVAL_MS);
		vi.spyOn(logger, "warn").mockImplementation(() => {});
		const started = vi.spyOn(globalThis, "setInterval");
		const cleared = vi.spyOn(globalThis, "clearInterval");
		const backend = new HeldBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const subject = await openSession(storage, "/sessions/review4-cleared");
		backend.hold(subject.file);
		say(subject.manager, "held");
		await backend.reached.get(subject.file)!.promise;
		const flushing = subject.manager.flush();
		await Bun.sleep(INTERVAL_MS * 2);
		backend.release(subject.file);
		await flushing.catch(() => {});
		// The interval stops at its first tick after the wait is over.
		await Bun.sleep(INTERVAL_MS * 3);
		const intervals = started.mock.calls
			.map((call, index) => ({ delay: call[1], handle: started.mock.results[index]?.value }))
			.filter(each => each.delay === INTERVAL_MS)
			.map(each => each.handle);
		expect(intervals.length).toBeGreaterThan(0);
		const stopped = new Set<unknown>(cleared.mock.calls.map(call => call[0]));
		for (const handle of intervals) expect(stopped.has(handle)).toBe(true);
	});

	it("a step with no reader takes its pending work from the nearest running ancestor that has one", async () => {
		expect(waitModule).toBeDefined();
		setWaitInterval(INTERVAL_MS);
		const held = Promise.withResolvers<void>();
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const { timeSessionStoreWait } = waitModule!;
		const waiting = timeSessionStoreWait({ wait: "a root", session: "ancestor" }, () =>
			timeSessionStoreWait(
				{ wait: "a step that reads", pending: () => ({ count: 3, sample: ["/a", "/b", "/c"] }) },
				() => timeSessionStoreWait({ wait: "a step that cannot read" }, () => held.promise),
			),
		);
		try {
			await Bun.sleep(INTERVAL_MS * 3);
			const lines = waitLines(warn).filter(line => line.context.session === "ancestor");
			expect(lines.length).toBeGreaterThan(0);
			for (const line of lines) {
				expect(line.context.phase).toBe("a step that cannot read");
				expect(line.context.pending).toBe(3);
			}
		} finally {
			held.resolve();
			await waiting;
		}
	});

	it("once the root settled, a line names the oldest step still running, with two still running", async () => {
		expect(waitModule).toBeDefined();
		setWaitInterval(INTERVAL_MS);
		const older = Promise.withResolvers<void>();
		const newer = Promise.withResolvers<void>();
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const { timeSessionStoreWait } = waitModule!;
		let first: Promise<void> | undefined;
		let second: Promise<void> | undefined;
		timeSessionStoreWait({ wait: "a root that returns at once", session: "survivors" }, () => {
			first = timeSessionStoreWait({ wait: "the older step", path: "/older" }, () => older.promise);
			second = timeSessionStoreWait({ wait: "the newer step", path: "/newer" }, () => newer.promise);
		});
		try {
			await Bun.sleep(INTERVAL_MS * 3);
			const lines = waitLines(warn).filter(line => line.context.session === "survivors");
			expect(lines.length).toBeGreaterThan(0);
			for (const line of lines) {
				expect(line.context.wait).toBe("the older step");
				expect(line.context.path).toBe("/older");
				expect(line.context.phase).toBe("the newer step");
			}
		} finally {
			older.resolve();
			newer.resolve();
			await Promise.all([first, second]);
		}
	});
});

/** A backend whose every call finishes at once, for counting the turns a store call takes. */
class PlainBackend implements SessionStorageBackend {
	readonly files = new Map<string, string>();
	async init(): Promise<void> {}
	async loadIndex(): Promise<SessionStorageIndexEntry[]> {
		return [];
	}
	async readFull(path: string): Promise<string | null> {
		return this.files.get(path) ?? null;
	}
	async readSlices(path: string, prefixBytes: number): Promise<[string, string]> {
		return [(this.files.get(path) ?? "").slice(0, prefixBytes), ""];
	}
	async writeFull(path: string, content: string): Promise<void> {
		this.files.set(path, content);
	}
	async append(path: string, line: string): Promise<void> {
		this.files.set(path, (this.files.get(path) ?? "") + line);
	}
	async updateSessionTitle(): Promise<void> {}
	async truncate(path: string): Promise<void> {
		this.files.set(path, "");
	}
	async remove(paths: string[]): Promise<void> {
		for (const path of paths) this.files.delete(path);
	}
	async move(src: string, dst: string): Promise<void> {
		this.files.set(dst, this.files.get(src) ?? "");
		this.files.delete(src);
	}
}

/** The microtask turns until `promise` settles, read without a handler; its rejection is then handled here. */
async function turnsToSettle(promise: Promise<unknown>): Promise<number> {
	let n = 0;
	while (Bun.peek.status(promise) === "pending" && n < 10_000) {
		await Promise.resolve();
		n++;
	}
	promise.catch(() => {});
	return n;
}

type HeldCall = { storage: IndexedSessionStorage; gate: Gate; call: Promise<unknown>; also?: Gate[] };

type CallCase = {
	readonly row: string;
	readonly wait: string;
	/** Paths every line of the wait must name (none for a call on the whole store). */
	readonly paths: readonly string[];
	/** Paths with held work of their own that no line of the wait may name. */
	readonly notPaths?: readonly string[];
	start(backend: HeldBackend): Promise<HeldCall>;
};

const CALL_DIR = "/sessions/review4-calls";
const callFile = `${CALL_DIR}/one.jsonl`;
const callDest = `${CALL_DIR}/moved.jsonl`;

async function startedStore(backend: HeldBackend): Promise<IndexedSessionStorage> {
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	storage.writeTextSync(callFile, "header\n");
	await storage.drain();
	return storage;
}

/** Hold the next backend call of `kind` on `path`, start `call`, and return once the call holds there. */
async function heldAt(
	backend: HeldBackend,
	storage: IndexedSessionStorage,
	kind: Kind,
	path: string,
	call: () => Promise<unknown>,
): Promise<HeldCall> {
	const gate = backend.holdNext(kind, path);
	const promise = call();
	await gate.reached.promise;
	return { storage, gate, call: promise };
}

/** Hold an append on `callFile` from a writer, so the call queues behind it; return once that append holds. */
async function behindHeldAppend(
	backend: HeldBackend,
	storage: IndexedSessionStorage,
	call: () => Promise<unknown>,
): Promise<HeldCall> {
	const gate = backend.holdNext("append", callFile);
	storage.openWriter(callFile).appendSync!("held\n");
	await gate.reached.promise;
	return { storage, gate, call: call() };
}

const CALLS: CallCase[] = [
	{
		row: "a session load queued behind a held append on its journal, never naming another journal's held work",
		wait: "the read of a store path",
		paths: [callFile],
		notPaths: [`${CALL_DIR}/other.jsonl`],
		start: async backend => {
			const storage = await startedStore(backend);
			const other = `${CALL_DIR}/other.jsonl`;
			storage.writeTextSync(other, "header\n");
			await storage.drain();
			const otherGate = backend.holdNext("append", other);
			storage.openWriter(other).appendSync!("held\n");
			await otherGate.reached.promise;
			const held = await behindHeldAppend(backend, storage, () => storage.readText(callFile));
			return { ...held, also: [otherGate] };
		},
	},
	{
		row: "a session load held in the backend read",
		wait: "the read of a store path",
		paths: [callFile],
		start: async backend => {
			const storage = await startedStore(backend);
			return heldAt(backend, storage, "read", callFile, () => storage.readText(callFile));
		},
	},
	{
		row: "a listing read of a journal's prefix",
		wait: "the slice read of a store path",
		paths: [callFile],
		start: async backend => {
			const storage = await startedStore(backend);
			return heldAt(backend, storage, "read", callFile, () => storage.readTextSlices(callFile, 64, 0));
		},
	},
	{
		row: "a draft write",
		wait: "the write of a store path",
		paths: [`${CALL_DIR}/one.draft`],
		start: async backend => {
			const storage = await startedStore(backend);
			const draft = `${CALL_DIR}/one.draft`;
			return heldAt(backend, storage, "full", draft, () => storage.writeText(draft, "draft"));
		},
	},
	{
		row: "a marker write",
		wait: "the atomic write of a store path",
		paths: [`${CALL_DIR}/one.marker`],
		start: async backend => {
			const storage = await startedStore(backend);
			const marker = `${CALL_DIR}/one.marker`;
			return heldAt(backend, storage, "full", marker, () => storage.writeTextAtomic(marker, ""));
		},
	},
	{
		row: "a move, which names both of its paths",
		wait: "the move of a store path",
		paths: [callFile, callDest],
		start: async backend => {
			const storage = await startedStore(backend);
			return heldAt(backend, storage, "move", callFile, () => storage.rename(callFile, callDest));
		},
	},
	{
		row: "a removal",
		wait: "the removal of a store path",
		paths: [callFile],
		start: async backend => {
			const storage = await startedStore(backend);
			return heldAt(backend, storage, "remove", callFile, () => storage.unlink(callFile));
		},
	},
	{
		row: "a session delete held in its own read of the journal, said once, not again as a read",
		wait: "the delete of a session and its artifacts",
		paths: [callFile],
		start: async backend => {
			const storage = await startedStore(backend);
			return heldAt(backend, storage, "read", callFile, () => storage.deleteSessionWithArtifacts(callFile));
		},
	},
	{
		row: "a title update",
		wait: "the title update of a store path",
		paths: [callFile],
		start: async backend => {
			const storage = await startedStore(backend);
			return heldAt(backend, storage, "title", callFile, () =>
				storage.updateSessionTitle(callFile, { title: "t", source: "user", updatedAt: new Date(0).toISOString() }),
			);
		},
	},
	{
		row: "a confirmation of a journal's queued writes",
		wait: "the confirmation of a store path's writes",
		paths: [callFile],
		start: async backend => {
			const storage = await startedStore(backend);
			return behindHeldAppend(backend, storage, () => storage.confirmWrites(callFile));
		},
	},
	{
		row: "the start of the store backend",
		wait: "the start of the store backend",
		paths: [],
		start: async backend => {
			const storage = new IndexedSessionStorage(backend);
			return heldAt(backend, storage, "init", "", () => storage.initialize());
		},
	},
	{
		row: "the load of the store index",
		wait: "the load of the store index",
		paths: [],
		start: async backend => {
			const storage = await startedStore(backend);
			return heldAt(backend, storage, "index", "", () => storage.refresh());
		},
	},
];

describe("review round 4: a store call awaited outside any wait is a wait of its own", () => {
	for (const c of CALLS) {
		it(`${c.row} says so at each interval, then stops`, async () => {
			setWaitInterval(INTERVAL_MS);
			const backend = new HeldBackend();
			const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
			const { gate, call, also } = await c.start(backend);
			try {
				expect(await within(call, WINDOW_MS)).toBe("pending");
				const lines = waitLines(warn);
				const mine = lines.filter(line => line.context.wait === c.wait);
				expect(mine.length).toBeGreaterThan(1);
				expect(new Set(mine.map(line => line.context.waitId)).size).toBe(1);
				// A store call does not know its session; its path tells the reader which journal holds it.
				expect(mine.every(line => line.context.session === undefined)).toBe(true);
				for (const path of c.paths) expect(mine.every(line => namesPath(line, path))).toBe(true);
				for (const path of c.notPaths ?? []) expect(mine.some(line => namesPath(line, path))).toBe(false);
				// No other wait: a store call inside this one (the delete's own read) is part of it.
				expect(lines.filter(line => line.context.wait !== c.wait)).toEqual([]);
			} finally {
				gate.open();
				for (const other of also ?? []) other.open();
				await call.catch(() => {});
			}
			const said = waitLines(warn).length;
			await Bun.sleep(INTERVAL_MS * 3);
			expect(waitLines(warn).length).toBe(said);
		});
	}

	it("a store call takes the turns it took without the timer", async () => {
		const backend = new PlainBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const file = `${CALL_DIR}/plain.jsonl`;
		storage.writeTextSync(file, "header\n");
		await storage.drain();
		const vector: string[] = [];
		const count = async (name: string, call: () => Promise<unknown>) => {
			vector.push(`${name}:${await turnsToSettle(call())}`);
		};
		await count("readText", () => storage.readText(file));
		await count("readTextSlices", () => storage.readTextSlices(file, 64, 0));
		await count("writeText", () => storage.writeText(`${CALL_DIR}/plain.draft`, "draft"));
		await count("writeTextAtomic", () => storage.writeTextAtomic(`${CALL_DIR}/plain.marker`, ""));
		await count("updateSessionTitle", () =>
			storage.updateSessionTitle(file, { title: "t", source: "user", updatedAt: new Date(0).toISOString() }),
		);
		await count("confirmWrites", () => storage.confirmWrites(file));
		await count("rename", () => storage.rename(`${CALL_DIR}/plain.marker`, `${CALL_DIR}/plain.moved`));
		await count("unlink", () => storage.unlink(`${CALL_DIR}/plain.moved`));
		await count("deleteSessionWithArtifacts", () => storage.deleteSessionWithArtifacts(file));
		await count("refresh", () => storage.refresh());
		await count("initialize", () => new IndexedSessionStorage(new PlainBackend()).initialize());
		// Measured on b07ddb6ca524 (bun 1.5.0) with this schedule. A wrapper that awaited the call would add turns
		// and move when its caller resumes relative to other store work.
		expect(vector.join(" ")).toBe(
			"readText:2 readTextSlices:2 writeText:7 writeTextAtomic:7 updateSessionTitle:7 confirmWrites:0 rename:8 unlink:7 deleteSessionWithArtifacts:11 refresh:2 initialize:4",
		);
	});
});

describe("review round 4: a rewrite past its queue, and the turns of each manager call", () => {
	it("a rewrite held reading back a failed publish is said in its body, not as queued behind earlier disk work", async () => {
		setWaitInterval(INTERVAL_MS);
		const backend = new HeldBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const { manager, file } = await openSession(storage, "/sessions/review4-readback");
		say(manager, "one");
		await manager.flush();
		const publish = backend.holdNext("full", file);
		// The store checks a failed write itself first (made to fail too, since an unchanged body reads back equal and
		// counts as landed); the rewrite then reads the journal back.
		const storeCheck = backend.holdNext("read", file);
		const readback = backend.holdNext("read", file);
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const rewriting = manager.rewriteEntries();
		try {
			await publish.reached.promise;
			publish.open(new Error("publish failed"));
			await storeCheck.reached.promise;
			storeCheck.open(new Error("check unavailable"));
			expect(await within(readback.reached.promise, WINDOW_MS)).toBe("settled");
			const cutoff = waitLines(warn).length;
			expect(await within(rewriting, WINDOW_MS)).toBe("pending");
			const lines = waitLines(warn).slice(cutoff);
			expect(lines.length).toBeGreaterThan(0);
			expect(lines.every(line => line.context.session === manager.getSessionId())).toBe(true);
			expect(lines.some(line => line.context.phase === "the disk work queued before the rewrite")).toBe(false);
			expect(lines.every(line => line.context.phase === "the rewrite's body and writer close")).toBe(true);
		} finally {
			publish.open();
			storeCheck.open();
			readback.open();
			await rewriting.catch(() => {});
		}
	});

	it("a flush, close, rewriteEntries or store drain takes the turns it took without the timer", async () => {
		const storage = new IndexedSessionStorage(new PlainBackend());
		await storage.initialize();
		const manager = SessionManager.create("/cwd", "/sessions/review4-turns", storage);
		await manager.ensureOnDisk();
		await manager.flush();
		const vector: string[] = [];
		const count = async (name: string, call: () => Promise<unknown>) => {
			vector.push(`${name}:${await turnsToSettle(call())}`);
		};
		await count("drain", () => storage.drain());
		say(manager, "one");
		await count("flush", () => manager.flush());
		say(manager, "two");
		await count("rewriteEntries", () => manager.rewriteEntries());
		say(manager, "three");
		await count("close", () => manager.close());
		// Measured on b07ddb6ca524 (bun 1.5.0) with this schedule. An async wrapper that awaited its body, or a
		// drain that read its error slot after an await, settles later (138abe7e's shape).
		expect(vector.join(" ")).toBe("drain:0 flush:22 rewriteEntries:26 close:25");
	});
});

describe("review round 4: a wait keeps nothing of its session once it is over", () => {
	/** A store that ran a few calls outside any wait and was then dropped; made in a function of its own so no
	 * stack slot of the row still points at it when the collector runs. */
	async function usedAndDropped(backend: PlainBackend): Promise<WeakRef<IndexedSessionStorage>> {
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const file = `${CALL_DIR}/dropped.jsonl`;
		storage.writeTextSync(file, "header\n");
		await storage.drain();
		await storage.readText(file);
		await storage.readTextSlices(file, 64, 0);
		await storage.writeText(`${CALL_DIR}/dropped.draft`, "draft");
		return new WeakRef(storage);
	}

	/** Whether the store is gone. Read in a frame of its own: the strong reference that `deref()` returns then
	 * lives only here, not in a slot of the row's loop that Bun's conservative stack scan could still find. */
	function isGone(ref: WeakRef<object>): boolean {
		return ref.deref() === undefined;
	}

	/** Collect from a fresh stack: a timer callback starts with no frame of the row beneath it, so no stale slot of
	 * the row can keep the store alive while the collector scans the stack. */
	function collectFromFreshStack(): Promise<void> {
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(() => {
			Bun.gc(true);
			resolve();
		}, 0);
		return promise;
	}

	async function collected(ref: WeakRef<object>): Promise<boolean> {
		// Several rounds: the scheduler drops a settled wait at its next look (100 ms), and only then is the store
		// unreachable from the wait set.
		for (let i = 0; i < 10; i++) {
			await Bun.sleep(100);
			await collectFromFreshStack();
			if (isGone(ref)) return true;
		}
		return false;
	}

	it("a store whose calls settled is not kept until the next says interval", async () => {
		// A long interval: a wait kept until its first line would keep the store for 10 s.
		setWaitInterval(10_000);
		const ref = await usedAndDropped(new PlainBackend());
		expect(await collected(ref)).toBe(true);
	});

	it("an async context a store call left behind does not keep its store", async () => {
		setWaitInterval(10_000);
		// The backend's read leaves a timer behind, as a pooled connection opened during a call would: its context
		// keeps the frame of the call it started in for as long as it lives.
		const timers: ReturnType<typeof setTimeout>[] = [];
		class LeavingBackend extends PlainBackend {
			override async readFull(path: string): Promise<string | null> {
				timers.push(setTimeout(() => {}, 60_000));
				return super.readFull(path);
			}
		}
		try {
			const ref = await usedAndDropped(new LeavingBackend());
			expect(await collected(ref)).toBe(true);
		} finally {
			for (const timer of timers) clearTimeout(timer);
		}
	});
});

describe("review round 4: one scheduler for every wait", () => {
	it("a wait is said once per interval, not at each look of the scheduler", async () => {
		// The scheduler looks every 100 ms; a 250 ms interval in a 900 ms window is said three times, not nine.
		setWaitInterval(250);
		const held = Promise.withResolvers<void>();
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		expect(waitModule).toBeDefined();
		const waiting = waitModule!.timeSessionStoreWait(
			{ wait: "a held wait", session: "scheduler" },
			() => held.promise,
		);
		await Bun.sleep(900);
		const lines = waitLines(warn).filter(line => line.context.wait === "a held wait");
		held.resolve();
		await waiting;
		expect(lines.length).toBeGreaterThanOrEqual(2);
		expect(lines.length).toBeLessThanOrEqual(4);
	});

	it("a wait with a shorter interval than the running timer's period makes the timer look sooner", async () => {
		// The first wait starts the timer at 100 ms. A 40 ms wait that joins it must be said about every 40 ms,
		// not at each 100 ms look: at most 10 lines in 1 s at 100 ms, about 25 at 40 ms.
		setWaitInterval(10_000);
		const first = Promise.withResolvers<void>();
		const second = Promise.withResolvers<void>();
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		expect(waitModule).toBeDefined();
		const slow = waitModule!.timeSessionStoreWait({ wait: "a slow wait", session: "scheduler" }, () => first.promise);
		setWaitInterval(40);
		const fast = waitModule!.timeSessionStoreWait(
			{ wait: "a fast wait", session: "scheduler" },
			() => second.promise,
		);
		await Bun.sleep(1000);
		const lines = waitLines(warn).filter(line => line.context.wait === "a fast wait");
		first.resolve();
		second.resolve();
		await Promise.all([slow, fast]);
		expect(lines.length).toBeGreaterThanOrEqual(12);
	});
});
