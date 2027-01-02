/**
 * A session store reads a transcript only after the writes it queued for it have landed, and a `history://` read
 * lists the caller's agents from the store before it finds one, so a store that holds a write (a busy store, a refused
 * write tried again) held the read with it. Under `timeout 15 cp history://<id> out.txt` the caller's timeout ended
 * the read first: no file, no text. The store here is the SQL store's base class over a memory backend whose writes
 * to chosen transcripts wait until the case lets them go.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InternalUrlRouter, resolveLocalRoot } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { HistoryProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/history-protocol";
import { InternalUrlFilesystem } from "@oh-my-pi/pi-coding-agent/internal-urls/url-filesystem";
import type { ProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/types";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import type { IrcMessage } from "@oh-my-pi/pi-coding-agent/irc/irc-types";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { registerPersistedSubagents } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import * as persistedScan from "@oh-my-pi/pi-coding-agent/registry/persisted-scan";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	IndexedSessionStorage,
	type SessionStorageFullRead,
	type SessionStorageIndexEntry,
	type SessionStorageReadTitle,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionLeaseFenceTimeoutError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { GrepTool } from "@oh-my-pi/pi-coding-agent/tools/grep";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { VIBE_LIFECYCLE_CUSTOM_TYPE, VIBE_LIFECYCLE_VERSION } from "@oh-my-pi/pi-coding-agent/vibe/lifecycle";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { MemoryBackend } from "../helpers/memory-session-backend";
import { assistant, nextTurn } from "../helpers/refusing-session-stores";
import { readText } from "../helpers/ucodingagen8";

const ROOT = "/sessions/root.jsonl";
const SIBLING = "/sessions/root/Sibling.jsonl";
const CHILD = "/sessions/root/Child.jsonl";
const HELPER = "/sessions/root/Helper.jsonl";
/** How long a read waits for the store in all before it fails. */
const STORE_WAIT_MS = 10_000;
const LISTING =
	"the read lists this session's saved agents first, and they are still being read from the session store";
const RETRY = "Nothing was read; the reading goes on without this read, so try again in a moment.";

/**
 * A memory backend that lists what it holds, whose writes to `held` paths wait until {@link letGo}, and whose reads of
 * `heldReads` paths wait until {@link letReadsGo}, as a slow store answers the roster's reads.
 */
class HoldingBackend extends MemoryBackend {
	readonly held = new Set<string>();
	readonly heldReads = new Set<string>();
	readonly refused = new Set<string>();
	/** The path of each `readFull` and `readSlices`, in the order they came. */
	readonly reads: string[] = [];
	/** How many reads wait for {@link letReadsGo} now. */
	waitingReads = 0;
	readonly #gates = new Map<string, PromiseWithResolvers<void>>();
	readonly #readGates = new Map<string, PromiseWithResolvers<void>>();

	/** Lets the held reads of `target` go. */
	letReadsGo(target: string): void {
		this.heldReads.delete(target);
		this.#readGates.get(target)?.resolve();
		this.#readGates.delete(target);
	}

	/** Lets the held writes of `target` go, or of every held path without one. */
	letGo(target?: string): void {
		for (const held of target === undefined ? [...this.held] : [target]) {
			this.held.delete(held);
			this.#gates.get(held)?.resolve();
			this.#gates.delete(held);
		}
	}

	async #enter(target: string): Promise<void> {
		if (this.refused.has(target)) {
			throw new SessionLeaseFenceTimeoutError(target, "root-session", new Error("the claim lapsed"));
		}
		if (!this.held.has(target)) return;
		let gate = this.#gates.get(target);
		if (!gate) {
			gate = Promise.withResolvers<void>();
			this.#gates.set(target, gate);
		}
		await gate.promise;
	}

	override loadIndex(): Promise<Iterable<SessionStorageIndexEntry>> {
		const entries = [...this.sessions].map(([target, text]) => ({
			path: target,
			size: Buffer.byteLength(text),
			mtimeMs: 1,
		}));
		return Promise.resolve(entries);
	}

	async #read(target: string): Promise<void> {
		this.reads.push(target);
		if (!this.heldReads.has(target)) return;
		let gate = this.#readGates.get(target);
		if (!gate) {
			gate = Promise.withResolvers<void>();
			this.#readGates.set(target, gate);
		}
		this.waitingReads++;
		try {
			await gate.promise;
		} finally {
			this.waitingReads--;
		}
	}

	/** The stored text, which a store that did not write it loads for the roster's scan. */
	override async readFull(target: string): Promise<SessionStorageFullRead | null> {
		await this.#read(target);
		return super.readFull(target);
	}

	/** The stored head and tail, which the roster reads for each transcript; the base class reads none. */
	override async readSlices(
		target = "",
		prefixBytes = 0,
		suffixBytes = 0,
	): Promise<[prefix: string, suffix: string, title: SessionStorageReadTitle]> {
		await this.#read(target);
		const bytes = Buffer.from(this.sessions.get(target) ?? "");
		const prefix = bytes.subarray(0, prefixBytes).toString("utf8");
		const suffix = suffixBytes > 0 ? bytes.subarray(-suffixBytes).toString("utf8") : "";
		return [prefix, suffix, undefined];
	}

	override async writeFull(target: string, content: string): Promise<void> {
		await this.#enter(target);
		return super.writeFull(target, content);
	}

	override async append(target: string, line: string): Promise<void> {
		await this.#enter(target);
		return super.append(target, line);
	}
}

interface Tree {
	dir: TempDir;
	backend: HoldingBackend;
	storage: IndexedSessionStorage;
	root: SessionManager;
	child: SessionManager;
	context: { sessionFile: string; sessionStorage: IndexedSessionStorage };
	tools: ToolSession;
}

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	AgentRegistry.resetGlobalForTests();
	InternalUrlRouter.resetForTests();
});

async function settle(storage: IndexedSessionStorage, file: string): Promise<void> {
	for (let turn = 0; turn < 20; turn++) await nextTurn();
	await storage.confirmWrites(file);
}

/** A stored root, a stored sibling and a child with three messages: stored, or only its header when `headerOnly`. */
async function tree(options: { headerOnly?: boolean } = {}): Promise<Tree> {
	vi.spyOn(logger, "error").mockImplementation(() => {});
	vi.spyOn(logger, "warn").mockImplementation(() => {});
	AgentRegistry.resetGlobalForTests();
	InternalUrlRouter.resetForTests();
	const dir = TempDir.createSync("history-store-waits-");
	const backend = new HoldingBackend();
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	cleanups.push(() => {
		backend.letGo();
		dir.removeSync();
	});

	const root = await SessionManager.open(ROOT, undefined, storage, { initialCwd: "/cwd" });
	root.appendMessage({ role: "user", content: "Root: start", timestamp: Date.now() });
	root.appendMessage(assistant("Root: answer"));
	await settle(storage, ROOT);
	const sibling = await SessionManager.open(SIBLING, undefined, storage, { initialCwd: "/cwd" });
	sibling.appendMessage({ role: "user", content: "Sibling: task", timestamp: Date.now() });
	sibling.appendMessage(assistant("Sibling: answer"));
	await settle(storage, SIBLING);

	const child = await SessionManager.open(CHILD, undefined, storage, { initialCwd: "/cwd" });
	if (options.headerOnly) {
		await settle(storage, CHILD);
		// The store refuses every write after the header, as a lease-fence outage does.
		backend.refused.add(CHILD);
	}
	child.appendMessage({ role: "user", content: "Child: the task", timestamp: Date.now() });
	child.appendMessage(assistant("Child: first answer"));
	child.appendMessage(assistant("Child: second answer"));
	if (options.headerOnly) for (let turn = 0; turn < 20; turn++) await nextTurn();
	else await settle(storage, CHILD);

	const localProtocolOptions = { getArtifactsDir: () => dir.path(), getSessionId: () => "caller" };
	resolveLocalRoot(localProtocolOptions);
	const tools: ToolSession = {
		cwd: dir.path(),
		hasUI: false,
		getSessionFile: () => ROOT,
		getSessionSpawns: () => "*",
		getArtifactsDir: () => path.join(dir.path(), "artifacts"),
		allocateOutputArtifact: async () => ({
			id: "history-read",
			path: path.join(dir.path(), "artifacts", "history-read.log"),
		}),
		sessionManager: root,
		localProtocolOptions,
		settings: Settings.isolated({ "bashInterceptor.enabled": false }),
	};
	return { dir, backend, storage, root, child, context: { sessionFile: ROOT, sessionStorage: storage }, tools };
}

/** A session over `sessionManager` that is live on this thread, as the process that runs it builds it. */
async function liveSession(t: Tree, sessionManager: SessionManager, name: string): Promise<AgentSession> {
	const authStorage = await AuthStorage.create(path.join(t.dir.path(), `${name}-auth.db`));
	cleanups.push(() => authStorage.close());
	authStorage.keys.setRuntime("anthropic", "test-key");
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("claude-sonnet-4-5 is not in the bundled catalog");
	const agent = new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] }, convertToLlm });
	return new AgentSession({
		agent,
		sessionManager,
		settings: Settings.isolated({ "compaction.enabled": false }),
		modelRegistry: new ModelRegistry(authStorage),
	});
}

/** Registers the child with its live session. */
async function registerLive(t: Tree): Promise<void> {
	AgentRegistry.global().register({
		id: "Child",
		displayName: "task",
		kind: "sub",
		session: await liveSession(t, t.child, "Child"),
		sessionFile: CHILD,
		status: "running",
	});
}

/** Registers the main agent with the root session live on this thread, as the process that runs it does. */
async function registerLiveMain(t: Tree): Promise<void> {
	AgentRegistry.global().register({
		id: "Main",
		displayName: "Main",
		kind: "main",
		session: await liveSession(t, t.root, "Main"),
		sessionFile: ROOT,
		status: "running",
	});
}

/**
 * The tool session of a helper the main agent started, as a task runs one: nested, with its own transcript on the
 * tree's store, in the root's folder. It gives the caller of the helper's reads and messages.
 */
async function helperTools(t: Tree): Promise<ToolSession> {
	const sessionManager = await SessionManager.open(HELPER, undefined, t.storage, { initialCwd: "/cwd" });
	sessionManager.appendMessage({ role: "user", content: "Helper: task", timestamp: Date.now() });
	await settle(t.storage, HELPER);
	AgentRegistry.global().register({
		id: "Helper",
		displayName: "helper",
		kind: "sub",
		parentId: "Main",
		session: { deliverIrcMessage: async () => "injected" } as never,
		sessionFile: HELPER,
		sessionStorage: t.storage,
		status: "running",
	});
	return {
		...t.tools,
		taskDepth: 1,
		sessionManager,
		getSessionFile: () => HELPER,
		getAgentId: () => "Helper",
		agentRegistry: AgentRegistry.global(),
	};
}

/** The main agent's tool session, which sends messages as Main. */
function mainTools(t: Tree): ToolSession {
	return { ...t.tools, getAgentId: () => "Main", agentRegistry: AgentRegistry.global() };
}

/** Revives the child's ended session into a receiver that records the messages it takes, as a parked agent wakes. */
function reviveChild(): IrcMessage[] {
	const messages: IrcMessage[] = [];
	AgentLifecycleManager.global().setPersistedSubagentReviverFactory(
		async ref =>
			ref.sessionFile === CHILD
				? async () =>
						({
							deliverIrcMessage: async (message: IrcMessage) => {
								messages.push(message);
								return "woken";
							},
							dispose: async () => {},
						}) as never
				: undefined,
		() => 0,
	);
	cleanups.push(async () => {
		await AgentLifecycleManager.global().dispose();
		AgentLifecycleManager.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
	});
	return messages;
}

/** Registers the child as a closed agent: no session, its transcript in the store. */
function registerParked(t: Tree): void {
	AgentRegistry.global().register({
		id: "Child",
		displayName: "task",
		kind: "sub",
		session: null,
		sessionFile: CHILD,
		sessionStorage: t.storage,
		status: "parked",
	});
}

/** Queues a write of `file` that the store does not finish until the case lets it go. */
function holdWrite(t: Tree, file: string): Promise<void> {
	t.backend.held.add(file);
	const write = t.storage.writeTextAtomic(file, t.backend.sessions.get(file) ?? "");
	write.catch(() => {});
	return write;
}

async function bash(t: Tree, command: string): Promise<string> {
	return readText(await new BashTool(t.tools).execute("bash", { command }));
}

/** Microtasks only: under fake timers an event-loop turn may not come. */
async function drain(): Promise<void> {
	for (let step = 0; step < 500; step++) await Promise.resolve();
}

/**
 * Event-loop turns through real file I/O, which fake timers do not hold, so the I/O the agent list's scan starts
 * completes; fake time does not move.
 */
async function ioTurns(t: Tree): Promise<void> {
	for (let turn = 0; turn < 50; turn++) {
		await fs.stat(t.dir.path());
		await drain();
	}
}

function watch<T>(promise: Promise<T>): { settled: () => boolean; error: () => unknown; value: () => T | undefined } {
	let done = false;
	let failure: unknown;
	let result: T | undefined;
	promise.then(
		value => {
			done = true;
			result = value;
		},
		(error: unknown) => {
			done = true;
			failure = error;
		},
	);
	return { settled: () => done, error: () => failure, value: () => result };
}

/** A live handle for the child whose wait for its writes in flight and whose build are the case's. */
function registerHandle(
	t: Tree,
	handle: {
		settle?: () => Promise<void>;
		render: (options: unknown, signal?: AbortSignal, writesLimit?: AbortSignal) => Promise<string | null>;
	},
): void {
	AgentRegistry.global().register({
		id: "Child",
		displayName: "task",
		kind: "sub",
		session: {
			messages: [],
			...(handle.settle ? { settleInFlightMessagePersistence: handle.settle } : {}),
			renderTranscript: handle.render,
		} as never,
		sessionFile: CHILD,
		sessionStorage: t.storage,
		status: "running",
	});
}

/** A build the case ends: it keeps the signals the read gave it. */
function heldBuild() {
	const text = Promise.withResolvers<string | null>();
	const seen: { signal?: AbortSignal; writesLimit?: AbortSignal; calls: number } = { calls: 0 };
	const render = (_options: unknown, signal?: AbortSignal, writesLimit?: AbortSignal) => {
		seen.calls++;
		seen.signal = signal;
		seen.writesLimit = writesLimit;
		return text.promise;
	};
	return { text, seen, render };
}

/** The tree's read context, with the caller's stop, its steering signal, and the notes the read gives. */
function readContext(t: Tree) {
	const notes: string[] = [];
	const stop = new AbortController();
	const steering = new AbortController();
	const context = {
		...t.context,
		signal: stop.signal,
		steeringSignal: steering.signal,
		onWaitNote: (note: string) => {
			notes.push(note);
		},
	};
	return { notes, stop, steering, context };
}

describe("history:// reads while the session store has writes queued", () => {
	it("reads a live agent from memory while the store still writes another transcript of the tree", async () => {
		const t = await tree();
		await registerLive(t);
		// The caller has not listed its agents yet, so a lookup that scans the store first waits for this write.
		const held = watch(holdWrite(t, SIBLING));

		const copy = await bash(t, "timeout 8 cp history://Child out.txt; echo exit=$?");
		expect(copy).toContain("exit=0");
		expect(await fs.readFile(path.join(t.dir.path(), "out.txt"), "utf8")).toContain("Child: second answer");
		const page = readText(await new ReadTool(t.tools).execute("read", { path: "history://Child" }));
		expect(page).toContain("# Child (running)");
		expect(page).toContain("Child: second answer");
		const hits = readText(
			await new GrepTool(t.tools).execute("grep", { pattern: "second answer", path: "history://Child" }),
		);
		expect(hits).toContain("second answer");
		const resource = await InternalUrlRouter.instance().resolve("history://Child", t.context);
		expect(resource.notes).toContain("Source: live session");
		// Every read answered while the store still held the sibling's write.
		expect(held.settled()).toBe(false);
	}, 30_000);

	it("fails a closed agent's read, saying what it waited for, once the store has not finished its transcript in time", async () => {
		const t = await tree();
		registerParked(t);
		// The caller lists its agents while the store is idle.
		expect((await InternalUrlRouter.instance().resolve("history://Child", t.context)).content).toContain(
			"Child: second answer",
		);
		const held = watch(holdWrite(t, CHILD));
		vi.useFakeTimers();
		const read = watch(InternalUrlRouter.instance().resolve("history://Child", t.context));
		await drain();
		vi.advanceTimersByTime(STORE_WAIT_MS - 1);
		await drain();
		expect(read.settled()).toBe(false);
		vi.advanceTimersByTime(1);
		await drain();
		expect(read.settled()).toBe(true);
		expect(String(read.error())).toContain(
			"history://Child: the session store has not finished writing Child's transcript, 10 s after the read started. Nothing was read; a later try may work.",
		);
		expect(held.settled()).toBe(false);
	});

	it("fails a lookup that must list the caller's agents, saying what it waited for, once the store has not finished in time", async () => {
		const t = await tree();
		registerParked(t);
		const held = watch(holdWrite(t, SIBLING));
		vi.useFakeTimers();
		// No agent of the registry is named Sibling, so the read lists the caller's agents.
		const read = watch(InternalUrlRouter.instance().resolve("history://Sibling", t.context));
		const index = watch(InternalUrlRouter.instance().resolve("history://", t.context));
		await drain();
		vi.advanceTimersByTime(STORE_WAIT_MS);
		await drain();
		expect(String(read.error())).toContain(
			"history://Sibling: the read lists this session's saved agents first, and they are still being read from the session store, 10 s after the read started. Nothing was read; the reading goes on without this read, so try again in a moment.",
		);
		expect(String(index.error())).toContain(
			"history://: the read lists this session's saved agents first, and they are still being read from the session store",
		);
		expect(held.settled()).toBe(false);
	});

	it("fails a closed agent's first read 10 s after it started, when it waited for the agent list and then for the transcript", async () => {
		const t = await tree();
		registerParked(t);
		// The first read lists the caller's agents, which waits for the unregistered sibling's write, then reads the
		// child's transcript, which waits for the child's write.
		watch(holdWrite(t, SIBLING));
		const child = watch(holdWrite(t, CHILD));
		vi.useFakeTimers();
		const read = watch(InternalUrlRouter.instance().resolve("history://Child", t.context));
		await ioTurns(t);
		vi.advanceTimersByTime(9_500);
		await drain();
		expect(read.settled()).toBe(false);
		t.backend.letGo(SIBLING);
		await ioTurns(t);
		vi.advanceTimersByTime(STORE_WAIT_MS - 9_500 - 1);
		await drain();
		expect(read.settled()).toBe(false);
		vi.advanceTimersByTime(1);
		await drain();
		expect(read.settled()).toBe(true);
		expect(String(read.error())).toContain(
			"history://Child: the session store has not finished writing Child's transcript, 10 s after the read started.",
		);
		expect(child.settled()).toBe(false);
	});

	it("fails a read of an unregistered id 10 s after it started, when the agent list waited for one write of its transcript and then for the next", async () => {
		const t = await tree();
		registerParked(t);
		// The agent list waits for this write of the sibling, which no agent of the registry names.
		watch(holdWrite(t, SIBLING));
		vi.useFakeTimers();
		const read = watch(InternalUrlRouter.instance().resolve("history://Sibling", t.context));
		await ioTurns(t);
		// A next write of the sibling, queued behind the first one while the list waits.
		const next = watch(holdWrite(t, SIBLING));
		vi.advanceTimersByTime(9_500);
		await drain();
		expect(read.settled()).toBe(false);
		// The first write lands and the list reads the sibling's head; it then reads the sibling's transcript on its own,
		// and that read waits for the next write: the list goes on waiting, within the same limit. The case in which the
		// list ends and the transcript then waits is the closed agent's first read above.
		t.backend.letGo(SIBLING);
		t.backend.held.add(SIBLING);
		await ioTurns(t);
		vi.advanceTimersByTime(STORE_WAIT_MS - 9_500 - 1);
		await drain();
		expect(read.settled()).toBe(false);
		vi.advanceTimersByTime(1);
		await drain();
		expect(read.settled()).toBe(true);
		expect(String(read.error())).toContain(`history://Sibling: ${LISTING}, 10 s after the read started. ${RETRY}`);
		expect(next.settled()).toBe(false);
	});

	it("names the agent in the error of a live agent's read that falls back to its stored transcript and waits too long", async () => {
		const t = await tree();
		// A handle that gives no live text, as a closed mirror does: the read takes the stored transcript.
		AgentRegistry.global().register({
			id: "Child",
			displayName: "task",
			kind: "sub",
			session: { messages: [], renderTranscript: async () => null } as never,
			sessionFile: CHILD,
			sessionStorage: t.storage,
			status: "running",
		});
		const held = watch(holdWrite(t, CHILD));
		vi.useFakeTimers();
		const read = watch(InternalUrlRouter.instance().resolve("history://Child", t.context));
		await drain();
		vi.advanceTimersByTime(STORE_WAIT_MS);
		await drain();
		expect(String(read.error())).toContain(
			"history://Child: the read of Child's transcript had not finished, 10 s after the read started.",
		);
		expect(held.settled()).toBe(false);
	});

	it("does not blame the store when the live read used the read's time", async () => {
		const t = await tree();
		// The handle answers, with no text, after the read's time; the store is idle.
		const live = Promise.withResolvers<null>();
		AgentRegistry.global().register({
			id: "Child",
			displayName: "task",
			kind: "sub",
			session: { messages: [], renderTranscript: () => live.promise } as never,
			sessionFile: CHILD,
			sessionStorage: t.storage,
			status: "running",
		});
		vi.useFakeTimers();
		const read = watch(InternalUrlRouter.instance().resolve("history://Child", t.context));
		await drain();
		vi.advanceTimersByTime(STORE_WAIT_MS + 300);
		live.resolve(null);
		await drain();
		expect(String(read.error())).toContain(
			"history://Child: the read of Child's transcript had not finished, 10 s after the read started. Nothing was read; a later try may work.",
		);
		expect(String(read.error())).not.toContain("session store");
	});

	/** A live handle whose read fails as a closing session's does between the close of its older entries' store and its end. */
	function registerFailingLive(t: Tree, isDisposed: boolean): void {
		AgentRegistry.global().register({
			id: "Child",
			displayName: "task",
			kind: "sub",
			session: {
				isDisposed,
				messages: [],
				renderTranscript: async () => {
					throw new Error("An older session entry was read after its session closed.");
				},
			} as never,
			sessionFile: CHILD,
			sessionStorage: t.storage,
			status: "running",
		});
	}

	it("reads a closing session's stored transcript, and says the session is closing when the store does not finish it in time", async () => {
		const t = await tree();
		registerFailingLive(t, true);
		const resource = await InternalUrlRouter.instance().resolve("history://Child", t.context);
		expect(resource.content).toContain("Child: second answer");
		expect(resource.notes).toEqual(["Source: session file (read-only, closing)"]);

		const held = watch(holdWrite(t, CHILD));
		vi.useFakeTimers();
		const read = watch(InternalUrlRouter.instance().resolve("history://Child", t.context));
		await drain();
		vi.advanceTimersByTime(STORE_WAIT_MS);
		await drain();
		expect(String(read.error())).toContain(
			"history://Child: Child's session is closing, and the read of its transcript had not finished, 10 s after the read started. Nothing was read; a later try may work.",
		);
		expect(held.settled()).toBe(false);
	});

	it("gives the live read's error of a session that is not closing", async () => {
		const t = await tree();
		registerFailingLive(t, false);
		await expect(InternalUrlRouter.instance().resolve("history://Child", t.context)).rejects.toThrow(
			"An older session entry was read after its session closed.",
		);
	});

	it("fails `timeout 15 cp history://<id>` of a closed agent 10 s after it started, with the read's error", async () => {
		const t = await tree();
		registerParked(t);
		// The caller lists its agents while the store is idle.
		expect((await InternalUrlRouter.instance().resolve("history://Child", t.context)).content).toContain(
			"Child: second answer",
		);
		const held = watch(holdWrite(t, CHILD));
		const resolves = vi.spyOn(HistoryProtocolHandler.prototype, "resolve");
		vi.useFakeTimers();
		const copy = bash(t, "timeout 15 cp history://Child out.txt; echo exit=$?");
		const copied = watch(copy);
		for (let turn = 0; turn < 100 && resolves.mock.calls.length === 0; turn++) await ioTurns(t);
		expect(resolves).toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(STORE_WAIT_MS);
		// cp asks for the file's metadata again after a failure; each further read would wait 10 s more.
		for (let turn = 0; turn < 100 && !copied.settled(); turn++) await ioTurns(t);
		expect(copied.settled()).toBe(true);
		const out = await copy;
		expect(out).toContain(
			"cp: cannot stat 'history://Child': history://Child: the session store has not finished writing Child's transcript, 10 s after the read started.",
		);
		expect(out).toContain("exit=1");
		expect(resolves).toHaveBeenCalledTimes(1);
		expect(held.settled()).toBe(false);
	}, 30_000);

	it("reads a closed agent's transcript once for all the requests of one `cp`", async () => {
		const t = await tree();
		registerParked(t);
		const resolves = vi.spyOn(HistoryProtocolHandler.prototype, "resolve");
		expect(await bash(t, "cp history://Child out.txt; echo exit=$?")).toContain("exit=0");
		expect(await fs.readFile(path.join(t.dir.path(), "out.txt"), "utf8")).toContain("Child: second answer");
		expect(resolves).toHaveBeenCalledTimes(1);
	}, 30_000);

	it("reads a history:// file again in the same run once its last read settled a second before", async () => {
		const t = await tree();
		registerParked(t);
		const resolves = vi.spyOn(HistoryProtocolHandler.prototype, "resolve");
		let now = 5_000;
		vi.spyOn(performance, "now").mockImplementation(() => now);
		const files = new InternalUrlFilesystem({ context: t.context, tier: "read" });
		await files.stat("history://Child");
		now += 999;
		await files.stat("history://Child");
		expect(resolves).toHaveBeenCalledTimes(1);
		now += 1;
		await files.stat("history://Child");
		expect(resolves).toHaveBeenCalledTimes(2);
	});

	it("lets a history:// read of a run go once its second has passed, while the run goes on", async () => {
		const t = await tree();
		registerParked(t);
		// What the router hands the filesystem, by a plain wrapper: a spy keeps every result in its call records.
		const resolve = InternalUrlRouter.prototype.resolve;
		let read: WeakRef<object> | undefined;
		InternalUrlRouter.prototype.resolve = async function (
			this: InternalUrlRouter,
			...args: Parameters<InternalUrlRouter["resolve"]>
		) {
			const resource = await resolve.apply(this, args);
			if (args[0].startsWith("history://")) read = new WeakRef(resource);
			return resource;
		};
		cleanups.push(() => {
			InternalUrlRouter.prototype.resolve = resolve;
		});
		vi.useFakeTimers();
		const run = [new InternalUrlFilesystem({ context: t.context, tier: "read" })];
		await run[0].stat("history://Child");
		vi.advanceTimersByTime(1_000);
		for (let pass = 0; pass < 3; pass++) {
			Bun.gc(true);
			await ioTurns(t);
		}
		expect(read).toBeDefined();
		expect(read?.deref()).toBeUndefined();
		expect(run).toHaveLength(1);
	});

	it("reads another scheme's file anew at each request of a command, so the command sees its own write", async () => {
		const t = await tree();
		let text = "old text";
		const note: ProtocolHandler = {
			scheme: "note",
			spec: {
				backing: "virtual",
				selectors: "lines",
				immutable: false,
				write: { via: "handler", payload: "text", scope: "workspace", tier: () => "read" },
			},
			resolve: async url => ({ url: url.href, content: text, contentType: "text/plain" }),
			write: async (_url, next) => {
				text = next;
			},
		};
		InternalUrlRouter.instance().register(note);
		const out = await bash(t, "cat note://x; echo; printf 'new text' > note://x; cat note://x");
		expect(out).toContain("old text");
		expect(out).toContain("new text");
	}, 30_000);

	it("fails a closed agent's read with an error when the store holds only the header of its transcript", async () => {
		const t = await tree({ headerOnly: true });
		expect(t.backend.sessions.get(CHILD)).not.toContain("Child: the task");
		registerParked(t);

		await expect(InternalUrlRouter.instance().resolve("history://Child", t.context)).rejects.toThrow(
			"history://Child: the session store holds no messages of Child's transcript, at most its header: Child wrote " +
				"none, as when it fails before its first turn, or the store has not stored them yet, as when it refused " +
				"Child's writes at its close, and then a later try may show them.",
		);
		const copy = await bash(t, "cp history://Child out.txt; echo exit=$?");
		expect(copy).toContain("cp: cannot stat 'history://Child': history://Child: the session store holds no messages");
		expect(copy).toContain("as when it fails before its first turn");
		expect(copy).toContain("exit=1");
		await expect(fs.stat(path.join(t.dir.path(), "out.txt"))).rejects.toThrow("ENOENT");
	}, 30_000);
});

describe("history:// reads within one time limit, with a note after 3 s, ended by a message", () => {
	it("reads a closed agent of the caller's tree that the registry names, and the one agent a name matches in another letter case, while the agent list waits", async () => {
		const t = await tree();
		registerParked(t);
		const held = watch(holdWrite(t, SIBLING));
		vi.useFakeTimers();
		const exact = watch(InternalUrlRouter.instance().resolve("history://Child", t.context));
		const miscased = watch(InternalUrlRouter.instance().resolve("history://child", t.context));
		await ioTurns(t);
		expect(exact.error()).toBeUndefined();
		expect(exact.value()?.content).toContain("Child: second answer");
		expect(miscased.error()).toBeUndefined();
		expect(miscased.value()?.content).toContain("Child: second answer");
		expect(held.settled()).toBe(false);
	});

	it("waits for the agent list for a name two agents match in another letter case, and for a nested name", async () => {
		const t = await tree();
		registerParked(t);
		AgentRegistry.global().register({
			id: "CHILD",
			displayName: "other",
			kind: "sub",
			session: null,
			sessionFile: "/sessions/root/CHILD.jsonl",
			sessionStorage: t.storage,
			status: "parked",
		});
		watch(holdWrite(t, SIBLING));
		vi.useFakeTimers();
		const twice = watch(InternalUrlRouter.instance().resolve("history://child", t.context));
		const nested = watch(InternalUrlRouter.instance().resolve("history://Child.Sub", t.context));
		await ioTurns(t);
		vi.advanceTimersByTime(STORE_WAIT_MS - 1);
		await drain();
		expect(twice.settled()).toBe(false);
		expect(nested.settled()).toBe(false);
		vi.advanceTimersByTime(1);
		await drain();
		expect(String(twice.error())).toContain(`history://child: ${LISTING}, 10 s after the read started.`);
		expect(String(nested.error())).toContain(`history://Child.Sub: ${LISTING}, 10 s after the read started.`);
	});

	it("reads the root session's direct child by its exact name while the agent list waits, without a copy of the root's entries", async () => {
		const t = await tree();
		const held = watch(holdWrite(t, SIBLING));
		const copies = vi.spyOn(t.root, "getEntries");
		const page = readText(await new ReadTool(t.tools).execute("read", { path: "history://Child" }));
		expect(page).toContain("Child: second answer");
		expect(held.settled()).toBe(false);
		// The root's spawn records are read through its entries view: a long session's entry list is not copied.
		expect(copies).not.toHaveBeenCalled();
	}, 30_000);

	it("fails a live agent's read 10 s after it started when its session has not recorded its latest messages, and says so at 3 s", async () => {
		const t = await tree();
		const build = heldBuild();
		registerHandle(t, { settle: () => new Promise<void>(() => {}), render: build.render });
		const r = readContext(t);
		vi.useFakeTimers();
		const read = watch(InternalUrlRouter.instance().resolve("history://Child", r.context));
		await drain();
		vi.advanceTimersByTime(2_999);
		await drain();
		expect(r.notes).toEqual([]);
		vi.advanceTimersByTime(1);
		await drain();
		expect(r.notes).toEqual([
			"history://Child: Child's session has not finished recording its latest messages; the read waits for it up to 10 s (3 s so far).",
		]);
		vi.advanceTimersByTime(STORE_WAIT_MS - 3_000 - 1);
		await drain();
		expect(read.settled()).toBe(false);
		vi.advanceTimersByTime(1);
		await drain();
		expect(String(read.error())).toContain(
			"history://Child: Child's session has not finished recording its latest messages, 10 s after the read started. Nothing was read; a later try may work.",
		);
		expect(build.seen.calls).toBe(0);
	});

	it("says at 3 s that a lookup waits for the agent list", async () => {
		const t = await tree();
		registerParked(t);
		watch(holdWrite(t, SIBLING));
		const r = readContext(t);
		vi.useFakeTimers();
		const read = watch(InternalUrlRouter.instance().resolve("history://Sibling", r.context));
		await ioTurns(t);
		vi.advanceTimersByTime(3_000);
		await drain();
		expect(r.notes).toEqual([`history://Sibling: ${LISTING}; the read waits for it up to 10 s (3 s so far).`]);
		expect(read.settled()).toBe(false);
	});

	it("says the agent list is still being read, not written, when the store reads it slowly with no write queued, and a read after the reading ends finds the agent", async () => {
		const t = await tree();
		// A process that did not write the tree loads its transcripts from the store for the first scan, and the store
		// answers the read of the sibling's transcript late, as a slow store does; no write is queued.
		const storage = new IndexedSessionStorage(t.backend);
		await storage.initialize();
		t.backend.heldReads.add(SIBLING);
		// Each scan of the tree, and each read of a whole stored transcript.
		const scans = vi.spyOn(persistedScan, "scanPersistedSubagents");
		const wholeReads = vi.spyOn(t.backend, "readFull");
		const r = readContext(t);
		const context = { ...r.context, sessionStorage: storage };
		vi.useFakeTimers();
		// No agent of the registry is named Sibling yet, so the read lists the caller's agents.
		const read = watch(InternalUrlRouter.instance().resolve("history://Sibling", context));
		// The scan has reached the store's late read of the sibling's transcript before the clock moves.
		for (let turn = 0; turn < 100 && t.backend.waitingReads === 0; turn++) await ioTurns(t);
		expect(t.backend.waitingReads).toBe(1);
		vi.advanceTimersByTime(3_000);
		await drain();
		expect(r.notes).toEqual([`history://Sibling: ${LISTING}; the read waits for it up to 10 s (3 s so far).`]);
		vi.advanceTimersByTime(STORE_WAIT_MS - 3_000);
		await drain();
		expect(String(read.error())).toContain(`history://Sibling: ${LISTING}, 10 s after the read started. ${RETRY}`);
		vi.useRealTimers();
		// The reading went on without the read; once it ends, the next read finds the sibling. It joined the first scan:
		// no second scan runs, and the root's whole transcript is read once. That scan reads the root's header when the
		// sibling's read lands, which is a bounded read of the first page.
		const rootWholeReads = () => wholeReads.mock.calls.filter(([target]) => target === ROOT).length;
		expect(scans).toHaveBeenCalledTimes(1);
		expect(rootWholeReads()).toBe(1);
		t.backend.letReadsGo(SIBLING);
		const again = await InternalUrlRouter.instance().resolve("history://Sibling", {
			sessionFile: ROOT,
			sessionStorage: storage,
		});
		expect(again.content).toContain("Sibling: answer");
		expect(scans).toHaveBeenCalledTimes(1);
		expect(rootWholeReads()).toBe(1);
	});

	it("says at 3 s that it builds a whole transcript and names the read of the newest turns, and builds on past the read's time", async () => {
		const t = await tree();
		const build = heldBuild();
		registerHandle(t, { settle: async () => {}, render: build.render });
		const r = readContext(t);
		vi.useFakeTimers();
		const read = watch(InternalUrlRouter.instance().resolve("history://Child", r.context));
		await drain();
		vi.advanceTimersByTime(3_000);
		await drain();
		expect(r.notes).toEqual([
			"history://Child: building Child's whole transcript (3 s so far); `?turns=-2` reads the newest turns without building the rest.",
		]);
		vi.advanceTimersByTime(STORE_WAIT_MS);
		await drain();
		expect(read.settled()).toBe(false);
		// The build's own waits for the session's writes end with the read's time; the build does not.
		expect(build.seen.signal?.aborted).toBe(false);
		expect(String(build.seen.writesLimit?.reason)).toContain(
			"history://Child: Child's session has not finished recording its latest messages, 10 s after the read started.",
		);
		build.text.resolve("live text");
		await drain();
		expect(read.value()?.content).toContain("live text");
	});

	it("says at 3 s that it builds a range of turns, with no cheaper read to name", async () => {
		const t = await tree();
		const build = heldBuild();
		registerHandle(t, { settle: async () => {}, render: build.render });
		const r = readContext(t);
		vi.useFakeTimers();
		watch(InternalUrlRouter.instance().resolve("history://Child?turns=-2", r.context));
		await drain();
		vi.advanceTimersByTime(3_000);
		await drain();
		expect(r.notes).toEqual(["history://Child: building Child's transcript (3 s so far)."]);
	});

	for (const source of ["user", "agent", "irc"]) {
		const sender = source === "irc" ? "a peer over IRC" : source === "user" ? "the user" : "another agent";
		it(`ends a read when a message comes in from ${sender}, while it builds and while it waits for the store`, async () => {
			const t = await tree();
			const build = heldBuild();
			// No agent is named Sibling, so its read lists the caller's agents, which the sibling's write holds.
			registerHandle(t, { settle: async () => {}, render: build.render });
			watch(holdWrite(t, SIBLING));
			const building = readContext(t);
			const listing = readContext(t);
			vi.useFakeTimers();
			const built = watch(InternalUrlRouter.instance().resolve("history://Child", building.context));
			const listed = watch(InternalUrlRouter.instance().resolve("history://Sibling", listing.context));
			await ioTurns(t);
			vi.advanceTimersByTime(4_000);
			await drain();
			building.steering.abort(source);
			listing.steering.abort(source);
			await drain();
			expect(String(built.error())).toContain(
				"history://Child: the read stopped after 4 s because a message came in. Nothing was read; read again once it is answered.",
			);
			expect(build.seen.signal?.aborted).toBe(true);
			expect(String(listed.error())).toContain(
				"history://Sibling: the read stopped after 4 s because a message came in.",
			);
		});
	}

	for (const source of ["system", "unknown"]) {
		it(`goes on when steering of source "${source}" comes in`, async () => {
			const t = await tree();
			const build = heldBuild();
			registerHandle(t, { settle: async () => {}, render: build.render });
			const r = readContext(t);
			vi.useFakeTimers();
			const read = watch(InternalUrlRouter.instance().resolve("history://Child", r.context));
			await drain();
			r.steering.abort(source);
			await drain();
			vi.advanceTimersByTime(4_000);
			await drain();
			expect(read.settled()).toBe(false);
			expect(build.seen.signal?.aborted).toBe(false);
			build.text.resolve("live text");
			await drain();
			expect(read.value()?.content).toContain("live text");
		});
	}

	it("does not end a read of half a second on a message that came before it started or 0.2 s after", async () => {
		const t = await tree();
		vi.useFakeTimers();
		// The build takes half a second.
		registerHandle(t, {
			settle: async () => {},
			render: () => new Promise(resolve => setTimeout(() => resolve("live text"), 500)),
		});
		const before = readContext(t);
		before.steering.abort("user");
		const after = readContext(t);
		const early = watch(InternalUrlRouter.instance().resolve("history://Child", before.context));
		const late = watch(InternalUrlRouter.instance().resolve("history://Child", after.context));
		await drain();
		vi.advanceTimersByTime(200);
		after.steering.abort("agent");
		await drain();
		vi.advanceTimersByTime(300);
		await drain();
		expect(early.error()).toBeUndefined();
		expect(early.value()?.content).toContain("live text");
		expect(late.error()).toBeUndefined();
		expect(late.value()?.content).toContain("live text");
	});

	it("ends a read that still runs at 3 s on a message that came 0.2 s after it started, at 3 s", async () => {
		const t = await tree();
		const build = heldBuild();
		registerHandle(t, { settle: async () => {}, render: build.render });
		const r = readContext(t);
		vi.useFakeTimers();
		const read = watch(InternalUrlRouter.instance().resolve("history://Child", r.context));
		await drain();
		vi.advanceTimersByTime(200);
		r.steering.abort("irc");
		await drain();
		vi.advanceTimersByTime(2_799);
		await drain();
		expect(read.settled()).toBe(false);
		expect(build.seen.signal?.aborted).toBe(false);
		vi.advanceTimersByTime(1);
		await drain();
		expect(String(read.error())).toContain(
			"history://Child: the read stopped after 3 s because a message came in. Nothing was read; read again once it is answered.",
		);
		expect(build.seen.signal?.aborted).toBe(true);
		// No note: the read ended when it would have given one.
		expect(r.notes).toEqual([]);
	});

	it("gives up at the read's limit, saying what it waited for, while the start's scan of the tree hangs in the store, and ends on a message", async () => {
		const t = await tree();
		watch(holdWrite(t, SIBLING));
		// The start's scan registers the tree's stored agents in the registry's queue of scans; its read of the
		// sibling's head waits for the held write, so a listing queued behind it waits too.
		const start = watch(
			registerPersistedSubagents(AgentRegistry.global(), ROOT, { hydrateHistory: true, storage: t.storage }),
		);
		await ioTurns(t);
		expect(start.settled()).toBe(false);
		const steered = readContext(t);
		vi.useFakeTimers();
		// No agent is named Nobody, so both reads list the caller's agents.
		const read = watch(InternalUrlRouter.instance().resolve("history://Nobody", t.context));
		const ended = watch(InternalUrlRouter.instance().resolve("history://Nobody", steered.context));
		await ioTurns(t);
		vi.advanceTimersByTime(4_000);
		await drain();
		steered.steering.abort("user");
		await drain();
		expect(String(ended.error())).toContain(
			"history://Nobody: the read stopped after 4 s because a message came in. Nothing was read; read again once it is answered.",
		);
		vi.advanceTimersByTime(STORE_WAIT_MS - 4_000 - 1);
		await drain();
		expect(read.settled()).toBe(false);
		vi.advanceTimersByTime(1);
		await drain();
		expect(String(read.error())).toContain(`history://Nobody: ${LISTING}, 10 s after the read started. ${RETRY}`);
		expect(start.settled()).toBe(false);
	});

	it("ends a read when the caller stops it, while it builds", async () => {
		const t = await tree();
		const build = heldBuild();
		registerHandle(t, { settle: async () => {}, render: build.render });
		const r = readContext(t);
		const read = watch(InternalUrlRouter.instance().resolve("history://Child", r.context));
		await drain();
		r.stop.abort(new Error("stopped by the caller"));
		await drain();
		expect(String(read.error())).toContain("stopped by the caller");
		expect(build.seen.signal?.aborted).toBe(true);
	});

	it("shows the read tool's note while a read waits, and ends the read tool's read when a message comes in", async () => {
		const t = await tree();
		const build = heldBuild();
		registerHandle(t, { settle: async () => {}, render: build.render });
		const updates: string[] = [];
		const steering = new AbortController();
		vi.useFakeTimers();
		const read = watch(
			new ReadTool(t.tools).execute(
				"read",
				{ path: "history://Child" },
				undefined,
				update => {
					updates.push(readText(update));
				},
				{ toolCall: { id: "read", steeringSignal: steering.signal } } as never,
			),
		);
		await ioTurns(t);
		vi.advanceTimersByTime(3_000);
		await ioTurns(t);
		expect(updates).toEqual([
			"history://Child: building Child's whole transcript (3 s so far); `?turns=-2` reads the newest turns without building the rest.",
		]);
		steering.abort("user");
		await ioTurns(t);
		const ended = read.settled() ? (read.error() ?? readText(read.value()!)) : "still running";
		expect(String(ended)).toContain("the read stopped after 3 s because a message came in");
		expect(build.seen.signal?.aborted).toBe(true);
	});
});

describe("a helper finds the root session's ended direct child without the agent list", () => {
	/** A read of `url` by `tools`' caller, as its read tool makes it, with the notes the read gives. */
	function readAs(t: Tree, tools: ToolSession, url: string, notes: string[] = []) {
		return InternalUrlRouter.instance().resolve(url, {
			sessionFile: tools.getSessionFile?.() ?? ROOT,
			sessionStorage: t.storage,
			session: tools,
			onWaitNote: note => {
				notes.push(note);
			},
		});
	}

	/** A read that only the agent list answers: it shows the list is still held. */
	function listing(t: Tree) {
		return watch(InternalUrlRouter.instance().resolve("history://", t.context));
	}

	it("waits for the agent list, as before, when the main session runs on another thread, and then reads and delivers", async () => {
		const t = await tree();
		// The main agent's handle, homed on another thread, as a helper on a worker thread sees it.
		AgentRegistry.global().register({
			id: "Main",
			displayName: "Main",
			kind: "main",
			session: { instanceKey: "another-thread:Main" } as never,
			sessionFile: ROOT,
			sessionStorage: t.storage,
			status: "running",
		});
		const tools = await helperTools(t);
		const messages = reviveChild();
		watch(holdWrite(t, SIBLING));
		const notes: string[] = [];
		vi.useFakeTimers();
		const read = watch(readAs(t, tools, "history://Child", notes));
		const sending = new WriteTool(tools).execute("message", { path: "agent://Child", content: "go on" });
		const sent = watch(sending);
		await ioTurns(t);
		vi.advanceTimersByTime(3_000);
		await drain();
		expect(notes).toEqual([`history://Child: ${LISTING}; the read waits for it up to 10 s (3 s so far).`]);
		vi.advanceTimersByTime(STORE_WAIT_MS - 3_000);
		await drain();
		expect(String(read.error())).toContain(`history://Child: ${LISTING}, 10 s after the read started. ${RETRY}`);
		expect(sent.settled()).toBe(false);
		expect(AgentRegistry.global().get("Child")).toBeUndefined();
		vi.useRealTimers();
		t.backend.letGo(SIBLING);
		expect((await sending).content).toEqual([{ type: "text", text: "Queued for Child (was parked; revived)." }]);
		expect(messages).toMatchObject([{ from: "Helper", to: "Child", body: "go on" }]);
		expect(messages).toHaveLength(1);
	});

	it("leaves a Vibe child of the root to the agent list for a helper, as for the main agent, with the same answer", async () => {
		const t = await tree();
		t.root.appendCustomEntry(VIBE_LIFECYCLE_CUSTOM_TYPE, {
			version: VIBE_LIFECYCLE_VERSION,
			action: "spawn",
			id: "Child",
			ownerId: "Main",
			parentSessionId: t.root.getSessionId(),
			cli: "fast",
			agent: "sonic",
			childSessionFile: "Child.jsonl",
			createdAt: 1,
		});
		await settle(t.storage, ROOT);
		await registerLiveMain(t);
		const helper = await helperTools(t);
		const main = mainTools(t);
		const messages = reviveChild();
		watch(holdWrite(t, SIBLING));
		vi.useFakeTimers();
		const reads = [helper, main].map(tools => readAs(t, tools, "history://Child"));
		const sends = [helper, main].map(tools =>
			new WriteTool(tools).execute("message", { path: "agent://Child", content: "go on" }),
		);
		const waits = [...reads.map(read => watch(read)), ...sends.map(send => watch(send))];
		await ioTurns(t);
		vi.advanceTimersByTime(STORE_WAIT_MS - 1);
		await drain();
		expect(waits.map(wait => wait.settled())).toEqual([false, false, false, false]);
		vi.useRealTimers();
		t.backend.letGo(SIBLING);
		// The list keeps a Vibe child out of the registry; its stored transcript still reads, the same for both.
		const [helperRead, mainRead] = await Promise.all(reads);
		expect(helperRead.content).toContain("# Child (stored)");
		expect(helperRead.content).toContain("Child: second answer");
		expect(helperRead.content).toBe(mainRead.content);
		const [helperSent, mainSent] = await Promise.all(sends);
		expect(helperSent.isError).toBe(true);
		expect(mainSent.isError).toBe(true);
		expect(readText(helperSent)).toContain('Unknown agent "Child"');
		expect(readText(helperSent)).toBe(readText(mainSent));
		expect(AgentRegistry.global().get("Child")).toBeUndefined();
		expect(messages).toEqual([]);
	});

	it("leaves a name in another letter case to the agent list for a helper, as for the main agent, with the same answer", async () => {
		const t = await tree();
		await registerLiveMain(t);
		const helper = await helperTools(t);
		const messages = reviveChild();
		watch(holdWrite(t, SIBLING));
		vi.useFakeTimers();
		const reads = [helper, mainTools(t)].map(tools => readAs(t, tools, "history://child"));
		const waits = reads.map(watch);
		await ioTurns(t);
		vi.advanceTimersByTime(STORE_WAIT_MS - 1);
		await drain();
		expect(waits.map(wait => wait.settled())).toEqual([false, false]);
		vi.useRealTimers();
		t.backend.letGo(SIBLING);
		const [helperRead, mainRead] = await Promise.all(reads);
		expect(helperRead.content).toContain("Child: second answer");
		expect(helperRead.content).toBe(mainRead.content);
		// Once the list has registered the child, a helper's miscased message finds it.
		const sent = await new WriteTool(helper).execute("message", { path: "agent://child", content: "go on" });
		expect(sent.content).toEqual([{ type: "text", text: "Queued for Child (was parked; revived)." }]);
		expect(messages).toMatchObject([{ from: "Helper", to: "Child", body: "go on" }]);
	});

	it("reads and messages the live agent that holds the child's id for a helper, while the agent list is held", async () => {
		const t = await tree();
		await registerLiveMain(t);
		const live: IrcMessage[] = [];
		AgentRegistry.global().register({
			id: "Child",
			displayName: "task",
			kind: "sub",
			session: {
				messages: [],
				renderTranscript: async () => "live text",
				deliverIrcMessage: async (message: IrcMessage) => {
					live.push(message);
					return "injected";
				},
			} as never,
			sessionFile: CHILD,
			sessionStorage: t.storage,
			status: "running",
		});
		const helper = await helperTools(t);
		const revived = reviveChild();
		const held = watch(holdWrite(t, SIBLING));
		const read = await readAs(t, helper, "history://Child");
		expect(read.content).toContain("live text");
		expect(read.notes).toContain("Source: live session");
		const sent = await new WriteTool(helper).execute("message", { path: "agent://Child", content: "go on" });
		expect(sent.content).toEqual([{ type: "text", text: "Delivered to Child." }]);
		expect(live).toMatchObject([{ from: "Helper", to: "Child", body: "go on" }]);
		expect(revived).toEqual([]);
		expect(held.settled()).toBe(false);
	});

	for (const caller of ["Main", "Helper"] as const) {
		const who = caller === "Main" ? "the main agent" : "a helper";

		it(`reads the root's ended direct child for ${who} at once while the agent list is held`, async () => {
			const t = await tree();
			await registerLiveMain(t);
			const tools = caller === "Main" ? mainTools(t) : await helperTools(t);
			const held = watch(holdWrite(t, SIBLING));
			vi.useFakeTimers();
			const list = listing(t);
			const read = watch(new ReadTool(tools).execute("read", { path: "history://Child" }));
			await ioTurns(t);
			expect(read.error()).toBeUndefined();
			expect(read.settled()).toBe(true);
			expect(readText(read.value()!)).toContain("Child: second answer");
			expect(list.settled()).toBe(false);
			expect(held.settled()).toBe(false);
			expect(AgentRegistry.global().get("Sibling")).toBeUndefined();
		});

		it(`delivers ${who}'s message to the root's ended direct child once and wakes it, at once while the agent list is held`, async () => {
			const t = await tree();
			await registerLiveMain(t);
			const tools = caller === "Main" ? mainTools(t) : await helperTools(t);
			const messages = reviveChild();
			const held = watch(holdWrite(t, SIBLING));
			vi.useFakeTimers();
			const list = listing(t);
			const sent = watch(new WriteTool(tools).execute("message", { path: "agent://Child", content: "go on" }));
			await ioTurns(t);
			expect(sent.error()).toBeUndefined();
			expect(sent.settled()).toBe(true);
			expect(sent.value()?.content).toEqual([{ type: "text", text: "Queued for Child (was parked; revived)." }]);
			expect(sent.value()?.details?.message?.receipts).toMatchObject([{ to: "Child", outcome: "revived" }]);
			expect(messages).toHaveLength(1);
			expect(messages).toMatchObject([{ from: caller, to: "Child", body: "go on" }]);
			expect(list.settled()).toBe(false);
			expect(held.settled()).toBe(false);
		});
	}
});
