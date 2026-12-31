/**
 * What a session's flush waits for on an indexed session store (the base of the Redis and SQL stores): the writes
 * queued on its file when each drain begins ({@link IndexedSessionStorage.writesQueued}), never one queued after, so a
 * session that keeps writing, as a running agent does, cannot keep its own flush waiting. A failure of a write queued
 * before the drain is still reported, and one of a write queued after it is left for the next flush. A close still
 * waits until nothing is queued on its session's files, a write queued while it waits included.
 *
 * After the cases of the INFRA-9191 OwnFileWait repair on the v19.9 line; this line has `writesQueued` where that one
 * added `drainQueued`.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
	type SessionStorageFullRead,
	type SessionStorageIndexEntry,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { nextTurn, until } from "../helpers/refusing-session-stores";
import { openLeaseDb, transcript } from "./sql-session-lease-fixture";

afterEach(() => {
	vi.restoreAllMocks();
});

/** Appends that wait until `release()`; `waiting()` counts those that wait now. */
interface Hold {
	waiting(): number;
	release(): void;
}

/**
 * An in-memory backend that appends a batch of lines in one write, as the SQL store does. A write whose text holds
 * `refusing` fails. An append to a path that {@link hold} names waits for that hold's release.
 */
class QueueBackend implements SessionStorageBackend {
	refusing: string | undefined;
	/** Writes it failed. */
	refused = 0;
	readonly files = new Map<string, string>();
	readonly #holds = new Map<string, { gate: PromiseWithResolvers<void>; waiting: number }>();

	/** Hold the appends to `path` that start from now until `release()`; a later hold of `path` takes the appends after it. */
	hold(path: string): Hold {
		const hold = { gate: Promise.withResolvers<void>(), waiting: 0 };
		this.#holds.set(path, hold);
		return {
			waiting: () => hold.waiting,
			release: () => {
				if (this.#holds.get(path) === hold) this.#holds.delete(path);
				hold.gate.resolve();
			},
		};
	}

	#write(path: string, text: string): void {
		if (this.refusing === undefined || !text.includes(this.refusing)) return;
		this.refused++;
		throw new Error(`the store refused a write to ${path}`);
	}

	async #append(path: string, text: string): Promise<void> {
		const hold = this.#holds.get(path);
		if (hold) {
			hold.waiting++;
			await hold.gate.promise;
			hold.waiting--;
		}
		this.#write(path, text);
		this.files.set(path, (this.files.get(path) ?? "") + text);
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
		this.#write(path, content);
		this.files.set(path, content);
	}

	append(path: string, line: string): Promise<void> {
		return this.#append(path, line);
	}

	appendBatch(path: string, lines: readonly string[]): Promise<void> {
		return this.#append(path, lines.join(""));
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

/** A session on an indexed store with its first turn stored. */
async function storedSession() {
	const backend = new QueueBackend();
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	const session = SessionManager.create("/cwd", "/sessions/main", storage);
	session.appendMessage({ role: "user", content: "the question", timestamp: Date.now() });
	session.appendMessage(assistant("the first answer"));
	await session.flush();
	const file = session.getSessionFile() as string;
	return { backend, storage, session, file, stored: () => backend.files.get(file) ?? "" };
}

/** Whether `promise` settled, read after more event-loop turns than a wait that waits for nothing takes. */
async function settledAfterTurns(promise: Promise<unknown>): Promise<boolean> {
	let settled = false;
	const done = () => {
		settled = true;
	};
	void promise.then(done, done);
	for (let turn = 0; turn < 400 && !settled; turn++) await nextTurn();
	return settled;
}

/** Settles at the first drain of `file` a flush runs, by its path or by the writes queued on it. */
function observeDrainStart(storage: IndexedSessionStorage, file: string): Promise<void> {
	const started = Promise.withResolvers<void>();
	const drain = storage.drain.bind(storage);
	storage.drain = path => {
		const pending = drain(path);
		if (path === file) started.resolve();
		return pending;
	};
	const writesQueued = storage.writesQueued?.bind(storage);
	if (writesQueued) {
		storage.writesQueued = path => {
			const queued = writesQueued(path);
			if (path === file) started.resolve();
			return queued;
		};
	}
	return started.promise;
}

describe("SessionManager.flush on a store that queues its writes", () => {
	it("returns while its session keeps appending, once the entries appended before it are stored", async () => {
		// If this regresses, a running agent's flush waits until its session stops writing: on 2026-12-31 flushes of
		// sessions' own files waited up to 4,060 s, and each blocked the session's disk queue behind it.
		const { backend, session, file, stored } = await storedSession();
		let appended = 0;
		const append = () => session.appendMessage(assistant(`answer ${appended++}`));
		// A running agent: its file always has a write on the wire, and it appends an entry at each step.
		let wire = backend.hold(file);
		append();
		await until(() => wire.waiting() > 0, "the first append reaching the backend");
		append();
		const lastBefore = `answer ${appended - 1}`;
		const STEPS = 40;
		let step = 0;
		let atFlush: { step: number; storedLastBefore: boolean } | undefined;
		const flushing = session.flush().then(() => {
			atFlush = { step, storedLastBefore: stored().includes(lastBefore) };
		});
		try {
			for (; step < STEPS && atFlush === undefined; step++) {
				const next = backend.hold(file);
				append();
				wire.release();
				wire = next;
				await until(() => wire.waiting() > 0 || atFlush !== undefined, "the next append reaching the backend");
			}
			expect({ returnedWhileWriting: atFlush !== undefined, storedLastBefore: atFlush?.storedLastBefore }).toEqual({
				returnedWhileWriting: true,
				storedLastBefore: true,
			});
		} finally {
			wire.release();
			await flushing;
			await session.close();
		}
	});

	it("rejects while an entry appended before it is refused, and resolves once a later flush stored it", async () => {
		const { backend, session, file, stored } = await storedSession();
		const held = backend.hold(file);
		backend.refusing = "the refused answer";
		session.appendMessage(assistant("the refused answer"));
		await until(() => held.waiting() > 0, "the append reaching the backend");
		const flushed = session.flush();
		held.release();
		await expect(flushed).rejects.toThrow("the store refused a write");
		expect(stored()).not.toContain("the refused answer");

		backend.refusing = undefined;
		await session.flush();
		expect(stored()).toContain("the refused answer");
		await session.close();
	});

	it("does not lose an entry appended while a flush waits and then refused: a flush rejects until one stores it", async () => {
		// If this regresses, an entry a flush did not wait for is refused, and no later flush writes it again or reports it.
		const { backend, session, file, stored } = await storedSession();
		const first = backend.hold(file);
		session.appendMessage(assistant("an answer on the wire"));
		await until(() => first.waiting() > 0, "the first append reaching the backend");
		const flushing = session.flush().catch(() => undefined);
		const later = backend.hold(file);
		backend.refusing = "the refused answer";
		session.appendMessage(assistant("the refused answer"));
		first.release();
		await until(() => later.waiting() > 0, "the refused append reaching the backend");
		later.release();
		await flushing;
		await expect(session.flush()).rejects.toThrow("the store refused a write");
		expect(stored()).not.toContain("the refused answer");

		backend.refusing = undefined;
		await session.flush();
		expect(stored()).toContain("an answer on the wire");
		expect(stored()).toContain("the refused answer");
		await session.close();
	});

	it("with untilIdle, stays open while an entry appended during it can still fail, for a caller that leaves next", async () => {
		// If this regresses, a switch, branch, fork, move or exit that flushes and then leaves the session loses an entry
		// appended while the flush waited: the store refuses it after the flush returned, and nothing writes the session
		// again. After the case of the INFRA-9191 OwnFileWait review on the v19.9 line.
		const { backend, storage, session, file, stored } = await storedSession();
		const initial = backend.hold(file);
		const external = storage.openWriter(file);
		external.appendSync?.("");
		await until(() => initial.waiting() === 1, "the preceding store write reaching the backend");
		const drainStarted = observeDrainStart(storage, file);
		const leaving = session.flush({ untilIdle: true });
		await drainStarted;
		const preceding = backend.hold(file);
		session.appendMessage(assistant("preceding answer"));
		initial.release();
		await until(() => preceding.waiting() === 1, "the preceding manager append reaching the backend");
		await nextTurn();
		const late = backend.hold(file);
		session.appendMessage(assistant("late outgoing answer"));
		preceding.release();
		try {
			await until(() => late.waiting() === 1, "the late outgoing append reaching the backend");
			const returned = await settledAfterTurns(leaving);
			if (returned) {
				// The caller leaves: the branch's file takes the manager's writes from here on.
				await leaving;
				const question = session
					.getEntries()
					.find(entry => entry.type === "message" && entry.message.role === "user")!;
				session.createBranchedSession(question.id);
				backend.refusing = "late outgoing answer";
				late.release();
				await until(() => backend.refused > 0, "the old transcript refusing the late append");
			}
			expect({ returned, refused: backend.refused, lateStored: stored().includes("late outgoing answer") }).toEqual({
				returned: false,
				refused: 0,
				lateStored: false,
			});
		} finally {
			late.release();
			await leaving.catch(() => undefined);
			await external.close();
			await session.close();
		}
	});

	it("reports a write failure that settled before it while the only work left on the file is a lease release", async () => {
		// If this regresses, a flush on the SQL store drains a token that waits for the release alone, and the refusal
		// of an earlier write never reaches the session's persistence errors, as a drain of the path reported it.
		await using db = await openLeaseDb("sqlite", "sqlite");
		const storage = await db.open({ claims: true });
		const id = Bun.randomUUIDv7();
		const file = path.join(db.dir.path(), `2026-11-17T00-00-00-000Z_${id}.jsonl`);
		await storage.writeText(file, transcript(id, "initial durable transcript"));
		const manager = await SessionManager.open(file, undefined, storage, {
			initialCwd: db.dir.path(),
			suppressBreadcrumb: true,
		});
		const errors: string[] = [];
		manager.onPersistenceError(error => errors.push(error.message));
		const tier = storage.blobTier as SqlSessionStorage["blobTier"] & {
			land(hashes?: Iterable<string>): Promise<void>;
		};
		const bad = Buffer.from("a synthetic image payload for a rejected SQL operation");
		const hash = new Bun.SHA256().update(bad).digest("hex");
		const refusal = "the earlier SQL write failed";
		const land = tier.land.bind(tier);
		vi.spyOn(tier, "land").mockImplementation(async hashes => {
			const named = hashes === undefined ? undefined : [...hashes];
			if (named?.includes(hash)) throw new Error(refusal);
			await land(named);
		});
		storage.writeTextSync(file, transcript(id, `queued rejected blob:sha256:${hash}`));
		await expect(storage.confirmWrites(file)).rejects.toThrow(refusal);
		await new Promise<void>(resolve => setImmediate(resolve));
		expect((await db.row(file))?.content).toContain("initial durable transcript");
		// A claim whose release then waits: the only work left on the file.
		const release = await storage.acquireSessionClaim!(id, file);
		expect(typeof release).toBe("function");
		const confirm = storage.confirmWrites.bind(storage);
		const gate = Promise.withResolvers<void>();
		const reached = Promise.withResolvers<void>();
		vi.spyOn(storage, "confirmWrites").mockImplementation(async file => {
			reached.resolve();
			await gate.promise;
			await confirm(file);
		});
		release?.();
		await reached.promise;
		const flushing = manager.flush();
		try {
			expect(await settledAfterTurns(flushing)).toBe(false);
			gate.resolve();
			await flushing;
			expect(errors.filter(error => error.includes(refusal))).toHaveLength(1);
		} finally {
			gate.resolve();
			await flushing.catch(() => undefined);
			await manager.close();
		}
	});
});

describe("a fork into another terminal on a store that queues its writes", () => {
	it("launches the fork once the entry recorded while its flush waited is stored", async () => {
		// If this regresses, the new terminal's process reads the session file before a completed entry the session
		// recorded during the flush is stored, and starts without it: it reads stored bytes, not this process's queue.
		const { backend, storage, session, file, stored } = await storedSession();
		const initial = backend.hold(file);
		const external = storage.openWriter(file);
		external.appendSync?.("");
		await until(() => initial.waiting() === 1, "an earlier raw append reaching the backend");
		const drainStarted = observeDrainStart(storage, file);
		let launched: string | undefined;
		const ctx = {
			session: {
				isStreaming: false,
				sessionId: session.getSessionId(),
				agent: {},
				model: { provider: "provider", id: "model" },
				configuredThinkingLevel: () => undefined,
			},
			sessionManager: session,
			settings: { getAgentDir: () => "/scratch", getConfigFiles: () => [] },
			showHookConfirm: vi.fn(async () => true),
			showStatus: vi.fn(),
			showWarning: vi.fn(),
			showError: vi.fn(),
		} as unknown as InteractiveModeContext;
		const controller = new CommandController(ctx, {
			classifyTerminalMultiplexer: () => "tmux",
			environment: () => ({ TMUX: "server,1,0", TMUX_PANE: "%1" }),
			resolveCliEntryCmd: () => ["omp-entry"],
			getActiveProfile: () => undefined,
			argv: () => [],
			launchTerminal: async request => {
				// A new process reads the stored bytes only, not this process's queue.
				launched = stored();
				return { multiplexer: request.multiplexer, placement: request.placement };
			},
		});
		const command = controller.handleForkCommand("pane");
		await drainStarted;
		const preceding = backend.hold(file);
		session.appendMessage(assistant("preceding complete answer"));
		initial.release();
		await until(() => preceding.waiting() === 1, "the preceding entry reaching the backend");
		await nextTurn();
		const late = backend.hold(file);
		session.appendMessage(assistant("late complete answer"));
		preceding.release();
		try {
			await until(() => late.waiting() === 1, "the late completed entry reaching the backend");
			await settledAfterTurns(command);
			expect(launched).toBeUndefined();
		} finally {
			late.release();
			await command;
			await external.close();
			await session.close();
		}
		expect(launched).toContain("late complete answer");
	});
});

describe("SessionManager.close on a store that queues its writes", () => {
	it("waits for a write queued on its own file while it waits for its subagent's write", async () => {
		// If this regresses, a close looks at its session's files once: a write queued on the session's file while the
		// close waits for another write is lost by a process that exits after the close.
		const { backend, storage, session, file, stored } = await storedSession();
		const worker = `${file.slice(0, -".jsonl".length)}/Worker.jsonl`;
		await storage.writeTextAtomic(worker, "worker\n");
		const working = backend.hold(worker);
		storage.openWriter(worker).appendSync?.("the subagent's line\n");
		await until(() => working.waiting() > 0, "the subagent's line reaching the backend");
		const closing = session.close();
		let later: Hold | undefined;
		try {
			expect(await settledAfterTurns(closing)).toBe(false);
			later = backend.hold(file);
			storage.openWriter(file).appendSync?.("a line queued while the close waits\n");
			working.release();
			await until(() => later?.waiting() === 1, "the later line reaching the backend");
			expect(await settledAfterTurns(closing)).toBe(false);
		} finally {
			working.release();
			later?.release();
			await closing;
		}
		expect({
			own: stored().endsWith("a line queued while the close waits\n"),
			worker: backend.files.get(worker),
		}).toEqual({
			own: true,
			worker: "worker\nthe subagent's line\n",
		});
	});
});
