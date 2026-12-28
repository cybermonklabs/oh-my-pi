/**
 * Subagent runs routed into pooled worker threads, end to end: a real worker on the
 * direct-module entry with every thread service, a real child `AgentSession` homed there,
 * and a scripted OpenAI-compatible server the worker's model registry finds through
 * `models.yml` (the worker mirror re-reads it, so no spies reach into the worker).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { __resetDirsFromEnvForTests, logger, removeWithRetries } from "@oh-my-pi/pi-utils";
import type { AgentProgress, SingleResult } from "@oh-my-pi/pi-tui/tools/task";
import { AsyncJobManager } from "../../src/async/job-manager";
import type { EvalToolDescriptor } from "../../src/eval/types";
import { ModelRegistry } from "../../src/config/model-registry";
import { importExtensionModule } from "../../src/extensibility/extensions/loader";
import { Settings } from "../../src/config/settings";
import { IrcBus } from "../../src/irc/bus";
import { handleRpcCancelSubagent } from "../../src/modes/rpc/rpc-mode";
import { AgentLifecycleManager, setThreadEndTimeoutForTests } from "../../src/registry/agent-lifecycle";
import { type AgentRef, AgentRegistry, MAIN_AGENT_ID } from "../../src/registry/agent-registry";
import { AgentSession } from "../../src/session/agent-session";
import type { AgentSessionHandle } from "../../src/session/agent-session-handle";
import { AgentStorage } from "../../src/session/agent-storage";
import type { AuthStorage } from "../../src/session/auth-storage";
import { CostGate } from "../../src/session/cost-gate";
import { hasRestorableTurn, INTERRUPTED_TURN_ERROR } from "../../src/session/exit-diagnostics";
import { convertToLlm } from "../../src/session/messages";
import { SessionManager } from "../../src/session/session-manager";
import { MemorySessionStorage } from "../../src/session/session-storage";
import { subagentRunsUnderway } from "../../src/session/subagent-start-gate";
import { createEvalCustomTools } from "../../src/task/eval-tools";
import { type ExecutorOptions, runSubagentFollowUpTurn, runSubprocess } from "../../src/task/executor";
import { createPersistedSubagentReviverFactory } from "../../src/task/persisted-revive";
import { type AgentDefinition, TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "../../src/task/types";
import {
	RemoteAgentSession,
	UNSAVED_CHANGE_LOST,
	setOwedTranscriptWriteTimeoutForTests,
	setRemoteDisposeTimeoutForTests,
} from "../../src/thread/remote-agent-session";
import * as sessionMirror from "../../src/thread/session-mirror";
import { unsettledSessionsForTests } from "../../src/thread/services/agents";
import { SubagentWorkerPool, setSubagentWorkerPoolForTests } from "../../src/thread/subagent-worker";
import { EventBus } from "../../src/utils/event-bus";
import type { ToolSession } from "../../src/tools";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import type { SubagentSessionFault, SubagentSessionFaultAnswer } from "../fixtures/subagent-session-fault-hook";
import type { SubagentStall } from "../fixtures/subagent-stall-hook";

const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
const MODEL = "fake/fake-model";
const TEST_TIMEOUT_MS = 120_000;
/**
 * Scripted tasks are sentinels no other prompt text can contain: the session may wrap a task
 * (a date/cwd reminder prefixed to the first user turn) and sends side requests quoting other
 * text (one per discovered skill, compressing its description), so neither equality nor a
 * plain word like "hang" identifies the run's turn.
 */
const SCRIPT_ID = Bun.randomUUIDv7("hex");
const HANG_TASK = `omp-test-scripted-hang-${SCRIPT_ID}`;
const BG_JOB_TASK = `omp-test-scripted-bg-job-${SCRIPT_ID}`;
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
 * {@link PARENT_LOOKUP} call; containing {@link HANG_TASK} → no answer until the request is
 * aborted. A tool result is answered with `tool said: …`; everything else (the job's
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

	/** Answer every {@link HANG_TASK} request being held, as any other request is answered. */
	releaseHangs(): void {
		for (const release of this.#hangs.splice(0)) release();
	}

	async writeModelsYml(agentDir: string): Promise<string> {
		const file = path.join(agentDir, "models.yml");
		await Bun.write(
			file,
			[
				"providers:",
				"  fake:",
				`    baseUrl: http://127.0.0.1:${this.port}/v1`,
				"    auth: none",
				"    api: openai-completions",
				"    models:",
				"      - id: fake-model",
				"        name: Fake Model",
				"        reasoning: false",
				"        cost: { input: 1000, output: 1000, cacheRead: 0, cacheWrite: 0 }",
				"      - id: fake-model-2",
				"        name: Fake Model 2",
				"        reasoning: false",
				"        cost: { input: 1000, output: 1000, cacheRead: 0, cacheWrite: 0 }",
				"",
			].join("\n"),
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
		if (runTurn && last?.role === "tool") {
			const result = messageText(last.content);
			this.toolResults.push(result);
			reply = { text: `tool said: ${result}` };
		} else if (runTurn && userText.includes(BG_JOB_TASK)) {
			reply = { tool: "bash", args: { command: "echo bg-done", async: true } };
		} else if (runTurn && userText.includes(DEFINE_TOOL_TASK)) {
			reply = { tool: "eval", args: { language: "js", code: DEFINE_TOOL_CODE } };
		} else if (runTurn && userText.includes(CALL_TOOL_TASK)) {
			reply = { tool: PARENT_LOOKUP.name, args: { key: "a" } };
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

/** Poll a condition fed by another thread; waits on the condition itself, never a guessed duration. */
async function waitFor(check: () => boolean, timeoutMs = 30_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!check()) {
		if (Date.now() > deadline) throw new Error("condition not met in time");
		await Bun.sleep(10);
	}
}

function mirrorOf(session: AgentSessionHandle | null | undefined): RemoteAgentSession {
	if (!(session instanceof RemoteAgentSession)) throw new Error("expected a worker-homed session mirror on main");
	return session;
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
	const marker = path.join(root, "stalled");
	const channel = new BroadcastChannel(STALL_CHANNEL);
	try {
		channel.postMessage({ ms, marker } satisfies SubagentStall);
		await waitFor(() => existsSync(marker));
	} finally {
		channel.close();
	}
}

/** Named in `test/fixtures/subagent-session-fault-hook.ts`, which listens on it in each worker. */
const SESSION_FAULT_CHANNEL = "omp-test-subagent-session-fault";
/** The idle time before a worker-homed subagent of the owed-write cases parks. */
const OWED_PARK_TTL_MS = 3_000;
/** The in-place edit a worker-homed subagent owes the rewrite of. */
const OWED_EDIT = `omp-test-owed-edit-${SCRIPT_ID}`;

/** Replace the test's pool, before it spawned a worker, with one whose workers the session fault hook runs in. */
function useSessionFaultWorkers(): void {
	pool.dispose();
	pool = workerPool(new URL("../fixtures/subagent-session-fault-worker.ts", import.meta.url));
	setSubagentWorkerPoolForTests(pool);
}

/** Have the one live worker apply `fault` to the subagent it hosts; see the session fault hook. */
async function sessionFault(fault: SubagentSessionFault): Promise<SubagentSessionFaultAnswer> {
	const channel = new BroadcastChannel(SESSION_FAULT_CHANNEL);
	try {
		const answer = Promise.withResolvers<SubagentSessionFaultAnswer>();
		channel.onmessage = event => answer.resolve(event.data);
		channel.postMessage(fault);
		return await answer.promise;
	} finally {
		channel.close();
	}
}

/** Post `fault` without waiting for an answer: for one that stops the worker before it could answer. */
function postSessionFault(fault: SubagentSessionFault): void {
	const channel = new BroadcastChannel(SESSION_FAULT_CHANNEL);
	channel.postMessage(fault);
	setTimeout(() => channel.close(), 1_000);
}

/** The ids of the message entries a stored transcript holds, in file order. */
function storedMessageIds(stored: string): unknown[] {
	return stored
		.trimEnd()
		.split("\n")
		.map((line): { type?: unknown; id?: unknown } => JSON.parse(line))
		.filter(record => record.type === "message")
		.map(record => record.id);
}

/** Settings of a worker-homed subagent that parks after {@link OWED_PARK_TTL_MS} idle. */
function owedParkSettings(): Settings {
	return Settings.isolated({
		"task.agentIdleTtlMs": OWED_PARK_TTL_MS,
		"task.completionProbe": false,
		"compaction.enabled": false,
		"retry.enabled": false,
		"todo.enabled": false,
		"todo.reminders": false,
		"advisor.enabled": false,
		"async.enabled": true,
		modelRoles: { default: MODEL },
	});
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
		"async.enabled": true,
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
		structured: false,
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
	it(
		"completes non-transferable storage runs inline while the file default runs in a worker",
		async () => {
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
				structured: false,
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
		},
		TEST_TIMEOUT_MS,
	);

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

	it(
		"warms a worker with a throwaway session sealed off from main, then runs subagents there",
		async () => {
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
			const result = await runSubprocess(runOptions("AfterWarmUp", "ping"));
			expect(result.error).toBeUndefined();
			expect(result.exitCode).toBe(0);
			expect(mirrorOf(AgentRegistry.global().get("AfterWarmUp")?.session).home).toBe(worker.threadId);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"keeps a lone spawn on the main thread under the default policy, counted while it runs",
		async () => {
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
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"runs the child in a worker: main mirror, result, progress, lifecycle frames, cost, async jobs",
		async () => {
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
			// The async bash job the child started ran as a row of main's manager.
			const bash = jobs.getAllJobs().filter(job => job.type === "bash");
			expect(bash.map(job => job.status)).toEqual(["completed"]);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"clears a finished worker-homed child's ircWakesPending on main, so its idle TTL can park it",
		async () => {
			const result = await runSubprocess(runOptions("Parkable", "ping"));
			expect(result.output).toBe("pong");
			const mirror = mirrorOf(AgentRegistry.global().get("Parkable")?.session);
			// The run's IRC wake hold is released after the result without a session event.
			await waitFor(() => !mirror.ircWakesPending);
			await AgentLifecycleManager.global().park("Parkable");
			expect(AgentRegistry.global().get("Parkable")?.status).toBe("parked");
		},
		TEST_TIMEOUT_MS,
	);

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

	it(
		"cuts a detached worker run off when main's job manager shuts down, leaving its turn for --restore",
		async () => {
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
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"revives a parked worker-homed child in a worker for a follow-up turn and for an IRC message",
		async () => {
			const first = await runSubprocess(runOptions("Parked", "ping"));
			expect(first.output).toBe("pong");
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
				structured: false,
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
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"fails a first run whose worker dies mid-run instead of hanging, naming the worker",
		async () => {
			const running = runSubprocess(runOptions("Lost", HANG_TASK));
			await server.hung();
			const [worker] = pool.workers();
			if (!worker) throw new Error("no pooled worker");
			worker.terminate("worker crashed: boom");
			const result = await running;
			expect(result.exitCode).toBe(1);
			expect(result.error).toBe(`Subagent worker ${worker.threadId} exited mid-run: worker crashed: boom`);
			// If this mark regresses, `omp --restore` reads the lost run's result, which the parent's agent loop records
			// as its process exit ends the workers, as the subagent's settled failure and never goes on with its turn.
			expect(result.workerLost).toBe(true);
			const ref = AgentRegistry.global().get("Lost");
			expect(ref?.session).toBeNull();
			// Its transcript survives: the ref stays revivable through the persisted factory.
			expect(ref?.status).toBe("parked");
			expect(lifecycleStatuses.filter(frame => frame.id === "Lost").map(frame => frame.status)).toEqual([
				"started",
				"failed",
			]);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"fails a turn whose worker dies with an error naming it, and cold-revives the agent in a new worker",
		async () => {
			const first = await runSubprocess(runOptions("Crash", "ping"));
			expect(first.output).toBe("pong");
			const home = mirrorOf(AgentRegistry.global().get("Crash")?.session).home;
			const worker = pool.forThread(home);
			if (!worker) throw new Error("home worker missing");

			const turn = runSubagentFollowUpTurn({
				id: "Crash",
				agent: AGENT,
				message: HANG_TASK,
				structured: false,
				storeMaskCwd: cwd,
			});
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
				structured: false,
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
				structured: false,
				storeMaskCwd: cwd,
			});
			expect(again.output).toBe("pong");
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"keeps a worker-homed subagent whose park cannot write what it owes live, with the failure on its record, and parks it at a later idle TTL with the edit written",
		async () => {
			useSessionFaultWorkers();
			const run = await runSubprocess(runOptions("OwedRemote", "ping", { settings: owedParkSettings() }));
			expect(run.output).toBe("pong");
			const ref = AgentRegistry.global().get("OwedRemote");
			const file = ref?.sessionFile;
			if (!ref || !file) throw new Error("expected the subagent's record and transcript");
			mirrorOf(ref.session);
			const failed = Promise.withResolvers<void>();
			const parked = Promise.withResolvers<void>();
			const unsubscribe = AgentRegistry.global().onChange(event => {
				if (event.ref !== ref) return;
				if (ref.parkError !== undefined) failed.resolve();
				if (event.type === "status_changed" && ref.status === "parked") parked.resolve();
			});
			cleanups.push(unsubscribe);

			// The worker's store refuses the park's first write of the owed rewrite, then writes again.
			const { owed } = await sessionFault({ kind: "owe-edit", file, edit: OWED_EDIT, refusals: 1 });
			await failed.promise;
			const afterFailure = {
				status: ref.status,
				live: ref.session !== null,
				parkError: ref.parkError,
				edited: (await Bun.file(file).text()).includes(OWED_EDIT),
			};
			await parked.promise;
			await AgentLifecycleManager.global().park("OwedRemote");

			expect({
				owed,
				afterFailure,
				afterPark: {
					status: ref.status,
					parkError: ref.parkError,
					edited: (await Bun.file(file).text()).includes(OWED_EDIT),
				},
			}).toEqual({
				owed: true,
				afterFailure: { status: "idle", live: true, parkError: expect.stringContaining("ENOSPC"), edited: false },
				afterPark: { status: "parked", parkError: undefined, edited: true },
			});
		},
		TEST_TIMEOUT_MS,
	);

	// The worker's exit record can carry what the session owes, and main's stop of the crashed thread races it.
	it.each([
		{
			exitRecord: "unwritten" as const,
			outcome: "the change as unconfirmed when it stops before its exit record",
			parkError: (home: string) => `Subagent worker ${home} ${UNSAVED_CHANGE_LOST}`,
			edited: false,
		},
		{
			exitRecord: "written" as const,
			outcome: "only the lost worker when its exit record stored the change",
			parkError: (home: string) =>
				expect.stringMatching(new RegExp(`^Agent session OwedCrash on worker ${home} is gone: `)),
			edited: true,
		},
	])(
		"records a failed park on a worker-homed subagent whose worker stops while it writes what the session owes, naming $outcome",
		async ({ exitRecord, parkError, edited }) => {
			useSessionFaultWorkers();
			const run = await runSubprocess(runOptions("OwedCrash", "ping", { settings: owedParkSettings() }));
			expect(run.output).toBe("pong");
			const ref = AgentRegistry.global().get("OwedCrash");
			const file = ref?.sessionFile;
			if (!ref || !file) throw new Error("expected the subagent's record and transcript");
			const { home } = mirrorOf(ref.session);
			const errors = vi.spyOn(logger, "error");
			cleanups.push(() => errors.mockRestore());

			// The worker stops at the park's write of the owed rewrite; its end parks the agent, as a crash does.
			const { owed } = await sessionFault({
				kind: "owe-edit",
				file,
				edit: OWED_EDIT,
				refusals: 0,
				crash: exitRecord,
			});
			await waitFor(() => ref.status === "parked");
			// Joins the park in flight and the wait for the stopped thread, after which nothing changes the record.
			await AgentLifecycleManager.global().park("OwedCrash");

			expect({
				owed,
				status: ref.status,
				parkError: ref.parkError,
				edited: (await Bun.file(file).text()).includes(OWED_EDIT),
				logged: errors.mock.calls.filter(([message]) => message.startsWith("AgentLifecycleManager.park:")),
			}).toEqual({
				owed: true,
				status: "parked",
				parkError: parkError(home),
				edited,
				logged: [
					[
						"AgentLifecycleManager.park: the session's owed write was not confirmed",
						{ id: "OwedCrash", error: expect.stringContaining(`worker ${home} exited`), live: false },
					],
				],
			});
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"parks a worker-homed subagent with the failure on its record and in the error log when its worker is lost while it disposes the session after a good pre-write",
		async () => {
			useSessionFaultWorkers();
			const run = await runSubprocess(runOptions("DisposeLost", "ping"));
			expect(run.output).toBe("pong");
			const ref = AgentRegistry.global().get("DisposeLost");
			const file = ref?.sessionFile;
			if (!ref || !file) throw new Error("expected the subagent's record and transcript");
			const home = mirrorOf(ref.session).home;
			await sessionFault({ kind: "dispose", file, fault: "crash" });
			const errors = vi.spyOn(logger, "error");
			cleanups.push(() => errors.mockRestore());

			await AgentLifecycleManager.global().park("DisposeLost");

			expect({
				status: ref.status,
				parkError: ref.parkError,
				logged: errors.mock.calls.some(
					([message]) => message === "AgentLifecycleManager.park: session dispose failed",
				),
			}).toEqual({
				status: "parked",
				parkError: expect.stringContaining(
					`Subagent worker ${home} was lost before agent session DisposeLost closed`,
				),
				logged: true,
			});
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"rethrows to the caller of a kill the dispose of a worker-homed subagent whose worker is lost during it",
		async () => {
			useSessionFaultWorkers();
			const run = await runSubprocess(runOptions("KillLost", "ping"));
			expect(run.output).toBe("pong");
			const ref = AgentRegistry.global().get("KillLost");
			const file = ref?.sessionFile;
			if (!ref || !file) throw new Error("expected the subagent's record and transcript");
			const home = mirrorOf(ref.session).home;
			await sessionFault({ kind: "dispose", file, fault: "crash" });

			const killed = await AgentLifecycleManager.global()
				.release("KillLost", undefined, { tombstone: true, rethrowDisposeFailure: true })
				.then(
					() => "released",
					(error: unknown) => (error instanceof Error ? error.message : String(error)),
				);

			expect({ killed, status: ref.status, live: ref.session !== null }).toEqual({
				killed: expect.stringContaining(`Subagent worker ${home} was lost before agent session KillLost closed`),
				status: "aborted",
				live: false,
			});
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"settles a kill whose worker never answers the dispose within the bound, rethrows the failure, and stops the worker that hosts nothing else",
		async () => {
			setRemoteDisposeTimeoutForTests(500);
			cleanups.push(() => setRemoteDisposeTimeoutForTests(undefined));
			useSessionFaultWorkers();
			const run = await runSubprocess(runOptions("KillHung", "ping"));
			expect(run.output).toBe("pong");
			const ref = AgentRegistry.global().get("KillHung");
			const file = ref?.sessionFile;
			if (!ref || !file) throw new Error("expected the subagent's record and transcript");
			const home = mirrorOf(ref.session).home;
			const worker = pool.forThread(home);
			if (!worker) throw new Error("home worker missing");
			cleanups.push(() => worker.terminate("test done"));
			await sessionFault({ kind: "dispose", file, fault: "hang" });

			const killed = await Promise.race([
				AgentLifecycleManager.global()
					.release("KillHung", undefined, { tombstone: true, rethrowDisposeFailure: true })
					.then(
						() => "released",
						(error: unknown) => (error instanceof Error ? error.message : String(error)),
					),
				Bun.sleep(10_000).then(() => "still waiting"),
			]);

			expect({ killed, status: ref.status, live: ref.session !== null, workerAlive: worker.alive }).toEqual({
				killed: `Subagent worker ${home} did not dispose agent session KillHung within 500ms`,
				status: "aborted",
				live: false,
				workerAlive: false,
			});
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"keeps a worker whose dispose of one session gets no answer while it hosts another session's turn, and that turn finishes",
		async () => {
			setRemoteDisposeTimeoutForTests(500);
			cleanups.push(() => setRemoteDisposeTimeoutForTests(undefined));
			useSessionFaultWorkers();
			const first = await runSubprocess(runOptions("SharedIdle", "ping"));
			expect(first.output).toBe("pong");
			const ref = AgentRegistry.global().get("SharedIdle");
			const file = ref?.sessionFile;
			if (!ref || !file) throw new Error("expected the subagent's record and transcript");
			const home = mirrorOf(ref.session).home;
			const worker = pool.forThread(home);
			if (!worker) throw new Error("home worker missing");
			const busy = runSubprocess(runOptions("SharedBusy", HANG_TASK));
			await server.hung();
			expect(mirrorOf(AgentRegistry.global().get("SharedBusy")?.session).home).toBe(home);
			await sessionFault({ kind: "dispose", file, fault: "hang" });

			const killed = await AgentLifecycleManager.global()
				.release("SharedIdle", undefined, { tombstone: true, rethrowDisposeFailure: true })
				.then(
					() => "released",
					(error: unknown) => (error instanceof Error ? error.message : String(error)),
				);
			const workerAliveAfterKill = worker.alive;
			server.releaseHangs();
			const finished = await busy;

			expect({
				killed,
				workerAliveAfterKill,
				busy: { exitCode: finished.exitCode, error: finished.error, output: finished.output },
			}).toEqual({
				killed: `Subagent worker ${home} did not dispose agent session SharedIdle within 500ms`,
				workerAliveAfterKill: true,
				busy: { exitCode: 0, error: undefined, output: "pong" },
			});
		},
		TEST_TIMEOUT_MS,
	);

	/** Run `id` in a worker, grow its transcript to end in a compaction, park it, and revive it with a follow-up turn. */
	async function revivedFromCompaction(id: string): Promise<{ ref: AgentRef; file: string }> {
		useSessionFaultWorkers();
		const run = await runSubprocess(runOptions(id, "ping", { settings: owedParkSettings() }));
		expect(run.output).toBe("pong");
		const ref = AgentRegistry.global().get(id);
		const file = ref?.sessionFile;
		if (!ref || !file) throw new Error("expected the subagent's record and transcript");
		await sessionFault({ kind: "compact", file });
		await AgentLifecycleManager.global().park(id);
		expect(ref.status).toBe("parked");
		const again = await runSubagentFollowUpTurn({
			id,
			agent: AGENT,
			message: "again",
			structured: false,
			storeMaskCwd: cwd,
		});
		expect(again.output).toBe("pong");
		return { ref, file };
	}

	it(
		"parks at its idle timeout, with no park failure, a worker-homed subagent revived from its newest compaction that owes nothing",
		async () => {
			const { ref, file } = await revivedFromCompaction("CompactedIdle");
			const { historyLoaded } = await sessionFault({ kind: "history", file });

			await waitFor(() => ref.status === "parked" || ref.parkError !== undefined);
			await AgentLifecycleManager.global().park("CompactedIdle");

			expect({ historyLoaded, status: ref.status, parkError: ref.parkError }).toEqual({
				historyLoaded: false,
				status: "parked",
				parkError: undefined,
			});
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"writes whole a header change a worker-homed subagent revived from its newest compaction owes, and parks it at its idle timeout",
		async () => {
			const { ref, file } = await revivedFromCompaction("CompactedOwed");
			const key = `omp-test-task-key-${SCRIPT_ID}`;
			await sessionFault({ kind: "history", file });
			const messagesBefore = storedMessageIds(await Bun.file(file).text());
			const { owed, historyLoaded } = await sessionFault({ kind: "owe-header", file, key });

			await waitFor(() => ref.status === "parked" || ref.parkError !== undefined);
			await AgentLifecycleManager.global().park("CompactedOwed");
			const stored = await Bun.file(file).text();
			const records: Array<{ type?: unknown }> = stored
				.trimEnd()
				.split("\n")
				.map(line => JSON.parse(line));

			expect({
				owing: { owed, historyLoaded },
				status: ref.status,
				parkError: ref.parkError,
				header: records.find(record => record.type === "session"),
				beforeCut: messagesBefore.length > 320,
				messages: storedMessageIds(stored),
			}).toEqual({
				owing: { owed: true, historyLoaded: false },
				status: "parked",
				parkError: undefined,
				header: expect.objectContaining({ taskPromptCacheKey: key }),
				beforeCut: true,
				messages: messagesBefore,
			});
		},
		TEST_TIMEOUT_MS,
	);

	/** Wait until main asked the worker for `count` owed writes of `file`; the count reached. */
	async function owedWritesReach(file: string, count: number, timeoutMs = 15_000): Promise<number> {
		const deadline = Date.now() + timeoutMs;
		let reached = (await sessionFault({ kind: "history", file })).owedWrites;
		while (reached < count && Date.now() < deadline) {
			await Bun.sleep(50);
			reached = (await sessionFault({ kind: "history", file })).owedWrites;
		}
		return reached;
	}

	it(
		"gives up a park whose home worker never answers its owed write at the bound, keeping the subagent live, adopted and on its idle timer, and the worker running",
		async () => {
			setOwedTranscriptWriteTimeoutForTests(300);
			cleanups.push(() => setOwedTranscriptWriteTimeoutForTests(undefined));
			useSessionFaultWorkers();
			const run = await runSubprocess(runOptions("OwedHang", "ping", { settings: owedParkSettings() }));
			expect(run.output).toBe("pong");
			const ref = AgentRegistry.global().get("OwedHang");
			const file = ref?.sessionFile;
			if (!ref || !file) throw new Error("expected the subagent's record and transcript");
			const home = mirrorOf(ref.session).home;
			const worker = pool.forThread(home);
			if (!worker) throw new Error("home worker missing");
			await sessionFault({ kind: "owed-write", file });
			const lifecycle = AgentLifecycleManager.global();

			const parked = await Promise.race([
				lifecycle.park("OwedHang").then(() => "settled"),
				Bun.sleep(10_000).then(() => "still waiting"),
			]);
			const afterPark = {
				parked,
				status: ref.status,
				live: ref.session !== null,
				adopted: lifecycle.has("OwedHang"),
				parkError: ref.parkError,
				workerAlive: worker.alive,
			};
			// The failed park re-armed the idle timer, whose park asks the worker for the owed write again.
			const rearmed = (await owedWritesReach(file, 2)) >= 2;

			expect({ ...afterPark, rearmed }).toEqual({
				parked: "settled",
				status: "idle",
				live: true,
				adopted: true,
				parkError: `Subagent worker ${home} did not write what the session owes within 300ms`,
				workerAlive: true,
				rearmed: true,
			});
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"settles within the bounds a kill that comes while the park waits on a worker that never answers, and rethrows the dispose's failure",
		async () => {
			setOwedTranscriptWriteTimeoutForTests(300);
			setRemoteDisposeTimeoutForTests(300);
			cleanups.push(() => {
				setOwedTranscriptWriteTimeoutForTests(undefined);
				setRemoteDisposeTimeoutForTests(undefined);
			});
			useSessionFaultWorkers();
			const run = await runSubprocess(runOptions("KillOwedHang", "ping"));
			expect(run.output).toBe("pong");
			const ref = AgentRegistry.global().get("KillOwedHang");
			const file = ref?.sessionFile;
			if (!ref || !file) throw new Error("expected the subagent's record and transcript");
			const home = mirrorOf(ref.session).home;
			const worker = pool.forThread(home);
			if (!worker) throw new Error("home worker missing");
			cleanups.push(() => worker.terminate("test done"));
			await sessionFault({ kind: "owed-write", file });
			await sessionFault({ kind: "dispose", file, fault: "hang" });
			const lifecycle = AgentLifecycleManager.global();
			void lifecycle.park("KillOwedHang");
			// The kill comes once the park waits on the owed write: a release then waits for that park.
			expect(await owedWritesReach(file, 1)).toBe(1);

			const killed = await Promise.race([
				lifecycle.release("KillOwedHang", undefined, { tombstone: true, rethrowDisposeFailure: true }).then(
					() => "released",
					(error: unknown) => (error instanceof Error ? error.message : String(error)),
				),
				Bun.sleep(10_000).then(() => "still waiting"),
			]);

			expect({ killed, parkError: ref.parkError, status: ref.status, live: ref.session !== null }).toEqual({
				killed: `Subagent worker ${home} did not dispose agent session KillOwedHang within 300ms`,
				parkError: `Subagent worker ${home} did not write what the session owes within 300ms`,
				status: "aborted",
				live: false,
			});
		},
		TEST_TIMEOUT_MS,
	);

	/** Run agent `id` to its end on the one worker of the session fault hook: its record, transcript, mirror and worker. */
	async function ranOnWorker(id: string) {
		const run = await runSubprocess(runOptions(id, "ping"));
		expect(run.output).toBe("pong");
		const ref = AgentRegistry.global().get(id);
		const file = ref?.sessionFile;
		if (!ref || !file) throw new Error("expected the subagent's record and transcript");
		const mirror = mirrorOf(ref.session);
		const worker = pool.forThread(mirror.home);
		if (!worker) throw new Error("home worker missing");
		return { ref, file, mirror, home: mirror.home, worker };
	}

	/** How `pending` settled: `"done"`, or its failure's message. */
	function outcome(pending: Promise<unknown>): Promise<string> {
		return pending.then(
			() => "done",
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);
	}

	it(
		"records on the parked agent how its worker's own dispose of the session failed, when main's park comes while that dispose runs",
		async () => {
			useSessionFaultWorkers();
			const { ref, file, mirror } = await ranOnWorker("SelfDisposeFails");
			await sessionFault({ kind: "owe-edit", file, edit: OWED_EDIT, refusals: 0 });
			await sessionFault({ kind: "hold-write", file, after: "refuse" });
			await sessionFault({ kind: "self-dispose", file });
			await waitFor(() => mirror.closed);

			const parking = AgentLifecycleManager.global().park("SelfDisposeFails");
			await waitFor(() => ref.status === "parked");
			await sessionFault({ kind: "release-write", file });
			await parking;

			expect({ status: ref.status, parkError: ref.parkError }).toEqual({
				status: "parked",
				parkError: expect.stringContaining("ENOSPC"),
			});
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"fails main's dispose of a session its worker began disposing and died before the close settled, naming the lost worker",
		async () => {
			useSessionFaultWorkers();
			const { file, mirror, home } = await ranOnWorker("SelfDisposeLost");
			await sessionFault({ kind: "owe-edit", file, edit: OWED_EDIT, refusals: 0 });
			await sessionFault({ kind: "hold-write", file, after: "crash" });
			await sessionFault({ kind: "self-dispose", file });
			await waitFor(() => mirror.closed);

			const disposed = outcome(mirror.dispose());
			postSessionFault({ kind: "release-write", file });

			expect(await disposed).toStartWith(
				`Subagent worker ${home} was lost before agent session SelfDisposeLost closed`,
			);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"resolves main's dispose of a session once its worker's own dispose of it completed",
		async () => {
			setRemoteDisposeTimeoutForTests(10_000);
			cleanups.push(() => setRemoteDisposeTimeoutForTests(undefined));
			useSessionFaultWorkers();
			const { file, mirror } = await ranOnWorker("SelfDisposeOk");
			await sessionFault({ kind: "self-dispose", file });
			await waitFor(() => mirror.closed);

			expect(await outcome(mirror.dispose())).toBe("done");
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"revives an agent whose timed-out dispose stopped its worker only once the stopped thread let go of its transcript",
		async () => {
			setRemoteDisposeTimeoutForTests(300);
			cleanups.push(() => setRemoteDisposeTimeoutForTests(undefined));
			useSessionFaultWorkers();
			const { ref, file, home } = await ranOnWorker("StalledDispose");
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
			// The worker's thread blocks as the dispose arrives, as a thread busy in a native call does, so the stop the
			// timed-out dispose asks for takes effect only once that block is over.
			await sessionFault({ kind: "dispose", file, fault: "stall" });

			await lifecycle.park("StalledDispose");
			const parkError = ref.parkError;
			const revived = await lifecycle.ensureLive("StalledDispose").then(
				session => ({ home: mirrorOf(session).home }),
				(error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }),
			);

			expect({ parkError, revived, sessionFile: ref.sessionFile }).toEqual({
				parkError: `Subagent worker ${home} did not dispose agent session StalledDispose within 300ms`,
				revived: { home: expect.not.stringMatching(new RegExp(`^${home}$`)) },
				sessionFile: file,
			});
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"settles within the bound a kill whose worker-held release cleanup never answers, naming the cleanup, while another session's turn there finishes",
		async () => {
			setRemoteDisposeTimeoutForTests(300);
			cleanups.push(() => setRemoteDisposeTimeoutForTests(undefined));
			useSessionFaultWorkers();
			const { file, mirror, home, worker } = await ranOnWorker("CleanupHang");
			cleanups.push(() => worker.terminate("test done"));
			const busy = runSubprocess(runOptions("CleanupBusy", HANG_TASK));
			await server.hung();
			expect(mirrorOf(AgentRegistry.global().get("CleanupBusy")?.session).home).toBe(home);
			await sessionFault({ kind: "adopt-hung-release", file, id: "CleanupHang" });
			// The worker sent its adoption before this reply, over the same link: main holds it once the reply is in.
			await mirror.sessionManager.flush();
			const lifecycle = AgentLifecycleManager.global();

			const killed = await Promise.race([
				outcome(lifecycle.release("CleanupHang", undefined, { tombstone: true, rethrowDisposeFailure: true })),
				Bun.sleep(10_000).then(() => "still waiting"),
			]);
			const releasing = lifecycle.isReleasing("CleanupHang");
			const workerAlive = worker.alive;
			server.releaseHangs();
			const finished = await busy;

			expect({
				killed,
				releasing,
				workerAlive,
				busy: { exitCode: finished.exitCode, error: finished.error, output: finished.output },
			}).toEqual({
				killed:
					"The release cleanup of CleanupHang did not finish within 300ms; the worker that holds it still owes it",
				releasing: false,
				workerAlive: true,
				busy: { exitCode: 0, error: undefined, output: "pong" },
			});
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"stops a worker whose only load is the run of the agent a release gave up disposing at the bound",
		async () => {
			setRemoteDisposeTimeoutForTests(300);
			cleanups.push(() => setRemoteDisposeTimeoutForTests(undefined));
			useSessionFaultWorkers();
			const running = runSubprocess(runOptions("OwnRun", HANG_TASK));
			await server.hung();
			const ref = AgentRegistry.global().get("OwnRun");
			const file = ref?.sessionFile;
			if (!ref || !file) throw new Error("expected the subagent's record and transcript");
			const home = mirrorOf(ref.session).home;
			const worker = pool.forThread(home);
			if (!worker) throw new Error("home worker missing");
			cleanups.push(() => worker.terminate("test done"));
			// The worker's thread blocks as the dispose arrives: the agent's own run cannot end meanwhile.
			await sessionFault({ kind: "dispose", file, fault: "stall" });

			const killed = await outcome(
				AgentLifecycleManager.global().release("OwnRun", undefined, {
					tombstone: true,
					rethrowDisposeFailure: true,
				}),
			);
			const workerAlive = worker.alive;
			const run = await Promise.race([running, Bun.sleep(10_000).then(() => undefined)]);

			expect({ killed, workerAlive, runEnded: run !== undefined }).toEqual({
				killed: `Subagent worker ${home} did not dispose agent session OwnRun within 300ms`,
				workerAlive: false,
				runEnded: true,
			});
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"disposes a worker-homed session once for disposes asked together, which share one outcome",
		async () => {
			useSessionFaultWorkers();
			const { file, mirror } = await ranOnWorker("SharedDispose");

			const first = mirror.dispose();
			const second = mirror.dispose();
			await Promise.all([first, second]);
			const { disposes } = await sessionFault({ kind: "history", file });

			expect({ shared: first === second, disposes }).toEqual({ shared: true, disposes: 1 });
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"keeps a worker whose dispose of one session gets no answer while another session there is still closing, whose close then completes",
		async () => {
			setRemoteDisposeTimeoutForTests(500);
			cleanups.push(() => setRemoteDisposeTimeoutForTests(undefined));
			useSessionFaultWorkers();
			const hung = await ranOnWorker("HungDispose");
			const closing = await ranOnWorker("StillClosing");
			expect(closing.home).toBe(hung.home);
			cleanups.push(() => hung.worker.terminate("test done"));
			// The closing session's close owes a whole write, which waits until the test lets it go.
			await sessionFault({ kind: "owe-edit", file: closing.file, edit: OWED_EDIT, refusals: 0 });
			await sessionFault({ kind: "hold-write", file: closing.file, after: "write" });
			await sessionFault({ kind: "self-dispose", file: closing.file });
			await waitFor(() => closing.mirror.closed);
			await sessionFault({ kind: "dispose", file: hung.file, fault: "hang" });

			const killed = await outcome(
				AgentLifecycleManager.global().release("HungDispose", undefined, {
					tombstone: true,
					rethrowDisposeFailure: true,
				}),
			);
			const workerAliveAfterKill = hung.worker.alive;
			if (workerAliveAfterKill) await sessionFault({ kind: "release-write", file: closing.file });
			const closed = await outcome(closing.mirror.dispose());

			expect({
				killed,
				workerAliveAfterKill,
				closed,
				edited: (await Bun.file(closing.file).text()).includes(OWED_EDIT),
			}).toEqual({
				killed: `Subagent worker ${hung.home} did not dispose agent session HungDispose within 500ms`,
				workerAliveAfterKill: true,
				closed: "done",
				edited: true,
			});
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"has the worker dispose a session it only marked disposing when main parks it, beside another session it keeps",
		async () => {
			setRemoteDisposeTimeoutForTests(2_000);
			cleanups.push(() => setRemoteDisposeTimeoutForTests(undefined));
			useSessionFaultWorkers();
			const marked = await ranOnWorker("MarkedDisposing");
			const beside = await ranOnWorker("BesideMarked");
			expect(beside.home).toBe(marked.home);
			await sessionFault({ kind: "begin-dispose", file: marked.file });
			await waitFor(() => marked.mirror.closed);

			await AgentLifecycleManager.global().park("MarkedDisposing");
			const { disposes } = await sessionFault({ kind: "history", file: marked.file });

			expect({
				status: marked.ref.status,
				parkError: marked.ref.parkError,
				disposes,
				workerAlive: marked.worker.alive,
			}).toEqual({ status: "parked", parkError: undefined, disposes: 1, workerAlive: true });
		},
		TEST_TIMEOUT_MS,
	);

	/**
	 * Resolves once the worker's thread is blocked in a "stall" dispose or a "block" of the session at `file`: the
	 * session fault hook creates the marker from inside the block, so a stop asked for after it cannot skip the block.
	 */
	function untilStalled(file: string): Promise<void> {
		return waitFor(() => existsSync(`${file}.stalled`));
	}

	it(
		"revives an agent whose worker was stopped while blocked in its dispose only once the stopped thread let go of its transcript",
		async () => {
			useSessionFaultWorkers();
			const { ref, file, home, worker } = await ranOnWorker("StoppedInDispose");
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
			await sessionFault({ kind: "dispose", file, fault: "stall" });
			const stalled = untilStalled(file);

			// The park detached the agent before its dispose, so the worker's exit parks nothing to wait on.
			const parking = lifecycle.park("StoppedInDispose");
			await stalled;
			worker.terminate("stopped by the test");
			await parking;
			const parkError = ref.parkError;
			const revived = await lifecycle.ensureLive("StoppedInDispose").then(
				session => ({ home: mirrorOf(session).home }),
				(error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }),
			);

			expect({ parkError, revived, sessionFile: ref.sessionFile }).toEqual({
				parkError: expect.stringContaining(
					`Subagent worker ${home} was lost before agent session StoppedInDispose closed`,
				),
				revived: { home: expect.not.stringMatching(new RegExp(`^${home}$`)) },
				sessionFile: file,
			});
		},
		TEST_TIMEOUT_MS,
	);

	/** Let the lifecycle revive agents cold through the persisted factory, as main.ts does. */
	function useColdRevives(): AgentLifecycleManager {
		const lifecycle = AgentLifecycleManager.global();
		if (!(lifecycle instanceof AgentLifecycleManager)) throw new Error("expected main's lifecycle");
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
		return lifecycle;
	}

	it(
		"settles a kill whose worker was stopped while blocked in its dispose at the thread-end bound, naming the thread, and revives the agent once that thread ends",
		async () => {
			setThreadEndTimeoutForTests(300);
			cleanups.push(() => setThreadEndTimeoutForTests(undefined));
			useSessionFaultWorkers();
			const { file, home, worker } = await ranOnWorker("StoppedPastBound");
			const lifecycle = useColdRevives();
			await sessionFault({ kind: "dispose", file, fault: "stall", stallMs: 5_000 });
			const stalled = untilStalled(file);

			const killing = outcome(
				lifecycle.release("StoppedPastBound", undefined, { tombstone: true, rethrowDisposeFailure: true }),
			);
			await stalled;
			worker.terminate("stopped by the test");
			const killed = await Promise.race([killing, Bun.sleep(3_000).then(() => "still waiting")]);
			const revived = await lifecycle.ensureLive("StoppedPastBound").then(
				session => ({ home: mirrorOf(session).home }),
				(error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }),
			);

			expect({ killed, revived }).toEqual({
				killed: expect.stringMatching(
					new RegExp(
						`^Subagent worker ${home} was lost before agent session StoppedPastBound closed: .*; its thread has not stopped within 300ms and still holds the session's transcript$`,
					),
				),
				revived: { home: expect.not.stringMatching(new RegExp(`^${home}$`)) },
			});
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"settles a kill that waits on a worker that died with the agent's session open at the thread-end bound, naming the thread",
		async () => {
			setThreadEndTimeoutForTests(300);
			cleanups.push(() => setThreadEndTimeoutForTests(undefined));
			useSessionFaultWorkers();
			const { ref, file, home, worker } = await ranOnWorker("DiedOpen");
			const stalled = untilStalled(file);
			postSessionFault({ kind: "block", file, stallMs: 5_000 });
			await stalled;
			// Its exit parks the agent, still attached, behind the thread's end.
			worker.terminate("stopped by the test");
			expect(ref.status).toBe("parked");

			const killed = await Promise.race([
				outcome(
					AgentLifecycleManager.global().release("DiedOpen", undefined, {
						tombstone: true,
						rethrowDisposeFailure: true,
					}),
				),
				Bun.sleep(3_000).then(() => "still waiting"),
			]);
			// The thread still ends, here rather than in the teardown, which waits for it.
			await worker.ended;

			expect(killed).toBe(
				`Subagent worker ${home} has not stopped within 300ms and still holds the transcript of DiedOpen`,
			);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"rethrows to a kill the release cleanup a worker that died during it still owes",
		async () => {
			useSessionFaultWorkers();
			const { file, mirror, home } = await ranOnWorker("CleanupLost");
			await sessionFault({ kind: "adopt-hung-release", file, id: "CleanupLost", crash: true });
			// The worker sent its adoption before this reply, over the same link: main holds it once the reply is in.
			await mirror.sessionManager.flush();

			const killed = await outcome(
				AgentLifecycleManager.global().release("CleanupLost", undefined, {
					tombstone: true,
					rethrowDisposeFailure: true,
				}),
			);

			expect(killed).toStartWith(
				`The worker that holds the release cleanup of CleanupLost exited before it finished; that cleanup is still owed: RPC link main↔${home} closed`,
			);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"resolves main's first dispose of a session whose worker's own dispose completed before it, after that worker stopped",
		async () => {
			useSessionFaultWorkers();
			const { file, mirror, worker } = await ranOnWorker("DisposedBefore");
			await sessionFault({ kind: "self-dispose", file });
			// A closing session holds its worker until the worker's `disposed` notice of it arrives.
			await waitFor(() => mirror.closed && worker.load === 0);
			worker.terminate("stopped by the test");
			await worker.ended;

			expect(await outcome(mirror.dispose())).toBe("done");
		},
		TEST_TIMEOUT_MS,
	);

	/** Where a revive of `id` landed: its session's home worker, or why it failed. */
	function revivedHome(lifecycle: AgentLifecycleManager, id: string): Promise<{ home: string } | { error: string }> {
		return lifecycle.ensureLive(id).then(
			session => ({ home: mirrorOf(session).home }),
			(error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }),
		);
	}

	/**
	 * Park agent `id`, run on a worker, whose dispose blocks that worker's thread for 5 s, past a thread-end bound of
	 * 300 ms, and stop the worker as its thread blocks. Returns the park, which has not yet handed the agent on to the
	 * stopped thread: that hand-off sets the agent's park failure.
	 */
	async function parkStalledPastBound(id: string) {
		setThreadEndTimeoutForTests(300);
		cleanups.push(() => setThreadEndTimeoutForTests(undefined));
		useSessionFaultWorkers();
		const ran = await ranOnWorker(id);
		const lifecycle = useColdRevives();
		await sessionFault({ kind: "dispose", file: ran.file, fault: "stall", stallMs: 5_000 });
		const stalled = untilStalled(ran.file);
		const parking = lifecycle.park(id);
		await stalled;
		ran.worker.terminate("stopped by the test");
		return { ...ran, lifecycle, parking };
	}

	it(
		"settles a park whose dispose outlasts the thread-end bound with the failure naming the thread, and revives the agent once that thread ends",
		async () => {
			const { ref, file, home, worker, lifecycle, parking } = await parkStalledPastBound("ParkPastBound");
			const parked = await Promise.race([outcome(parking), Bun.sleep(3_000).then(() => "still waiting")]);
			const parkError = ref.parkError;
			const revived = await revivedHome(lifecycle, "ParkPastBound");
			// The thread still ends, here rather than in the teardown, when the revive did not wait for it.
			await worker.ended;

			expect({ parked, parkError, revived, sessionFile: ref.sessionFile }).toEqual({
				parked: "done",
				parkError: expect.stringMatching(
					new RegExp(
						`^Subagent worker ${home} was lost before agent session ParkPastBound closed: .*; its thread has not stopped within 300ms and still holds the session's transcript$`,
					),
				),
				revived: { home: expect.not.stringMatching(new RegExp(`^${home}$`)) },
				sessionFile: file,
			});
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"revives an agent asked for while its park still disposes, past that park's hand-off to the stopped thread, once the thread ends",
		async () => {
			const { ref, file, home, worker, lifecycle, parking } = await parkStalledPastBound("ReviveDuringPark");
			const queuedBeforeHandOff = ref.parkError === undefined;
			const reviving = revivedHome(lifecycle, "ReviveDuringPark");
			await parking;
			const revived = await reviving;
			// The thread still ends, here rather than in the teardown, when the revive did not wait for it.
			await worker.ended;

			expect({ queuedBeforeHandOff, revived, sessionFile: ref.sessionFile }).toEqual({
				queuedBeforeHandOff: true,
				revived: { home: expect.not.stringMatching(new RegExp(`^${home}$`)) },
				sessionFile: file,
			});
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"settles a kill asked for while the agent's park still disposes at the thread-end bound past that park's hand-off, naming the thread",
		async () => {
			const { ref, home, worker, lifecycle } = await parkStalledPastBound("KillDuringPark");
			const queuedBeforeHandOff = ref.parkError === undefined;
			const killed = await Promise.race([
				outcome(lifecycle.release("KillDuringPark", undefined, { tombstone: true, rethrowDisposeFailure: true })),
				Bun.sleep(3_000).then(() => "still waiting"),
			]);
			await worker.ended;

			expect({ queuedBeforeHandOff, killed }).toEqual({
				queuedBeforeHandOff: true,
				killed: `Subagent worker ${home} has not stopped within 300ms and still holds the transcript of KillDuringPark`,
			});
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"settles a second park of an agent whose stopped thread outlasts the thread-end bound within that bound, naming the thread",
		async () => {
			const { ref, home, worker, lifecycle, parking } = await parkStalledPastBound("ParkAgain");
			let threadEnded = false;
			void worker.ended.then(() => {
				threadEnded = true;
			});
			await parking;
			const errors = vi.spyOn(logger, "error");
			cleanups.push(() => errors.mockRestore());
			const parked = await Promise.race([
				outcome(lifecycle.park("ParkAgain")),
				Bun.sleep(3_000).then(() => "still waiting"),
			]);
			const settled = {
				parked,
				parkError: ref.parkError,
				logged: errors.mock.calls.some(
					([message]) => message === "AgentLifecycleManager.park: the agent's stopped worker thread has not ended",
				),
				threadEnded,
			};
			await worker.ended;

			expect(settled).toEqual({
				parked: "done",
				parkError: `Subagent worker ${home} has not stopped within 300ms and still holds the transcript of ParkAgain`,
				logged: true,
				threadEnded: false,
			});
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"records on the agent and in the error log, without rethrowing, a kill whose worker was stopped while blocked in its dispose past the thread-end bound, and ends the agent's live count at the bound",
		async () => {
			setThreadEndTimeoutForTests(300);
			cleanups.push(() => setThreadEndTimeoutForTests(undefined));
			useSessionFaultWorkers();
			// A live session above the agent counts it as a live child, as /move reads it.
			const root = rootSession();
			AgentRegistry.global().register({
				id: MAIN_AGENT_ID,
				displayName: "main",
				kind: "main",
				session: root,
				status: "running",
			});
			const run = await runSubprocess(runOptions("CountedPastBound", "ping", { parentAgentId: MAIN_AGENT_ID }));
			expect(run.output).toBe("pong");
			const ref = AgentRegistry.global().get("CountedPastBound");
			const file = ref?.sessionFile;
			if (!ref || !file) throw new Error("expected the subagent's record and transcript");
			const home = mirrorOf(ref.session).home;
			const worker = pool.forThread(home);
			if (!worker) throw new Error("home worker missing");
			const runsWhileLive = subagentRunsUnderway(root.sessionManager, path.dirname(file));
			let threadEnded = false;
			void worker.ended.then(() => {
				threadEnded = true;
			});
			await sessionFault({ kind: "dispose", file, fault: "stall", stallMs: 5_000 });
			const stalled = untilStalled(file);
			const errors = vi.spyOn(logger, "error");
			cleanups.push(() => errors.mockRestore());

			const killing = outcome(
				AgentLifecycleManager.global().release("CountedPastBound", undefined, { tombstone: true }),
			);
			await stalled;
			worker.terminate("stopped by the test");
			const killed = await Promise.race([killing, Bun.sleep(3_000).then(() => "still waiting")]);
			const settled = {
				killed,
				parkError: ref.parkError,
				logged: errors.mock.calls.some(
					([message]) => message === "AgentLifecycleManager.release: session dispose failed",
				),
				runs: [runsWhileLive, subagentRunsUnderway(root.sessionManager, path.dirname(file))],
				threadEnded,
			};
			await worker.ended;

			expect(settled).toEqual({
				killed: "done",
				parkError: expect.stringMatching(
					new RegExp(
						`^Subagent worker ${home} was lost before agent session CountedPastBound closed: .*; its thread has not stopped within 300ms and still holds the session's transcript$`,
					),
				),
				logged: true,
				runs: [1, 0],
				threadEnded: false,
			});
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"runs on main, unbounded and blaming no worker, a release hook main sent with a run its worker adopted",
		async () => {
			setRemoteDisposeTimeoutForTests(300);
			cleanups.push(() => setRemoteDisposeTimeoutForTests(undefined));
			const hook = Promise.withResolvers<void>();
			let released = 0;
			const run = await runSubprocess(
				runOptions("MainHook", "ping", {
					onRelease: async () => {
						await hook.promise;
						released++;
					},
				}),
			);
			expect(run.output).toBe("pong");
			// The worker adopted the agent, with the hook main sent.
			mirrorOf(AgentRegistry.global().get("MainHook")?.session);

			const killing = AgentLifecycleManager.global()
				.release("MainHook", undefined, { tombstone: true, rethrowDisposeFailure: true })
				.then(
					() => ({ killed: "done", released }),
					(error: unknown) => ({ killed: error instanceof Error ? error.message : String(error), released }),
				);
			// Past the bound a hook the worker held would get.
			await Bun.sleep(1_000);
			hook.resolve();

			expect(await killing).toEqual({ killed: "done", released: 1 });
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"parks and answers a fresh agent that took the id of one whose stopped thread still holds that one's transcript past a bounded release",
		async () => {
			setThreadEndTimeoutForTests(300);
			cleanups.push(() => setThreadEndTimeoutForTests(undefined));
			useSessionFaultWorkers();
			const old = await ranOnWorker("Reused");
			let threadEnded = false;
			void old.worker.ended.then(() => {
				threadEnded = true;
			});
			await sessionFault({ kind: "dispose", file: old.file, fault: "stall", stallMs: 20_000 });
			const stalled = untilStalled(old.file);
			const lifecycle = useColdRevives();
			const releasing = outcome(lifecycle.release("Reused"));
			await stalled;
			old.worker.terminate("stopped by the test");
			const released = await releasing;

			// Another agent takes the id, on a transcript of its own, and parks once idle.
			const run = await runSubprocess(
				runOptions("Reused", "ping", {
					artifactsDir: path.join(root, "fresh-artifacts"),
					settings: owedParkSettings(),
				}),
			);
			const fresh = AgentRegistry.global().get("Reused");
			if (!fresh) throw new Error("expected the fresh agent's record");
			await waitFor(() => fresh.status === "parked", 2 * OWED_PARK_TTL_MS).catch(() => undefined);
			const parked = { status: fresh.status, parkError: fresh.parkError, session: fresh.session };
			const receipt = await Promise.race([
				IrcBus.global()
					.send({ from: MAIN_AGENT_ID, to: "Reused", body: "hello from main" })
					.then(sent => sent.outcome),
				Bun.sleep(3_000).then(() => "still waiting"),
			]);
			const settled = {
				released,
				run: run.output,
				fresh: fresh !== old.ref && fresh.sessionFile !== old.file,
				parked,
				receipt,
				oldHeld: lifecycle.isParking("Reused", old.ref),
				threadEnded,
			};
			// Let the wake turn settle, and the old thread end, before teardown.
			const woken = mirrorOf(AgentRegistry.global().get("Reused")?.session);
			await waitFor(() => !woken.isStreaming && !woken.ircWakesPending);
			await old.worker.ended;

			expect(settled).toEqual({
				released: "done",
				run: "pong",
				fresh: true,
				parked: { status: "parked", parkError: undefined, session: null },
				receipt: "revived",
				oldHeld: true,
				threadEnded: false,
			});
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"leaves a stopped worker's unsaved change off a fresh agent that took its agent's id past a bounded release and parked before that worker's thread ended",
		async () => {
			setThreadEndTimeoutForTests(300);
			cleanups.push(() => setThreadEndTimeoutForTests(undefined));
			const old = await owingOnWorker("ReusedUnsaved");
			let threadEnded = false;
			void old.worker.ended.then(() => {
				threadEnded = true;
			});
			await sessionFault({ kind: "dispose", file: old.file, fault: "stall", stallMs: 15_000 });
			const stalled = untilStalled(old.file);
			const lifecycle = useColdRevives();
			const releasing = outcome(lifecycle.release("ReusedUnsaved"));
			await stalled;
			const unsavedAtStop = old.mirror.holdsUnsavedChange;
			old.worker.terminate("stopped by the test");
			const released = await releasing;

			const run = await runSubprocess(
				runOptions("ReusedUnsaved", "ping", {
					artifactsDir: path.join(root, "fresh-artifacts"),
					settings: owedParkSettings(),
				}),
			);
			const fresh = AgentRegistry.global().get("ReusedUnsaved");
			if (!fresh) throw new Error("expected the fresh agent's record");
			await waitFor(() => fresh.status === "parked", 2 * OWED_PARK_TTL_MS).catch(() => undefined);
			const parkedBeforeEnd = { status: fresh.status, parkError: fresh.parkError, threadEnded };
			await old.worker.ended;

			expect({
				unsavedAtStop,
				released,
				run: run.output,
				fresh: fresh !== old.ref && fresh.sessionFile !== old.file,
				parkedBeforeEnd,
				afterEnd: {
					current: AgentRegistry.global().get("ReusedUnsaved") === fresh,
					status: fresh.status,
					parkError: fresh.parkError,
				},
			}).toEqual({
				unsavedAtStop: true,
				released: "done",
				run: "pong",
				fresh: true,
				parkedBeforeEnd: { status: "parked", parkError: undefined, threadEnded: false },
				afterEnd: { current: true, status: "parked", parkError: undefined },
			});
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"lets go of an abandoned mirror once its dispose settles on the worker that kept it, and that worker's exit leaves a later agent of the id clean",
		async () => {
			setRemoteDisposeTimeoutForTests(500);
			cleanups.push(() => setRemoteDisposeTimeoutForTests(undefined));
			const old = await owingOnWorker("AbandonedMirror");
			const keeper = await ranOnWorker("KeepsWorker");
			expect(keeper.home).toBe(old.home);
			await sessionFault({ kind: "dispose", file: old.file, fault: "hold" });
			const released = await outcome(AgentLifecycleManager.global().release("AbandonedMirror"));
			const keptAfterRelease = old.worker.alive && AgentRegistry.global().get("AbandonedMirror") === undefined;
			// The held dispose now runs, and its close cannot write what the session owes.
			await sessionFault({ kind: "refuse-writes", file: old.file });
			await sessionFault({ kind: "release-dispose", file: old.file });
			const settled = () => !unsettledSessionsForTests(old.home).includes(old.mirror);
			await waitFor(settled, 10_000).catch(() => undefined);
			const afterDispose = { settled: settled(), unsaved: old.mirror.holdsUnsavedChange };
			await sessionFault({ kind: "allow-writes", file: old.file });
			// Only the old agent's dispose is to give up at the bound: the later agent's park disposes under the default.
			setRemoteDisposeTimeoutForTests(undefined);

			const run = await runSubprocess(
				runOptions("AbandonedMirror", "ping", {
					artifactsDir: path.join(root, "later-artifacts"),
					settings: owedParkSettings(),
				}),
			);
			const later = AgentRegistry.global().get("AbandonedMirror");
			const laterFile = later?.sessionFile;
			if (!later || !laterFile) throw new Error("expected the later agent's record and transcript");
			const laterMirror = mirrorOf(later.session);
			// The later agent reads `parked` before its park's dispose closes the session, and the close's first write
			// waits here: a worker stopped meanwhile exits holding that agent's own unsaved change. So the worker is
			// stopped only once the close settled, when its exit reads no word of the later agent's mirror.
			await sessionFault({ kind: "dispose", file: laterFile, fault: "slow-write" });
			await waitFor(() => later.status === "parked", 2 * OWED_PARK_TTL_MS).catch(() => undefined);
			await untilStalled(laterFile);
			const laterClosed = () => !unsettledSessionsForTests(old.home).includes(laterMirror);
			await waitFor(laterClosed, 10_000).catch(() => undefined);
			const parkedBeforeExit = { status: later.status, parkError: later.parkError, closed: laterClosed() };
			pool.dispose();
			await old.worker.ended;

			expect({
				released,
				keptAfterRelease,
				afterDispose,
				run: run.output,
				parkedBeforeExit,
				afterExit: { status: later.status, parkError: later.parkError },
			}).toEqual({
				released: "done",
				keptAfterRelease: true,
				afterDispose: { settled: true, unsaved: true },
				run: "pong",
				parkedBeforeExit: { status: "parked", parkError: undefined, closed: true },
				afterExit: { status: "parked", parkError: undefined },
			});
		},
		TEST_TIMEOUT_MS,
	);

	/**
	 * Agent `id`, run on a worker, whose session owes the rewrite of an in-place edit the store refused, and what main
	 * then knows: the mirror's command round trip comes back after every notice the worker sent before it.
	 */
	async function owingOnWorker(id: string) {
		useSessionFaultWorkers();
		const ran = await ranOnWorker(id);
		const { owed } = await sessionFault({ kind: "owe-edit", file: ran.file, edit: OWED_EDIT, refusals: 0 });
		await ran.mirror.sessionManager.flush();
		return { ...ran, owed };
	}

	/** How agent `ref` ended once its worker's exit parked it, and whether its transcript took the owed edit. */
	async function endedAfterExit(ref: AgentRef, file: string) {
		await waitFor(() => ref.status === "parked");
		return {
			status: ref.status,
			parkError: ref.parkError,
			edited: (await Bun.file(file).text()).includes(OWED_EDIT),
		};
	}

	it(
		"records the change a worker-homed subagent's session owed as not confirmed written when its worker stops during another whole write of the session",
		async () => {
			const { ref, file, home, worker, owed } = await owingOnWorker("RewriteCrash");

			postSessionFault({ kind: "rewrite-crash", file });
			await worker.ended;

			expect({ owed, ...(await endedAfterExit(ref, file)) }).toEqual({
				owed: true,
				status: "parked",
				parkError: `Subagent worker ${home} ${UNSAVED_CHANGE_LOST}`,
				edited: false,
			});
		},
		TEST_TIMEOUT_MS,
	);

	it.each([
		{
			exitRecord: "written" as const,
			outcome: "parks a worker-homed subagent clean when its crashed worker's exit record stored the change it owed",
			parkError: () => undefined,
		},
		{
			exitRecord: "unconfirmed" as const,
			outcome:
				"does not say a change is missing from a worker-homed subagent's transcript when its crashed worker stops between the write of the change and the session's word of it",
			parkError: (home: string) =>
				`Subagent worker ${home} exited before storage confirmed a change the session owed its transcript; the transcript may lack it`,
		},
	])(
		"$outcome",
		async ({ exitRecord, parkError }) => {
			const { ref, file, home, worker, owed } = await owingOnWorker("ExitRecord");

			postSessionFault({ kind: "rewrite-crash", file, exitRecord });
			await worker.ended;

			expect({ owed, ...(await endedAfterExit(ref, file)) }).toEqual({
				owed: true,
				status: "parked",
				parkError: parkError(home),
				edited: true,
			});
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"stores the next turn of a subagent revived after its worker stopped inside a whole write of its transcript",
		async () => {
			const { ref, file, worker, owed } = await owingOnWorker("StoppedInPublish");
			AgentLifecycleManager.global().setPersistedSubagentReviverFactory(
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
			postSessionFault({ kind: "rewrite-crash", file, exitRecord: "unconfirmed" });
			await worker.ended;
			const before = storedMessageIds(await Bun.file(file).text());

			const again = await runSubagentFollowUpTurn({
				id: "StoppedInPublish",
				agent: AGENT,
				message: "again",
				structured: false,
				storeMaskCwd: cwd,
			});
			await mirrorOf(ref.session).sessionManager.flush();
			const after = storedMessageIds(await Bun.file(file).text());

			expect({
				owed,
				output: again.output,
				sessionFile: ref.sessionFile,
				kept: after.slice(0, before.length),
				added: after.length - before.length,
			}).toEqual({ owed: true, output: "pong", sessionFile: file, kept: before, added: 2 });
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"records the change a worker-homed subagent's session owed as not confirmed written when its worker stops with nothing in flight",
		async () => {
			const { ref, file, home, worker, owed } = await owingOnWorker("IdleStop");

			worker.terminate("stopped by the test");
			await worker.ended;

			expect({ owed, ...(await endedAfterExit(ref, file)) }).toEqual({
				owed: true,
				status: "parked",
				parkError: `Subagent worker ${home} ${UNSAVED_CHANGE_LOST}`,
				edited: false,
			});
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"records the change a worker-homed subagent's session owed as not confirmed written when its worker stops in the first whole write of an edit it just made",
		async () => {
			useSessionFaultWorkers();
			const { ref, file, home, worker, mirror } = await ranOnWorker("EditCrash");
			// The run's own writes settle first, so the fault's rewrite is the first whole write that carries the edit.
			await mirror.sessionManager.flush();

			// No write fails first: the session owes the edit from the edit itself until the rewrite it stops in.
			postSessionFault({ kind: "rewrite-crash", file, edit: OWED_EDIT });
			await worker.ended;

			expect(await endedAfterExit(ref, file)).toEqual({
				status: "parked",
				parkError: `Subagent worker ${home} ${UNSAVED_CHANGE_LOST}`,
				edited: false,
			});
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"records an edit as not confirmed written when the session owed only the rewrite a load owes before it, and its worker stops in the edit's rewrite",
		async () => {
			useSessionFaultWorkers();
			const { ref, file } = await ranOnWorker("LoadDebt");
			await sessionFault({ kind: "compact", file, copilotReply: true });
			await AgentLifecycleManager.global().park("LoadDebt");
			const again = await runSubagentFollowUpTurn({
				id: "LoadDebt",
				agent: AGENT,
				message: "again",
				structured: false,
				storeMaskCwd: cwd,
			});
			const revived = mirrorOf(ref.session);
			const home = pool.forThread(revived.home);
			if (!home) throw new Error("home worker missing");
			const loaded = await sessionFault({ kind: "load-history", file });
			await revived.sessionManager.flush();
			const seenBeforeEdit = revived.holdsUnsavedChange;

			postSessionFault({ kind: "rewrite-crash", file, edit: OWED_EDIT });
			await home.ended;

			expect({
				again: again.output,
				loaded: { owed: loaded.owed, debt: loaded.debt, historyLoaded: loaded.historyLoaded },
				seenBeforeEdit,
				...(await endedAfterExit(ref, file)),
			}).toEqual({
				again: "pong",
				loaded: { owed: false, debt: true, historyLoaded: true },
				seenBeforeEdit: false,
				status: "parked",
				parkError: `Subagent worker ${revived.home} ${UNSAVED_CHANGE_LOST}`,
				edited: false,
			});
		},
		TEST_TIMEOUT_MS,
	);

	/**
	 * Agent `id`, run on the one worker of the session fault hook, mid-way through a follow-up turn whose model request
	 * hangs: main last saw its session running.
	 */
	async function midTurnOnWorker(id: string) {
		setRemoteDisposeTimeoutForTests(500);
		cleanups.push(() => setRemoteDisposeTimeoutForTests(undefined));
		useSessionFaultWorkers();
		const ran = await ranOnWorker(id);
		const turn = runSubagentFollowUpTurn({
			id,
			agent: AGENT,
			message: HANG_TASK,
			structured: false,
			storeMaskCwd: cwd,
		});
		cleanups.push(async () => {
			server.releaseHangs();
			await turn.catch(() => {});
		});
		await server.hung();
		return ran;
	}

	it(
		"records a running worker-homed subagent's change as not confirmed written when a kill's dispose stops the worker inside the task that made it",
		async () => {
			const { ref, file, home, worker, mirror } = await midTurnOnWorker("KillStop");
			await sessionFault({ kind: "stop-stall", file, edit: OWED_EDIT });
			const unsavedBeforeKill = mirror.holdsUnsavedChange;

			const killed = await outcome(AgentLifecycleManager.global().release("KillStop", ref, { tombstone: true }));
			await worker.ended;

			expect({
				unsavedBeforeKill,
				killed,
				status: ref.status,
				parkError: ref.parkError,
				edited: (await Bun.file(file).text()).includes(OWED_EDIT),
			}).toEqual({
				unsavedBeforeKill: false,
				killed: "done",
				status: "aborted",
				parkError: `Subagent worker ${home} did not dispose agent session KillStop within 500ms, and ${UNSAVED_CHANGE_LOST}`,
				edited: false,
			});
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"records a running worker-homed subagent's change as not confirmed written when an RPC cancel stops the worker inside the task that made it",
		async () => {
			const { ref, file, home, worker } = await midTurnOnWorker("RpcStop");
			await sessionFault({ kind: "stop-stall", file, edit: OWED_EDIT });
			const subagents = { getSubagents: () => [{ id: "RpcStop", status: "running", sessionFile: file }] };

			const cancelled = await outcome(
				handleRpcCancelSubagent(subagents as unknown as Parameters<typeof handleRpcCancelSubagent>[0], "RpcStop"),
			);
			await worker.ended;

			expect({
				cancelled,
				status: ref.status,
				parkError: ref.parkError,
				edited: (await Bun.file(file).text()).includes(OWED_EDIT),
			}).toEqual({
				cancelled: `Subagent worker ${home} did not dispose agent session RpcStop within 500ms, and ${UNSAVED_CHANGE_LOST}`,
				status: "aborted",
				parkError: `Subagent worker ${home} ${UNSAVED_CHANGE_LOST}`,
				edited: false,
			});
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"records a running worker-homed subagent's change as not confirmed written when main stops its worker pool inside the task that made it",
		async () => {
			const { ref, file, home, worker } = await midTurnOnWorker("PoolStop");
			postSessionFault({ kind: "block", file, stallMs: 1_500, edit: OWED_EDIT });
			await waitFor(() => existsSync(`${file}.stalled`));

			pool.dispose();
			await worker.ended;

			expect(await endedAfterExit(ref, file)).toEqual({
				status: "parked",
				parkError: `Subagent worker ${home} ${UNSAVED_CHANGE_LOST}`,
				edited: false,
			});
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"records no unconfirmed change for an idle worker-homed subagent main saw at a confirmed state when a kill or a pool stop stops its worker",
		async () => {
			setRemoteDisposeTimeoutForTests(500);
			cleanups.push(() => setRemoteDisposeTimeoutForTests(undefined));
			useSessionFaultWorkers();
			const killedAgent = await ranOnWorker("IdleKill");
			await killedAgent.mirror.sessionManager.flush();
			const unsavedBeforeKill = killedAgent.mirror.holdsUnsavedChange;
			await sessionFault({ kind: "stop-stall", file: killedAgent.file });
			const killed = await outcome(
				AgentLifecycleManager.global().release("IdleKill", killedAgent.ref, { tombstone: true }),
			);
			await killedAgent.worker.ended;

			const stoppedAgent = await ranOnWorker("IdlePoolStop");
			await stoppedAgent.mirror.sessionManager.flush();
			const unsavedBeforeStop = stoppedAgent.mirror.holdsUnsavedChange;
			pool.dispose();
			await stoppedAgent.worker.ended;

			expect({
				killed: {
					unsavedBeforeKill,
					outcome: killed,
					status: killedAgent.ref.status,
					parkError: killedAgent.ref.parkError,
				},
				stopped: {
					unsavedBeforeStop,
					status: stoppedAgent.ref.status,
					parkError: stoppedAgent.ref.parkError,
				},
			}).toEqual({
				killed: {
					unsavedBeforeKill: false,
					outcome: "done",
					status: "aborted",
					parkError: `Subagent worker ${killedAgent.home} did not dispose agent session IdleKill within 500ms`,
				},
				stopped: { unsavedBeforeStop: false, status: "parked", parkError: undefined },
			});
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"records no unconfirmed change for a watched worker-homed subagent that settled after a turn and an event that changes nothing, when a kill's dispose stalls",
		async () => {
			setRemoteDisposeTimeoutForTests(500);
			cleanups.push(() => setRemoteDisposeTimeoutForTests(undefined));
			useSessionFaultWorkers();
			const { ref, file, home, worker, mirror } = await ranOnWorker("WatchedKill");
			const events: string[] = [];
			mirror.subscribe(event => events.push(event.type));
			const again = await runSubagentFollowUpTurn({
				id: "WatchedKill",
				agent: AGENT,
				message: "again",
				structured: false,
				storeMaskCwd: cwd,
			});
			await sessionFault({ kind: "relay-observation", file });
			await mirror.sessionManager.flush();
			const unsavedBeforeKill = mirror.holdsUnsavedChange;
			await sessionFault({ kind: "stop-stall", file });

			const killed = await outcome(AgentLifecycleManager.global().release("WatchedKill", ref, { tombstone: true }));
			await worker.ended;

			expect({
				again: again.output,
				watched: events.includes("agent_end") && events.at(-1) === "irc_message",
				unsavedBeforeKill,
				killed,
				parkError: ref.parkError,
			}).toEqual({
				again: "pong",
				watched: true,
				unsavedBeforeKill: false,
				killed: "done",
				parkError: `Subagent worker ${home} did not dispose agent session WatchedKill within 500ms`,
			});
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"records a running worker-homed subagent's change as not confirmed written when its worker began disposing it, then stalls in the task that made it, and a kill's dispose stops the worker",
		async () => {
			const { ref, file, home, worker, mirror } = await midTurnOnWorker("ClosedKill");
			await sessionFault({ kind: "begin-dispose", file });
			await waitFor(() => mirror.closed);
			await sessionFault({ kind: "stop-stall", file, edit: OWED_EDIT });

			const killed = await outcome(AgentLifecycleManager.global().release("ClosedKill", ref, { tombstone: true }));
			await worker.ended;

			expect({
				killed,
				parkError: ref.parkError,
				edited: (await Bun.file(file).text()).includes(OWED_EDIT),
			}).toEqual({
				killed: "done",
				parkError: `Subagent worker ${home} did not dispose agent session ClosedKill within 500ms, and ${UNSAVED_CHANGE_LOST}`,
				edited: false,
			});
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"records a running worker-homed subagent's change as not confirmed written when its worker began disposing it, then blocks in the task that made it, and main stops the pool",
		async () => {
			const { ref, file, home, worker, mirror } = await midTurnOnWorker("ClosedPool");
			await sessionFault({ kind: "begin-dispose", file });
			await waitFor(() => mirror.closed);
			postSessionFault({ kind: "block", file, stallMs: 1_500, edit: OWED_EDIT });
			await waitFor(() => existsSync(`${file}.stalled`));

			pool.dispose();
			await worker.ended;

			expect(await endedAfterExit(ref, file)).toEqual({
				status: "parked",
				parkError: `Subagent worker ${home} ${UNSAVED_CHANGE_LOST}`,
				edited: false,
			});
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"records an idle worker-homed subagent's edit as not confirmed written when main stops the pool while the worker blocks in the task that made it",
		async () => {
			useSessionFaultWorkers();
			const { ref, file, home, worker, mirror } = await ranOnWorker("IdleEdit");
			await mirror.sessionManager.flush();
			const unsavedBeforeEdit = mirror.holdsUnsavedChange;
			postSessionFault({ kind: "block", file, stallMs: 1_500, edit: OWED_EDIT });
			await waitFor(() => existsSync(`${file}.stalled`));

			pool.dispose();
			await worker.ended;

			expect({ unsavedBeforeEdit, ...(await endedAfterExit(ref, file)) }).toEqual({
				unsavedBeforeEdit: false,
				status: "parked",
				parkError: `Subagent worker ${home} ${UNSAVED_CHANGE_LOST}`,
				edited: false,
			});
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"records the entries of a worker-homed subagent's turn as not confirmed written when storage refused their appends and main stops the pool",
		async () => {
			useSessionFaultWorkers();
			const { ref, file, home, worker, mirror } = await ranOnWorker("RefusedAppends");
			await sessionFault({ kind: "refuse-writes", file });
			const turn = await outcome(
				runSubagentFollowUpTurn({
					id: "RefusedAppends",
					agent: AGENT,
					message: "again",
					structured: false,
					storeMaskCwd: cwd,
				}),
			);
			const unsavedAfterTurn = mirror.holdsUnsavedChange;

			pool.dispose();
			await worker.ended;
			await waitFor(() => ref.status === "parked");

			expect({
				turn,
				unsavedAfterTurn,
				parkError: ref.parkError,
				stored: (await Bun.file(file).text()).includes('"again"'),
			}).toEqual({
				turn: "done",
				unsavedAfterTurn: true,
				parkError: `Subagent worker ${home} ${UNSAVED_CHANGE_LOST}`,
				stored: false,
			});
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"records no unsaved change when main stops the pool of a watched worker-homed subagent revived from its newest compaction, after the watch read its older entries",
		async () => {
			useSessionFaultWorkers();
			const { ref, file } = await ranOnWorker("CatchUp");
			await sessionFault({ kind: "compact", file });
			await AgentLifecycleManager.global().park("CatchUp");
			const again = await runSubagentFollowUpTurn({
				id: "CatchUp",
				agent: AGENT,
				message: "again",
				structured: false,
				storeMaskCwd: cwd,
			});
			const revived = mirrorOf(ref.session);
			const home = pool.forThread(revived.home);
			if (!home) throw new Error("home worker missing");
			const historyBefore = (await sessionFault({ kind: "history", file })).historyLoaded;
			revived.subscribe(() => {});
			let historyLoaded = false;
			for (let waited = 0; !historyLoaded && waited < 15_000; waited += 50) {
				historyLoaded = (await sessionFault({ kind: "history", file })).historyLoaded === true;
				if (!historyLoaded) await Bun.sleep(50);
			}
			await revived.sessionManager.flush();
			const unsavedBeforeStop = revived.holdsUnsavedChange;

			pool.dispose();
			await home.ended;
			await waitFor(() => ref.status === "parked");

			expect({
				again: again.output,
				historyBefore,
				historyLoaded,
				unsavedBeforeStop,
				parkError: ref.parkError,
			}).toEqual({
				again: "pong",
				historyBefore: false,
				historyLoaded: true,
				unsavedBeforeStop: false,
				parkError: undefined,
			});
		},
		TEST_TIMEOUT_MS,
	);

	/** Agent `id`, run on a fresh pool's worker, whose edit's whole write the worker holds before storage takes it. */
	async function heldRewriteOnWorker(id: string) {
		useSessionFaultWorkers();
		const ran = await ranOnWorker(id);
		await sessionFault({ kind: "hold-write", file: ran.file, after: "write" });
		await sessionFault({ kind: "edit-rewrite", file: ran.file, edit: OWED_EDIT });
		return { ...ran, unsavedWhileHeld: ran.mirror.holdsUnsavedChange };
	}

	it(
		"records an edit whose whole write storage has not acknowledged as not confirmed written when main stops the pool, and parks clean once storage acknowledged it",
		async () => {
			setThreadEndTimeoutForTests(10_000);
			cleanups.push(() => setThreadEndTimeoutForTests(undefined));
			const before = await heldRewriteOnWorker("HeldBefore");
			pool.dispose();
			await before.worker.ended;
			const stoppedBefore = await endedAfterExit(before.ref, before.file);

			const after = await heldRewriteOnWorker("HeldAfter");
			await sessionFault({ kind: "release-write", file: after.file });
			await waitFor(() => !after.mirror.holdsUnsavedChange);
			pool.dispose();
			await after.worker.ended;
			const stoppedAfter = await endedAfterExit(after.ref, after.file);

			expect({
				before: { unsavedWhileHeld: before.unsavedWhileHeld, ...stoppedBefore },
				after: { unsavedWhileHeld: after.unsavedWhileHeld, ...stoppedAfter },
			}).toEqual({
				before: {
					unsavedWhileHeld: true,
					status: "parked",
					parkError: `Subagent worker ${before.home} ${UNSAVED_CHANGE_LOST}`,
					edited: false,
				},
				after: { unsavedWhileHeld: true, status: "parked", parkError: undefined, edited: true },
			});
		},
		TEST_TIMEOUT_MS,
	);

	/**
	 * Agent `id`, run on a fresh pool's worker, whose session moves to another working directory, its transcript into
	 * another directory, while the worker holds the move's whole write before storage takes it.
	 */
	async function heldMoveOnWorker(id: string) {
		useSessionFaultWorkers();
		const ran = await ranOnWorker(id);
		await ran.mirror.sessionManager.flush();
		const unsavedBeforeMove = ran.mirror.holdsUnsavedChange;
		const cwdBeforeMove = await headerCwd(ran.file);
		const movedCwd = path.join(root, `${id}-cwd`);
		const movedDir = path.join(root, `${id}-sessions`);
		await fs.mkdir(movedCwd, { recursive: true });
		await sessionFault({ kind: "hold-write", file: ran.file, after: "write" });
		await sessionFault({ kind: "move", file: ran.file, cwd: movedCwd, dir: movedDir });
		return {
			...ran,
			unsavedBeforeMove,
			unsavedWhileHeld: ran.mirror.holdsUnsavedChange,
			cwdBeforeMove,
			movedCwd,
			movedFile: path.join(movedDir, path.basename(ran.file)),
		};
	}

	/** The working directory the header of the transcript at `file` names. */
	async function headerCwd(file: string): Promise<unknown> {
		for (const line of (await Bun.file(file).text()).split("\n")) {
			if (!line.trim()) continue;
			const record = JSON.parse(line) as { type?: unknown; cwd?: unknown };
			if (record.type === "session") return record.cwd;
		}
		return undefined;
	}

	it(
		"records an ordinary move whose header rewrite storage has not acknowledged as not confirmed written when main stops the pool, and parks clean once storage acknowledged it",
		async () => {
			setThreadEndTimeoutForTests(10_000);
			cleanups.push(() => setThreadEndTimeoutForTests(undefined));
			const before = await heldMoveOnWorker("MoveBefore");
			pool.dispose();
			await before.worker.ended;
			await waitFor(() => before.ref.status === "parked");
			const stoppedBefore = {
				status: before.ref.status,
				parkError: before.ref.parkError,
				movedHeaderCwd: await headerCwd(before.movedFile),
			};

			const after = await heldMoveOnWorker("MoveAfter");
			await sessionFault({ kind: "release-write", file: after.file });
			await waitFor(() => !after.mirror.holdsUnsavedChange && after.ref.sessionFile === after.movedFile);
			pool.dispose();
			await after.worker.ended;
			await waitFor(() => after.ref.status === "parked");
			const stoppedAfter = {
				status: after.ref.status,
				parkError: after.ref.parkError,
				movedHeaderCwd: await headerCwd(after.movedFile),
			};

			expect({
				before: {
					cwdBeforeMove: before.cwdBeforeMove,
					unsavedBeforeMove: before.unsavedBeforeMove,
					unsavedWhileHeld: before.unsavedWhileHeld,
					...stoppedBefore,
				},
				after: {
					unsavedBeforeMove: after.unsavedBeforeMove,
					unsavedWhileHeld: after.unsavedWhileHeld,
					...stoppedAfter,
				},
			}).toEqual({
				before: {
					cwdBeforeMove: cwd,
					unsavedBeforeMove: false,
					unsavedWhileHeld: true,
					status: "parked",
					parkError: `Subagent worker ${before.home} ${UNSAVED_CHANGE_LOST}`,
					movedHeaderCwd: cwd,
				},
				after: {
					unsavedBeforeMove: false,
					unsavedWhileHeld: true,
					status: "parked",
					parkError: undefined,
					movedHeaderCwd: after.movedCwd,
				},
			});
		},
		TEST_TIMEOUT_MS,
	);
});
