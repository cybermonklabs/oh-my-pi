/**
 * A subagent the task executor spawns gets a transcript path no session has: its open reads nothing of
 * that path, and its run starts without waiting for the transcript's header to be stored. The header is
 * stored once the store takes it, as the transcript's first line, and the run's own entries follow it.
 */
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { LoadExtensionsResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { readRpcSubagentTranscript, RpcSubagentRegistry } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-subagents";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { CreateAgentSessionResult } from "@oh-my-pi/pi-coding-agent/sdk";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { PathWatchingSqlClient } from "../helpers/path-watching-sql-client";
import { nextTurn, storedIds } from "../helpers/refusing-session-stores";
import { createSessionDefaults } from "../helpers/session-defaults";

const ends: Array<() => Promise<void>> = [];
const tempDirs: TempDir[] = [];

beforeEach(() => {
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
});

afterEach(async () => {
	vi.restoreAllMocks();
	for (const end of ends.splice(0)) await end();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	for (const tempDir of tempDirs.splice(0)) tempDir.removeSync();
});

function assistantStop(): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "done" }],
		api: "openai-responses",
		provider: "openai",
		model: "mock",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

/** A child session that yields at once, writing through the manager the executor opened; `onPrompt` runs first. */
function yieldingChild(sessionManager: SessionManager, onPrompt: () => void): AgentSession {
	const listeners: Array<(event: AgentSessionEvent) => void> = [];
	const state = { messages: [] as AssistantMessage[] };
	return {
		...createSessionDefaults(),
		state,
		agent: { state: { systemPrompt: ["child"] } },
		model: undefined,
		extensionRunner: undefined,
		sessionManager,
		getActiveToolNames: () => ["yield"],
		getEnabledToolNames: () => ["yield"],
		subscribe: (listener: (event: AgentSessionEvent) => void) => {
			listeners.push(listener);
			return () => {};
		},
		prompt: async () => {
			onPrompt();
			const reply = assistantStop();
			state.messages.push(reply);
			sessionManager.appendMessage(reply);
			for (const listener of listeners) {
				listener({
					type: "tool_execution_end",
					toolCallId: "yield-call",
					toolName: "yield",
					result: {
						content: [{ type: "text", text: "Result submitted." }],
						details: { status: "success", data: {} },
					},
					isError: false,
				});
			}
			return true;
		},
		getLastAssistantMessage: () => state.messages.at(-1),
	} as unknown as AgentSession;
}

it("a spawned subagent's open reads nothing of its new transcript and its run starts while the header write is held", async () => {
	const tempDir = TempDir.createSync("@omp-executor-fresh-spawn-open-");
	tempDirs.push(tempDir);
	const database = tempDir.join("sessions.sqlite");
	const cwd = tempDir.join("project");
	await fs.mkdir(cwd, { recursive: true });
	const sessionsDir = tempDir.join("sessions");
	const parentStorage = await SqlSessionStorage.create({ client: new SQL(`sqlite:${database}`), claims: true });
	const parent = SessionManager.create(cwd, sessionsDir, parentStorage);
	parent.appendMessage({ role: "user", content: "parent question", timestamp: Date.now() });
	parent.appendMessage(assistantStop());
	await parent.flush();
	const parentFile = parent.getSessionFile();
	if (!parentFile) throw new Error("Expected the parent session file");
	const childFile = path.join(parentFile.slice(0, -".jsonl".length), "Worker.jsonl");
	await parent.close();
	await parentStorage.drain();

	// The parent's store from here on, its child's transcript watched.
	const client = new PathWatchingSqlClient(new SQL(`sqlite:${database}`), childFile);
	ends.push(() => client.end());
	const sqlStorage = await SqlSessionStorage.create({ client, claims: true });
	const resumed = await SessionManager.open(parentFile, undefined, sqlStorage, { throwIfMissing: true });
	ends.unshift(() => resumed.close());

	const opened = { child: false, prompted: false };
	const open = SessionManager.open.bind(SessionManager);
	vi.spyOn(SessionManager, "open").mockImplementation(async (...args: Parameters<typeof SessionManager.open>) => {
		const manager = await open(...args);
		if (args[0] === childFile) opened.child = true;
		return manager;
	});
	vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
		agents: [{ name: "task", description: "Task agent", systemPrompt: "Work.", source: "bundled" }],
		projectAgentsDir: null,
	});
	vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async (options = {}) => {
		const sessionManager = options.sessionManager;
		if (!sessionManager) throw new Error("Expected the executor to open a child session manager");
		ends.unshift(() => sessionManager.close());
		return {
			session: yieldingChild(sessionManager, () => {
				opened.prompted = true;
			}),
			extensionsResult: {} as unknown as LoadExtensionsResult,
			setToolUIContext: () => {},
			eventBus: new EventBus(),
		} satisfies CreateAgentSessionResult;
	});
	const toolSession = {
		cwd,
		hasUI: false,
		settings: Settings.isolated({ "async.enabled": false, "task.isolation.enabled": false }),
		getSessionFile: () => resumed.getSessionFile() ?? null,
		getArtifactsDir: () => resumed.getArtifactsDir(),
		getSessionSpawns: () => "*",
		sessionManager: resumed,
		modelRegistry: {
			authStorage: undefined,
			refresh: async () => {},
			getAvailable: () => [],
			getApiKey: async () => null,
		} as unknown as ModelRegistry,
	} as unknown as ToolSession;
	const tool = await TaskTool.create(toolSession);

	const counted = { fresh: SessionManager.freshOpens.fresh, read: SessionManager.freshOpens.read };
	const held = client.holdWrites();
	const execution = tool.execute("spawn-worker", { agent: "task", name: "Worker", task: "Do the work." });
	try {
		await held;
		// The open of a session that is no fresh spawn returns only once this write is stored. The bound counts
		// event-loop turns, enough for the executor's own file and model setup between the open and the prompt.
		for (let turn = 0; turn < 100_000 && !opened.prompted; turn++) await nextTurn();
		expect({
			...opened,
			fresh: SessionManager.freshOpens.fresh - counted.fresh,
			read: SessionManager.freshOpens.read - counted.read,
			stored: client.writesStored,
		}).toEqual({ child: true, prompted: true, fresh: 1, read: 0, stored: 0 });
	} finally {
		client.releaseWrites();
	}
	const result = await execution;
	expect(result.details?.results[0]?.exitCode).toBe(0);
	await sqlStorage.drain();

	const reader = await SqlSessionStorage.create({ client: new SQL(`sqlite:${database}`) });
	const stored = await reader.readText(childFile);
	const records = stored
		.split("\n")
		.filter(line => line.trim().length > 0)
		.map(line => JSON.parse(line) as { type: string; message?: { role?: string } });
	expect(records[0]?.type).toBe("title");
	expect(records[1]?.type).toBe("session");
	expect(records.some(record => record.type === "message" && record.message?.role === "assistant")).toBe(true);
	expect(storedIds(stored).length).toBeGreaterThan(1);
}, 60_000);

it("a caller that names the id itself opens the transcript as before", async () => {
	const tempDir = TempDir.createSync("@omp-executor-named-id-");
	tempDirs.push(tempDir);
	const database = tempDir.join("sessions.sqlite");
	const cwd = tempDir.join("project");
	await fs.mkdir(cwd, { recursive: true });
	const storage = await SqlSessionStorage.create({ client: new SQL(`sqlite:${database}`), claims: true });
	const parent = SessionManager.create(cwd, tempDir.join("sessions"), storage);
	parent.appendMessage({ role: "user", content: "parent question", timestamp: Date.now() });
	parent.appendMessage(assistantStop());
	await parent.flush();
	const parentFile = parent.getSessionFile();
	if (!parentFile) throw new Error("Expected the parent session file");
	const artifactsDir = parentFile.slice(0, -".jsonl".length);
	await storage.load({ dirs: [artifactsDir] });
	ends.push(() => parent.close());

	vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async (options = {}) => {
		const sessionManager = options.sessionManager;
		if (!sessionManager) throw new Error("Expected the executor to open a child session manager");
		ends.unshift(() => sessionManager.close());
		return {
			session: yieldingChild(sessionManager, () => {}),
			extensionsResult: {} as unknown as LoadExtensionsResult,
			setToolUIContext: () => {},
			eventBus: new EventBus(),
		} satisfies CreateAgentSessionResult;
	});
	const counted = { fresh: SessionManager.freshOpens.fresh, read: SessionManager.freshOpens.read };
	// runSubprocess with an id of the caller's own: no allocator says the path is new, so the open reads it.
	const result = await runSubprocess({
		cwd,
		artifactsDir,
		sessionFile: parentFile,
		sessionStorage: storage,
		agent: { name: "task", description: "named", systemPrompt: "work", tools: ["read"], source: "bundled" },
		task: "do the work",
		index: 0,
		id: "NamedById",
		settings: Settings.isolated({ "async.enabled": false, "task.isolation.enabled": false }),
		enableLsp: false,
		enableMCP: false,
		enableIrc: false,
	});
	expect(result.exitCode).toBe(0);
	expect({
		fresh: SessionManager.freshOpens.fresh - counted.fresh,
		read: SessionManager.freshOpens.read - counted.read,
	}).toEqual({ fresh: 0, read: 0 });
}, 60_000);

it("the RPC transcript for a completed worker follows its first-write collision", async () => {
	const dir = TempDir.createSync("@omp-executor-fresh-collision-");
	tempDirs.push(dir);
	const database = `sqlite:${dir.join("sessions.sqlite")}`;
	const parent = dir.join("parent.jsonl");
	const artifactsDir = dir.join("parent");
	const original = path.join(artifactsDir, "Worker.jsonl");
	const writerClient = new SQL(database);
	const readerClient = new SQL(database);
	ends.push(
		() => writerClient.end(),
		() => readerClient.end(),
	);
	const writer = await SqlSessionStorage.create({ client: writerClient, claims: true });
	const reader = await SqlSessionStorage.create({ client: readerClient, claims: true });
	await writer.load({ dirs: [artifactsDir] });

	const held = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const publish = writer.writeLinesAtomic.bind(writer);
	vi.spyOn(writer, "writeLinesAtomic").mockImplementation(async (key, lines, options) => {
		if (key === original && options?.expectedSize === null) {
			held.resolve();
			await release.promise;
		}
		return publish(key, lines, options);
	});
	vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
		const manager = options?.sessionManager;
		if (!manager) throw new Error("Expected the worker's session manager");
		ends.unshift(() => manager.close());
		return {
			session: yieldingChild(manager, () => {}),
			extensionsResult: {} as LoadExtensionsResult,
			setToolUIContext: () => {},
			eventBus: new EventBus(),
		};
	});
	const eventBus = new EventBus();
	const rpc = new RpcSubagentRegistry(eventBus, () => {});
	const execution = runSubprocess({
		cwd: dir.path(),
		artifactsDir,
		sessionFile: parent,
		sessionStorage: writer,
		newTranscript: true,
		eventBus,
		agent: { name: "task", description: "worker", systemPrompt: "work", tools: ["read"], source: "bundled" },
		task: "do the work",
		index: 0,
		id: "Worker",
		settings: Settings.isolated({ "async.enabled": false, "task.isolation.enabled": false }),
		enableLsp: false,
		enableMCP: false,
		enableIrc: false,
	});
	try {
		await held.promise;
		const competitor = await SessionManager.open(original, undefined, reader, {
			initialCwd: dir.path(),
			suppressBreadcrumb: true,
		});
		competitor.appendMessage({ role: "user", content: "the other writer's message", timestamp: Date.now() });
		await competitor.flush();
		await competitor.close();
		expect(await reader.readText(original)).toContain("the other writer's message");
		release.resolve();

		expect((await execution).exitCode).toBe(0);
		const completed = rpc.resolveSessionFile({ subagentId: "Worker" });
		expect(completed).not.toBe(original);
		await reader.refresh({ paths: [completed] });
		const transcript = await readRpcSubagentTranscript(completed, 0, reader);
		expect(transcript.messages).toMatchObject([{ role: "assistant", content: [{ type: "text", text: "done" }] }]);
		expect(await reader.readText(original)).toContain("the other writer's message");
	} finally {
		release.resolve();
		rpc.dispose();
		await execution;
	}
}, 60_000);

it("keeps the launch reservation while a timed-out completion flush is still running", async () => {
	const dir = TempDir.createSync("@omp-executor-fresh-finish-");
	tempDirs.push(dir);
	const client = new SQL("sqlite::memory:");
	ends.push(() => client.end());
	const storage = await SqlSessionStorage.create({ client });
	const artifactsDir = dir.join("parent");
	await storage.load({ dirs: [artifactsDir] });
	let flushing: Promise<void> | undefined;
	const release = Promise.withResolvers<void>();
	vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
		const manager = options?.sessionManager;
		if (!manager) throw new Error("Expected the worker's session manager");
		ends.unshift(() => manager.close());
		const flush = manager.flush.bind(manager);
		vi.spyOn(manager, "flush").mockImplementation(() => {
			flushing = release.promise.then(flush);
			return flushing;
		});
		return {
			session: yieldingChild(manager, () => {}),
			extensionsResult: {} as LoadExtensionsResult,
			setToolUIContext: () => {},
			eventBus: new EventBus(),
		};
	});
	const registry = AgentRegistry.global();
	let cleanup: Promise<void> | undefined;
	try {
		const result = await runSubprocess({
			cwd: dir.path(),
			artifactsDir,
			sessionFile: dir.join("parent.jsonl"),
			sessionStorage: storage,
			newTranscript: true,
			keepAlive: false,
			cleanupGraceMs: 25,
			onCleanupDeferred: pending => {
				cleanup = pending;
			},
			agent: { name: "task", description: "worker", systemPrompt: "work", tools: ["read"], source: "bundled" },
			task: "do the work",
			index: 0,
			id: "Worker",
			settings: Settings.isolated({ "async.enabled": false, "task.isolation.enabled": false }),
			enableLsp: false,
			enableMCP: false,
			enableIrc: false,
		});
		expect(result.exitCode).toBe(0);
		expect(flushing).toBeDefined();
		const second = registry.reserveLaunch("Worker");
		if (second !== undefined) registry.releaseLaunch("Worker", second);
		expect(second).toBeUndefined();
		expect(cleanup).toBeDefined();
		release.resolve();
		await cleanup;
		const next = registry.reserveLaunch("Worker");
		if (next !== undefined) registry.releaseLaunch("Worker", next);
		expect(next).toBeDefined();
	} finally {
		release.resolve();
		await flushing;
	}
}, 60_000);
