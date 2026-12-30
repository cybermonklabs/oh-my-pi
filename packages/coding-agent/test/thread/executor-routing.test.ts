/**
 * Subagent runs routed into pooled worker threads, end to end: a real worker on the
 * direct-module entry with every thread service, a real child `AgentSession` homed there,
 * and a scripted OpenAI-compatible server the worker's model registry finds through
 * `models.yml` (the worker mirror re-reads it, so no spies reach into the worker).
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { __resetDirsFromEnvForTests, logger, removeWithRetries } from "@oh-my-pi/pi-utils";
import type { AgentProgress, SingleResult } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { AsyncJobManager } from "../../src/async/job-manager";
import type { EvalToolDescriptor } from "../../src/eval/types";
import { ModelRegistry } from "../../src/config/model-registry";
import { importExtensionModule } from "../../src/extensibility/extensions/loader";
import { Settings } from "../../src/config/settings";
import { IrcBus } from "../../src/irc/bus";
import { AgentLifecycleManager } from "../../src/registry/agent-lifecycle";
import { type AgentRef, AgentRegistry, MAIN_AGENT_ID } from "../../src/registry/agent-registry";
import { registerPersistedSubagents, suppressedTranscriptNote } from "../../src/registry/persisted-agents";
import { AgentSession } from "../../src/session/agent-session";
import { AgentStorage } from "../../src/session/agent-storage";
import type { AuthStorage } from "../../src/session/auth-storage";
import { CostGate } from "../../src/session/cost-gate";
import { hasRestorableTurn, INTERRUPTED_TURN_ERROR } from "../../src/session/exit-diagnostics";
import { convertToLlm } from "../../src/session/messages";
import { SessionManager } from "../../src/session/session-manager";
<<<<<<< HEAD
import { FileSessionStorage } from "../../src/session/session-storage";
||||||| 571236a1085b
=======
import { isSessionLeaseHeld, MemorySessionStorage, sessionJournalLiveness } from "../../src/session/session-storage";
import { createEvalCustomTools } from "../../src/task/eval-tools";
>>>>>>> 899836acd5f0
import { type ExecutorOptions, runSubagentFollowUpTurn, runSubprocess } from "../../src/task/executor";
import { createPersistedSubagentReviverFactory } from "../../src/task/persisted-revive";
import { type AgentDefinition, TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "../../src/task/types";
import { RemoteAgentSession, SessionHostClient } from "../../src/thread/remote-agent-session";
import { findRemoteSession } from "../../src/thread/session-directory";
import * as sessionMirror from "../../src/thread/session-mirror";
import { type AgentsThreadGlobals, agentsThreadService } from "../../src/thread/services/agents";
import { SubagentWorkerPool, setSubagentWorkerPoolForTests } from "../../src/thread/subagent-worker";
import { EventBus } from "../../src/utils/event-bus";
import type { ToolSession } from "../../src/tools";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { mirrorOf, waitFor } from "../helpers/t-coding-agen-34";

const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
const MODEL = "fake/fake-model";
const TEST_TIMEOUT_MS = 120_000;
setDefaultTimeout(TEST_TIMEOUT_MS);
/**
 * Scripted tasks are sentinels no other prompt text can contain: the session may wrap a task
 * (a date/cwd reminder prefixed to the first user turn) and sends side requests quoting other
 * text (one per discovered skill, compressing its description), so neither equality nor a
 * plain word like "hang" identifies the run's turn.
 */
const SCRIPT_ID = Bun.randomUUIDv7("hex");
const HANG_TASK = `omp-test-scripted-hang-${SCRIPT_ID}`;
const BG_JOB_TASK = `omp-test-scripted-bg-job-${SCRIPT_ID}`;
const READ_ROSTER_TASK = `omp-test-read-roster-${SCRIPT_ID}`;
/** In the routed agent's system prompt only, so a request without it is never the run's own turn. */
const AGENT_MARKER = `omp-test-agent-${SCRIPT_ID}`;
/** The one eval custom tool of the runs that carry one. */
const LOOKUP_ROWS: EvalToolDescriptor = {
	name: "lookup_rows",
	description: "Looks up rows by key.",
	parameters: { type: "object", properties: { key: { type: "string" } } },
	language: "python",
};
/** A task whose run defines {@link PARENT_LOOKUP} in its session's JavaScript kernel through an `eval` call. */
const DEFINE_TOOL_TASK = `omp-test-scripted-define-tool-${SCRIPT_ID}`;
/** A message whose turn calls {@link PARENT_LOOKUP} with key `a`. */
const CALL_TOOL_TASK = `omp-test-scripted-call-tool-${SCRIPT_ID}`;
/** What the kernel-defined {@link PARENT_LOOKUP} answers, before `:<key>`. */
const KERNEL_ANSWER = `omp-test-kernel-answer-${SCRIPT_ID}`;
/** A tool a parent's JavaScript kernel defines ({@link DEFINE_TOOL_CODE}). */
const PARENT_LOOKUP: EvalToolDescriptor = {
	name: "parent_lookup",
	description: "Looks up rows by key in the parent's kernel.",
	parameters: { type: "object", properties: { key: { type: "string" } } },
	language: "js",
};
/** The JavaScript cell that defines {@link PARENT_LOOKUP}; `tool()` reads the name, description and parameters. */
const DEFINE_TOOL_CODE = `tool(({ key }) => ${JSON.stringify(`${KERNEL_ANSWER}:`)} + key, ${JSON.stringify(PARENT_LOOKUP)});`;
/** The tool {@link SCOPE_LESS_EXTENSION_SOURCE} registers; a run's requests list it once the extension binds. */
const SCOPE_LESS_TOOL = "scope_less_probe";
/** An extension module that registers {@link SCOPE_LESS_TOOL}. */
const SCOPE_LESS_EXTENSION_SOURCE = `export default function (pi) {
	pi.registerTool({
		name: ${JSON.stringify(SCOPE_LESS_TOOL)},
		label: ${JSON.stringify(SCOPE_LESS_TOOL)},
		description: "Registered by a prepared extension its caller passed without a scope.",
		parameters: pi.arktype({}),
		loadMode: "essential",
		async execute() {
			return { content: [{ type: "text", text: "ok" }] };
		},
	});
}
`;

interface ChatMessage {
	role: string;
	content?: unknown;
}

function messageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map(part => (typeof part === "object" && part !== null && "text" in part ? String(part.text) : ""))
		.join("");
}

function isChatMessage(value: unknown): value is ChatMessage {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "role") === "string";
}

type Reply = { text: string } | { tool: string; args: Record<string, unknown> };

function chunks(reply: Reply): string {
	const base = { id: "chatcmpl-fake", object: "chat.completion.chunk", created: 0, model: "fake-model" };
	const delta =
		"text" in reply
			? { role: "assistant", content: reply.text }
			: {
					role: "assistant",
					tool_calls: [
						{
							index: 0,
							id: `call_${reply.tool}`,
							type: "function",
							function: { name: reply.tool, arguments: JSON.stringify(reply.args) },
						},
					],
				};
	const frames = [
		{ ...base, choices: [{ index: 0, delta, finish_reason: null }] },
		{ ...base, choices: [{ index: 0, delta: {}, finish_reason: "text" in reply ? "stop" : "tool_calls" }] },
		{ ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
	];
	return `${frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("")}data: [DONE]\n\n`;
}

/**
 * Scripted model. Only the routed agent's own turns (their system prompt carries
 * {@link AGENT_MARKER}) are scripted, by their last user message: containing
 * {@link BG_JOB_TASK} → an async `bash` call; containing {@link DEFINE_TOOL_TASK} → an `eval`
 * call running {@link DEFINE_TOOL_CODE}; containing {@link CALL_TOOL_TASK} → a
 * {@link PARENT_LOOKUP} call; containing {@link READ_ROSTER_TASK} → a bare `history://` read;
 * containing {@link HANG_TASK} → no answer until the request is aborted. A tool result is answered with `tool said: …`
 * (or `pong` when the roster read lists Closing); everything else (the job's
 * completion notice, side requests) → `pong`.
 */
class FakeModelServer {
	readonly #server: Bun.Server<undefined>;
	readonly #hangs: Array<() => void> = [];
	#hungRequest = Promise.withResolvers<void>();
	/** The model and tool names of each of the routed agent's own requests, in order. */
	readonly runRequests: Array<{ model: string; toolNames: string[] }> = [];
	/** The text of each tool result the routed agent's own requests end on, in order. */
	readonly toolResults: string[] = [];

	constructor() {
		this.#server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: request => this.#fetch(request),
		});
	}

	get port(): number {
		return this.#server.port ?? 0;
	}

	/** Resolves once a {@link HANG_TASK} request is being held. */
	hung(): Promise<void> {
		return this.#hungRequest.promise;
	}

	async writeModelsYml(agentDir: string): Promise<string> {
		const file = path.join(agentDir, "models.yml");
		await Bun.write(
			file,
			`providers:
  fake:
    baseUrl: http://127.0.0.1:${this.port}/v1
    auth: none
    api: openai-completions
    models:
      - id: fake-model
        name: Fake Model
        reasoning: false
        cost: { input: 1000, output: 1000, cacheRead: 0, cacheWrite: 0 }
      - id: fake-model-2
        name: Fake Model 2
        reasoning: false
        cost: { input: 1000, output: 1000, cacheRead: 0, cacheWrite: 0 }
`,
		);
		return file;
	}

	stop(): void {
		for (const release of this.#hangs.splice(0)) release();
		this.#server.stop(true);
	}

	async #fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		if (url.pathname.endsWith("/models")) {
			return Response.json({ object: "list", data: [{ id: "fake-model", object: "model", owned_by: "fake" }] });
		}
		if (!url.pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 });
		const body: unknown = await request.json();
		const rawMessages: unknown =
			typeof body === "object" && body !== null ? Reflect.get(body, "messages") : undefined;
		const messages = Array.isArray(rawMessages) ? rawMessages.filter(isChatMessage) : [];
		const last = messages.at(-1);
		const lastUser = messages.findLast(message => message.role === "user");
		const userText = lastUser ? messageText(lastUser.content) : "";
		const systemText = messages
			.filter(message => message.role === "system" || message.role === "developer")
			.map(message => messageText(message.content))
			.join("\n");
		const runTurn = systemText.includes(AGENT_MARKER);
		if (runTurn && typeof body === "object" && body !== null) {
			const rawTools: unknown = Reflect.get(body, "tools");
			const toolNames = (Array.isArray(rawTools) ? rawTools : []).map(tool => {
				const fn: unknown = typeof tool === "object" && tool !== null ? Reflect.get(tool, "function") : undefined;
				return typeof fn === "object" && fn !== null ? String(Reflect.get(fn, "name")) : "";
			});
			this.runRequests.push({ model: String(Reflect.get(body, "model")), toolNames });
		}
		let reply: Reply = { text: "pong" };
		const readRoster = runTurn && userText.includes(READ_ROSTER_TASK);
		if (runTurn && last?.role === "tool") {
			const result = messageText(last.content);
			this.toolResults.push(result);
			reply = { text: readRoster && result.includes("| Closing |") ? "pong" : `tool said: ${result}` };
		} else if (readRoster) {
			reply = { tool: "read", args: { path: "history://" } };
		} else if (runTurn && userText.includes(BG_JOB_TASK)) {
<<<<<<< HEAD
			reply = { tool: "bash", args: { command: "echo bg-done", timeout: 1 } };
||||||| 571236a1085b
			reply = { tool: "bash", args: { command: "echo bg-done", async: true } };
=======
			reply = { tool: "bash", args: { command: "echo bg-done", async: true } };
		} else if (runTurn && userText.includes(DEFINE_TOOL_TASK)) {
			reply = { tool: "eval", args: { language: "js", code: DEFINE_TOOL_CODE } };
		} else if (runTurn && userText.includes(CALL_TOOL_TASK)) {
			reply = { tool: PARENT_LOOKUP.name, args: { key: "a" } };
>>>>>>> 899836acd5f0
		} else if (runTurn && userText.includes(HANG_TASK)) {
			const held = Promise.withResolvers<void>();
			this.#hangs.push(held.resolve);
			request.signal.addEventListener("abort", () => held.resolve(), { once: true });
			this.#hungRequest.resolve();
			await held.promise;
			this.#hungRequest = Promise.withResolvers<void>();
		}
		return new Response(chunks(reply), { headers: { "content-type": "text/event-stream" } });
	}
}

const AGENT: AgentDefinition = {
	name: "task",
	description: "routing test agent",
	systemPrompt: `You are a test agent (${AGENT_MARKER}).`,
	source: "bundled",
	tools: ["read", "bash"],
};

let root: string;
let cwd: string;
let savedEnv: Record<string, string | undefined> = {};
let server: FakeModelServer;
let pool: SubagentWorkerPool;
let authStorage: AuthStorage;
let modelRegistry: ModelRegistry;
let settings: Settings;
let jobs: AsyncJobManager;
let costGate: CostGate;
let eventBus: EventBus;
let lifecycleStatuses: Array<{ id: string; status: string }>;
const cleanups: Array<() => unknown> = [];

function setEnv(key: string, value: string | undefined): void {
	if (value === undefined) {
		delete process.env[key];
		delete Bun.env[key];
	} else {
		process.env[key] = value;
		Bun.env[key] = value;
	}
}

/** Every run goes to a worker here (no concurrency needed); placement itself is covered in subagent-worker.test.ts. */
function workerPool(entry?: URL): SubagentWorkerPool {
	return new SubagentWorkerPool({
		maxWorkers: () => 1,
		idleMs: 600_000,
		hostsOnMain: false,
		worker: { initTimeoutMs: 60_000, entry },
	});
}

/** Named in `test/fixtures/subagent-stall-hook.ts`, which listens on it in each worker. */
const STALL_CHANNEL = "omp-test-subagent-stall";

/** Replace the test's pool, before it spawned a worker, with one whose workers {@link stallWorkers} can stall. */
function useStallableWorkers(): void {
	pool.dispose();
	pool = workerPool(new URL("../fixtures/subagent-stall-worker.ts", import.meta.url));
	setSubagentWorkerPoolForTests(pool);
}

/** Block the one live worker's thread for `ms` (see the stall hook); resolves once it is blocked. */
async function stallWorkers(ms: number): Promise<void> {
	const channel = new BroadcastChannel(STALL_CHANNEL);
	try {
		const stalled = Promise.withResolvers<void>();
		channel.onmessage = event => {
			if (event.data === "stalled") stalled.resolve();
		};
		channel.postMessage(ms);
		await stalled.promise;
	} finally {
		channel.close();
	}
}

beforeEach(async () => {
	savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-executor-routing-"));
	const home = path.join(root, "home");
	const agentDir = path.join(home, ".omp", "agent");
	cwd = path.join(root, "work");
	await fs.mkdir(agentDir, { recursive: true });
	await fs.mkdir(cwd, { recursive: true });
	// Workers read these at start-up, so set them before the pool spawns any.
	setEnv("HOME", home);
	setEnv("PI_CODING_AGENT_DIR", agentDir);
	setEnv("OMP_PROFILE", undefined);
	setEnv("PI_PROFILE", undefined);
	__resetDirsFromEnvForTests();
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	IrcBus.resetGlobalForTests();

	server = new FakeModelServer();
	const modelsPath = await server.writeModelsYml(agentDir);
	authStorage = createInMemoryAuthStorage();
	modelRegistry = new ModelRegistry(authStorage, modelsPath);
	await modelRegistry.refresh();
	settings = Settings.isolated({
		"task.agentIdleTtlMs": 0,
		"task.completionProbe": false,
		"compaction.enabled": false,
		"retry.enabled": false,
		"todo.enabled": false,
		"todo.reminders": false,
		"advisor.enabled": false,
<<<<<<< HEAD
||||||| 571236a1085b
		"async.enabled": true,
=======
		"async.enabled": true,
		"eval.tools.enabled": true,
>>>>>>> 899836acd5f0
		modelRoles: { default: MODEL },
	});
	jobs = new AsyncJobManager({ maxRunningJobs: 4 });
	costGate = new CostGate(settings, 0, () => {});
	eventBus = new EventBus();
	lifecycleStatuses = [];
	eventBus.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, payload => {
		if (typeof payload !== "object" || payload === null) return;
		lifecycleStatuses.push({
			id: String(Reflect.get(payload, "id")),
			status: String(Reflect.get(payload, "status")),
		});
	});
	pool = workerPool();
	setSubagentWorkerPoolForTests(pool);
});

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	await AgentLifecycleManager.global().dispose();
	setSubagentWorkerPoolForTests(undefined);
	pool.dispose();
	server.stop();
	await jobs.dispose({ timeoutMs: 1_000 });
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
	authStorage.close();
	AgentStorage.close();
	closeModelCache();
	for (const key of ENV_KEYS) setEnv(key, savedEnv[key]);
	__resetDirsFromEnvForTests();
	await removeWithRetries(root);
});

function runOptions(id: string, task: string, extra: Partial<ExecutorOptions> = {}): ExecutorOptions {
	return {
		cwd,
		agent: AGENT,
		task,
		index: 0,
		id,
		description: `routing ${id}`,
		modelOverride: MODEL,
		settings,
		authStorage,
		modelRegistry,
		costGate,
		asyncJobManager: jobs,
		eventBus,
		artifactsDir: path.join(root, "artifacts"),
		enableLsp: false,
		enableMCP: false,
		taskDepth: 0,
		...extra,
	};
}

/** A real main-thread root session, as main.ts hands the persisted reviver factory. */
function rootSession(): AgentSession {
	const model = modelRegistry.find("fake", "fake-model");
	if (!model) throw new Error("fake model missing from the main registry");
	const agent = new Agent({ initialState: { model, systemPrompt: ["root"], tools: [] }, convertToLlm });
	const session = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(cwd),
		settings,
		modelRegistry,
		agentId: MAIN_AGENT_ID,
	});
	cleanups.push(() => session.dispose());
	return session;
}

describe("subagent runs routed into pooled workers", () => {
	it("completes non-transferable storage runs inline while the file default runs in a worker", async () => {
		const storage = new MemorySessionStorage();
		const inline = await runSubprocess(runOptions("InlineStorage", "ping", { sessionStorage: storage }));
		expect(inline.error).toBeUndefined();
		expect(inline.output).toBe("pong");
		const local = AgentRegistry.global().get("InlineStorage")?.session;
		expect(local).toBeInstanceOf(AgentSession);
		const transcript = local?.sessionManager.getSessionFile();
		if (!transcript) throw new Error("inline child has no transcript");
		expect(await storage.readText(transcript)).toContain("pong");
		const followUp = await runSubagentFollowUpTurn({
			id: "InlineStorage",
			agent: AGENT,
			message: "again",
			storeMaskCwd: cwd,
		});
		expect(followUp.output).toBe("pong");
		await AgentLifecycleManager.global().park("InlineStorage");
		const receipt = await IrcBus.global().send({ from: MAIN_AGENT_ID, to: "InlineStorage", body: "wake" });
		expect(receipt.outcome).toBe("revived");
		const woken = AgentRegistry.global().get("InlineStorage")?.session;
		expect(woken).toBeInstanceOf(AgentSession);
		await waitFor(() => !woken?.isStreaming && !woken?.ircWakesPending);

		const file = await runSubprocess(runOptions("FileStorage", "ping"));
		expect(file.error).toBeUndefined();
		expect(file.output).toBe("pong");
		expect(pool.forThread(mirrorOf(AgentRegistry.global().get("FileStorage")?.session).home)?.alive).toBe(true);
	});

	// If this regresses, the executor builds a child's key with `path.join`, or its open resolves it: a `./` parent's
	// child is stored under another key's tree, a revive by its key finds nothing, and the parent's move leaves it.
	it(
		"keeps a dot-relative parent's spelling in its child's stored key on a keyed store, revives the child there and moves it with the parent",
		async () => {
			const previous = process.cwd();
			process.chdir(root);
			cleanups.push(() => process.chdir(previous));
			const storage = new MemorySessionStorage();
			const source = path.join(root, "sources", "parent-source.jsonl");
			const header = {
				type: "session",
				version: 3,
				id: Bun.randomUUIDv7(),
				timestamp: new Date().toISOString(),
				cwd,
			};
			await storage.writeText(source, `${JSON.stringify(header)}\n`);
			const parentKey = "./dot-parent.jsonl";
			const parent = await SessionManager.forkFrom(source, cwd, undefined, storage, {
				sessionFile: parentKey,
				copyArtifacts: false,
				suppressBreadcrumb: true,
			});
			cleanups.push(() => parent.close());
			const childKey = "./dot-parent/DotChild.jsonl";
			const run = await runSubprocess(
				runOptions("DotChild", "ping", {
					sessionStorage: storage,
					artifactsDir: "./dot-parent",
					sessionFile: parentKey,
				}),
			);
			expect(run.error).toBeUndefined();
			expect(run.output).toBe("pong");
			expect(AgentRegistry.global().get("DotChild")?.session?.sessionManager.getSessionFile()).toBe(childKey);
			expect(await storage.readText(childKey)).toContain("pong");
			expect([storage.existsSync("dot-parent/DotChild.jsonl"), storage.existsSync(path.resolve(childKey))]).toEqual([
				false,
				false,
			]);
			await AgentLifecycleManager.global().park("DotChild");
			const receipt = await IrcBus.global().send({ from: MAIN_AGENT_ID, to: "DotChild", body: "wake" });
			expect(receipt.outcome).toBe("revived");
			const woken = AgentRegistry.global().get("DotChild")?.session;
			await waitFor(() => !woken?.isStreaming && !woken?.ircWakesPending);
			expect(woken?.sessionManager.getSessionFile()).toBe(childKey);
			await AgentLifecycleManager.global().park("DotChild");
			await parent.moveTo(cwd, path.join(root, "moved-parent"));
			const movedChild = path.join(root, "moved-parent", "dot-parent", "DotChild.jsonl");
			expect([storage.existsSync(childKey), storage.existsSync(movedChild)]).toEqual([false, true]);
			expect(await storage.readText(movedChild)).toContain("pong");
		},
		TEST_TIMEOUT_MS,
	);

	it("warms a worker with a throwaway session sealed off from main, then runs subagents there", async () => {
		const failures: string[] = [];
		const unregister = logger.registerLogSink(event => {
			if (event.message.startsWith("Subagent worker warm-up")) failures.push(event.message);
		});
		cleanups.push(unregister);
		const lease = await pool.acquire();
		const worker = lease.worker;
		if (!worker) throw new Error("the pool kept the run on the main thread");
		try {
			await worker.link.call("warmUp", { cwd, settings, modelRegistry });
		} finally {
			lease.release();
		}
		expect(failures).toEqual([]);
		// The warm-up session registered only in its private registry.
		expect(AgentRegistry.global().list()).toEqual([]);
		const result = await runSubprocess(
			runOptions("AfterWarmUp", "ping", { sessionStorage: new FileSessionStorage() }),
		);
		expect(result.error).toBeUndefined();
		expect(result.exitCode).toBe(0);
		expect(mirrorOf(AgentRegistry.global().get("AfterWarmUp")?.session).home).toBe(worker.threadId);
	});

	it("keeps a lone spawn on the main thread under the default policy, counted while it runs", async () => {
		const mainPool = new SubagentWorkerPool({ maxWorkers: () => 4, idleMs: 600_000 });
		setSubagentWorkerPoolForTests(mainPool);
		cleanups.push(() => mainPool.dispose());
		let countedWhileRunning = 0;
		const result = await runSubprocess(
			runOptions("OnMain", "ping", {
				onProgress: () => {
					countedWhileRunning = Math.max(countedWhileRunning, mainPool.mainRuns);
				},
			}),
		);
		expect(result.output).toBe("pong");
		expect(AgentRegistry.global().get("OnMain")?.session).toBeInstanceOf(AgentSession);
		expect(mainPool.workers()).toEqual([]);
		expect(countedWhileRunning).toBe(1);
		expect(mainPool.runsInFlight).toBe(0);
	});

	it("runs the child in a worker: main mirror, result, progress, lifecycle frames, cost, async jobs", async () => {
		const progress: AgentProgress[] = [];
		const result = await runSubprocess(runOptions("Bg", BG_JOB_TASK, { onProgress: p => progress.push(p) }));

		expect(result.error).toBeUndefined();
		expect(result.exitCode).toBe(0);
		// bash call → its "backgrounded" result → the job's completion notice → final answer.
		expect(result.output).toBe("pong");
		expect(result.requests).toBe(3);
		// The child stays adopted and live in its worker; main holds its mirror.
		const ref = AgentRegistry.global().get("Bg");
		const mirror = mirrorOf(ref?.session);
		expect(pool.forThread(mirror.home)?.alive).toBe(true);
		expect(mirror.instanceKey.startsWith(`${mirror.home}:`)).toBe(true);
		expect(progress.length).toBeGreaterThan(0);
		expect(progress.at(-1)?.status).toBe("completed");
		expect(lifecycleStatuses.filter(frame => frame.id === "Bg").map(frame => frame.status)).toEqual([
			"started",
			"completed",
		]);
		// The requests' cost landed on main's gate.
		expect(costGate.spent).toBeGreaterThan(0);
		// The async bash job the child started ran as a row of main's manager and settled there.
		// Promoting it at once takes the 1s floor timeout, which is also its whole deadline, so a
		// slow host may end it by deadline: either terminal status proves the routing.
		const bash = jobs.getAllJobs().filter(job => job.type === "bash");
		expect(bash).toHaveLength(1);
		expect(["completed", "failed"]).toContain(bash[0]!.status);
	});

	it("keeps an attached worker's journal owned and repairs transcript aliases without reviving held copies", async () => {
		const parent = SessionManager.create(cwd, path.join(root, "sessions"));
		cleanups.push(() => parent.close());
		await parent.ensureOnDisk();
		const parentFile = parent.getSessionFile();
		const artifactsDir = parent.getArtifactsDir();
		if (!parentFile || !artifactsDir) throw new Error("the parent session was not persisted");
		const result = await runSubprocess(runOptions("Attached", "ping", { artifactsDir }));
		expect(result.error).toBeUndefined();
		expect(result.output).toBe("pong");
		const registry = AgentRegistry.global();
		const ref = registry.get("Attached");
		const mirror = mirrorOf(ref?.session);
		const sessionFile = mirror.sessionManager.getSessionFile();
		if (!ref || !sessionFile) throw new Error("the worker did not publish its journal");
		expect(pool.forThread(mirror.home)?.alive).toBe(true);
		await mirror.sessionManager.flush();
		// Main's OS probe sees the worker's real lease, not a local-map writer.
		expect(sessionJournalLiveness(sessionFile)).toBe("elsewhere");
		registry.setHistory(ref.id, { rootSessionId: "fork-root", directCost: -1 }, sessionFile);
		const owned = new Map<string, string>();
		const suppressed = new Map<string, string>();
		const copied: AgentRef[] = [];
		const scanOptions = { owned, suppressed, onCopiedRef: (copy: AgentRef) => copied.push(copy) };

		await registerPersistedSubagents(registry, parentFile, { ...scanOptions, hydrateHistory: false });
		expect(ref.history?.rootSessionId).toBe(parent.getSessionId());
		expect(ref.history?.directCost).toBe(-1);
		expect(owned.get(ref.id)).toBe(sessionFile);
		expect(suppressed.has(ref.id)).toBe(false);
		await registerPersistedSubagents(registry, parentFile, scanOptions);
		expect(ref.history?.directCost).toBeGreaterThan(0);
		expect(ref.history?.directCost).toBeCloseTo(mirror.sessionManager.getUsageStatistics().cost, 10);
		expect(ref.history?.metrics?.requests).toBe(1);
		expect(registry.get(ref.id)).toBe(ref);
		expect(ref.session).toBe(mirror);
		expect(copied).toEqual([]);

		const lifecycle = AgentLifecycleManager.global();
		// Hard links name the same journal. Both lifecycle lookup and a scan
		// must remove stale parked refs and bind their names to this mirror.
		for (const name of ["LookupAlias", "ScanAlias"]) {
			const aliasFile = path.join(artifactsDir, `${name}.jsonl`);
			await fs.link(sessionFile, aliasFile);
			registry.register({
				id: name,
				displayName: name,
				kind: "sub",
				parentId: MAIN_AGENT_ID,
				session: null,
				sessionFile: aliasFile,
				status: "parked",
			});
		}
		const target = await lifecycle.ensureLiveTarget("LookupAlias");
		expect(target).toMatchObject({ agentId: ref.id, revived: false });
		expect(target.session).toBe(mirror);
		await registerPersistedSubagents(registry, parentFile, scanOptions);
		for (const name of ["LookupAlias", "ScanAlias"]) {
			expect(registry.get(name)).toBe(ref);
			expect(owned.get(name)).toBe(sessionFile);
			expect(suppressed.has(name)).toBe(false);
		}
		expect(registry.list()).toEqual([ref]);
		expect(copied).toEqual([]);

		// Identical contents are not the same file: the worker's held session
		// id still forbids a second loop on this copy.
		const copyFile = path.join(artifactsDir, "HeldCopy.jsonl");
		await fs.copyFile(sessionFile, copyFile);
		await registerPersistedSubagents(registry, parentFile, scanOptions);
		expect(suppressed.get("HeldCopy")).toBe(copyFile);
		expect(owned.has("HeldCopy")).toBe(false);
		expect(registry.get("HeldCopy")).toBeUndefined();
		await expect(lifecycle.ensureLiveTarget("HeldCopy")).rejects.toThrow("another omp process is running");

		// Without the attached canonical mirror, even the original held file
		// is unreachable; a held OS lease alone must never authorize revival.
		const foreign = new AgentRegistry();
		const foreignLifecycle = new AgentLifecycleManager(foreign);
		cleanups.push(() => foreignLifecycle.dispose());
		foreign.register({
			id: ref.id,
			displayName: ref.id,
			kind: "sub",
			session: null,
			sessionFile,
			status: "parked",
		});
		const foreignOwned = new Map<string, string>();
		const foreignSuppressed = new Map<string, string>();
		await registerPersistedSubagents(foreign, parentFile, { owned: foreignOwned, suppressed: foreignSuppressed });
		expect(foreignOwned.size).toBe(0);
		expect(foreignSuppressed.get(ref.id)).toBe(sessionFile);
		expect(foreign.get(ref.id)?.session).toBeNull();
		await expect(foreignLifecycle.ensureLiveTarget(ref.id)).rejects.toThrow("another omp process is running");
		expect(registry.get(ref.id)?.session).toBe(mirror);
		expect(mirror.sessionManager.getSessionFile()).toBe(sessionFile);
		expect(sessionJournalLiveness(sessionFile)).toBe("elsewhere");
	});

	it("keeps a closed worker mirror suppressed and leaves its parked transcript alias intact while its lease is held", async () => {
		// One additional real worker exercises PeerAgentSession's bridge read.
		pool.dispose();
		pool = new SubagentWorkerPool({
			maxWorkers: () => 2,
			threshold: 1,
			idleMs: 600_000,
			hostsOnMain: false,
			worker: { initTimeoutMs: 60_000 },
		});
		setSubagentWorkerPoolForTests(pool);
		const parent = SessionManager.create(cwd, path.join(root, "sessions"));
		cleanups.push(() => parent.close());
		await parent.ensureOnDisk();
		const parentFile = parent.getSessionFile();
		const artifactsDir = parent.getArtifactsDir();
		if (!parentFile || !artifactsDir) throw new Error("the parent session was not persisted");
		const placement = await pool.acquire();
		const worker = placement.worker;
		if (!worker) throw new Error("the pool kept the run on the main thread");
		const { bridge } = agentsThreadService.globals!(worker) as AgentsThreadGlobals;
		const opened = vi.spyOn(bridge, "opened");
		cleanups.push(() => opened.mockRestore());
		placement.release();
		const result = await runSubprocess(runOptions("Closing", "ping", { artifactsDir }));
		expect(result.output).toBe("pong");
		const registry = AgentRegistry.global();
		const ref = registry.get("Closing");
		const mirror = mirrorOf(ref?.session);
		const sessionFile = mirror.sessionManager.getSessionFile();
		const publisher = opened.mock.calls.find(([notification]) => notification.key === mirror.instanceKey)?.[0].host;
		if (!ref || !sessionFile || !(publisher instanceof SessionHostClient)) {
			throw new Error("the real worker did not publish its session");
		}
		try {
			await mirror.sessionManager.flush();
			expect(mirror.home).toBe(worker.threadId);
			expect(mirror.closed).toBe(false);
			const openAliasFile = path.join(artifactsDir, "OpenPeerAlias.jsonl");
			await fs.link(sessionFile, openAliasFile);
			registry.register({
				id: "OpenPeerAlias",
				displayName: "OpenPeerAlias",
				kind: "sub",
				session: null,
				sessionFile: openAliasFile,
				status: "parked",
			});
			registry.setHistory(ref.id, { rootSessionId: "before-peer-scan" }, sessionFile);
			const releaseOpenBusy = worker.beginRun();
			try {
				// Subagent startup does not scan persisted peers, so the observer reads the roster on demand.
				const active = await runSubprocess(
					runOptions("OpenPeerObserver", READ_ROSTER_TASK, {
						artifactsDir,
						agent: { ...AGENT, tools: ["read", "write"] },
						enableIrc: true,
					}),
				);
				expect(active.error).toBeUndefined();
				expect(active.output).toBe("pong");
				expect(mirrorOf(registry.get("OpenPeerObserver")?.session).home).not.toBe(mirror.home);
				expect(registry.get("OpenPeerAlias")).toBe(ref);
				expect(ref.history?.rootSessionId).toBe(parent.getSessionId());
			} finally {
				releaseOpenBusy();
			}
			// Reintroduce a parked alias generation. Its file spelling differs
			// from the live target, invalidating the peer's settled roster latch.
			const aliasFile = openAliasFile;
			const alias = registry.register({
				id: "OpenPeerAlias",
				displayName: "OpenPeerAlias",
				kind: "sub",
				session: null,
				sessionFile: aliasFile,
				status: "parked",
			});
			const suppressed = new Map<string, string>();
			// Seed suppression through a real scan without an attached recipient.
			await registerPersistedSubagents(new AgentRegistry(), parentFile, { suppressed, hydrateHistory: false });
			registry.setHistory(ref.id, { rootSessionId: "unrepaired-root" }, sessionFile);
			// Drive the exact main-side publisher-close transition. The real
			// worker still holds its journal, pinning the disposal-drain window
			// without a sleep or a fabricated session mirror.
			bridge.closed(mirror.instanceKey);
			expect(mirror.closed).toBe(true);
			expect(bridge.session(mirror.instanceKey)).toBeUndefined();
			expect(findRemoteSession(mirror.instanceKey)).toBe(mirror);
			expect(isSessionLeaseHeld(mirror.sessionManager.getSessionId())).toBe(true);
			expect(sessionJournalLiveness(sessionFile)).toBe("elsewhere");

			const owned = new Map<string, string>();
			const copied: AgentRef[] = [];
			await registerPersistedSubagents(registry, parentFile, {
				owned,
				suppressed,
				onCopiedRef: copy => copied.push(copy),
			});
			expect(owned.has(ref.id)).toBe(false);
			expect(owned.has(alias.id)).toBe(false);
			expect(suppressed.get(ref.id)).toBe(sessionFile);
			expect(suppressed.get(alias.id)).toBe(aliasFile);
			expect(suppressedTranscriptNote(ref.id)).toContain("another omp process is running");
			expect(ref.history?.rootSessionId).toBe("unrepaired-root");
			expect(copied).toEqual([]);
			await expect(AgentLifecycleManager.global().ensureLiveTarget(alias.id)).rejects.toThrow(
				"another omp process is running",
			);
			expect(registry.get(alias.id)).toBe(alias);
			expect(alias.session).toBeNull();
			expect(registry.get(ref.id)?.session).toBe(mirror);
			expect(isSessionLeaseHeld(mirror.sessionManager.getSessionId())).toBe(true);

			// The second worker scans this root through RemoteAgentRegistry.
			// Its handle for Closing is a peer, not main's RemoteAgentSession.
			const releaseBusy = worker.beginRun();
			try {
				const observed = await runSubprocess(
					runOptions("PeerObserver", READ_ROSTER_TASK, {
						artifactsDir,
						agent: { ...AGENT, tools: ["read", "write"] },
						enableIrc: true,
					}),
				);
				expect(observed.error).toBeUndefined();
				expect(observed.output).toBe("pong");
				expect(mirrorOf(registry.get("PeerObserver")?.session).home).not.toBe(mirror.home);
				expect(registry.get(alias.id)).toBe(alias);
				expect(alias.session).toBeNull();
				expect(ref.history?.rootSessionId).toBe("unrepaired-root");
				expect(isSessionLeaseHeld(mirror.sessionManager.getSessionId())).toBe(true);
			} finally {
				releaseBusy();
			}
		} finally {
			// A closed mirror deliberately ignores dispose; keep the real host
			// endpoint so the fixture still tears down its actual worker session.
			await publisher.remote.call("dispose");
		}
		expect(isSessionLeaseHeld(mirror.sessionManager.getSessionId())).toBe(false);
	});

	it("holds a worker-homed child's pending wake while its run streams and aborts the run with main's signal", async () => {
		const controller = new AbortController();
		const running = runSubprocess(runOptions("Hang", HANG_TASK, { signal: controller.signal }));
		await server.hung();
		const session = AgentRegistry.global().get("Hang")?.session;
		await waitFor(() => session?.hasPendingWake === true);
		controller.abort(new Error("stop from main"));
		const result = await running;
		expect(result.aborted).toBe(true);
		expect(result.exitCode).not.toBe(0);
		expect(lifecycleStatuses.filter(frame => frame.id === "Hang").at(-1)?.status).toBe("aborted");
		await waitFor(() => session?.hasPendingWake === false);
	});

<<<<<<< HEAD
	it("reads a worker-homed child's new main-owned wake source before the worker publishes again", async () => {
		const result = await runSubprocess(runOptions("WakeFromMain", "ping"));
		expect(result.output).toBe("pong");
		const mirror = mirrorOf(AgentRegistry.global().get("WakeFromMain")?.session);
		await waitFor(() => !mirror.hasPendingWake);

		const work = Promise.withResolvers<string>();
		const id = jobs.register("bash", "main starts a job for the child", () => work.promise, {
			ownerId: "WakeFromMain",
		});
		try {
			expect(mirror.hasPendingWake).toBe(true);
		} finally {
			jobs.cancel(id);
			work.resolve("done");
		}
		await waitFor(() => !mirror.hasPendingWake);
	});

||||||| 571236a1085b
=======
	it("cuts a detached worker run off when main's job manager shuts down, leaving its turn for --restore", async () => {
		// If this regresses, the manager's shutdown reason (a symbol, which cannot cross) reaches the worker as
		// text, which reads as a stop: the run's turn ends on a stop record and `omp --restore` drops it.
		const manager = new AsyncJobManager({});
		cleanups.push(() => manager.dispose({ timeoutMs: 1_000 }));
		const run = Promise.withResolvers<SingleResult>();
		manager.register("task", "Shutdown", async ({ signal }) => {
			const result = await runSubprocess(runOptions("Shutdown", HANG_TASK, { signal, detached: true }));
			run.resolve(result);
			return result.output;
		});
		await server.hung();
		await manager.dispose({ timeoutMs: 30_000 });
		const result = await run.promise;
		expect(result.aborted).toBe(true);
		// The shutdown releases the run's ref; its transcript stays where the run wrote it.
		const branch = (await SessionManager.open(path.join(root, "artifacts", "Shutdown.jsonl"))).getBranch();
		const tail = branch.filter(entry => entry.type === "message").at(-1);
		expect(
			tail?.type === "message" && tail.message.role === "assistant" ? tail.message.errorMessage : undefined,
		).toBe(INTERRUPTED_TURN_ERROR);
		expect(hasRestorableTurn(branch)).toBe(true);
	});
>>>>>>> 899836acd5f0
	it("parks a finished worker-homed child and revives it in a worker for a follow-up turn and for an IRC message", async () => {
		const first = await runSubprocess(runOptions("Parked", "ping"));
		expect(first.output).toBe("pong");
		// The run's IRC wake hold is released after the result without a session event, so the idle TTL can park it.
		const mirror = mirrorOf(AgentRegistry.global().get("Parked")?.session);
		await waitFor(() => !mirror.ircWakesPending);
		const lifecycle = AgentLifecycleManager.global();
		await lifecycle.park("Parked");
		const parked = AgentRegistry.global().get("Parked");
		expect(parked?.status).toBe("parked");
		expect(parked?.session).toBeNull();

		// Warm revive: the worker's reviver crossed to main's lifecycle as a function.
		const followUp = await runSubagentFollowUpTurn({
			id: "Parked",
			agent: AGENT,
			message: "again",
			storeMaskCwd: cwd,
		});
		expect(followUp.error).toBeUndefined();
		expect(followUp.output).toBe("pong");
		const revived = mirrorOf(AgentRegistry.global().get("Parked")?.session);
		expect(pool.forThread(revived.home)?.alive).toBe(true);

		await lifecycle.park("Parked");
		expect(AgentRegistry.global().get("Parked")?.status).toBe("parked");
		const receipt = await IrcBus.global().send({ from: MAIN_AGENT_ID, to: "Parked", body: "hello from main" });
		expect(receipt.outcome).toBe("revived");
		const woken = mirrorOf(AgentRegistry.global().get("Parked")?.session);
		expect(woken).not.toBe(revived);
		expect(pool.forThread(woken.home)?.alive).toBe(true);
		// Let the wake turn settle before teardown.
		await waitFor(() => !woken.isStreaming && !woken.ircWakesPending);
	});
	it(
		"stores each eval tool's descriptor in the spawn spec of a run placed in a worker",
		async () => {
			const customTools = createEvalCustomTools({ settings } as unknown as ToolSession, [LOOKUP_ROWS]);
			const result = await runSubprocess(runOptions("EvalTools", "ping", { customTools }));
			expect(result.output).toBe("pong");
			// The tools crossed into the worker as views; the spawn there read the descriptors they carried.
			const mirror = mirrorOf(AgentRegistry.global().get("EvalTools")?.session);
			await waitFor(() => !mirror.ircWakesPending);
			await AgentLifecycleManager.global().park("EvalTools");
			const peek = await SessionManager.peekSessionInit(path.join(root, "artifacts", "EvalTools.jsonl"));
			if (!peek?.init) throw new Error("the worker run stored no session_init");
			// Read as stored JSON, so the file also loads where the spawn spec's reader does not exist.
			const stored = peek.init as unknown as { spawnSpec?: { tools?: { customTools?: unknown } } };
			expect(stored.spawnSpec?.tools?.customTools).toEqual([LOOKUP_ROWS]);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"binds a prepared extension its caller passed without a scope in a run placed in a worker",
		async () => {
			const file = path.join(root, "scope-less-extension.ts");
			await Bun.write(file, SCOPE_LESS_EXTENSION_SOURCE);
			const { path: extensionPath, resolvedPath, factory, error } = await importExtensionModule(file, cwd);
			expect(error).toBeNull();
			// A host-built prepared extension, as the base accepted it: no scope, which reads as `explicit`.
			const preloadedPreparedExtensions = [{ path: extensionPath, resolvedPath, factory, error }];
			const result = await runSubprocess(runOptions("ScopeLess", "ping", { preloadedPreparedExtensions }));
			expect(result.output).toBe("pong");
			expect(AgentRegistry.global().get("ScopeLess")?.session).toBeInstanceOf(RemoteAgentSession);
			// The worker imported the module and bound it to the child's own API: the model is offered its tool.
			expect(server.runRequests.at(-1)?.toolNames).toContain(SCOPE_LESS_TOOL);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"aborts the worker run when main's signal aborts",
		async () => {
			const controller = new AbortController();
			const running = runSubprocess(runOptions("Hang", HANG_TASK, { signal: controller.signal }));
			await server.hung();
			controller.abort(new Error("stop from main"));
			const result = await running;
			expect(result.aborted).toBe(true);
			expect(result.exitCode).not.toBe(0);
			expect(lifecycleStatuses.filter(frame => frame.id === "Hang").at(-1)?.status).toBe("aborted");
		},
		TEST_TIMEOUT_MS,
	);

	it("fails a first run whose worker dies mid-run instead of hanging, naming the worker", async () => {
		const running = runSubprocess(runOptions("Lost", HANG_TASK));
		await server.hung();
		const [worker] = pool.workers();
		if (!worker) throw new Error("no pooled worker");
		worker.terminate("worker crashed: boom");
		const result = await running;
		expect(result.exitCode).toBe(1);
		expect(result.error).toBe(`Subagent worker ${worker.threadId} exited mid-run: worker crashed: boom`);
		expect(result.workerLost).toBe(true);
		const ref = AgentRegistry.global().get("Lost");
		expect(ref?.session).toBeNull();
		// Its transcript survives: the ref stays revivable through the persisted factory.
		expect(ref?.status).toBe("parked");
		expect(lifecycleStatuses.filter(frame => frame.id === "Lost").map(frame => frame.status)).toEqual([
			"started",
			"failed",
		]);
	});

	it("fails a turn whose worker dies with an error naming it, and cold-revives the agent in a new worker", async () => {
		const first = await runSubprocess(runOptions("Crash", "ping"));
		expect(first.output).toBe("pong");
		const home = mirrorOf(AgentRegistry.global().get("Crash")?.session).home;
		const worker = pool.forThread(home);
		if (!worker) throw new Error("home worker missing");

		const turn = runSubagentFollowUpTurn({ id: "Crash", agent: AGENT, message: HANG_TASK, storeMaskCwd: cwd });
		await server.hung();
		worker.terminate("worker crashed: boom");
		const failed = await turn;
		expect(failed.exitCode).toBe(1);
		expect(failed.error).toContain(`Subagent worker ${home}`);
		expect(failed.error).toContain("boom");
		const ref = AgentRegistry.global().get("Crash");
		expect(ref?.status).toBe("parked");
		expect(ref?.session).toBeNull();

		// The warm reviver died with its worker; the persisted factory revives into the pool.
		const lifecycle = AgentLifecycleManager.global();
		lifecycle.setPersistedSubagentReviverFactory(
			createPersistedSubagentReviverFactory({
				session: rootSession(),
				authStorage,
				modelRegistry,
				settings,
				enableLsp: false,
				eventBus,
			}),
			() => 0,
		);
		const revived = mirrorOf(await lifecycle.ensureLive("Crash"));
		expect(revived.home).not.toBe(home);
		expect(pool.forThread(revived.home)?.alive).toBe(true);
		expect(AgentRegistry.global().get("Crash")?.session).toBe(revived);
		const again = await runSubagentFollowUpTurn({
			id: "Crash",
			agent: AGENT,
			message: "again",
			storeMaskCwd: cwd,
		});
		expect(again.output).toBe("pong");
	});
	it(
		"a cold revive in a subagent worker starts on the spawn's model, flags and custom tools",
		async () => {
			settings.setModelRole("task", MODEL);
			const customTools = createEvalCustomTools({ settings } as unknown as ToolSession, [LOOKUP_ROWS]);
			// The agent lists `lsp`, which the spawn's LSP setting (off) keeps out of its tools.
			const agent: AgentDefinition = { ...AGENT, tools: ["read", "bash", "lsp"] };
			const first = await runSubprocess(
				runOptions("ColdInWorker", "ping", { agent, modelOverride: "@task", customTools, enableLsp: false }),
			);
			expect(first.output).toBe("pong");
			expect(server.runRequests.at(-1)?.toolNames).toContain(LOOKUP_ROWS.name);
			const mirror = mirrorOf(AgentRegistry.global().get("ColdInWorker")?.session);
			const home = mirror.home;
			await waitFor(() => !mirror.ircWakesPending);
			const lifecycle = AgentLifecycleManager.global();
			await lifecycle.park("ColdInWorker");
			// The subagent's worker exits after the park, and its warm reviver with it.
			const worker = pool.forThread(home);
			if (!worker) throw new Error("home worker missing");
			worker.terminate("worker exited after the park");
			await waitFor(() => pool.forThread(home)?.alive !== true);
			// Between the park and the revive the role moves, and the root's LSP policy is on.
			settings.setModelRole("task", "fake/fake-model-2");
			lifecycle.setPersistedSubagentReviverFactory(
				createPersistedSubagentReviverFactory({
					session: rootSession(),
					authStorage,
					modelRegistry,
					settings,
					enableLsp: true,
					eventBus,
				}),
				() => 0,
			);
			const sentAt = server.runRequests.length;
			const receipt = await IrcBus.global().send({
				from: MAIN_AGENT_ID,
				to: "ColdInWorker",
				body: "hello from main",
			});
			expect(receipt.outcome).toBe("revived");
			const woken = mirrorOf(AgentRegistry.global().get("ColdInWorker")?.session);
			expect(woken.home).not.toBe(home);
			await waitFor(() => server.runRequests.length > sentAt);
			const [wake] = server.runRequests.slice(sentAt);
			expect(wake?.model).toBe("fake-model");
			expect(wake?.toolNames).toContain(LOOKUP_ROWS.name);
			expect(wake?.toolNames).not.toContain("lsp");
			// Let the wake turn settle before teardown.
			await waitFor(() => !woken.isStreaming && !woken.ircWakesPending);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"a cold revive of a subagent whose live parent is homed in a worker serves the tools the parent's kernel defines",
		async () => {
			const warnings: string[] = [];
			cleanups.push(
				logger.registerLogSink(event => {
					if (event.level === "warn") warnings.push(event.message);
				}),
			);
			// The parent runs in a worker and defines `parent_lookup` in its JavaScript kernel; it stays live there.
			const parentAgent: AgentDefinition = { ...AGENT, tools: ["read", "bash", "eval"] };
			const parentRun = await runSubprocess(runOptions("KernelParent", DEFINE_TOOL_TASK, { agent: parentAgent }));
			expect(parentRun.exitCode).toBe(0);
			const parent = mirrorOf(AgentRegistry.global().get("KernelParent")?.session);
			await waitFor(() => !parent.ircWakesPending);
			// Its child carries the tool's descriptor in its spawn spec.
			const customTools = createEvalCustomTools({ settings } as unknown as ToolSession, [PARENT_LOOKUP]);
			const childRun = await runSubprocess(
				runOptions("KernelChild", "ping", { customTools, parentAgentId: "KernelParent" }),
			);
			expect(childRun.output).toBe("pong");
			expect(server.runRequests.at(-1)?.toolNames).toContain(PARENT_LOOKUP.name);
			const child = mirrorOf(AgentRegistry.global().get("KernelChild")?.session);
			await waitFor(() => !child.ircWakesPending);
			// Killed, the child has no warm reviver; its parent lives on in its worker.
			const lifecycle = AgentLifecycleManager.global();
			expect(await lifecycle.release("KernelChild", undefined, { tombstone: true })).toBe(true);
			expect(AgentRegistry.global().get("KernelChild")?.status).toBe("aborted");
			expect(AgentRegistry.global().get("KernelParent")?.session).toBe(parent);
			expect(pool.forThread(parent.home)?.alive).toBe(true);
			lifecycle.setPersistedSubagentReviverFactory(
				createPersistedSubagentReviverFactory({
					session: rootSession(),
					authStorage,
					modelRegistry,
					settings,
					enableLsp: false,
					eventBus,
				}),
				() => 0,
			);
			const resultsBefore = server.toolResults.length;
			const receipt = await IrcBus.global().send({ from: MAIN_AGENT_ID, to: "KernelChild", body: CALL_TOOL_TASK });
			expect(receipt.outcome).toBe("revived");
			const woken = mirrorOf(AgentRegistry.global().get("KernelChild")?.session);
			await waitFor(() => server.toolResults.length > resultsBefore);
			// The revived child's call reached the parent's kernel, which answered it.
			expect(server.toolResults.slice(resultsBefore).join("\n")).toContain(`${KERNEL_ANSWER}:a`);
			expect(warnings.filter(message => message.includes("no live kernel defines"))).toEqual([]);
			// Let the wake turn settle before teardown.
			await waitFor(() => !woken.isStreaming && !woken.ircWakesPending);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"a cold revive of a subagent whose worker-homed parent serves settings the check rejects takes the root's inputs, with the warning",
		async () => {
			const warnings: string[] = [];
			cleanups.push(
				logger.registerLogSink(event => {
					if (event.level === "warn") warnings.push(event.message);
				}),
			);
			const parentAgent: AgentDefinition = { ...AGENT, tools: ["read", "bash", "eval"] };
			const parentRun = await runSubprocess(runOptions("CheckedParent", DEFINE_TOOL_TASK, { agent: parentAgent }));
			expect(parentRun.exitCode).toBe(0);
			const parent = mirrorOf(AgentRegistry.global().get("CheckedParent")?.session);
			await waitFor(() => !parent.ircWakesPending);
			const customTools = createEvalCustomTools({ settings } as unknown as ToolSession, [PARENT_LOOKUP]);
			const childRun = await runSubprocess(
				runOptions("CheckedChild", "ping", { customTools, parentAgentId: "CheckedParent" }),
			);
			expect(childRun.output).toBe("pong");
			const child = mirrorOf(AgentRegistry.global().get("CheckedChild")?.session);
			await waitFor(() => !child.ircWakesPending);
			const lifecycle = AgentLifecycleManager.global();
			expect(await lifecycle.release("CheckedChild", undefined, { tombstone: true })).toBe(true);
			// The parent's home answers with a settings layer that names no setting of this build.
			const serve = parent.subagentParentInputs.bind(parent);
			const served = vi.spyOn(parent, "subagentParentInputs").mockImplementation(async (id, descriptors) => {
				const inputs = await serve(id, descriptors);
				if (!inputs) return inputs;
				const unknownLayer = { global: { noSuchSetting: true }, overrides: {}, derived: true };
				return { ...inputs, settings: { ...inputs.settings, layers: [...inputs.settings.layers, unknownLayer] } };
			});
			cleanups.push(() => served.mockRestore());
			lifecycle.setPersistedSubagentReviverFactory(
				createPersistedSubagentReviverFactory({
					session: rootSession(),
					authStorage,
					modelRegistry,
					settings,
					enableLsp: false,
					eventBus,
				}),
				() => 0,
			);
			const resultsBefore = server.toolResults.length;
			const receipt = await IrcBus.global().send({ from: MAIN_AGENT_ID, to: "CheckedChild", body: CALL_TOOL_TASK });
			expect(receipt.outcome).toBe("revived");
			expect(served).toHaveBeenCalled();
			const unreadable = warnings.filter(message => message.includes("could not read its live parent's inputs"));
			expect(unreadable.length).toBeGreaterThan(0);
			const woken = mirrorOf(AgentRegistry.global().get("CheckedChild")?.session);
			await waitFor(() => server.toolResults.length > resultsBefore);
			// On the root's inputs no kernel is asked, so the child's call to the parent's tool answers unavailable.
			const results = server.toolResults.slice(resultsBefore).join("\n");
			expect(results).not.toContain(KERNEL_ANSWER);
			expect(results).toMatch(/unavailable/i);
			await waitFor(() => !woken.isStreaming && !woken.ircWakesPending);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"a cold revive whose worker-homed live parent's mirrored settings fail the main-side check takes the root's inputs, with a warning, and that parent's settings read as the main settings below them, with a warning",
		async () => {
			const warnings: string[] = [];
			cleanups.push(
				logger.registerLogSink(event => {
					if (event.level === "warn") warnings.push(event.message);
				}),
			);
			const parentRun = await runSubprocess(runOptions("MirrorParent", "ping"));
			expect(parentRun.exitCode).toBe(0);
			const parent = mirrorOf(AgentRegistry.global().get("MirrorParent")?.session);
			await waitFor(() => !parent.ircWakesPending);
			const childRun = await runSubprocess(runOptions("MirrorChild", "ping", { parentAgentId: "MirrorParent" }));
			expect(childRun.output).toBe("pong");
			const child = mirrorOf(AgentRegistry.global().get("MirrorChild")?.session);
			await waitFor(() => !child.ircWakesPending);
			const lifecycle = AgentLifecycleManager.global();
			expect(await lifecycle.release("MirrorChild", undefined, { tombstone: true })).toBe(true);
			// From here on, main rejects the parent's worker-local settings layers, as it rejects a layer the check fails.
			const rejected = vi.spyOn(sessionMirror, "settingsFromSource").mockImplementation(() => {
				throw new Error("The layer names no setting of this build");
			});
			cleanups.push(() => rejected.mockRestore());
			lifecycle.setPersistedSubagentReviverFactory(
				createPersistedSubagentReviverFactory({
					session: rootSession(),
					authStorage,
					modelRegistry,
					settings,
					enableLsp: false,
					eventBus,
				}),
				() => 0,
			);
			const receipt = await IrcBus.global().send({
				from: MAIN_AGENT_ID,
				to: "MirrorChild",
				body: "hello from main",
			});
			expect(receipt.outcome).toBe("revived");
			const woken = mirrorOf(AgentRegistry.global().get("MirrorChild")?.session);
			// The revived child's live parent, read on main: the main settings below its worker-local layers.
			expect(parent.settings).toBeInstanceOf(Settings);
			expect(rejected).toHaveBeenCalled();
			const tookRoot = warnings.filter(message =>
				message.startsWith("Revived subagent could not read its live parent's inputs; it takes the root's"),
			);
			const fellBack = warnings.filter(message =>
				message.startsWith("Worker-homed session's settings do not restore"),
			);
			expect({ tookRoot: tookRoot.length, fellBack: fellBack.length }).toEqual({ tookRoot: 1, fellBack: 1 });
			await waitFor(() => !woken.isStreaming && !woken.ircWakesPending);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"revives an agent whose worker just died only once the dead thread has let go of its transcript",
		async () => {
			useStallableWorkers();
			const first = await runSubprocess(runOptions("Dying", "ping"));
			expect(first.output).toBe("pong");
			const ref = AgentRegistry.global().get("Dying");
			const home = mirrorOf(ref?.session).home;
			const sessionFile = ref?.sessionFile;
			if (!sessionFile) throw new Error("no session file on the ref");
			const worker = pool.forThread(home);
			if (!worker) throw new Error("home worker missing");
			const lifecycle = AgentLifecycleManager.global();
			lifecycle.setPersistedSubagentReviverFactory(
				createPersistedSubagentReviverFactory({
					session: rootSession(),
					authStorage,
					modelRegistry,
					settings,
					enableLsp: false,
					eventBus,
				}),
				() => 0,
			);

			// The worker's thread holds the transcript's ownership lease until it has stopped, after
			// `terminate` returns: here a second later, as a thread busy in a native call stops. Its
			// death parks the agent at once; a revive asked for then must wait for the thread, neither
			// refusing the transcript as another process's live session nor moving it to another file.
			await stallWorkers(1_000);
			worker.terminate("worker crashed: boom");
			expect(AgentRegistry.global().get("Dying")?.status).toBe("parked");
			const revived = mirrorOf(await lifecycle.ensureLive("Dying"));
			expect(revived.home).not.toBe(home);
			expect(AgentRegistry.global().get("Dying")?.sessionFile).toBe(sessionFile);
			const again = await runSubagentFollowUpTurn({
				id: "Dying",
				agent: AGENT,
				message: "again",
				// No `outputSchema`: no `yield` tool (`usesYield`), the base's form of canonical `structured: false`.
				storeMaskCwd: cwd,
			});
			expect(again.output).toBe("pong");
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"kills a worker-homed child whose transcript directory is gone, and marks the transcript its session writes back",
		async () => {
			const running = runSubprocess(runOptions("WorkerGone", HANG_TASK));
			await server.hung();
			const ref = AgentRegistry.global().get("WorkerGone");
			if (!ref?.sessionFile) throw new Error("no session file on the ref");
			mirrorOf(ref.session);
			await fs.rm(path.dirname(ref.sessionFile), { recursive: true, force: true });

			// The child's dispose (in its worker) writes the vanished transcript back; the kill then marks it.
			expect(await AgentLifecycleManager.global().release("WorkerGone", ref, { tombstone: true })).toBe(true);
			await running;

			expect(await fs.exists(ref.sessionFile)).toBe(true);
			expect(await fs.exists(`${ref.sessionFile}.tombstone`)).toBe(true);
			expect(AgentRegistry.global().get("WorkerGone")?.status).toBe("aborted");
		},
		TEST_TIMEOUT_MS,
	);
});
