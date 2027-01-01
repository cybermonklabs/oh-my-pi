/**
 * What a session's flush waits for on an indexed session store (the base of the Redis and SQL stores): the writes
 * queued on its file when each drain begins ({@link IndexedSessionStorage.drainQueued}), never one queued after, so a
 * session that keeps writing, as a running agent does, cannot keep its own flush waiting. A failure of a write queued
 * before the drain is still reported, once, and one of a write queued after it is left for the next drain, also when
 * it comes while the drain still waits. A flush for leaving the session, one before another reader opens its file (a
 * fork into another terminal), and a close still wait until nothing is queued on the session's files, a write queued
 * while they wait included. On the SQL store the drain also waits for the claim releases in flight that fence its
 * path; that case runs against PostgreSQL when `OMP_TEST_SQL_POSTGRES_URL` names a database.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
	type SessionStorageFullRead,
	type SessionStorageIndexEntry,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { nextTurn, until } from "../helpers/refusing-session-stores";
import { type GatedClient, gatedClient, openLeaseDb, STILL, transcript } from "./sql-session-lease-fixture";

const POSTGRES_URL = process.env.OMP_TEST_SQL_POSTGRES_URL;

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

async function indexedStore(): Promise<{ backend: QueueBackend; storage: IndexedSessionStorage }> {
	const backend = new QueueBackend();
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	return { backend, storage };
}

/** A session on an indexed store with its first turn stored. */
async function storedSession() {
	const { backend, storage } = await indexedStore();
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

/**
 * Resolves once `storage` starts to drain a path, with `drain(path)` or `drainQueued(path)`. A store without
 * `drainQueued`, as before it was added, drains with `drain(path)` alone, so the tests that use this run there too.
 */
function drainStarts(storage: IndexedSessionStorage): Promise<void> {
	const started = Promise.withResolvers<void>();
	const drain = storage.drain.bind(storage);
	storage.drain = path => {
		const pending = drain(path);
		if (path !== undefined) started.resolve();
		return pending;
	};
	const drainQueued = (storage as Partial<Pick<IndexedSessionStorage, "drainQueued">>).drainQueued?.bind(storage);
	if (drainQueued) {
		storage.drainQueued = path => {
			const pending = drainQueued(path);
			started.resolve();
			return pending;
		};
	}
	return started.promise;
}

describe("IndexedSessionStorage.drainQueued", () => {
	/** A store holding `a`, with one line queued on it that its backend holds until `release()`. */
	async function heldLine(text = "first\n") {
		const { backend, storage } = await indexedStore();
		const a = "/sessions/a.jsonl";
		await storage.writeTextAtomic(a, "a\n");
		const writer = storage.openWriter(a);
		const held = backend.hold(a);
		writer.appendSync?.(text);
		await until(() => held.waiting() > 0, "the first line reaching the backend");
		return { backend, storage, a, writer, held };
	}

	it("waits for the writes queued on its path when it is called, not for one queued after; drain(path) waits for both", async () => {
		// If this regresses, a flush waits for a line its session queued after the flush began, and a session that keeps
		// writing keeps its own flush waiting for as long as it writes.
		const { backend, storage, a, writer, held } = await heldLine();
		const settled: string[] = [];
		const queued = storage.drainQueued(a).then(() => settled.push("drainQueued"));
		const all = storage.drain(a).then(() => settled.push("drain"));
		const later = backend.hold(a);
		writer.appendSync?.("later\n");
		held.release();
		try {
			await until(() => settled.includes("drainQueued"), "drainQueued once the first line landed");
			await until(() => later.waiting() > 0, "the later line reaching the backend");
			expect(await settledAfterTurns(all)).toBe(false);
			expect({ settled, stored: backend.files.get(a) }).toEqual({ settled: ["drainQueued"], stored: "a\nfirst\n" });
		} finally {
			later.release();
			await Promise.all([queued, all]);
		}
		expect({ settled, stored: backend.files.get(a) }).toEqual({
			settled: ["drainQueued", "drain"],
			stored: "a\nfirst\nlater\n",
		});
	});

	it("rejects with the failure of a write queued before it was called, once", async () => {
		const { backend, storage, a, held } = await heldLine("refused before\n");
		backend.refusing = "refused before";
		const queued = storage.drainQueued(a);
		held.release();
		await expect(queued).rejects.toThrow(`the store refused a write to ${a}`);
		await expect(storage.drainQueued(a)).resolves.toBeUndefined();
	});

	for (const next of ["drainQueued", "drain"] as const) {
		it(`leaves the failure of a write queued after it was called to the next ${next} of the path`, async () => {
			// If this regresses, a write that a flush did not wait for fails and no drain reports it: the session takes
			// its line for stored.
			const { backend, storage, a, writer, held } = await heldLine();
			const queued = storage.drainQueued(a);
			const later = backend.hold(a);
			backend.refusing = "refused later";
			writer.appendSync?.("refused later\n");
			held.release();
			await expect(queued).resolves.toBeUndefined();
			await until(() => later.waiting() > 0, "the later line reaching the backend");
			later.release();
			await until(() => backend.refused > 0, "the store refusing the later line");
			await nextTurn();
			// A write lands on another path, so the failure counts against its own path alone.
			await storage.writeTextAtomic("/sessions/b.jsonl", "b\n");
			await expect(next === "drain" ? storage.drain(a) : storage.drainQueued(a)).rejects.toThrow(
				`the store refused a write to ${a}`,
			);
			await expect(storage.drain(a)).resolves.toBeUndefined();
		});
	}

	it("leaves the failure of a write queued after it was called to the next drain when it fails while it still waits", async () => {
		// If this regresses, a flush takes the refusal of a write its session made after the flush began, and the drain
		// that owes it reports nothing: the session takes that write for stored.
		const { backend, storage } = await indexedStore();
		const a = "/sessions/a.jsonl";
		await storage.writeTextAtomic(a, "original\n");
		// An atomic write queued before the call reads its path back after its write failed, and waits there.
		const readBack = Promise.withResolvers<void>();
		let reading = false;
		const readFull = backend.readFull.bind(backend);
		backend.readFull = async path => {
			if (path === a) {
				reading = true;
				await readBack.promise;
			}
			return readFull(path);
		};
		backend.refusing = "refused";
		const older = storage.writeTextAtomic(a, "refused before\n").then(
			() => "stored",
			() => "failed",
		);
		await until(() => reading, "the older atomic write reading its path back");
		const queued = storage.drainQueued(a).then(
			() => "resolved",
			(error: Error) => error.message,
		);
		storage.writeTextSync(a, "refused later\n");
		await expect(storage.confirmWrites(a)).rejects.toThrow("the store refused a write");
		readBack.resolve();
		expect({ older: await older, queued: await queued }).toEqual({ older: "failed", queued: "resolved" });
		await expect(storage.drain(a)).rejects.toThrow(`the store refused a write to ${a}`);
		await expect(storage.drain(a)).resolves.toBeUndefined();
	});

	it("reports a refused write once when a write queued after it was called is skipped behind it", async () => {
		// If this regresses, a later drain reports a refusal that this one reported already: a session that stored the
		// refused entries again is told once more that they were refused.
		const { backend, storage, a, writer, held } = await heldLine("refused before\n");
		backend.refusing = "refused before";
		const queued = storage.drainQueued(a);
		// Queued after the call, behind the refused line: the store skips it with that line's failure.
		writer.appendSync?.("skipped\n");
		held.release();
		await expect(queued).rejects.toThrow(`the store refused a write to ${a}`);
		await storage.confirmWrites(a).catch(() => undefined);
		await nextTurn();
		await expect(storage.drain(a)).resolves.toBeUndefined();
		expect(backend.files.get(a)).toBe("a\n");
	});
});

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

	it("does not lose an entry appended after it began and then refused: a flush rejects until one stores it", async () => {
		// If this regresses, an entry a flush did not wait for is refused, and no later flush writes it again or reports it.
		const { backend, storage, session, file, stored } = await storedSession();
		// A store write ahead of the flush, which is not one of the session's appends.
		const initial = backend.hold(file);
		const external = storage.openWriter(file);
		external.appendSync?.("");
		await until(() => initial.waiting() > 0, "the store write reaching the backend");
		const drained = drainStarts(storage);
		const flushing = session.flush().then(
			() => "resolved",
			(error: Error) => error.message,
		);
		await drained;
		const later = backend.hold(file);
		backend.refusing = "the refused answer";
		session.appendMessage(assistant("the refused answer"));
		initial.release();
		await until(() => later.waiting() > 0, "the refused append reaching the backend");
		later.release();
		expect(await flushing).toContain("the store refused a write");
		await expect(session.flush()).rejects.toThrow("the store refused a write");
		expect(stored()).not.toContain("the refused answer");

		backend.refusing = undefined;
		await session.flush();
		expect(stored()).toContain("the refused answer");
		await external.close();
		await session.close();
	});

	it("resolves once the store took an entry that another flush sent again after a refusal, not before", async () => {
		// If this regresses, of two flushes that overlap, one returns once the other has sent a refused entry again,
		// before the store took it: its caller takes the entry for stored, and a reader of the file does not find it.
		const { backend, session, file, stored } = await storedSession();
		backend.refusing = "the retried answer";
		const first = backend.hold(file);
		session.appendMessage(assistant("the retried answer"));
		await until(() => first.waiting() > 0, "the append reaching the backend");
		const seen: Array<boolean | string> = [];
		const flushes = [session.flush(), session.flush()].map(flushing =>
			flushing.then(
				() => void seen.push(stored().includes("the retried answer")),
				(error: Error) => void seen.push(error.message),
			),
		);
		const retry = backend.hold(file);
		first.release();
		await until(() => retry.waiting() > 0, "the entry sent again reaching the backend");
		backend.refusing = undefined;
		const beforeTheStoreTookIt = [...seen];
		retry.release();
		await Promise.all(flushes);
		expect({ beforeTheStoreTookIt, seen }).toEqual({ beforeTheStoreTookIt: [], seen: [true, true] });
		await session.close();
	});

	it("ends with the refusal while other flushes keep sending the entry to a store that refuses it", async () => {
		// If this regresses, a flush waits for the store's answer to each new try of its entries: while other flushes
		// keep sending them to a store that refuses them, it does not end, and neither does its caller.
		const { backend, session, file, stored } = await storedSession();
		backend.refusing = "the refused answer";
		const held = backend.hold(file);
		session.appendMessage(assistant("the refused answer"));
		await until(() => held.waiting() > 0, "the append reaching the backend");
		let refusedWhenItEnded = 0;
		const flushing = session.flush().then(
			() => "resolved",
			(error: Error) => error.message,
		);
		void flushing.then(() => {
			refusedWhenItEnded = backend.refused;
		});
		held.release();
		let healing = true;
		let tries = 0;
		const healers = [0, 1, 2].map(async () => {
			while (healing && tries < 1_000) {
				tries++;
				await session.flush().catch(() => undefined);
			}
		});
		const ended = await settledAfterTurns(flushing);
		healing = false;
		await Promise.all(healers);
		expect({
			ended,
			outcome: await flushing,
			sentAgainWhileItWaited: refusedWhenItEnded > 1,
			stored: stored().includes("the refused answer"),
		}).toEqual({
			ended: true,
			outcome: expect.stringContaining("the store refused a write"),
			sentAgainWhileItWaited: true,
			stored: false,
		});
		const closing = session.close().catch(() => undefined);
		expect(await settledAfterTurns(closing)).toBe(true);
	});
});

describe("SessionManager.flushBeforeLeaving on a store that queues its writes", () => {
	it("waits for an entry appended while it waits, until nothing is queued on the session file", async () => {
		// If this regresses, a branch leaves the session while its last append can still be refused: the transcript left
		// behind lacks that entry, and nothing writes the session again to store it.
		const { backend, storage, session, file, stored } = await storedSession();
		// A store write ahead of the flush, which is not one of the session's appends.
		const initial = backend.hold(file);
		const external = storage.openWriter(file);
		external.appendSync?.("");
		await until(() => initial.waiting() > 0, "the store write reaching the backend");
		const drained = drainStarts(storage);
		let left = false;
		const leaving = session.flushBeforeLeaving().then(() => {
			left = true;
		});
		await drained;
		// An append once the flush began, whose confirmation the flush waits for, then one after that.
		const preceding = backend.hold(file);
		session.appendMessage(assistant("the preceding answer"));
		initial.release();
		await until(() => preceding.waiting() > 0, "the preceding append reaching the backend");
		await nextTurn();
		const late = backend.hold(file);
		session.appendMessage(assistant("the late answer"));
		preceding.release();
		try {
			await until(() => late.waiting() > 0, "the late append reaching the backend");
			expect(await settledAfterTurns(leaving)).toBe(false);
		} finally {
			late.release();
			await leaving;
			await external.close();
		}
		expect({ left, late: stored().includes("the late answer") }).toEqual({ left: true, late: true });
		await session.close();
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

/** A real {@link AgentSession} over `session`, for what it does to the session file before a fork reads it. */
function agentSessionOver(session: SessionManager): AgentSession {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
	return new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [] },
			streamFn: createMockModel({ handler: () => ({ content: ["ok"] }) }).stream,
		}),
		sessionManager: session,
		settings: Settings.isolated({ "compaction.enabled": false }),
		modelRegistry: new ModelRegistry(createInMemoryAuthStorage(), path.join(os.tmpdir(), "omp-flush-own-queue.yml")),
	});
}

/**
 * The `/fork pane` command over `session` in tmux. Its launch records `stored()` in `launched.text`, as the new
 * terminal's process reads the session: the stored bytes only, not this process's queue.
 */
function forkCommand(session: SessionManager, agentSession: AgentSession, stored: () => string) {
	const launched: { text?: string } = {};
	const showError = vi.fn();
	const ctx = {
		session: {
			isStreaming: false,
			sessionId: session.getSessionId(),
			agent: {},
			model: { provider: "provider", id: "model" },
			configuredThinkingLevel: () => undefined,
			flushToDisk: () => agentSession.flushToDisk(),
		},
		sessionManager: session,
		settings: { getAgentDir: () => "/scratch", getConfigFiles: () => [] },
		showHookConfirm: vi.fn(async () => true),
		showStatus: vi.fn(),
		showWarning: vi.fn(),
		showError,
	} as unknown as InteractiveModeContext;
	const controller = new CommandController(ctx, {
		classifyMultiplexer: () => "tmux",
		environment: () => ({ TMUX: "server,1,0", TMUX_PANE: "%1" }),
		resolveCliEntryCmd: () => ["omp-entry"],
		getActiveProfile: () => undefined,
		argv: () => [],
		launchTerminal: async request => {
			launched.text = stored();
			return { multiplexer: request.multiplexer, placement: request.placement };
		},
	});
	return { run: () => controller.handleForkCommand("pane"), launched, showError };
}

describe("a fork into another terminal on a store that queues its writes", () => {
	it("launches the fork once the entry recorded while its flush waited is stored", async () => {
		// If this regresses, the new terminal's process reads the session file before an entry the session recorded
		// during the flush is stored, and starts without it: it reads stored bytes, not this process's queue.
		const { backend, storage, session, file, stored } = await storedSession();
		const agentSession = agentSessionOver(session);
		// A store write ahead of the flush, which is not one of the session's appends.
		const initial = backend.hold(file);
		const external = storage.openWriter(file);
		external.appendSync?.("");
		await until(() => initial.waiting() > 0, "the store write reaching the backend");
		const drained = drainStarts(storage);
		const fork = forkCommand(session, agentSession, stored);
		const command = fork.run();
		await drained;
		// An append once the flush began, whose confirmation the flush waits for, then one after that.
		const preceding = backend.hold(file);
		session.appendMessage(assistant("the preceding answer"));
		initial.release();
		await until(() => preceding.waiting() > 0, "the preceding append reaching the backend");
		await nextTurn();
		const late = backend.hold(file);
		session.appendMessage(assistant("the late answer"));
		preceding.release();
		try {
			await until(() => late.waiting() > 0, "the late append reaching the backend");
			await settledAfterTurns(command);
			expect(fork.launched.text).toBeUndefined();
		} finally {
			late.release();
			await command;
			await external.close();
			await agentSession.dispose();
		}
		expect({ errors: fork.showError.mock.calls, late: fork.launched.text?.includes("the late answer") }).toEqual({
			errors: [],
			late: true,
		});
	});

	it("launches the fork with an entry that another flush sent again after the store refused it", async () => {
		// If this regresses, the fork's flush returns once another flush of the session has sent a refused entry again,
		// before the store took it: the new terminal's process reads the file without that entry and keeps it so.
		const { backend, session, file, stored } = await storedSession();
		const agentSession = agentSessionOver(session);
		backend.refusing = "the retried answer";
		const first = backend.hold(file);
		session.appendMessage(assistant("the retried answer"));
		await until(() => first.waiting() > 0, "the append reaching the backend");
		// Another flush of the session runs at the same time, as a kept background result's does.
		const flush = vi.spyOn(session, "flush");
		const other = session.flush().catch(() => undefined);
		const fork = forkCommand(session, agentSession, stored);
		const command = fork.run();
		await until(() => flush.mock.calls.some(([options]) => options?.untilIdle), "the fork's flush");
		const retry = backend.hold(file);
		first.release();
		try {
			await until(() => retry.waiting() > 0, "the entry sent again reaching the backend");
			backend.refusing = undefined;
		} finally {
			retry.release();
			await Promise.all([command, other]);
			await agentSession.dispose();
		}
		expect({ errors: fork.showError.mock.calls, entry: fork.launched.text?.includes("the retried answer") }).toEqual({
			errors: [],
			entry: true,
		});
	});
});

/** The lease the PostgreSQL case claims twice, at two paths whose names carry it. */
const LEASE = "01a1f000-0000-7000-8000-0000000000f1";

describe.skipIf(!POSTGRES_URL)("SqlSessionStorage.drainQueued during two releases of one lease (postgres)", () => {
	it("waits for every claim release in flight that fences its path when it is called, as drain(path) does", async () => {
		// If this regresses, the drain takes the release that named its path and misses a later release of the same
		// lease, begun under another path, which still holds the lease's row: a flush returns while that release runs.
		await using db = await openLeaseDb("postgres", POSTGRES_URL ?? "");
		let gate: GatedClient | undefined;
		const leaseDelete = new RegExp(
			`^DELETE FROM (?:"[^"]+"\\.)?${db.leaseTable} WHERE session_id = .* AND holder = `,
		);
		const store = await db.open({
			lease: STILL,
			wrap: client => {
				gate = gatedClient(client, leaseDelete, "before");
				return gate.client;
			},
		});
		if (!gate) throw new Error("the store's client was not gated");
		const name = `2026-11-17T00-00-00-000Z_${LEASE}.jsonl`;
		const file = path.join(db.dir.path(), "sessions", "-project-", name);
		const other = path.join(db.dir.path(), "sessions", "-other-", name);
		const releaseFirst = await store.acquireSessionClaim?.(LEASE, file);
		expect(typeof releaseFirst).toBe("function");
		await store.writeText(file, transcript(LEASE, "first"));
		await store.drain();
		// The first claim's release holds at the delete of the lease's row.
		gate.close();
		releaseFirst?.();
		await gate.paused();
		// A second claim of the lease at another path, given up at once: its release runs after the first one and
		// fences that path alone.
		const releaseSecond = store.claimSession?.(LEASE, other);
		expect(typeof releaseSecond).toBe("function");
		releaseSecond?.();
		const settled: string[] = [];
		const queued = store.drainQueued(file).then(() => settled.push("drainQueued"));
		const all = store.drain(file).then(() => settled.push("drain"));
		// The first release goes on, and the second holds at its own delete.
		gate.open();
		gate.close();
		try {
			await gate.paused();
			expect(await settledAfterTurns(queued)).toBe(false);
			expect(settled).toEqual([]);
		} finally {
			gate.open();
			await Promise.all([queued, all]);
		}
		expect(settled.sort()).toEqual(["drain", "drainQueued"]);
	}, 30_000);
});
