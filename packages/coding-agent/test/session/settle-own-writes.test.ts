/**
 * A session waits for its own writes, never for another session's, before the long synchronous steps of a start and of
 * a request that keeps a stored prompt; a new session has nothing to read at its start and waits for none. On a store
 * that serves many busy sessions over a few connections there is seldom a moment with no write pending anywhere: a
 * start or a request that waited for one stood until it came, and all that waited were let go together. Here one
 * session's append never settles while another session starts, is revived, or sends a request, and while a message or a
 * kill meets an agent's park.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	IndexedSessionStorage,
	type SessionStorageIndexEntry,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	defaultSessionStorage,
	setDefaultSessionStorage,
	storeUnavailable,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import {
	createAssistantMessage,
	createInMemoryAuthStorage,
	personalityOverlay,
	RELOAD_CALLS,
	reloadOverlay,
} from "../helpers/agent-session-setup";
import { answer, gatewayModelsYml, gatewaySessionOptions, mockGatewayFetch } from "../helpers/anthropic-gateway";
import { localSession } from "../helpers/local-session";
import { MemoryBackend } from "../helpers/memory-session-backend";
import { openReviveEnv, type ReviveEnv, taskSpawn } from "../task/revive-harness";

/** The longest random wait of a body that follows an outage (`READ_BACK_SPREAD_MS` of session-manager.ts). */
const READ_BACK_SPREAD_MS = 3000;
/** How long a step that must not wait may take before the case fails: a bound for the failure alone. */
const STUCK_MS = 10_000;

/**
 * A {@link MemoryBackend} whose writes to one path wait until they are let go. It lists what it holds and reads
 * slices of it, as a start and a revive load the index and read a transcript's head.
 */
class HeldWritesBackend extends MemoryBackend {
	#held: string | undefined;
	#gate = Promise.withResolvers<void>();
	#reached = Promise.withResolvers<void>();
	/** Writes that wait now. */
	waiting = 0;
	/** The backend takes no whole write, as a store that is away. */
	away = false;

	/** Holds the writes to `path` from now on; resolves once one waits. */
	hold(path: string): Promise<void> {
		this.#held = path;
		this.#gate = Promise.withResolvers<void>();
		this.#reached = Promise.withResolvers<void>();
		return this.#reached.promise;
	}

	release(): void {
		this.#held = undefined;
		this.#gate.resolve();
	}

	override async loadIndex(): Promise<SessionStorageIndexEntry[]> {
		return [...this.sessions].map(([path, text]) => ({ path, size: Buffer.byteLength(text), mtimeMs: 0 }));
	}

	override async readSlices(
		path: string,
		prefixBytes: number,
		suffixBytes: number,
	): Promise<[string, string, undefined]> {
		const bytes = Buffer.from(this.sessions.get(path) ?? "");
		return [
			bytes.subarray(0, prefixBytes).toString(),
			bytes.subarray(Math.max(0, bytes.length - suffixBytes)).toString(),
			undefined,
		];
	}

	override async writeFull(path: string, content: string): Promise<void> {
		if (this.away) throw storeUnavailable("the store is away");
		await this.#passes(path);
		await super.writeFull(path, content);
	}

	override async append(path: string, line: string): Promise<void> {
		await this.#passes(path);
		await super.append(path, line);
	}

	async #passes(path: string): Promise<void> {
		if (path !== this.#held) return;
		this.waiting++;
		this.#reached.resolve();
		await this.#gate.promise;
		this.waiting--;
	}
}

const cleanups: Array<() => unknown> = [];
let store: HeldWritesBackend | undefined;

afterEach(async () => {
	// First: disposing a session waits until the whole store has no write pending.
	store?.release();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.restoreAllMocks();
});

async function openStore(): Promise<{ backend: HeldWritesBackend; storage: IndexedSessionStorage; dir: TempDir }> {
	const dir = TempDir.createSync("@omp-settle-own-writes-");
	cleanups.push(() => dir.remove());
	const backend = new HeldWritesBackend();
	store = backend;
	const storage = new IndexedSessionStorage(backend);
	await storage.refresh();
	return { backend, storage, dir };
}

/** A stored session in `dir` with one answered turn. */
async function storedSession(storage: IndexedSessionStorage, dir: string): Promise<SessionManager> {
	const manager = SessionManager.create(dir, `${dir}/sessions`, storage, { suppressBreadcrumb: true });
	manager.appendMessage({ role: "user", content: "earlier question", timestamp: Date.now() });
	manager.appendMessage(createAssistantMessage("earlier answer"));
	await manager.flush();
	return manager;
}

/** Makes an append of `manager`'s wait in the store until the test ends, or until the backend lets it go. */
async function leaveAppendOpen(backend: HeldWritesBackend, manager: SessionManager): Promise<void> {
	const file = manager.getSessionFile();
	if (!file) throw new Error("Expected a session file");
	const waits = backend.hold(file);
	manager.appendCustomEntry("open-write", {});
	await waits;
}

/** An agent on `storage` that answered its task and is idle, as its idle TTL finds it. */
async function idleAgent(
	storage: IndexedSessionStorage,
): Promise<{ env: ReviveEnv; id: string; session: AgentSession }> {
	const previous = defaultSessionStorage();
	setDefaultSessionStorage(storage);
	cleanups.push(() => setDefaultSessionStorage(previous));
	const env = await openReviveEnv();
	cleanups.push(() => env.close());
	const { id } = await env.spawn(taskSpawn(env, env.createLiveParent().toolSession, "Idle"));
	return { env, id, session: localSession(AgentRegistry.global().get(id)?.session) };
}

/** Runs `meanwhile` once a park has `session` write what it owes, the last wait before the park commits. */
function atOwedWrite<T>(session: AgentSession, meanwhile: () => Promise<T>): Promise<T> {
	const { promise, resolve } = Promise.withResolvers<T>();
	const writeOwed = session.writeOwedTranscript.bind(session);
	vi.spyOn(session, "writeOwedTranscript").mockImplementationOnce(() => {
		const written = writeOwed();
		resolve(meanwhile());
		return written;
	});
	return promise;
}

interface Gateway {
	requests: unknown[];
	/** An AgentSession on `sessionManager`, as a process builds one. */
	start(sessionManager: SessionManager): Promise<AgentSession>;
	/** Changes a setting the prompt renders, which the running `session` holds back while its cached prefix lives. */
	changePersonality(session: AgentSession): Promise<void>;
}

async function openGateway(dir: TempDir): Promise<Gateway> {
	await Bun.write(dir.join("models.yml"), gatewayModelsYml());
	const overlay = dir.join("overlay.yml");
	await Bun.write(overlay, "providers:\n  cacheRetention: long\n");
	const settings = await Settings.loadIsolated({ cwd: dir.path(), agentDir: dir.path(), configFiles: [overlay] });
	const { requests } = mockGatewayFetch(turn => answer(turn, { cacheWriteTokens: 100 }));
	const authStorage = createInMemoryAuthStorage();
	cleanups.push(() => authStorage.close());
	const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
	const model = modelRegistry.find("anthropic", "claude-opus-5-5");
	if (!model) throw new Error("Expected the gateway's claude-opus-5-5");
	return {
		requests,
		async start(sessionManager) {
			const { session } = await createAgentSession({
				...gatewaySessionOptions(dir),
				sessionManager,
				authStorage,
				modelRegistry,
				settings,
				model,
				toolNames: ["read"],
				contextFiles: [],
				skills: [],
			});
			cleanups.push(() => session.dispose());
			return session;
		},
		changePersonality: session =>
			reloadOverlay({ session, settings, overlay }, personalityOverlay("pragmatic"), RELOAD_CALLS),
	};
}

describe("while another session's write never settles", () => {
	it("a new session is built and sends its first request", async () => {
		const { backend, storage, dir } = await openStore();
		const gateway = await openGateway(dir);
		await leaveAppendOpen(backend, await storedSession(storage, dir.path()));

		const started = gateway.start(
			SessionManager.create(dir.path(), dir.join("sessions"), storage, { suppressBreadcrumb: true }),
		);
		const session = await withTimeout(started, STUCK_MS, "The new session waited for the other session's write");
		await withTimeout(session.prompt("first"), STUCK_MS, "The first prompt waited for the other session's write");

		expect(gateway.requests).toHaveLength(1);
		expect(backend.waiting).toBe(1);
	}, 30_000);

	it("a parked subagent is revived by a message and answers it", async () => {
		const { backend, storage, dir } = await openStore();
		const { env, id } = await idleAgent(storage);
		await env.park(id);
		await leaveAppendOpen(backend, await storedSession(storage, dir.path()));

		const sent = await withTimeout(env.ircSend(id), STUCK_MS, "The revive waited for the other session's write");

		expect(sent.receipt.outcome).toBe("revived");
		expect(sent.request).toBeDefined();
		expect(backend.waiting).toBe(1);
	}, 30_000);

	it("a message that meets a park before it commits gets the live session", async () => {
		const { backend, storage, dir } = await openStore();
		const { env, id, session } = await idleAgent(storage);
		await leaveAppendOpen(backend, await storedSession(storage, dir.path()));

		const reached = atOwedWrite(session, () => env.lifecycle.ensureLive(id));
		void env.park(id);

		expect(await withTimeout(reached, STUCK_MS, "The message waited for the other session's write")).toBe(session);
		expect(AgentRegistry.global().get(id)?.status).toBe("idle");
		expect(backend.waiting).toBe(1);
	}, 30_000);

	it("a kill that meets a park before it commits begins to close the session", async () => {
		const { backend, storage, dir } = await openStore();
		const { env, id, session } = await idleAgent(storage);
		await leaveAppendOpen(backend, await storedSession(storage, dir.path()));
		const closing = Promise.withResolvers<void>();
		const dispose = session.dispose.bind(session);
		vi.spyOn(session, "dispose").mockImplementation((...args) => {
			closing.resolve();
			return dispose(...args);
		});

		const killed = atOwedWrite(session, () => env.kill(id));
		void env.park(id);

		await withTimeout(closing.promise, STUCK_MS, "The kill waited for the other session's write");
		expect(backend.waiting).toBe(1);
		backend.release();
		await killed;
		expect(AgentRegistry.global().get(id)?.status).toBe("aborted");
	}, 30_000);

	it("a session that withholds a prompt change sends its next request", async () => {
		const { backend, storage, dir } = await openStore();
		const gateway = await openGateway(dir);
		const session = await gateway.start(
			SessionManager.create(dir.path(), dir.join("sessions"), storage, { suppressBreadcrumb: true }),
		);
		await session.prompt("first");
		await gateway.changePersonality(session);
		await leaveAppendOpen(backend, await storedSession(storage, dir.path()));

		await withTimeout(session.prompt("second"), STUCK_MS, "The request waited for the other session's write");

		expect(gateway.requests).toHaveLength(2);
		// The change was withheld: the request carries its notice.
		expect(JSON.stringify(gateway.requests[1])).toContain("The change is held");
		expect(backend.waiting).toBe(1);
	}, 30_000);
});

describe("while the session's own write is open", () => {
	/**
	 * Runs `step` with an own append of `manager` open, and lets the append go once `step` waits for it, or has ended
	 * without waiting. Answers whether the append was stored by the time `step` went on past that wait.
	 */
	async function storedBeforeStep(
		backend: HeldWritesBackend,
		manager: SessionManager,
		step: () => Promise<unknown>,
	): Promise<boolean> {
		await leaveAppendOpen(backend, manager);
		const file = manager.getSessionFile() ?? "";
		const stored = () => backend.sessions.get(file)?.includes("open-write") === true;
		const waited = Promise.withResolvers<boolean>();
		const settle = manager.settleOwnWrites.bind(manager);
		vi.spyOn(manager, "settleOwnWrites").mockImplementationOnce(async () => {
			const settled = settle();
			setImmediate(() => backend.release());
			await settled;
			waited.resolve(stored());
		});
		const done = step().then(() => false);
		const answer = await Promise.race([waited.promise, done]);
		backend.release();
		await done;
		return answer;
	}

	it("a session is built only once it is stored", async () => {
		const { backend, storage, dir } = await openStore();
		const gateway = await openGateway(dir);
		const manager = await storedSession(storage, dir.path());

		expect(await storedBeforeStep(backend, manager, () => gateway.start(manager))).toBe(true);
	}, 30_000);

	it("a session whose leaf stands before its first entry is built only once it is stored", async () => {
		const { backend, storage, dir } = await openStore();
		const gateway = await openGateway(dir);
		const manager = await storedSession(storage, dir.path());

		const stored = await storedBeforeStep(backend, manager, () => {
			manager.resetLeaf();
			return gateway.start(manager);
		});

		expect(stored).toBe(true);
	}, 30_000);

	it("a new session is built without waiting for it", async () => {
		const { backend, storage, dir } = await openStore();
		const gateway = await openGateway(dir);
		const manager = SessionManager.create(dir.path(), dir.join("sessions"), storage, { suppressBreadcrumb: true });
		await manager.ensureOnDisk();
		const firstWrite = backend.hold(manager.getSessionFile() ?? "");

		await withTimeout(gateway.start(manager), STUCK_MS, "The new session waited for its own first write");

		await firstWrite;
		expect(backend.waiting).toBe(1);
	}, 30_000);

	it("a request that withholds a prompt change goes on only once it is stored", async () => {
		const { backend, storage, dir } = await openStore();
		const gateway = await openGateway(dir);
		const manager = SessionManager.create(dir.path(), dir.join("sessions"), storage, { suppressBreadcrumb: true });
		const session = await gateway.start(manager);
		await session.prompt("first");
		await gateway.changePersonality(session);

		expect(await storedBeforeStep(backend, manager, () => session.prompt("second"))).toBe(true);
		expect(gateway.requests).toHaveLength(2);
	}, 30_000);

	// The first write of a session is a whole one that the storage only queues: no append's confirmation tells of it.
	it.each([
		["settleOwnWrites()", (manager: SessionManager) => manager.settleOwnWrites()],
		["flush() for the own writes", (manager: SessionManager) => manager.flush({ ownWrites: true })],
	] as const)("%s waits for a whole write that is queued", async (_name, settle) => {
		const { backend, storage, dir } = await openStore();
		const manager = SessionManager.create(dir.path(), dir.join("sessions"), storage, { suppressBreadcrumb: true });
		const file = manager.getSessionFile() ?? "";
		const waits = backend.hold(file);
		manager.appendMessage({ role: "user", content: "first question", timestamp: Date.now() });
		manager.appendMessage(createAssistantMessage("first answer"));
		await waits;
		expect(backend.sessions.has(file)).toBe(false);

		const storedOnceSettled = settle(manager).then(() => backend.sessions.has(file));
		setImmediate(() => backend.release());

		expect(await storedOnceSettled).toBe(true);
	});

	it("a park lets the session go only once it is stored", async () => {
		const { backend, storage } = await openStore();
		const { env, id, session } = await idleAgent(storage);
		const file = session.sessionManager.getSessionFile() ?? "";
		await leaveAppendOpen(backend, session.sessionManager);
		let storedAtDispose: boolean | undefined;
		const dispose = session.dispose.bind(session);
		vi.spyOn(session, "dispose").mockImplementation((...args) => {
			storedAtDispose ??= backend.sessions.get(file)?.includes("open-write");
			return dispose(...args);
		});

		void atOwedWrite(session, async () => {
			setImmediate(() => backend.release());
		});
		await env.park(id);

		expect(storedAtDispose).toBe(true);
		expect(AgentRegistry.global().get(id)?.status).toBe("parked");
	}, 30_000);
});

it("an edit that waits at random after an outage goes at once for a step that waits for it", async () => {
	const { backend, storage, dir } = await openStore();
	const manager = await storedSession(storage, dir.path());
	const stored = () => backend.sessions.get(manager.getSessionFile() ?? "") ?? "";
	backend.away = true;
	for (const entry of manager.getEntries()) {
		if (entry.type === "message" && entry.message.role === "user") entry.message.content = "edited question";
	}
	await expect(manager.rewriteEntries()).rejects.toThrow("the store is away");
	backend.away = false;

	// The random wait never ends by itself here.
	const spread = Promise.withResolvers<void>();
	const schedule = globalThis.setTimeout;
	vi.spyOn(Math, "random").mockReturnValue(0.99);
	vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, delay?: number, ...args: unknown[]) => {
		if (delay !== 0.99 * READ_BACK_SPREAD_MS) return schedule(run, delay, ...args);
		spread.resolve();
		return schedule(() => {}, 0);
	}) as typeof setTimeout);
	manager.appendCustomEntry("lands-after-the-outage", {});
	await withTimeout(spread.promise, STUCK_MS, "The entry that landed queued no body");
	expect(stored()).toContain("lands-after-the-outage");
	expect(stored()).not.toContain("edited question");

	await withTimeout(manager.settleOwnWrites(), STUCK_MS, "The step sat out the random wait");

	expect(stored()).toContain("edited question");
}, 30_000);
