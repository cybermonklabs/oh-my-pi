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
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	IndexedSessionStorage,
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
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { MemoryBackend } from "../helpers/memory-session-backend";
import { assistant, nextTurn } from "../helpers/refusing-session-stores";
import { readText } from "../helpers/ucodingagen8";

const ROOT = "/sessions/root.jsonl";
const SIBLING = "/sessions/root/Sibling.jsonl";
const CHILD = "/sessions/root/Child.jsonl";
/** How long a read waits for the store in all before it fails. */
const STORE_WAIT_MS = 10_000;

/** A memory backend that lists what it holds and whose writes to `held` paths wait until {@link letGo}. */
class HoldingBackend extends MemoryBackend {
	readonly held = new Set<string>();
	readonly refused = new Set<string>();
	readonly #gates = new Map<string, PromiseWithResolvers<void>>();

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

	/** The stored head and tail, which the roster reads for each transcript; the base class reads none. */
	override readSlices(
		target = "",
		prefixBytes = 0,
		suffixBytes = 0,
	): Promise<[prefix: string, suffix: string, title: SessionStorageReadTitle]> {
		const bytes = Buffer.from(this.sessions.get(target) ?? "");
		const prefix = bytes.subarray(0, prefixBytes).toString("utf8");
		const suffix = suffixBytes > 0 ? bytes.subarray(-suffixBytes).toString("utf8") : "";
		return Promise.resolve([prefix, suffix, undefined]);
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

/** Registers the child with its live session. */
async function registerLive(t: Tree): Promise<void> {
	const authStorage = await AuthStorage.create(path.join(t.dir.path(), "auth.db"));
	cleanups.push(() => authStorage.close());
	authStorage.keys.setRuntime("anthropic", "test-key");
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("claude-sonnet-4-5 is not in the bundled catalog");
	const agent = new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] }, convertToLlm });
	const session = new AgentSession({
		agent,
		sessionManager: t.child,
		settings: Settings.isolated({ "compaction.enabled": false }),
		modelRegistry: new ModelRegistry(authStorage),
	});
	AgentRegistry.global().register({
		id: "Child",
		displayName: "task",
		kind: "sub",
		session,
		sessionFile: CHILD,
		status: "running",
	});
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

function watch<T>(promise: Promise<T>): { settled: () => boolean; error: () => unknown } {
	let done = false;
	let failure: unknown;
	promise.then(
		() => {
			done = true;
		},
		(error: unknown) => {
			done = true;
			failure = error;
		},
	);
	return { settled: () => done, error: () => failure };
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
		const read = watch(InternalUrlRouter.instance().resolve("history://Child", t.context));
		const index = watch(InternalUrlRouter.instance().resolve("history://", t.context));
		await drain();
		vi.advanceTimersByTime(STORE_WAIT_MS);
		await drain();
		expect(String(read.error())).toContain(
			"history://Child: the session store has not finished writing this session's agent transcripts, which the read lists first, 10 s after the read started.",
		);
		expect(String(index.error())).toContain("history://: the session store has not finished writing");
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

	it("fails a read of an unregistered id 10 s after it started, when it waited for the agent list and then for the transcript", async () => {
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
		// The first write lands and the list ends; the sibling's stored transcript then waits for the next write.
		t.backend.letGo(SIBLING);
		t.backend.held.add(SIBLING);
		await ioTurns(t);
		vi.advanceTimersByTime(STORE_WAIT_MS - 9_500 - 1);
		await drain();
		expect(read.settled()).toBe(false);
		vi.advanceTimersByTime(1);
		await drain();
		expect(read.settled()).toBe(true);
		expect(String(read.error())).toContain(
			"history://Sibling: the session store has not finished writing Sibling's transcript, 10 s after the read started.",
		);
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
