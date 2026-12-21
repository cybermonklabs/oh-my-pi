/**
 * A session's disposal seals its session manager before the final close, and a close still writes the rewrite the
 * session owes for a change no append carries (an in-place edit whose rewrite the store refused). Through
 * `AgentSession.dispose()` and through the idle-TTL park of an adopted subagent, the edit reaches the file; when the
 * close's own write of it fails too, `dispose()` rejects with that failure. A park writes what the session owes before
 * it disposes it: a write the store refuses keeps the agent live, with the failure on its record, until a later idle
 * TTL parks it. A release that the user or the parent asked for rethrows a failed dispose to them; any other release
 * records it on the agent and logs it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { PARK_OWED_REWRITE_READ, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type WriteTextAtomicOptions } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { assistant } from "../helpers/refusing-session-stores";

/** File storage whose next `failures` whole publishes fail as a full disk fails them. */
class FailingPublishes extends FileSessionStorage {
	failures = 0;

	override async writeLinesAtomic(fpath: string, lines: Iterable<string>, options?: WriteTextAtomicOptions) {
		if (this.failures > 0) {
			this.failures--;
			throw Object.assign(new Error("ENOSPC: synthetic publish failure"), { code: "ENOSPC" });
		}
		await super.writeLinesAtomic(fpath, lines, options);
	}
}

const EDITED = "the stored answer, edited in place";

describe("a session disposed while it owes the rewrite of an in-place edit", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;

	beforeEach(() => {
		tempDir = TempDir.createSync("@omp-dispose-owed-rewrite-");
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "runtime-key");
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		authStorage.close();
		AsyncJobManager.resetForTests();
		tempDir.removeSync();
	});

	/**
	 * A session whose file holds a question and its answer, with the answer then edited in place and the rewrite of
	 * that edit refused by the store: the edit is owed, and only a whole write carries it.
	 */
	async function owingSession(
		agentId: string,
	): Promise<{ session: AgentSession; storage: FailingPublishes; file: string }> {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("expected bundled model");
		const storage = new FailingPublishes();
		const sessionManager = SessionManager.create(tempDir.path(), tempDir.join("sessions"), storage);
		sessionManager.appendMessage({ role: "user", content: "the question", timestamp: Date.now() });
		const answer = sessionManager.appendMessage(assistant("the stored answer"));
		await sessionManager.flush();
		const file = sessionManager.getSessionFile();
		if (!file) throw new Error("expected a session file");
		sessionManager.updateEntryBody(answer, entry => {
			if (entry.type === "message" && entry.message.role === "assistant") {
				entry.message.content = [{ type: "text", text: EDITED }];
			}
		});
		storage.failures = 1;
		await expect(sessionManager.rewriteEntries()).rejects.toThrow("ENOSPC");
		expect(sessionManager.captureState().owedNothing).toBe(false);
		expect(fs.readFileSync(file, "utf8")).not.toContain(EDITED);
		const session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["test"], tools: [] } }),
			sessionManager,
			settings: Settings.isolated(),
			modelRegistry: new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml")),
			agentId,
		});
		return { session, storage, file };
	}

	it("writes the edit through AgentSession.dispose(), which seals the manager before its close", async () => {
		const { session, file } = await owingSession("Main");

		await expect(session.dispose()).resolves.toBeUndefined();

		expect(fs.readFileSync(file, "utf8")).toContain(EDITED);
	});

	it("writes the edit through the idle-TTL park of an adopted subagent", async () => {
		const id = "0-OwedSub";
		const { session, file } = await owingSession(id);
		const registry = AgentRegistry.global();
		registry.register({ id, displayName: "task", kind: "sub", session, sessionFile: file, status: "idle" });
		const parked = Promise.withResolvers<void>();
		const unsubscribe = registry.onChange(event => {
			if (event.type === "status_changed" && event.ref.id === id && event.ref.status === "parked") parked.resolve();
		});
		try {
			AgentLifecycleManager.global().adopt(id, { idleTtlMs: 5 });
			await parked.promise;
			// The park in flight settles once its dispose did.
			await AgentLifecycleManager.global().park(id);
		} finally {
			unsubscribe();
		}

		expect(fs.readFileSync(file, "utf8")).toContain(EDITED);
	});

	it("rejects AgentSession.dispose() when the close's own write of the edit fails too", async () => {
		const { session, storage, file } = await owingSession("Main");
		storage.failures = 1;

		await expect(session.dispose()).rejects.toThrow("ENOSPC");

		expect(fs.readFileSync(file, "utf8")).not.toContain(EDITED);
	});

	it("keeps an adopted subagent whose park cannot write what it owes live, with the failure on its record, and parks it at a later idle TTL once the store writes again", async () => {
		const id = "0-OwedSub";
		const { session, storage, file } = await owingSession(id);
		const registry = AgentRegistry.global();
		const ref = registry.register({
			id,
			displayName: "task",
			kind: "sub",
			session,
			sessionFile: file,
			status: "idle",
		});
		const failed = Promise.withResolvers<void>();
		const parked = Promise.withResolvers<void>();
		const unsubscribe = registry.onChange(event => {
			if (event.ref.id !== id) return;
			if (event.ref.parkError !== undefined) failed.resolve();
			if (event.type === "status_changed" && event.ref.status === "parked") parked.resolve();
		});
		// The store refuses the park's first write of the owed rewrite, then writes again.
		storage.failures = 1;
		let afterFailure: Record<string, unknown> = {};
		try {
			AgentLifecycleManager.global().adopt(id, { idleTtlMs: 5 });
			await failed.promise;
			afterFailure = {
				status: ref.status,
				live: ref.session === session,
				parkError: ref.parkError,
				edited: fs.readFileSync(file, "utf8").includes(EDITED),
			};
			await parked.promise;
			await AgentLifecycleManager.global().park(id);
		} finally {
			unsubscribe();
		}

		expect({
			afterFailure,
			afterPark: {
				status: ref.status,
				parkError: ref.parkError,
				edited: fs.readFileSync(file, "utf8").includes(EDITED),
			},
		}).toEqual({
			afterFailure: { status: "idle", live: true, parkError: expect.stringContaining("ENOSPC"), edited: false },
			afterPark: { status: "parked", parkError: undefined, edited: true },
		});
	});

	it("ends an agent the user or the parent kills when its dispose fails, and rethrows the failure to that caller", async () => {
		const id = "0-KilledSub";
		const { session, storage, file } = await owingSession(id);
		const registry = AgentRegistry.global();
		const ref = registry.register({
			id,
			displayName: "task",
			kind: "sub",
			session,
			sessionFile: file,
			status: "idle",
		});
		AgentLifecycleManager.global().adopt(id, { idleTtlMs: 0 });
		storage.failures = 1;

		const release = AgentLifecycleManager.global().release(id, ref, { tombstone: true, rethrowDisposeFailure: true });

		await expect(release).rejects.toThrow("ENOSPC");
		expect({ status: ref.status, live: ref.session, parkError: ref.parkError }).toEqual({
			status: "aborted",
			live: null,
			parkError: undefined,
		});
	});

	it("ends an agent a release nobody waits on ends when its dispose fails, with the failure on its record and in the error log", async () => {
		const id = "0-ReleasedSub";
		const { session, storage, file } = await owingSession(id);
		const registry = AgentRegistry.global();
		const ref = registry.register({
			id,
			displayName: "task",
			kind: "sub",
			session,
			sessionFile: file,
			status: "idle",
		});
		AgentLifecycleManager.global().adopt(id, { idleTtlMs: 0 });
		storage.failures = 1;
		const errors = vi.spyOn(logger, "error");

		const released = await AgentLifecycleManager.global().release(id, ref, { tombstone: true });

		expect({
			released,
			status: ref.status,
			live: ref.session,
			parkError: ref.parkError,
			logged: errors.mock.calls.some(
				([message]) => message === "AgentLifecycleManager.release: session dispose failed",
			),
		}).toEqual({
			released: true,
			status: "aborted",
			live: null,
			parkError: expect.stringContaining("ENOSPC"),
			logged: true,
		});
	});
});

describe("the park of a kept-alive subagent reopened from its newest compaction", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;

	beforeEach(() => {
		tempDir = TempDir.createSync("@omp-park-partial-session-");
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "runtime-key");
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		authStorage.close();
		AsyncJobManager.resetForTests();
		tempDir.removeSync();
	});

	async function waitFor(check: () => boolean, timeoutMs = 10_000): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		while (!check()) {
			if (Date.now() > deadline) throw new Error("condition not met in time");
			await Bun.sleep(5);
		}
	}

	/** The ids of the message entries the transcript at `file` holds, in file order. */
	function storedMessageIds(file: string): unknown[] {
		return fs
			.readFileSync(file, "utf8")
			.trimEnd()
			.split("\n")
			.map((line): { type?: unknown; id?: unknown } => JSON.parse(line))
			.filter(record => record.type === "message")
			.map(record => record.id);
	}

	/**
	 * A subagent `id` registered and idle whose session is read from its newest compaction's cut on, as a revive opens
	 * a transcript past the size a resume reads whole. Returns the ids of the messages its transcript holds.
	 */
	async function reopenedFromCompaction(id: string) {
		const writer = SessionManager.create(tempDir.path(), tempDir.join("sessions"), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		writer.appendMessage({ role: "user", content: "the first request", timestamp: Date.now() });
		await writer.ensureOnDisk();
		const file = writer.getSessionFile();
		if (!file) throw new Error("expected a session file");
		const padded: string[] = [];
		for (let n = 0; fs.statSync(file).size < 1100 * 1024; n++) {
			padded.push(
				writer.appendMessage(
					n % 2 === 0
						? { role: "user", content: `request ${n} ${"r".repeat(3800)}`, timestamp: Date.now() }
						: assistant(`answer ${n} ${"a".repeat(3700)}`),
				),
			);
		}
		writer.appendCompaction("summary", undefined, padded.at(-10)!, 1000);
		writer.appendMessage({ role: "user", content: "the last request", timestamp: Date.now() });
		writer.appendMessage(assistant("the last answer"));
		await writer.close();

		const storage = new FileSessionStorage();
		const sessionManager = await SessionManager.open(file, tempDir.path(), storage, { suppressBreadcrumb: true });
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("expected bundled model");
		const session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["test"], tools: [] } }),
			sessionManager,
			settings: Settings.isolated(),
			modelRegistry: new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml")),
			agentId: id,
		});
		const ref = AgentRegistry.global().register({
			id,
			displayName: "task",
			kind: "sub",
			session,
			sessionFile: file,
			status: "idle",
		});
		return { ref, sessionManager, storage, file, messages: storedMessageIds(file) };
	}

	/** Adopt `id` with a short idle timeout and wait until that timeout's park is over, or has failed. */
	async function parkAtIdleTimeout(id: string): Promise<void> {
		AgentLifecycleManager.global().adopt(id, { idleTtlMs: 5 });
		const ref = AgentRegistry.global().get(id);
		await waitFor(() => ref?.status === "parked" || ref?.parkError !== undefined);
		await AgentLifecycleManager.global().park(id);
	}

	it("parks it with no park failure, reading nothing before the cut, when it owes nothing", async () => {
		const id = "0-Reopened";
		const { ref, sessionManager } = await reopenedFromCompaction(id);
		const historyLoaded = sessionManager.isHistoryLoaded();
		const historyLoads = SessionManager.transcriptLoads.history;

		await parkAtIdleTimeout(id);

		expect({
			historyLoaded,
			status: ref.status,
			parkError: ref.parkError,
			historyLoads: SessionManager.transcriptLoads.history - historyLoads,
		}).toEqual({ historyLoaded: false, status: "parked", parkError: undefined, historyLoads: 0 });
	});

	it("writes whole a change it owes, reading the entries before the cut once, counted, and parks it", async () => {
		const id = "0-ReopenedOwing";
		const { ref, sessionManager, storage, file, messages } = await reopenedFromCompaction(id);
		// The header change owes a whole rewrite, which reads the entries before the cut first; that read fails once.
		const readChunks = storage.readChunks.bind(storage);
		let failNext = true;
		vi.spyOn(storage, "readChunks").mockImplementation(((...args: Parameters<typeof readChunks>) => {
			if (failNext) {
				failNext = false;
				throw new Error("EIO: i/o error, read");
			}
			return readChunks(...args);
		}) as typeof readChunks);
		await expect(sessionManager.setTaskPromptCacheKey("task-key")).rejects.toThrow();
		const owing = { historyLoaded: sessionManager.isHistoryLoaded(), owed: sessionManager.closeOwesRewrite() };
		const reads = SessionManager.historyFallbacks[PARK_OWED_REWRITE_READ] ?? 0;

		await parkAtIdleTimeout(id);
		const records: Array<{ type?: unknown }> = fs
			.readFileSync(file, "utf8")
			.trimEnd()
			.split("\n")
			.map(line => JSON.parse(line));

		expect({
			owing,
			status: ref.status,
			parkError: ref.parkError,
			reads: (SessionManager.historyFallbacks[PARK_OWED_REWRITE_READ] ?? 0) - reads,
			header: records.find(record => record.type === "session"),
			messages: storedMessageIds(file),
		}).toEqual({
			owing: { historyLoaded: false, owed: true },
			status: "parked",
			parkError: undefined,
			reads: 1,
			header: expect.objectContaining({ taskPromptCacheKey: "task-key" }),
			messages,
		});
	});
});
