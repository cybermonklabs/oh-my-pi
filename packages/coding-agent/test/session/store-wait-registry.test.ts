/**
 * The session-store wait lines (Part W, timers): every pending flush, close, rewrite or standalone store wait says
 * what it waits for at the configured interval, under one timer and id, with the phase it is in and the work its
 * own step still waits on. Which writes a flush or close waits for, and which failure it reports, are unchanged:
 * the rows here are about what is said, not about what is waited for.
 *
 * The rows under "review round 1", "review round 2" and "review round 3" are the probes of the code reviews of
 * the v19.9 member (057feb5b, 7ef6eb37 and 1d9c70a9) that concern the timers, carried to this line. The rows under
 * "review round 4" are the probes of the review of 138abe7e: the timers change nothing a caller can observe, they
 * cover the waits it left unsaid, and each part of a line is needed. The rows under "the SQL store" run against
 * PostgreSQL where `OMP_TEST_SQL_POSTGRES_URL` names a throwaway server: they name the SQL drain's own steps.
 * The rows under "this store" cover the waits this store adds: a close's drain of its sessions' writes, also in a
 * temporary appender's close. The rows that count turns or name the error's recipient are pinned to values measured
 * on this tree's base without the timers.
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
	type SessionStorageBackendScope,
	type SessionStorageFullRead,
	type SessionStorageIndexEntry,
	type SessionStorageReadTitle,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as sessionStorageModule from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { logger } from "@oh-my-pi/pi-utils";
import { MemoryBackend } from "../helpers/memory-session-backend";
import { assistant } from "../helpers/refusing-session-stores";
import { useAgentDir } from "../helpers/settings-test-state";
import { type GatedClient, gatedClient, type LeaseDb, openLeaseDb, userTurn } from "./sql-session-lease-fixture";

// The rows watch a real interval timer run beside the store's own asynchronous steps (and, for SQL, a database), so
// they wait in real time. The interval is short, and each wait is a few intervals.
const INTERVAL_MS = 40;
// Long enough for several intervals, far below the 5 s a default interval would need.
const WINDOW_MS = 400;
const WAIT_LINE = /still waiting/i;
const POSTGRES_URL = process.env.OMP_TEST_SQL_POSTGRES_URL;

const setWaitInterval = (Reflect.get(sessionStorageModule, "setSessionWaitSaysAfterMs") ?? (() => {})) as (
	ms?: number,
) => void;

/** The backend calls a row can hold: a session's writes, and the reads, moves, removals, title updates and loads. */
type Kind = "append" | "full" | "read" | "move" | "remove" | "title" | "init" | "index";

type Gate = {
	readonly reached: PromiseWithResolvers<void>;
	readonly opened: PromiseWithResolvers<Error | undefined>;
	open(error?: Error): void;
};

/**
 * In-memory backend whose appends and full writes on a held path wait until that path is released, and on a
 * failing path throw once they are reached. `holdNext` gates one call of one kind. A call with no gate set takes
 * the turns it takes on {@link MemoryBackend}, so a row that sets none runs as it did before the gates existed.
 */
class HeldBackend extends MemoryBackend {
	readonly #held = new Map<string, PromiseWithResolvers<void>>();
	readonly reached = new Map<string, PromiseWithResolvers<void>>();
	readonly #failing = new Map<string, Error>();
	readonly failed = new Map<string, PromiseWithResolvers<void>>();
	readonly #next = new Map<string, Gate[]>();
	readonly #anyFull: (Gate & { path?: string })[] = [];
	/** Whether a title-slot update fails, as on a store whose slot cannot be written in place. */
	refuseTitles = false;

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
	/** The next call of `kind` on `path` waits at this gate until it opens, and throws the error it opens with. */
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
	/** Whether a gate waits for the next call of `kind` on `path`. */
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

	override async append(path: string, line: string): Promise<void> {
		await this.#takeNext("append", path);
		await this.#gate(path);
		await super.append(path, line);
	}
	override async writeFull(path: string, content: string): Promise<void> {
		const anywhere = this.#anyFull.shift();
		if (anywhere) {
			anywhere.path = path;
			anywhere.reached.resolve();
			const error = await anywhere.opened.promise;
			if (error) throw error;
		}
		await this.#takeNext("full", path);
		await this.#gate(path);
		await super.writeFull(path, content);
	}
	// The calls below go straight to MemoryBackend with no gate set: the same promise, so no turn is added.
	override init(): Promise<void> {
		if (!this.#gated("init", "")) return super.init();
		return this.#takeNext("init", "").then(() => super.init());
	}
	override loadIndex(): Promise<Iterable<SessionStorageIndexEntry>> {
		if (!this.#gated("index", "")) return super.loadIndex();
		return this.#takeNext("index", "").then(() => super.loadIndex());
	}
	override readFull(path: string): Promise<SessionStorageFullRead | null> {
		if (!this.#gated("read", path)) return super.readFull(path);
		return this.#takeNext("read", path).then(() => super.readFull(path));
	}
	override readSlices(path?: string): Promise<[prefix: string, suffix: string, title: SessionStorageReadTitle]> {
		if (path === undefined || !this.#gated("read", path)) return super.readSlices();
		return this.#takeNext("read", path).then(() => super.readSlices());
	}
	override updateSessionTitle(path?: string): Promise<void> {
		if (this.refuseTitles) return Promise.reject(new Error("this store refuses title slots"));
		if (path === undefined || !this.#gated("title", path)) return super.updateSessionTitle();
		return this.#takeNext("title", path).then(() => super.updateSessionTitle());
	}
	override remove(paths: string[]): Promise<void> {
		const gated = paths.find(path => this.#gated("remove", path));
		if (gated === undefined) return super.remove(paths);
		return this.#takeNext("remove", gated).then(() => super.remove(paths));
	}
	override move(src: string, dst: string): Promise<void> {
		if (!this.#gated("move", src)) return super.move(src, dst);
		return this.#takeNext("move", src).then(() => super.move(src, dst));
	}
}

async function openSession(storage: IndexedSessionStorage, dir: string) {
	const manager = SessionManager.create("/cwd", dir, storage);
	await manager.ensureOnDisk();
	await manager.flush();
	return { manager, file: manager.getSessionFile()! };
}

function say(manager: SessionManager, text: string): string {
	return manager.appendMessage({ role: "user", content: text, timestamp: Date.now() });
}

/**
 * Start a flush and let it take the session's disk queue. On this line a flush first awaits a pending drop and the
 * store's load of the session's directory, so a call made in the same turn would queue its disk work ahead of the
 * flush's. Here those awaits take only microtasks, so one macrotask turn lets the flush reach the queue.
 */
async function flushAhead(manager: SessionManager): Promise<{ flushing: Promise<void> }> {
	const flushing = manager.flush();
	const turn = Promise.withResolvers<void>();
	setImmediate(turn.resolve);
	await turn.promise;
	return { flushing };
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
		const { flushing } = await flushAhead(subject.manager);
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
			// The flush, and at most one wait for the appends confirmed in the background however many are queued:
			// not one wait per append.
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

	// The pod's stalled path dropped a refused turn with discardEntryDurably; on this line that ends in flush().
	it("a dropped turn's durable discard held on its own write says so", async () => {
		setWaitInterval(INTERVAL_MS);
		const backend = new HeldBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const subject = await openSession(storage, "/sessions/subject");
		say(subject.manager, "kept");
		await subject.manager.flush();
		const dropped = say(subject.manager, "dropped");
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
			expect(last.context.wait).toBe("the flush of the session");
			// The discard's marker is appended, and the held append is where its flush waits.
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

	// This line's whole-store drain also waits for an asynchronous write that has queued nothing yet.
	it("a whole-store drain held by an asynchronous write still before its backend write names that write's path", async () => {
		setWaitInterval(INTERVAL_MS);
		const file = "/sessions/async-write/held.jsonl";
		const loading = Promise.withResolvers<void>();
		const reachedLoad = Promise.withResolvers<void>();
		/** A backend that reads scopes, whose read of `file`'s key holds until the test lets it go. */
		class ScopedBackend extends HeldBackend {
			readonly scopeReads = "range" as const;
			override async loadIndex(scope?: SessionStorageBackendScope): Promise<Iterable<SessionStorageIndexEntry>> {
				if (scope?.paths.includes(file)) {
					reachedLoad.resolve();
					await loading.promise;
				}
				return [];
			}
		}
		const storage = new IndexedSessionStorage(new ScopedBackend());
		await storage.initialize();
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		// The write takes its place in the write order at once, then loads its key before it queues a backend write.
		const writing = storage.writeText(file, "held before its backend write\n");
		let draining: Promise<void> | undefined;
		try {
			await reachedLoad.promise;
			draining = storage.drain();
			expect(await within(draining, WINDOW_MS)).toBe("pending");
			const lines = waitLines(warn).filter(line => line.context.wait === "the drain of the whole store");
			expect(lines.length).toBeGreaterThan(0);
			expect(lines.at(-1)!.context.pending).toBe(1);
			expect(lines.at(-1)!.context.pendingPaths).toEqual([file]);
		} finally {
			loading.resolve();
			await writing;
			await draining;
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
		// A write the close's drain waits for, so the base drain itself is said before the tail starts. On this store
		// the close drains its own file alone, so the write is one of that file: it puts back the text the file holds.
		const text = await storage.readText(subject.file);
		backend.hold(subject.file);
		storage.writeTextSync(subject.file, text);
		await backend.reached.get(subject.file)!.promise;
		arm();
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const closing = subject.manager.close();
		try {
			expect(await within(closing, WINDOW_MS)).toBe("pending");
			const before = waitLines(warn).filter(line => isComplete(line, subject.file, subject.manager.getSessionId()));
			expect(before.length).toBeGreaterThan(0);
			// Held in the base drain: the line names that drain and the write it waits for.
			expect(before.at(-1)!.context.phase).toBe("the drain of a store path");
			expect(before.at(-1)!.context.pendingPaths).toContain(subject.file);
			const ids = new Set(before.map(line => line.context.waitId));
			const seen = waitLines(warn).length;
			backend.release(subject.file);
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
			backend.release(subject.file);
			finish.resolve();
			await closing.catch(() => {});
		}
		await expectNoMoreLines(warn);
	});

	// On this line a close's drain failure goes to the session's latch, which reports it only when it cost an entry,
	// so the close may resolve: the row is about the lines, which stop once the close settles either way.
	it("the lines stop when the tail rejects and the close settles", async () => {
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
			expect(
				await within(
					closing.catch(() => {}),
					WINDOW_MS,
				),
			).toBe("settled");
		}
		await expectNoMoreLines(warn);
	});
});

/**
 * On this store a close drains its own file, then drains the writes of its sessions (their subagents' transcripts
 * and the sessions it left) until none is queued. The second drain can hold a close that the first let go, so it is
 * said as a phase of the close, with the paths it still waits for.
 */
describe("this store: a close held on its sessions' writes says so", () => {
	/** A write the close's drain of its sessions waits for and its drain of its own file does not: a subagent's. */
	async function heldSubagentWrite(backend: HeldBackend, storage: IndexedSessionStorage, file: string) {
		const sub = `${file.slice(0, -".jsonl".length)}/subagent.jsonl`;
		backend.hold(sub);
		storage.writeTextSync(sub, "a subagent's line\n");
		await backend.reached.get(sub)!.promise;
		return sub;
	}

	it("a close held on a write of its session's subagent says the drain of its sessions' writes, with that path", async () => {
		setWaitInterval(INTERVAL_MS);
		const backend = new HeldBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const subject = await openSession(storage, "/sessions/close-subagent");
		const sub = await heldSubagentWrite(backend, storage, subject.file);
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const closing = subject.manager.close();
		try {
			expect(await within(closing, WINDOW_MS)).toBe("pending");
			const lines = waitLines(warn).filter(line => isComplete(line, subject.file, subject.manager.getSessionId()));
			expect(lines.length).toBeGreaterThan(0);
			expect(lines.at(-1)!.context.wait).toBe("the close of the session");
			expect(lines.at(-1)!.context.phase).toBe("the drain of the sessions' writes");
			expect(lines.at(-1)!.context.pendingPaths).toContain(sub);
		} finally {
			backend.release(sub);
		}
		expect(await within(closing, WINDOW_MS)).toBe("settled");
		// The scheduler is a real interval timer (see the head of this file): a line after the close settled would come
		// within a few intervals of real time.
		const after = waitLines(warn).length;
		await Bun.sleep(INTERVAL_MS * 4);
		expect(waitLines(warn).length).toBe(after);
	});

	it("a temporary appender's close held on a write of its session's subagent says so, under that session", async () => {
		setWaitInterval(INTERVAL_MS);
		// With a backend that lists nothing, the appender's open finds no entry for the session (ENOENT): this one
		// lists the sessions it holds.
		class ListingBackend extends HeldBackend {
			override loadIndex(): Promise<Iterable<SessionStorageIndexEntry>> {
				return Promise.resolve(
					[...this.sessions].map(([path, text]) => ({ path, size: Buffer.byteLength(text), mtimeMs: 1 })),
				);
			}
		}
		const backend = new ListingBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const subject = await openSession(storage, "/sessions/appender-close");
		// A turn with an answer, so the close keeps the session's file for the appender to open.
		say(subject.manager, "a turn the appender's records follow");
		subject.manager.appendMessage(assistant("an answer the appender's records follow"));
		const sessionId = subject.manager.getSessionId();
		await subject.manager.close();
		// A write queued before the appender opens the session holds the open itself, in a whole-store drain. One
		// queued once the appender writes its records is waited for only by the appender's close.
		const append = backend.holdNext("append", subject.file);
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const appending = SessionManager.appendCustomEntriesToFile(
			sessionId,
			subject.file,
			[{ customType: "probe", data: 1 }],
			storage,
		);
		let sub: string | undefined;
		try {
			expect(await within(append.reached.promise, WINDOW_MS)).toBe("settled");
			sub = await heldSubagentWrite(backend, storage, subject.file);
			append.open();
			expect(await within(appending, WINDOW_MS)).toBe("pending");
			const lines = waitLines(warn).filter(
				line => line.context.session === sessionId && line.context.wait === "the close of the session",
			);
			expect(lines.length).toBeGreaterThan(0);
			expect(lines.at(-1)!.context.phase).toBe("the drain of the sessions' writes");
			expect(lines.at(-1)!.context.pendingPaths).toContain(sub);
		} finally {
			append.open();
			if (sub) backend.release(sub);
		}
		expect(await appending).toBe("appended");
	});
});

// The base drain, called past a test subclass's override so the call does not re-enter its hook.
const drainOf: (this: IndexedSessionStorage, path?: string) => Promise<void> = IndexedSessionStorage.prototype.drain;

describe("review round 1: the owner of each timer, and what a line names", () => {
	// On this line a refresh does not drain: the settled wait is a flush, whose drain registers the callback.
	it("a drain started from the context of a settled wait has a timer of its own", async () => {
		const start = Promise.withResolvers<void>();
		const backend = new HeldBackend();
		const file = "/sessions/review-drain/held.jsonl";
		let later: Promise<void> | undefined;
		let armed = false;
		class HookStore extends IndexedSessionStorage {
			override async drain(...args: Parameters<IndexedSessionStorage["drain"]>) {
				await super.drain(...args);
				// Registered inside the flush's wait; it runs after that wait settled.
				if (armed) {
					armed = false;
					later = start.promise.then(() => drainOf.call(this));
				}
			}
		}
		setWaitInterval(INTERVAL_MS);
		const storage = new HookStore(backend);
		await storage.initialize();
		const subject = await openSession(storage, "/sessions/review-drain");
		armed = true;
		await subject.manager.flush();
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
			override async drain(...args: Parameters<IndexedSessionStorage["drain"]>) {
				if (armHook && nested.runB) {
					armHook = false;
					entered.resolve();
					await nested.runB();
				}
				await drainOf.call(this, ...args);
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
		const { flushing } = await flushAhead(subject.manager);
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
			override async drain(...args: Parameters<IndexedSessionStorage["drain"]>) {
				if (armed) {
					armed = false;
					// Started inside the flush's wait and not awaited by it.
					started.step = waitModule!.timeSessionStoreWait(
						{ wait: "a side step the flush does not wait for", path: side },
						() => sideHeld.promise,
					);
				}
				await drainOf.call(this, ...args);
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
			override async drain(...args: Parameters<IndexedSessionStorage["drain"]>) {
				if (arm.armed && holder.manager) {
					arm.armed = false;
					holder.rewrite = holder.manager.rewriteEntries();
				}
				await drainOf.call(this, ...args);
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
const waitModule = await import("@oh-my-pi/pi-coding-agent/session/session-store-wait").catch(() => undefined);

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
					},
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
				other = waitModule!.inSessionStorePhase(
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
			// Said as the rewrite of this session, not only as a step of it: its publish alone names the session too.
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

describe("review round 4: timing changes nothing a caller can observe", () => {
	it("a timed step returns its step's own result, attaches nothing to it, and lets a throw through", async () => {
		expect(waitModule).toBeDefined();
		setWaitInterval(INTERVAL_MS);
		const held = Promise.withResolvers<void>();
		// Counts every handler attached to the step's promise, and still attaches it.
		const thens = vi.spyOn(held.promise, "then");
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
		expect(thens).not.toHaveBeenCalled();
		expect(timeSessionStoreWait({ wait: "a value", session: "identity" }, () => 7)).toBe(7);
		// Thrown, not returned as a rejection: a caller's own try/catch around the call sees it in the same turn.
		const boom = new Error("thrown before it returned");
		const outcomes: unknown[] = [];
		const attempt = (call: () => unknown) => {
			try {
				const returned = call();
				if (returned instanceof Promise) returned.catch(() => {});
				outcomes.push(returned instanceof Promise ? "a promise" : returned);
			} catch (error) {
				outcomes.push(error);
			}
		};
		const throwing = (): never => {
			throw boom;
		};
		attempt(() => timeSessionStoreWait({ wait: "a throw", session: "identity" }, throwing));
		attempt(() =>
			timeSessionStoreWait({ wait: "a root around a throw", session: "identity" }, () =>
				timeSessionStoreWait({ wait: "a phase that throws" }, throwing),
			),
		);
		attempt(() => inSessionStorePhase({ wait: "a named step that throws", session: "unowned" }, throwing));
		expect(outcomes).toEqual([boom, boom, boom]);
		held.resolve();
		await held.promise;
	});

	it("a flush queues its steps at the turns it did without the timer: a rewrite started after it holds it as before", async () => {
		// Measured on 14f43829 (this tree's base, bun 1.5.0) with this schedule: a flush, then a rewrite whose publish
		// holds, started k = 0..16 microtasks later. "w": the flush waits for the rewrite (the rewrite was queued
		// before the flush's drain); "F": the flush settles. A timer that added turns before the drain was queued
		// let rewrites started later land ahead of it.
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
		// Measured on 14f43829 with this schedule: a fire-and-forget write fails, then a flush, then a direct
		// drain k = 0..16 microtasks later. "F": the flush rejects and the drain resolves; "d": the drain took the
		// error. On this line the flush's drain asks for its own path only, so the whole-store drain takes a failure
		// on another path at every offset; a timer must not change that either.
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
		expect(vector.join("")).toBe("ddddddddddddddddd");
	});

	it("a flush, a store drain, a rewrite and a close take the turns they took without the timer", async () => {
		const storage = new IndexedSessionStorage(new MemoryBackend());
		await storage.initialize();
		const subject = await openSession(storage, "/sessions/review4-turns");
		const vector: string[] = [];
		const count = async (name: string, call: () => Promise<unknown>) => {
			vector.push(`${name}:${await turnsToSettle(call())}`);
		};
		say(subject.manager, "a turn the flush writes");
		await count("flush", () => subject.manager.flush());
		await count("drain", () => storage.drain());
		await count("drainOfPath", () => storage.drain(subject.file));
		say(subject.manager, "a turn the rewrite writes");
		await count("rewriteEntries", () => subject.manager.rewriteEntries());
		await count("close", () => subject.manager.close());
		// Measured on 14f43829 (bun 1.5.0) with this schedule, on a backend whose every call settles at once. A
		// wrapper that awaited its body would add turns to each, and move when its caller resumes.
		expect(vector.join(" ")).toBe("flush:25 drain:0 drainOfPath:1 rewriteEntries:27 close:36");
	});
});

describe("review round 4: waits the timers did not cover, and what a line names", () => {
	it("a rewrite held in its writer close says its body phase, not its queue", async () => {
		setWaitInterval(INTERVAL_MS);
		// A writer whose close, once armed, holds before it flushes: the rewrite closes the session's writer before
		// it serializes its body, after its queue phase ended, and no store phase of its own runs yet.
		const closing = { armed: false, reached: Promise.withResolvers<void>(), finish: Promise.withResolvers<void>() };
		class HeldCloseStorage extends IndexedSessionStorage {
			override openWriter(path: string, options?: Parameters<IndexedSessionStorage["openWriter"]>[1]) {
				const writer = super.openWriter(path, options);
				const close = writer.close.bind(writer);
				writer.close = async () => {
					if (closing.armed) {
						closing.armed = false;
						closing.reached.resolve();
						await closing.finish.promise;
					}
					return close();
				};
				return writer;
			}
		}
		const storage = new HeldCloseStorage(new HeldBackend());
		await storage.initialize();
		const subject = await openSession(storage, "/sessions/review4-writer-close");
		say(subject.manager, "a turn the writer appends");
		await subject.manager.flush();
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		closing.armed = true;
		const rewriting = subject.manager.rewriteEntries();
		try {
			await closing.reached.promise;
			expect(await within(rewriting, WINDOW_MS)).toBe("pending");
			const lines = waitLines(warn).filter(line => line.context.wait === "the rewrite of the session");
			expect(lines.length).toBeGreaterThan(0);
			expect(lines.at(-1)!.context.phase).not.toBe("the disk work queued before the rewrite");
			expect(lines.at(-1)!.context.phase).toBe("the rewrite's body and writer close");
		} finally {
			closing.finish.resolve();
			await rewriting.catch(() => {});
		}
	});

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

	it("a title change held in its fallback rewrite says so, with the path the rewrite writes", async () => {
		setWaitInterval(INTERVAL_MS);
		const backend = new HeldBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const subject = await openSession(storage, "/sessions/review4-title");
		// The backend refuses title slots, so the title change falls back to a fenced rewrite: held here.
		backend.refuseTitles = true;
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

/**
 * A {@link HeldBackend} that reads scopes by range, as the SQL backends do: a path is loaded from the backend on its
 * first use, so an existence check, a scoped load and an id lookup each wait on a backend read of their own.
 */
class ScopedHeldBackend extends HeldBackend {
	readonly scopeReads = "range" as const;
	findPathsById(): Promise<SessionStorageIndexEntry[]> {
		return this.loadIndex().then(() => []);
	}
}

type HeldCall = { gate: Gate; call: Promise<unknown> };

type CallCase = {
	readonly row: string;
	readonly wait: string;
	/** Paths every line of the wait must name (none for a call on the whole store). */
	readonly paths: readonly string[];
	start(): Promise<HeldCall>;
};

const CALL_DIR = "/sessions/review4-calls";
const callFile = `${CALL_DIR}/one.jsonl`;
const callDest = `${CALL_DIR}/moved.jsonl`;
const callTitle = { title: "t", source: "user" as const, updatedAt: new Date(0).toISOString() };

async function startedStore(backend: HeldBackend): Promise<IndexedSessionStorage> {
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	storage.writeTextSync(callFile, "header\n");
	await storage.drain();
	return storage;
}

/** Hold the next backend call of `kind` on `path`, start `call`, and return once the call holds there. */
async function heldAt(backend: HeldBackend, kind: Kind, path: string, call: () => Promise<unknown>): Promise<HeldCall> {
	const gate = backend.holdNext(kind, path);
	const promise = call();
	await gate.reached.promise;
	return { gate, call: promise };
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
	return { gate, call: call() };
}

/** A row's call on a started store held at one backend call. */
function heldCall(kind: Kind, path: string, call: (storage: IndexedSessionStorage) => Promise<unknown>) {
	return async (): Promise<HeldCall> => {
		const backend = new HeldBackend();
		const storage = await startedStore(backend);
		return heldAt(backend, kind, path, () => call(storage));
	};
}

/** A row's call on a store that reads scopes, held in the backend's read of the index. */
function heldScopedCall(call: (storage: IndexedSessionStorage) => Promise<unknown>) {
	return async (): Promise<HeldCall> => {
		const backend = new ScopedHeldBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		return heldAt(backend, "index", "", () => call(storage));
	};
}

const CALLS: CallCase[] = [
	{
		row: "a session load queued behind a held append on its journal",
		wait: "the read of a store path",
		paths: [callFile],
		start: async () => {
			const backend = new HeldBackend();
			const storage = await startedStore(backend);
			return behindHeldAppend(backend, storage, () => storage.readText(callFile));
		},
	},
	{
		row: "a session load held in the backend read",
		wait: "the read of a store path",
		paths: [callFile],
		start: heldCall("read", callFile, storage => storage.readText(callFile)),
	},
	{
		row: "a listing read of a journal's prefix",
		wait: "the slice read of a store path",
		paths: [callFile],
		start: heldCall("read", callFile, storage => storage.readTextSlices(callFile, 64, 0)),
	},
	{
		row: "a stored slice read of a journal",
		wait: "the slice read of a store path",
		paths: [callFile],
		start: heldCall("read", callFile, storage => storage.readStoredSlices(callFile, 64, 0)),
	},
	{
		row: "a head read of journals",
		wait: "the head read of store paths",
		paths: [callFile],
		start: heldCall("read", callFile, storage => storage.readTextHeads([callFile], 64)),
	},
	{
		row: "a stored head read of journals",
		wait: "the head read of store paths",
		paths: [callFile],
		start: heldCall("read", callFile, storage => storage.readStoredHeads([callFile], 64)),
	},
	{
		row: "a stored size read",
		wait: "the size read of a store path",
		paths: [callFile],
		start: heldCall("read", callFile, storage => storage.readStoredSize(callFile)),
	},
	{
		row: "a range read of a journal",
		wait: "the range read of a store path",
		paths: [callFile],
		start: heldCall("read", callFile, storage => storage.readTextFrom(callFile, 0)),
	},
	{
		row: "a line scan of a journal",
		wait: "the line scan of a store path",
		paths: [callFile],
		start: heldCall("read", callFile, storage => storage.scanLines(callFile, () => true)),
	},
	{
		row: "a draft write",
		wait: "the write of a store path",
		paths: [`${CALL_DIR}/one.draft`],
		start: heldCall("full", `${CALL_DIR}/one.draft`, storage => storage.writeText(`${CALL_DIR}/one.draft`, "draft")),
	},
	{
		row: "a marker write",
		wait: "the atomic write of a store path",
		paths: [`${CALL_DIR}/one.marker`],
		start: heldCall("full", `${CALL_DIR}/one.marker`, storage =>
			storage.writeTextAtomic(`${CALL_DIR}/one.marker`, ""),
		),
	},
	{
		row: "an atomic write of lines",
		wait: "the atomic write of a store path",
		paths: [`${CALL_DIR}/two.jsonl`],
		start: heldCall("full", `${CALL_DIR}/two.jsonl`, storage =>
			storage.writeLinesAtomic(`${CALL_DIR}/two.jsonl`, ["header\n"]),
		),
	},
	{
		row: "a move, which names both of its paths",
		wait: "the move of a store path",
		paths: [callFile, callDest],
		start: heldCall("move", callFile, storage => storage.rename(callFile, callDest)),
	},
	{
		row: "a move that never replaces, which names both of its paths",
		wait: "the move of a store path",
		paths: [callFile, callDest],
		start: heldCall("move", callFile, storage => storage.renameNoReplace(callFile, callDest)),
	},
	{
		row: "a removal",
		wait: "the removal of a store path",
		paths: [callFile],
		start: heldCall("remove", callFile, storage => storage.unlink(callFile)),
	},
	{
		row: "a session delete held in its own read of the index, said once, not again as an index load",
		wait: "the delete of a session and its artifacts",
		paths: [callFile],
		start: heldCall("index", "", storage => storage.deleteSessionWithArtifacts(callFile)),
	},
	{
		row: "a title update",
		wait: "the title update of a store path",
		paths: [callFile],
		start: heldCall("title", callFile, storage => storage.updateSessionTitle(callFile, callTitle)),
	},
	{
		row: "a confirmation of a journal's queued writes",
		wait: "the confirmation of a store path's writes",
		paths: [callFile],
		start: async () => {
			const backend = new HeldBackend();
			const storage = await startedStore(backend);
			return behindHeldAppend(backend, storage, () => storage.confirmWrites(callFile));
		},
	},
	{
		row: "the start of the store backend",
		wait: "the start of the store backend",
		paths: [],
		start: async () => {
			const backend = new HeldBackend();
			return heldAt(backend, "init", "", () => new IndexedSessionStorage(backend).initialize());
		},
	},
	{
		row: "the load of the store index",
		wait: "the load of the store index",
		paths: [],
		start: async () => {
			const backend = new HeldBackend();
			const storage = await startedStore(backend);
			return heldAt(backend, "index", "", () => storage.refresh());
		},
	},
	{
		row: "a scoped load of a directory on a store that reads scopes",
		wait: "the load of the store index",
		paths: [],
		start: heldScopedCall(storage => storage.load({ dirs: [CALL_DIR] })),
	},
	{
		row: "an existence check of a path not loaded yet on a store that reads scopes",
		wait: "the existence check of a store path",
		paths: [callFile],
		start: heldScopedCall(storage => storage.exists(callFile)),
	},
	{
		row: "an id lookup on a store that reads scopes",
		wait: "the id lookup of the store",
		paths: [],
		start: heldScopedCall(storage => storage.findPathsById("an-id")),
	},
];

describe("review round 4: a store call awaited outside any wait is a wait of its own", () => {
	for (const c of CALLS) {
		it(`${c.row} says so at each interval, then stops`, async () => {
			setWaitInterval(INTERVAL_MS);
			const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
			const { gate, call } = await c.start();
			try {
				expect(await within(call, WINDOW_MS)).toBe("pending");
				const lines = waitLines(warn);
				const mine = lines.filter(line => line.context.wait === c.wait);
				expect(mine.length).toBeGreaterThan(1);
				expect(new Set(mine.map(line => line.context.waitId)).size).toBe(1);
				// A store call does not know its session; its path tells the reader which journal holds it.
				expect(mine.every(line => line.context.session === undefined)).toBe(true);
				for (const path of c.paths) expect(mine.every(line => namesPath(line, path))).toBe(true);
				// No other wait: a store call inside this one (a delete's own reads, an index load) is part of it.
				expect(lines.filter(line => line.context.wait !== c.wait)).toEqual([]);
			} finally {
				gate.open();
				await call.catch(() => {});
			}
			const said = waitLines(warn).length;
			await Bun.sleep(INTERVAL_MS * 3);
			expect(waitLines(warn).length).toBe(said);
		});
	}

	it("a move's line names which of its paths still have work queued, and no other path", async () => {
		setWaitInterval(INTERVAL_MS);
		const backend = new HeldBackend();
		const storage = await startedStore(backend);
		const other = `${CALL_DIR}/other.jsonl`;
		storage.writeTextSync(other, "header\n");
		await storage.drain();
		// Work queued on another journal that the move does not wait for.
		const otherWrite = backend.holdNext("full", other);
		storage.writeTextSync(other, "rewritten\n");
		await otherWrite.reached.promise;
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const { gate, call } = await heldAt(backend, "move", callFile, () => storage.rename(callFile, callDest));
		try {
			expect(await within(call, WINDOW_MS)).toBe("pending");
			const lines = waitLines(warn).filter(line => line.context.wait === "the move of a store path");
			expect(lines.length).toBeGreaterThan(0);
			for (const line of lines) {
				expect(line.context.pendingPaths).toEqual([callFile, callDest]);
				expect(namesPath(line, other)).toBe(false);
			}
		} finally {
			gate.open();
			otherWrite.open();
			await call.catch(() => {});
			await storage.drain().catch(() => {});
		}
	});

	it("a store call takes the turns it took without the timer", async () => {
		const storage = new IndexedSessionStorage(new MemoryBackend());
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
		await count("readStoredSlices", () => storage.readStoredSlices(file, 64, 0));
		await count("readTextHeads", () => storage.readTextHeads([file], 64));
		await count("readStoredHeads", () => storage.readStoredHeads([file], 64));
		await count("readStoredSize", () => storage.readStoredSize(file));
		await count("readTextFrom", () => storage.readTextFrom(file, 0));
		await count("scanLines", () => storage.scanLines(file, () => true));
		await count("exists", () => storage.exists(file));
		await count("writeText", () => storage.writeText(`${CALL_DIR}/plain.draft`, "draft"));
		await count("writeTextAtomic", () => storage.writeTextAtomic(`${CALL_DIR}/plain.marker`, ""));
		await count("writeLinesAtomic", () => storage.writeLinesAtomic(`${CALL_DIR}/plain.lines`, ["header\n"]));
		await count("updateSessionTitle", () => storage.updateSessionTitle(file, callTitle));
		await count("confirmWrites", () => storage.confirmWrites(file));
		await count("rename", () => storage.rename(`${CALL_DIR}/plain.marker`, `${CALL_DIR}/plain.moved`));
		await count("renameNoReplace", () =>
			storage.renameNoReplace(`${CALL_DIR}/plain.moved`, `${CALL_DIR}/plain.moved2`),
		);
		await count("unlink", () => storage.unlink(`${CALL_DIR}/plain.moved2`));
		await count("deleteSessionWithArtifacts", () => storage.deleteSessionWithArtifacts(file));
		await count("findPathsById", () => storage.findPathsById("an-id"));
		await count("refresh", () => storage.refresh());
		await count("load", () => storage.load({ dirs: [CALL_DIR] }));
		await count("drainSessions", () => storage.drainSessions(() => [file]));
		storage.writeTextSync(`${CALL_DIR}/queued.jsonl`, "header\n");
		await count("drainSessionsQueued", () => storage.drainSessions(() => [`${CALL_DIR}/queued.jsonl`]));
		await count("initialize", () => new IndexedSessionStorage(new MemoryBackend()).initialize());
		// Measured on 14f43829 (bun 1.5.0) with this schedule. A wrapper that awaited the call would add turns
		// and move when its caller resumes relative to other store work.
		expect(vector.join(" ")).toBe(
			"readText:3 readTextSlices:4 readStoredSlices:3 readTextHeads:8 readStoredHeads:8 readStoredSize:3 readTextFrom:2 scanLines:7 exists:0 writeText:10 writeTextAtomic:10 writeLinesAtomic:10 updateSessionTitle:10 confirmWrites:0 rename:10 renameNoReplace:10 unlink:8 deleteSessionWithArtifacts:8 findPathsById:3 refresh:5 load:0 drainSessions:0 drainSessionsQueued:10 initialize:6",
		);
	});
});

/**
 * The SQL store's drain: its base drain, then (for the whole store) the blob land, then the claim releases in flight;
 * and a close's drain of its sessions, which waits for each of their claim releases. On this store a drain with a
 * path waits only for that path's releases, so a session's flush no longer waits behind another session's release:
 * a close waits for its own, and a whole-store drain for every one. A line that names the SQL step is what names a
 * stall like 2026-12-29's.
 */
describe.skipIf(!POSTGRES_URL)("the SQL store: a held drain says which of its steps holds it (postgres)", () => {
	/** The statement that holds a claim release's lease delete open (see `#deleteLease`). */
	const LEASE_DELETE = /SET LOCAL statement_timeout = 2000/;
	/** The statement that adds a blob row. */
	const BLOB_INSERT = /INSERT INTO \S+ \(sha256, content, byte_len/;

	it("a whole-store drain held in the blob land says that phase", async () => {
		setWaitInterval(INTERVAL_MS);
		await using db = await openLeaseDb("postgres", POSTGRES_URL!);
		await using cleanup = new AsyncDisposableStack();
		useAgentDir(cleanup, db.dir.join("agent"));
		let gate!: GatedClient;
		const storage = await db.open({
			claims: false,
			wrap: client => {
				gate = gatedClient(client, BLOB_INSERT, "before");
				return gate.client;
			},
		});
		const manager = SessionManager.create(db.dir.path(), db.dir.join("sessions", "blob-land"), storage, {
			suppressBreadcrumb: true,
		});
		manager.appendMessage(userTurn("a turn before the blob"));
		manager.appendMessage(assistant("an answer before the blob"));
		await manager.flush();
		const data = Buffer.from("an image the session stored");
		gate.close();
		storage.blobTier!.store(new Bun.SHA256().update(data).digest("hex"), data, "image/png");
		await gate.paused();
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const draining = storage.drain();
		try {
			expect(await within(draining, WINDOW_MS)).toBe("pending");
			const lines = waitLines(warn).filter(line => line.context.wait === "the drain of the SQL store");
			expect(lines.length).toBeGreaterThan(0);
			expect(lines.at(-1)!.context.session).toBeUndefined();
			expect(lines.at(-1)!.context.phase).toBe("the blob land of the SQL store");
		} finally {
			gate.open();
			await draining.catch(() => {});
			await manager.close().catch(() => {});
		}
	});

	/** Session A closes and its claim release holds on its lease delete; session B on the same store stays open. */
	async function heldRelease(db: LeaseDb) {
		let gate!: GatedClient;
		const storage = await db.open({
			wrap: client => {
				gate = gatedClient(client, LEASE_DELETE, "after");
				return gate.client;
			},
		});
		const open = async (name: string) => {
			const manager = SessionManager.create(db.dir.path(), db.dir.join("sessions", name), storage, {
				suppressBreadcrumb: true,
			});
			manager.appendMessage(userTurn(`${name}'s turn`));
			manager.appendMessage(assistant(`${name}'s answer`));
			await manager.flush();
			return { manager, file: manager.getSessionFile()! };
		};
		const a = await open("release-a");
		const b = await open("release-b");
		gate.close();
		// A's close waits for its own release too; the test lets it go at the end.
		const closingA = a.manager.close();
		closingA.catch(() => {});
		await gate.paused();
		return { storage, gate, a, b, closingA };
	}

	it("a close held on its own claim release says that phase, with its file", async () => {
		setWaitInterval(INTERVAL_MS);
		await using db = await openLeaseDb("postgres", POSTGRES_URL!);
		await using cleanup = new AsyncDisposableStack();
		useAgentDir(cleanup, db.dir.join("agent"));
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const { gate, a, b, closingA } = await heldRelease(db);
		try {
			expect(await within(closingA, WINDOW_MS)).toBe("pending");
			const lines = waitLines(warn).filter(line => line.context.session === a.manager.getSessionId());
			expect(lines.length).toBeGreaterThan(0);
			expect(lines.at(-1)!.context.wait).toBe("the close of the session");
			expect(lines.at(-1)!.context.phase).toBe("the claim releases of a SQL store path");
			expect(lines.at(-1)!.context.phasePath).toBe(a.file);
		} finally {
			gate.open();
			await closingA.catch(() => {});
			await b.manager.close().catch(() => {});
		}
	});

	it("a drain of a session's writes held on its claim release says that phase, with the session's file", async () => {
		setWaitInterval(INTERVAL_MS);
		await using db = await openLeaseDb("postgres", POSTGRES_URL!);
		await using cleanup = new AsyncDisposableStack();
		useAgentDir(cleanup, db.dir.join("agent"));
		const { storage, gate, a, b, closingA } = await heldRelease(db);
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const draining = storage.drainSessions(() => [a.file]);
		try {
			expect(await within(draining, WINDOW_MS)).toBe("pending");
			const lines = waitLines(warn).filter(line => line.context.wait === "the drain of the sessions' writes");
			expect(lines.length).toBeGreaterThan(0);
			expect(lines.at(-1)!.context.session).toBeUndefined();
			expect(lines.at(-1)!.context.phase).toBe("the claim release of a session");
			expect(lines.at(-1)!.context.phasePath).toBe(a.file);
		} finally {
			gate.open();
			await draining.catch(() => {});
			await closingA.catch(() => {});
			await b.manager.close().catch(() => {});
		}
	});

	it("a drain with no caller's wait says its steps under one wait of its own", async () => {
		setWaitInterval(INTERVAL_MS);
		await using db = await openLeaseDb("postgres", POSTGRES_URL!);
		await using cleanup = new AsyncDisposableStack();
		useAgentDir(cleanup, db.dir.join("agent"));
		const { storage, gate, b, closingA } = await heldRelease(db);
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const draining = storage.drain();
		try {
			expect(await within(draining, WINDOW_MS)).toBe("pending");
			const lines = waitLines(warn).filter(line => line.context.session === undefined);
			expect(lines.length).toBeGreaterThan(0);
			expect(lines.at(-1)!.context.wait).toBe("the drain of the SQL store");
			expect(lines.at(-1)!.context.phase).toBe("the claim releases of the SQL store");
			expect(new Set(lines.map(line => line.context.waitId)).size).toBe(1);
		} finally {
			gate.open();
			await draining.catch(() => {});
			await closingA.catch(() => {});
			await b.manager.close().catch(() => {});
		}
	});
});

describe("review round 4: a wait keeps nothing of its session once it is over", () => {
	/** Collection is read from a finalizer, never through a WeakRef: the strong reference `deref()` returns can stay
	 * in a register or stack slot that Bun's conservative scan then finds. */
	const finalized = new FinalizationRegistry<{ gone: boolean }>(state => {
		state.gone = true;
	});

	/** A store that ran a few calls outside any wait and was then dropped; made in a function of its own so no
	 * stack slot of the row still points at it when the collector runs. */
	async function usedAndDropped(backend: MemoryBackend): Promise<{ gone: boolean }> {
		const state = { gone: false };
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const file = `${CALL_DIR}/dropped.jsonl`;
		storage.writeTextSync(file, "header\n");
		await storage.drain();
		await storage.readText(file);
		await storage.readTextSlices(file, 64, 0);
		await storage.writeText(`${CALL_DIR}/dropped.draft`, "draft");
		finalized.register(storage, state);
		return state;
	}

	/** Collect from a fresh stack: a timer callback starts with no frame of the row beneath it. */
	function collectFromFreshStack(): Promise<void> {
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(() => {
			Bun.gc(true);
			resolve();
		}, 0);
		return promise;
	}

	async function collected(...states: { gone: boolean }[]): Promise<boolean> {
		// Several rounds: the scheduler drops a settled wait at its next look (100 ms), and only then is the store
		// unreachable from the wait set; a finalizer runs in a task after the collection that found its object gone.
		for (let i = 0; i < 40 && !states.every(state => state.gone); i++) {
			await Bun.sleep(100);
			await collectFromFreshStack();
		}
		await Bun.sleep(0);
		return states.every(state => state.gone);
	}

	it("a store whose calls settled is not kept until the next says interval", async () => {
		// A long interval: a wait kept until its first line would keep the store for 10 s.
		setWaitInterval(10_000);
		const state = await usedAndDropped(new MemoryBackend());
		expect(await collected(state)).toBe(true);
	});

	/** The left timer's callback, declared out here: an arrow made inside the step would close over the row's own
	 * locals (the result among them) and keep them, whatever the wait keeps. */
	function leftBehind(): void {}

	/** A wait whose step leaves a timer behind, as a pooled connection opened during a store call would: the timer's
	 * context keeps the step's frame for as long as it lives. Returns whether the step and its result are gone. */
	async function steppedAndLeft(timers: ReturnType<typeof setTimeout>[]): Promise<{ gone: boolean }[]> {
		const step = {
			wait: "a step that leaves a timer behind",
			path: `${CALL_DIR}/left.jsonl`,
			pending: () => undefined,
		};
		const result = { text: "a result the step returned" };
		const states = [{ gone: false }, { gone: false }];
		finalized.register(step, states[0]!);
		finalized.register(result, states[1]!);
		await waitModule!.timeSessionStoreWait(step, async () => {
			timers.push(setTimeout(leftBehind, 60_000));
			await Bun.sleep(1);
			return result;
		});
		return states;
	}

	// On this line a store dropped after its calls can stay held by two root edges of the collector and nothing else
	// (two heap snapshots of such runs: no wait, and the frames the left timer's context kept held nothing), so the
	// row reads what the frame itself keeps: the step it ran and the result it returned.
	it("an async context a step left behind keeps neither the step nor its result", async () => {
		setWaitInterval(10_000);
		expect(waitModule).toBeDefined();
		const timers: ReturnType<typeof setTimeout>[] = [];
		try {
			const states = await steppedAndLeft(timers);
			expect(await collected(...states)).toBe(true);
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
