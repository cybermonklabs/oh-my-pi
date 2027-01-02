/**
 * `read agent://<id>` while the session store does not answer.
 *
 * A subagent the registry holds in the caller's own tree is read without the
 * store when it has published or its session is live: `<id>.md` lies in the
 * directory of its transcript, and its session holds its progress. Every other
 * read, a parked subagent's progress among them, ends at the call's abort or at
 * the read's one-minute deadline.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { AgentProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/agent-protocol";
import { resetRegisteredArtifactDirsForTests } from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import {
	AgentRegistry,
	type AgentRegistryApi,
	type AgentStatus,
} from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import type { IrcMessage } from "@oh-my-pi/pi-coding-agent/irc/irc-types";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { TempDir } from "@oh-my-pi/pi-utils";

/**
 * A file store whose every asynchronous call waits until the test releases it, as a SQL store with no free connection does.
 * It is a custom store, as a SQL store is: plain file storage stands for the disk, which the lookups read without it.
 */
interface HungStore {
	storage: SessionStorage;
	/** Every asynchronous call; each settles once the store is released and the file store answered it. */
	calls: Promise<unknown>[];
	/** The method of each call in {@link calls}, in order. */
	methods: string[];
	/** Resolves once the store has been called `count` times. */
	asked(count?: number): Promise<void>;
	release(): void;
}

function hungStore(): HungStore {
	const files = new (class HungFileSessionStorage extends FileSessionStorage {})();
	const gate = Promise.withResolvers<void>();
	const waiters: { count: number; resolve: () => void }[] = [];
	const store: HungStore = {
		storage: new Proxy(files, {
			get(target, key) {
				const value: unknown = Reflect.get(target, key, target);
				if (typeof value !== "function") return value;
				return (...args: unknown[]) => {
					const result: unknown = value.apply(target, args);
					if (!(result instanceof Promise)) return result;
					const call = gate.promise.then(() => result);
					store.calls.push(call);
					store.methods.push(String(key));
					for (const waiter of waiters) if (store.calls.length >= waiter.count) waiter.resolve();
					return call;
				};
			},
		}),
		calls: [],
		methods: [],
		asked(count = 1) {
			const { promise, resolve } = Promise.withResolvers<void>();
			if (store.calls.length >= count) resolve();
			else waiters.push({ count, resolve });
			return promise;
		},
		release: () => gate.resolve(),
	};
	return store;
}

/** `promise`'s value, or `"asked the store"` as soon as the read waits on the hung store instead. */
function withoutStore<T>(promise: Promise<T>): Promise<T | "asked the store"> {
	return Promise.race([promise, store.asked().then(() => "asked the store" as const)]);
}

/** How a promise has settled so far. */
interface Tracked {
	state: "pending" | "fulfilled" | "rejected";
	error?: Error;
}

function track(promise: Promise<unknown>): Tracked {
	const tracked: Tracked = { state: "pending" };
	promise.then(
		() => {
			tracked.state = "fulfilled";
		},
		(error: unknown) => {
			tracked.state = "rejected";
			tracked.error = error as Error;
		},
	);
	return tracked;
}

/** One turn of the event loop, by which every reaction queued before it has run. Fake timers hold it. */
function nextTurn(): Promise<void> {
	return Bun.sleep(0);
}

/**
 * Moves the fake clock `ms` on, which fires the timers due by then, and goes back to the real clock
 * for a turn of the event loop: what those timers started has run when it resolves.
 */
async function afterFakeTime(ms: number): Promise<void> {
	vi.advanceTimersByTime(ms);
	vi.useRealTimers();
	await nextTurn();
}

let tempDir: TempDir;
let rootSessionFile: string;
let artifactsDir: string;
let store: HungStore;

function liveSession(messages: unknown[], streaming = false): AgentSession {
	return {
		messages,
		isStreaming: streaming,
		// The registry counts a run as open while its session has one started (AgentRegistry.isRunning).
		runStartedAt: streaming ? 1 : undefined,
		sessionManager: { getArtifactsDir: () => artifactsDir },
	} as unknown as AgentSession;
}

function registerSub(
	id: string,
	options: { status: AgentStatus; text?: string; sessionFile?: string; parentId?: string },
): void {
	AgentRegistry.global().register({
		id,
		displayName: id,
		kind: "sub",
		parentId: options.parentId ?? "Main",
		session:
			options.status === "parked"
				? null
				: liveSession(
						options.text
							? [{ role: "assistant", content: [{ type: "text", text: options.text }], timestamp: 1 }]
							: [],
						options.status === "running",
					),
		sessionFile: options.sessionFile ?? path.join(artifactsDir, `${id}.jsonl`),
		sessionStorage: store.storage,
		status: options.status,
	});
}

/** `read <url>` through the read tool as the main session, whose tree lives in the hung store. */
async function readText(url: string): Promise<string> {
	const session: ToolSession = {
		cwd: tempDir.path(),
		hasUI: false,
		getSessionFile: () => rootSessionFile,
		getSessionSpawns: () => "*",
		getArtifactsDir: () => artifactsDir,
		allocateOutputArtifact: async () => ({
			id: "agent-read",
			path: path.join(artifactsDir, "agent-read.log"),
		}),
		settings: Settings.isolated(),
		sessionManager: { getStorage: () => store.storage } as unknown as ToolSession["sessionManager"],
	};
	const result = await new ReadTool(session).execute("agent-read", { path: url });
	const output = result.content.find(part => part.type === "text");
	if (output?.type !== "text") throw new Error("Expected text output");
	return output.text;
}

async function resolveAgent(
	url: string,
	options: { sessionFile?: string; signal?: AbortSignal; agentRegistry?: AgentRegistryApi } = {},
) {
	return (
		await new AgentProtocolHandler().resolve(new URL(url) as never, {
			sessionFile: options.sessionFile ?? rootSessionFile,
			sessionStorage: store.storage,
			signal: options.signal,
			agentRegistry: options.agentRegistry,
		})
	).content;
}

async function targetKind(url: string, options: { signal?: AbortSignal } = {}) {
	const target = await InternalUrlRouter.instance().target(url, {
		sessionFile: rootSessionFile,
		sessionStorage: store.storage,
		signal: options.signal,
	});
	return target?.kind;
}

beforeEach(() => {
	AgentRegistry.resetGlobalForTests();
	InternalUrlRouter.resetForTests();
	resetRegisteredArtifactDirsForTests();
	tempDir = TempDir.createSync("@omp-agent-hung-store-");
	rootSessionFile = path.join(tempDir.path(), "session.jsonl");
	artifactsDir = rootSessionFile.slice(0, -".jsonl".length);
	fs.mkdirSync(artifactsDir, { recursive: true });
	store = hungStore();
	AgentRegistry.global().register({
		id: "Main",
		displayName: "main",
		kind: "main",
		session: liveSession([]),
		sessionFile: rootSessionFile,
		sessionStorage: store.storage,
	});
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	// Lets every read this test left waiting on the store run to its end.
	store.release();
	InternalUrlRouter.resetForTests();
	AgentRegistry.resetGlobalForTests();
	resetRegisteredArtifactDirsForTests();
	tempDir.removeSync();
});

describe("a subagent the registry holds in the caller's tree answers without the store", () => {
	it("reads a running subagent's progress", async () => {
		registerSub("ChainVerify", { status: "running", text: "checking the chain" });

		const text = await withoutStore(readText("agent://ChainVerify"));

		expect(text).toContain("ChainVerify (running)");
		expect(text).toContain("checking the chain");
	});

	it("reads an idle subagent's progress, which `read` locates first", async () => {
		registerSub("Builder", { status: "idle", text: "waiting for a reply" });

		const text = await withoutStore(readText("agent://Builder"));

		expect(text).toContain("Builder (idle)");
		expect(text).toContain("waiting for a reply");
	});

	it("reads a subagent below the caller when no main agent is registered", async () => {
		AgentRegistry.global().unregister("Main");
		registerSub("Builder", { status: "running", text: "compiling" });

		expect(await withoutStore(resolveAgent("agent://Builder"))).toContain("Builder (running)");
	});

	it("reads a sibling from a subagent caller in the main agent's tree", async () => {
		registerSub("Lead", { status: "running" });
		registerSub("Builder", { status: "running", text: "compiling" });
		const sessionFile = path.join(artifactsDir, "Lead.jsonl");

		expect(await withoutStore(resolveAgent("agent://Builder", { sessionFile }))).toContain("Builder (running)");
	});

	it("serves a published output from the subagent's own directory over its progress", async () => {
		registerSub("Builder", { status: "idle", text: "still talking" });
		fs.writeFileSync(path.join(artifactsDir, "Builder.md"), "final report");
		fs.writeFileSync(path.join(artifactsDir, "Builder.json"), JSON.stringify({ count: 7 }));
		const childDir = path.join(artifactsDir, "Builder");
		fs.mkdirSync(childDir);
		registerSub("Builder.Child", {
			status: "idle",
			text: "child still talking",
			parentId: "Builder",
			sessionFile: path.join(childDir, "Builder.Child.jsonl"),
		});
		fs.writeFileSync(path.join(childDir, "Builder.Child.md"), "child report");

		expect(await withoutStore(readText("agent://Builder"))).toBe("final report");
		expect(await withoutStore(resolveAgent("agent://Builder.Child"))).toBe("child report");
		expect(await withoutStore(resolveAgent("agent://Builder/count"))).toBe("7");
	});

	it("marks a published output as the previous run while the subagent runs a newer turn", async () => {
		registerSub("Visuals", { status: "running", text: "redrawing" });
		fs.writeFileSync(path.join(artifactsDir, "Visuals.md"), "first run report");

		const content = await withoutStore(resolveAgent("agent://Visuals"));

		expect(content).toStartWith("> `Visuals` is running a newer turn.");
		expect(content).toEndWith("first run report");
		expect(await withoutStore(targetKind("agent://Visuals"))).toBe("resource");
	});

	it("serves a parked subagent's published output", async () => {
		registerSub("Parked", { status: "parked" });
		fs.writeFileSync(path.join(artifactsDir, "Parked.md"), "parked report");

		expect(await withoutStore(readText("agent://Parked"))).toBe("parked report");
	});

	it("serves the output beside a transcript whose key is spelled through a missing directory", async () => {
		// A store that keeps keys as given keeps a child's key in its parent's spelling; the output path is normalized.
		registerSub("Builder", {
			status: "idle",
			text: "still talking",
			sessionFile: `${tempDir.path()}/ghost/../session/Builder.jsonl`,
		});
		fs.writeFileSync(path.join(artifactsDir, "Builder.md"), "final report");

		expect(await withoutStore(resolveAgent("agent://Builder"))).toBe("final report");
	});

	it("reads a subagent below the caller without asking the registry for the main agent", async () => {
		// On a worker thread each registry lookup is a call that blocks until the main thread answers.
		registerSub("Builder", { status: "running", text: "compiling" });
		const registry = AgentRegistry.global();
		const asked: string[] = [];
		const counting = new Proxy(registry, {
			get(target, key) {
				if (key === "get") {
					return (id: string) => {
						asked.push(id);
						return target.get(id);
					};
				}
				const value: unknown = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});

		const content = await withoutStore(resolveAgent("agent://Builder", { agentRegistry: counting }));

		expect(content).toContain("Builder (running)");
		expect(asked).not.toContain("Main");
	});
});

describe("a read that needs the store ends at the call's abort or at the deadline", () => {
	it("ends a hung read and locate of an unknown id when the call aborts", async () => {
		const controller = new AbortController();
		const read = track(resolveAgent("agent://Ghost", { signal: controller.signal }));
		const located = track(targetKind("agent://Ghost", { signal: controller.signal }));
		// The control: both wait on the store, and only the abort ends them.
		await store.asked(2);
		await nextTurn();
		expect([read.state, located.state]).toEqual(["pending", "pending"]);

		controller.abort();
		await nextTurn();

		for (const outcome of [read, located]) {
			expect(outcome.state).toBe("rejected");
			expect(outcome.error?.name).toBe("ToolAbortError");
			expect(outcome.error?.message).toContain("agent://Ghost");
		}
	});

	it("refuses at once, without the store, when the call was aborted before the read", async () => {
		const controller = new AbortController();
		controller.abort();

		const read = track(resolveAgent("agent://Ghost", { signal: controller.signal }));
		await nextTurn();

		expect(read.state).toBe("rejected");
		expect(read.error?.name).toBe("ToolAbortError");
		expect(store.calls).toHaveLength(0);
	});

	it("keeps waiting on the store for a hung read and locate before one minute", async () => {
		const controller = new AbortController();
		vi.useFakeTimers();
		const read = track(resolveAgent("agent://Ghost", { signal: controller.signal }));
		const located = track(targetKind("agent://Ghost", { signal: controller.signal }));
		await store.asked(2);

		await afterFakeTime(59_999);

		expect([read.state, located.state]).toEqual(["pending", "pending"]);
		// Ends both reads here rather than in a later test.
		controller.abort();
		await nextTurn();
		expect([read.state, located.state]).toEqual(["rejected", "rejected"]);
	});

	it("ends a hung read of a parked subagent's progress, which its transcript in the store holds", async () => {
		registerSub("Parked", { status: "parked" });
		fs.writeFileSync(
			path.join(artifactsDir, "Parked.jsonl"),
			`${JSON.stringify({ type: "session", version: CURRENT_SESSION_VERSION, id: "parked", timestamp: "2026-12-30T00:00:00.000Z", cwd: "/tmp" })}\n`,
		);
		vi.useFakeTimers();
		const read = track(resolveAgent("agent://Parked"));
		await store.asked();

		await afterFakeTime(60_000);

		expect(read.state).toBe("rejected");
		expect(read.error?.message).toContain("agent://Parked did not resolve within 1m");
	});

	it("ends a hung read and locate at one minute, with what to do next", async () => {
		vi.useFakeTimers();
		const read = track(resolveAgent("agent://Ghost"));
		const located = track(targetKind("agent://Ghost"));
		await store.asked(2);

		await afterFakeTime(60_000);

		for (const outcome of [read, located]) {
			expect(outcome.state).toBe("rejected");
			expect(outcome.error?.message).toContain("agent://Ghost did not resolve within 1m");
			expect(outcome.error?.message).toContain("Read it again later");
		}
	});

	it("looks a subagent of another session tree up in the store, within the deadline", async () => {
		const otherTree = path.join(tempDir.path(), "other");
		fs.mkdirSync(otherTree);
		registerSub("Stranger", { status: "running", sessionFile: path.join(otherTree, "Stranger.jsonl") });
		vi.useFakeTimers();

		const read = track(resolveAgent("agent://Stranger"));
		await store.asked();
		await afterFakeTime(60_000);

		expect(read.state).toBe("rejected");
		expect(read.error?.message).toContain("agent://Stranger did not resolve within");
	});

	it("looks a subagent whose transcript is in another backend up in the store, within the deadline", async () => {
		// Its transcript lies in the caller's tree, but on disk while the caller's tree is in the store.
		AgentRegistry.global().register({
			id: "OnDisk",
			displayName: "OnDisk",
			kind: "sub",
			parentId: "Main",
			session: liveSession(
				[{ role: "assistant", content: [{ type: "text", text: "compiling" }], timestamp: 1 }],
				true,
			),
			sessionFile: path.join(artifactsDir, "OnDisk.jsonl"),
			status: "running",
		});
		vi.useFakeTimers();

		const read = track(resolveAgent("agent://OnDisk"));
		await store.asked();
		await afterFakeTime(60_000);

		expect(read.state).toBe("rejected");
		expect(read.error?.message).toContain("agent://OnDisk did not resolve within");
	});

	it("stops a lookup the deadline ended before it lists output directories", async () => {
		vi.useFakeTimers();
		const read = track(resolveAgent("agent://Ghost"));
		await store.asked();
		await afterFakeTime(60_000);
		expect(read.state).toBe("rejected");
		const listed: string[] = [];
		const readdir = fsPromises.readdir;
		vi.spyOn(fsPromises, "readdir").mockImplementation(((target: fs.PathLike, options?: unknown) => {
			listed.push(String(target));
			return readdir(target, options as never);
		}) as unknown as typeof fsPromises.readdir);

		store.release();
		await Promise.all(store.calls);
		await nextTurn();

		expect(listed.filter(dir => dir.startsWith(tempDir.path()))).toEqual([]);
	});
});

/** `write <url>` of a message from the main session, whose tree lives in the hung store. */
async function sendMessage(url: string, options: { signal?: AbortSignal } = {}) {
	const session: ToolSession = {
		cwd: tempDir.path(),
		hasUI: false,
		getSessionFile: () => rootSessionFile,
		getSessionSpawns: () => "*",
		getAgentId: () => "Main",
		agentRegistry: AgentRegistry.global(),
		settings: Settings.isolated(),
		sessionManager: {
			getStorage: () => store.storage,
			getEntries: () => [],
		} as unknown as ToolSession["sessionManager"],
	};
	return await new AgentProtocolHandler().write(new URL(url) as never, "go on", {
		session,
		signal: options.signal,
	});
}

describe("a message to an agent the caller's tree may hold ends at the call's abort or at the deadline", () => {
	it("sends to a parked subagent the registry holds in the caller's tree without the store", async () => {
		registerSub("Parked", { status: "parked" });

		const sent = await withoutStore(sendMessage("agent://Parked"));

		// The revival fails: this test installs no reviver. The send reached it without asking the store.
		expect(sent).not.toBe("asked the store");
	});

	it("keeps waiting on the store for the recipient before one minute", async () => {
		const controller = new AbortController();
		vi.useFakeTimers();
		const sent = track(sendMessage("agent://Ghost", { signal: controller.signal }));
		await store.asked();

		await afterFakeTime(59_999);

		expect(sent.state).toBe("pending");
		controller.abort();
		await nextTurn();
		expect(sent.state).toBe("rejected");
		expect(sent.error?.name).toBe("ToolAbortError");
		expect(sent.error?.message).toContain("Message to agent://Ghost not sent");
	});

	it("ends a message whose recipient does not resolve at one minute, saying nothing was sent", async () => {
		vi.useFakeTimers();
		const sent = track(sendMessage("agent://Ghost"));
		await store.asked();

		await afterFakeTime(60_000);

		expect(sent.state).toBe("rejected");
		expect(sent.error?.message).toContain("Message to agent://Ghost not sent");
		expect(sent.error?.message).toContain("did not resolve within 1m");
		expect(sent.error?.message).toContain("Nothing was delivered");
	});
});

/** A transcript of session `id` that holds only its header. */
function headerOnly(id: string): string {
	return `${JSON.stringify({ type: "session", version: CURRENT_SESSION_VERSION, id, timestamp: "2026-12-30T00:00:00.000Z", cwd: "/tmp" })}\n`;
}

/** A live agent `id` of the caller's tree that records the messages it takes. */
function liveRecipient(id: string, kind: "main" | "sub" = "sub"): IrcMessage[] {
	const messages: IrcMessage[] = [];
	const sessionFile = kind === "main" ? rootSessionFile : path.join(artifactsDir, `${id}.jsonl`);
	if (kind === "sub") fs.writeFileSync(sessionFile, headerOnly(`live-${id}`));
	AgentRegistry.global().unregister(id);
	AgentRegistry.global().register({
		id,
		displayName: id,
		kind,
		...(kind === "sub" ? { parentId: "Main" } : {}),
		status: "running",
		session: {
			...liveSession([]),
			deliverIrcMessage: async (message: IrcMessage) => {
				messages.push(message);
				return "injected";
			},
		} as unknown as AgentSession,
		sessionFile,
		sessionStorage: store.storage,
	});
	return messages;
}

/** `write <url>` of a message from `senderId`, whose transcript `sessionFile` lies in the store. */
async function sendAs(senderId: string, sessionFile: string, url: string) {
	const session: ToolSession = {
		cwd: tempDir.path(),
		hasUI: false,
		getSessionFile: () => sessionFile,
		getSessionSpawns: () => "*",
		getAgentId: () => senderId,
		taskDepth: senderId === "Main" ? 0 : 1,
		agentRegistry: AgentRegistry.global(),
		settings: Settings.isolated(),
		sessionManager: {
			getStorage: () => store.storage,
			getEntries: () => [],
		} as unknown as ToolSession["sessionManager"],
	};
	return await new AgentProtocolHandler().write(new URL(url) as never, `via ${url}`, { session });
}

describe("a message to a name that matches one live agent ignoring case asks the store one key, not the tree", () => {
	// The bus keeps the registry it first saw, which the registry reset of the last test replaced.
	beforeEach(() => IrcBus.resetGlobalForTests());
	afterEach(() => IrcBus.resetGlobalForTests());

	/** The root's transcript, which a subagent's climb to its root finds, and transcripts only a scan of the tree reads. */
	function parkedTree(): void {
		fs.writeFileSync(rootSessionFile, headerOnly("root"));
		fs.writeFileSync(path.join(artifactsDir, "Other.jsonl"), headerOnly("other"));
		fs.mkdirSync(path.join(artifactsDir, "Other"));
		fs.writeFileSync(path.join(artifactsDir, "Other", "Deep.jsonl"), headerOnly("deep"));
	}

	it("delivers main, MAIN and parent from a subagent to the main session", async () => {
		store.release();
		parkedTree();
		const main = liveRecipient("Main", "main");
		liveRecipient("Sender");

		for (const name of ["main", "MAIN", "parent"]) {
			await sendAs("Sender", path.join(artifactsDir, "Sender.jsonl"), `agent://${name}`);
		}

		expect(main.map(message => [message.from, message.to, message.body])).toEqual([
			["Sender", "Main", "via agent://main"],
			["Sender", "Main", "via agent://MAIN"],
			["Sender", "Main", "via agent://parent"],
		]);
		expect(AgentRegistry.global().get("Other")).toBeUndefined();
		// The climb to the root and the look for a transcript of exactly the typed name: keys alone, no transcript read.
		expect([...new Set(store.methods)]).toEqual(["exists"]);
	});

	// Only where `worker.jsonl` and `Worker.jsonl` are two files: this test store's `exists` follows the filesystem, so
	// where the filesystem ignores case it finds the live agent's `Worker.jsonl` under the typed name, which a store
	// exact by key does not.
	it.skipIf(process.platform === "darwin" || process.platform === "win32")(
		"delivers a miscased name from the main session to the live agent it matches",
		async () => {
			store.release();
			parkedTree();
			const worker = liveRecipient("Worker");

			await sendAs("Main", rootSessionFile, "agent://worker");

			expect(worker.map(message => [message.from, message.to])).toEqual([["Main", "Worker"]]);
			expect(AgentRegistry.global().get("Other")).toBeUndefined();
			expect([...new Set(store.methods)]).toEqual(["exists"]);
		},
	);
});
