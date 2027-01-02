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
import { __resetDirsFromEnvForTests, logger, removeWithRetries, withTimeout } from "@oh-my-pi/pi-utils";
import type { AgentProgress } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { AsyncJobManager } from "../../src/async/job-manager";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { artifactsDirsFromRegistry } from "../../src/internal-urls/registry-helpers";
import { IrcBus } from "../../src/irc/bus";
import { AgentLifecycleManager } from "../../src/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "../../src/registry/agent-registry";
import { AgentSession } from "../../src/session/agent-session";
import { AgentStorage } from "../../src/session/agent-storage";
import { ArtifactManager } from "../../src/session/artifacts";
import type { AuthStorage } from "../../src/session/auth-storage";
import { CostGate } from "../../src/session/cost-gate";
import { convertToLlm } from "../../src/session/messages";
import { SessionManager } from "../../src/session/session-manager";
import { FileSessionStorage } from "../../src/session/session-storage";
import * as discoveryModule from "../../src/task/discovery";
import { type ExecutorOptions, runSubagentFollowUpTurn, runSubprocess } from "../../src/task/executor";
import { createPersistedSubagentReviverFactory } from "../../src/task/persisted-revive";
import { runStructuredSubagent } from "../../src/task/structured-subagent";
import { type AgentDefinition, TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "../../src/task/types";
import {
	SUBAGENT_WORKER_RETIREMENT_TIMEOUT_MS,
	SubagentWorkerPool,
	setSubagentWorkerPoolForTests,
} from "../../src/thread/subagent-worker";
import type { ToolSession } from "../../src/tools";
import { EventBus } from "../../src/utils/event-bus";
import type { MeterReply, MeterRequest } from "../fixtures/subagent-meter-hook";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { mirrorOf, waitFor } from "../helpers/t-coding-agen-34";
import { holdStallableWorker, observeNativeClose } from "./retirement-test-helpers";

const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
const MODEL = "fake/fake-model";
setDefaultTimeout(120_000);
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

/** Name of a tool in a chat request's `tools` list (`{ type: "function", function: { name } }`). */
function toolName(tool: unknown): unknown {
	const fn: unknown = typeof tool === "object" && tool !== null ? Reflect.get(tool, "function") : undefined;
	return typeof fn === "object" && fn !== null ? Reflect.get(fn, "name") : undefined;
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
 * {@link BG_JOB_TASK} → an async `bash` call; containing {@link HANG_TASK} → no answer until
 * the request is aborted. A structured run's turn (its tools include `yield`) yields `pong`.
 * A tool result is answered with `tool said: …`; everything else (the job's completion
 * notice, side requests) → `pong`.
 */
class FakeModelServer {
	readonly #server: Bun.Server<undefined>;
	readonly #hangs: Array<() => void> = [];
	#hungRequest = Promise.withResolvers<void>();
	/** Called as the server answers a run's turn with a `yield` call, before the answer streams. */
	onYieldReply: (() => void) | undefined;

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
		const field = (name: string): unknown =>
			typeof body === "object" && body !== null ? Reflect.get(body, name) : undefined;
		const rawMessages = field("messages");
		const messages = Array.isArray(rawMessages) ? rawMessages.filter(isChatMessage) : [];
		const rawTools = field("tools");
		const yields = Array.isArray(rawTools) && rawTools.some(tool => toolName(tool) === "yield");
		const last = messages.at(-1);
		const lastUser = messages.findLast(message => message.role === "user");
		const userText = lastUser ? messageText(lastUser.content) : "";
		const systemText = messages
			.filter(message => message.role === "system" || message.role === "developer")
			.map(message => messageText(message.content))
			.join("\n");
		const runTurn = systemText.includes(AGENT_MARKER);
		let reply: Reply = { text: "pong" };
		if (runTurn && last?.role === "tool") {
			reply = { text: `tool said: ${messageText(last.content)}` };
		} else if (runTurn && yields) {
			reply = { tool: "yield", args: { type: "result", data: "pong" } };
			this.onYieldReply?.();
		} else if (runTurn && userText.includes(BG_JOB_TASK)) {
			reply = { tool: "bash", args: { command: "echo bg-done", timeout: 1 } };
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
	// Every run goes to a worker here (no concurrency needed); placement itself is covered in subagent-worker.test.ts.
	pool = new SubagentWorkerPool({
		maxWorkers: () => 1,
		idleMs: 600_000,
		hostsOnMain: false,
		worker: { initTimeoutMs: 60_000 },
	});
	setSubagentWorkerPoolForTests(pool);
});

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	await AgentLifecycleManager.global().dispose();
	setSubagentWorkerPoolForTests(undefined);
	await pool.dispose();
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
		// The worker owes the message a turn: asked, it says so, and main's copy agrees once the answer arrives.
		expect(await woken.ircWakesPendingNow()).toBe(true);
		expect(woken.ircWakesPending).toBe(true);
		// Main hears when the wake ends, from the worker's next publish.
		const wakesEnded = Promise.withResolvers<void>();
		const stopWatching = woken.subscribeWakeState(() => {
			if (!woken.ircWakesPending) wakesEnded.resolve();
		});
		try {
			await wakesEnded.promise;
		} finally {
			stopWatching();
		}
		expect(await woken.ircWakesPendingNow()).toBe(false);
		// Let the wake turn settle before teardown.
		await waitFor(() => !woken.isStreaming && !woken.ircWakesPending);
	});

	it("fails a first run whose worker dies mid-run instead of hanging, naming the worker", async () => {
		const running = runSubprocess(runOptions("Lost", HANG_TASK));
		await server.hung();
		const [worker] = pool.workers();
		if (!worker) throw new Error("no pooled worker");
		worker.terminate("worker crashed: boom");
		const result = await running;
		expect(result.exitCode).toBe(1);
		expect(result.error).toBe(`Subagent worker ${worker.threadId} exited mid-run: worker crashed: boom`);
		const ref = AgentRegistry.global().get("Lost");
		expect(ref?.session).toBeNull();
		// Its transcript survives: the ref stays revivable through the persisted factory.
		expect(ref?.status).toBe("parked");
		expect(lifecycleStatuses.filter(frame => frame.id === "Lost").map(frame => frame.status)).toEqual([
			"started",
			"failed",
		]);
	});

	it("keeps a detached run's transcript through eviction when its worker dies right after main adopted the agent", async () => {
		// Main's lifecycle takes the agent and the run's release hook in the adoption the worker sends, and the worker
		// dies before anything else crosses. The run must leave the agent's hold to the lifecycle, or evicting the
		// result deletes the transcript the parked agent revives from.
		const id = "LostAfterAdopt";
		const lifecycle = AgentLifecycleManager.global();
		const registry = AgentRegistry.global();
		const parent = rootSession();
		const discovery = vi
			.spyOn(discoveryModule, "discoverAgents")
			.mockResolvedValue({ agents: [{ ...AGENT, model: [MODEL] }], projectAgentsDir: null });
		cleanups.push(() => discovery.mockRestore());
		const adopt = lifecycle.adopt.bind(lifecycle);
		const adoption = vi.spyOn(lifecycle, "adopt").mockImplementation((target, options, expected) => {
			adopt(target, options, expected);
			if (target === id) pool.workers()[0]?.terminate("worker crashed after the adoption");
		});
		cleanups.push(() => adoption.mockRestore());
		const toolSession = {
			cwd,
			settings,
			authStorage,
			modelRegistry,
			eventBus,
			costGate,
			asyncJobManager: jobs,
			enableMCP: false,
			enableLsp: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			getSessionAgents: () => [],
			getAgentId: () => MAIN_AGENT_ID,
		} as unknown as ToolSession;
		let evict: (() => Promise<void>) | undefined;

		const done = await runStructuredSubagent({
			session: toolSession,
			invocationKind: "task",
			assignment: "ping",
			structured: false,
			agent: AGENT.name,
			keepAlive: true,
			detached: true,
			identity: { id },
			onArtifactsRetained: cleanup => {
				evict = cleanup;
			},
			enableLsp: false,
		});
		cleanups.push(() => fs.rm(done.artifactsDir, { recursive: true, force: true }));

		expect(done.result.error).toContain("exited mid-run");
		const ref = registry.get(id);
		if (!ref?.sessionFile || !evict) throw new Error("Expected a parked agent and a retained result");
		expect(ref.status).toBe("parked");
		expect(lifecycle.has(id, ref)).toBe(true);
		await evict();
		expect(await Bun.file(ref.sessionFile).exists()).toBe(true);
		expect(artifactsDirsFromRegistry()).toContain(done.artifactsDir);

		lifecycle.setPersistedSubagentReviverFactory(
			createPersistedSubagentReviverFactory({
				session: parent,
				authStorage,
				modelRegistry,
				settings,
				enableLsp: false,
				eventBus,
			}),
			() => 0,
		);
		const revived = await lifecycle.ensureLive(id);
		expect(registry.get(id)?.session).toBe(revived);
		expect(await lifecycle.release(id)).toBe(true);
		expect(await Bun.file(ref.sessionFile).exists()).toBe(false);
		expect(artifactsDirsFromRegistry()).not.toContain(done.artifactsDir);
	});

	it("fails a turn whose worker dies with an error naming it, and cold-revives the agent in a new worker", async () => {
		const first = await runSubprocess(runOptions("Crash", "ping"));
		expect(first.output).toBe("pong");
		const home = mirrorOf(AgentRegistry.global().get("Crash")?.session).home;
		const worker = pool.forThread(home);
		if (!worker) throw new Error("home worker missing");

		const turn = runSubagentFollowUpTurn({ id: "Crash", agent: AGENT, message: HANG_TASK });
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
		});
		expect(again.output).toBe("pong");
	});

	it.each(["explicit retirement", "idle retirement", "after native close", "retirement deadline"] as const)(
		"cold-revives the same transcript across %s",
		async when => {
			const idle = when === "idle retirement";
			pool = new SubagentWorkerPool({
				maxWorkers: () => 1,
				hostsOnMain: false,
				idleMs: idle ? 25 : 600_000,
				worker: { entry: new URL("../fixtures/subagent-stall-worker.ts", import.meta.url) },
			});
			setSubagentWorkerPoolForTests(pool);
			const { value: placement, native, ended } = observeNativeClose(() => pool.place());
			const worker = placement.worker;
			if (!worker) throw new Error("No worker placed");
			try {
				const result = await runSubprocess(
					runOptions("Raced", "ping", { sessionStorage: new FileSessionStorage() }),
				);
				expect(result.output).toBe("pong");
				const ref = AgentRegistry.global().get("Raced");
				const sessionFile = ref?.sessionFile;
				expect(sessionFile).toBeString();
				const lifecycle = AgentLifecycleManager.global();
				const build = createPersistedSubagentReviverFactory({
					session: rootSession(),
					authStorage,
					modelRegistry,
					settings,
					enableLsp: false,
					eventBus,
				});
				let nativeClosed = false;
				void ended.then(() => {
					nativeClosed = true;
				});
				const factoryCalls: boolean[] = [];
				lifecycle.setPersistedSubagentReviverFactory(
					ref => {
						factoryCalls.push(nativeClosed);
						return build(ref);
					},
					() => 0,
				);
				if (when !== "retirement deadline") {
					await lifecycle.park("Raced");
					expect(ref?.status).toBe("parked");
				}
				const release = await holdStallableWorker();
				try {
					if (idle) {
						placement.release();
						await waitFor(() => !worker.alive, 2_000);
						expect(worker.exitReason).toBe("idle");
					} else if (when === "retirement deadline") {
						const force = vi.spyOn(Worker.prototype, "terminate").mockImplementation(() => {});
						let pending: Promise<unknown>;
						vi.useFakeTimers();
						try {
							worker.terminate("retirement deadline probe");
							pending = lifecycle.ensureLive("Raced").catch((error: unknown) => error);
							vi.advanceTimersByTime(SUBAGENT_WORKER_RETIREMENT_TIMEOUT_MS);
						} finally {
							vi.useRealTimers();
							force.mockRestore();
						}
						const first = await withTimeout(pending, 5_000, "Revive did not return at the retirement deadline");
						expect(first).toMatchObject({ name: "WorkerRetirementPendingError" });
						expect(ref?.status).toBe("parked");
						const retry = await lifecycle.ensureLive("Raced").catch((error: unknown) => error);
						expect(retry).toMatchObject({ name: "WorkerRetirementPendingError" });
						expect(nativeClosed).toBe(false);
						expect(factoryCalls).toEqual([]);
					} else {
						worker.terminate("explicit retirement probe");
					}
					if (when === "after native close" || when === "retirement deadline") {
						release();
						await withTimeout(ended, 5_000, "Native worker did not exit before cold revival");
					}
					const followUp = runSubagentFollowUpTurn({ id: "Raced", agent: AGENT, message: "again" });
					release();
					const answer = await followUp;
					expect({
						output: answer.output,
						error: answer.error,
						movedOff: mirrorOf(ref?.session).home !== worker.threadId,
						sessionFile: ref?.sessionFile,
						factoryCalls,
					}).toEqual({ output: "pong", error: undefined, movedOff: true, sessionFile, factoryCalls: [true] });
				} catch (error) {
					release();
					native.terminate();
					throw error;
				} finally {
					release();
					worker.terminate();
					await withTimeout(ended, 5_000, "Native worker did not exit during revival test cleanup");
				}
			} finally {
				placement.release();
			}
		},
	);
});

/** Channel the pooled worker's meter answers on (`test/fixtures/subagent-meter-hook.ts`). */
const METER_CHANNEL = "omp-test-subagent-meter";

/** How long main's event loop is held while it serves one call of the worker's. */
const HOLD_MS = 2_000;

/** A worker whose event loop stopped for at least this long inside a hold waited for main. */
const WAITED_MS = HOLD_MS / 2;

/** The registry methods a row holds main in, and the job manager's running-jobs read (the owner wake's first read). */
type HeldMethod = "get" | "setHistory" | "releaseLaunch" | "markResultAccepted" | "getRunningJobs";

/** Main's clock at the start and the end of a hold. */
interface HoldWindow {
	from: number;
	to: number;
}

/** A hold of main's loop inside one registry method; see {@link holdMain}. */
interface MainHold {
	/** Calls that matched since the hold was set, the held one included. */
	calls: number;
	/** Settles once main served the held call, with the hold's window. */
	readonly done: Promise<HoldWindow>;
}

/**
 * Hold main's event loop for {@link HOLD_MS} inside `method` of main's agent registry (of its job manager for
 * `getRunningJobs`), in its first call whose args `matches`, as a long synchronous task on main does. A worker's call
 * reaches the method while main serves it.
 */
function holdMain(method: HeldMethod, matches: (args: unknown[]) => boolean): MainHold {
	const target: object = method === "getRunningJobs" ? AsyncJobManager.prototype : AgentRegistry.prototype;
	const original: unknown = Reflect.get(target, method);
	if (typeof original !== "function") throw new Error(`main has no ${method}`);
	const done = Promise.withResolvers<HoldWindow>();
	const hold: MainHold = { calls: 0, done: done.promise };
	Reflect.set(target, method, function (this: object, ...args: unknown[]): unknown {
		if (matches(args) && hold.calls++ === 0) {
			const from = Date.now();
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, HOLD_MS);
			done.resolve({ from, to: Date.now() });
		}
		return Reflect.apply(original, this, args);
	});
	cleanups.push(() => Reflect.set(target, method, original));
	return hold;
}

/** Holds of main's loop in each read of one artifact manager's session directory; see {@link holdMainInSessionDir}. */
interface SessionDirHolds {
	/** One window for each read main served, in order. */
	readonly windows: HoldWindow[];
}

/**
 * Hold main's event loop for {@link HOLD_MS} inside each read of `artifacts.sessionDir`, as {@link holdMain} holds a
 * registry call. A worker that adopted `artifacts` reads it through its remote copy of the manager.
 */
function holdMainInSessionDir(artifacts: ArtifactManager): SessionDirHolds {
	const descriptor = Object.getOwnPropertyDescriptor(ArtifactManager.prototype, "sessionDir");
	const read = descriptor?.get;
	if (!descriptor || !read) throw new Error("main's artifact manager has no sessionDir getter");
	const holds: SessionDirHolds = { windows: [] };
	Object.defineProperty(ArtifactManager.prototype, "sessionDir", {
		...descriptor,
		get(this: ArtifactManager): unknown {
			if (this === artifacts) {
				const from = Date.now();
				Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, HOLD_MS);
				holds.windows.push({ from, to: Date.now() });
			}
			return Reflect.apply(read, this, []);
		},
	});
	cleanups.push(() => Object.defineProperty(ArtifactManager.prototype, "sessionDir", descriptor));
	return holds;
}

function isMeterReply(value: unknown): value is MeterReply {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof Reflect.get(value, "nonce") === "string" &&
		typeof Reflect.get(value, "value") === "number"
	);
}

/** Send `request` to the pooled worker's meter; its answer. */
async function askMeter(request: MeterRequest): Promise<number> {
	const channel = new BroadcastChannel(METER_CHANNEL);
	try {
		const answered = Promise.withResolvers<number>();
		channel.onmessage = event => {
			const reply: unknown = event.data;
			if (isMeterReply(reply) && reply.nonce === request.nonce) answered.resolve(reply.value);
		};
		channel.postMessage(request);
		return await withTimeout(answered.promise, 10_000, "The worker's meter did not answer");
	} finally {
		channel.close();
	}
}

/** The longest stretch inside `window` in which the worker's event loop did not run, in ms. */
function workerStoppedMs(window: HoldWindow): Promise<number> {
	return askMeter({ kind: "measure", nonce: Bun.randomUUIDv7(), from: window.from, to: window.to });
}

/** The `ownerId` of a job filter, if `filter` is one. */
function ownerOf(filter: unknown): unknown {
	return typeof filter === "object" && filter !== null ? Reflect.get(filter, "ownerId") : undefined;
}

/** Whether a `setHistory` call's args write a run's output path; a run's other history writes name other fields. */
function writesOutputPath(args: unknown[]): boolean {
	const history = args[1];
	return typeof history === "object" && history !== null && "outputPath" in history;
}

/** Agent id of each run-end row's run. */
const RUN_END_IDS = { setHistory: "EndHistory", releaseLaunch: "EndRelease", markResultAccepted: "EndAccept" } as const;

/**
 * The end of a subagent run homed on a worker writes its output path, its accepted result and its launch release to
 * main's registry. Main's event loop can be busy then (a long synchronous task, a blocked loop), and a blocking call to
 * main holds the whole worker, with every subagent on it, until main is free. Each row holds main while it serves one
 * such call of a real run, and asks the worker's own meter how long its event loop stopped during the hold. The first
 * row is the control: a blocking call from the same worker waits out the hold.
 */
describe("a worker-homed run's end while main's event loop is held", () => {
	beforeEach(() => {
		const replaced = pool;
		cleanups.push(() => replaced.dispose());
		pool = new SubagentWorkerPool({
			maxWorkers: () => 1,
			idleMs: 600_000,
			hostsOnMain: false,
			worker: { initTimeoutMs: 60_000, entry: new URL("../fixtures/subagent-meter-worker.ts", import.meta.url) },
		});
		setSubagentWorkerPoolForTests(pool);
	});

	it("control: a blocking call from the worker waits out the hold", async () => {
		const result = await runSubprocess(runOptions("MeterControl", "ping"));
		expect(result.output).toBe("pong");
		const id = `held-${SCRIPT_ID}`;
		const hold = holdMain("get", args => args[0] === id);
		await askMeter({ kind: "block", nonce: Bun.randomUUIDv7(), id });
		expect(hold.calls).toBe(1);
		expect(await workerStoppedMs(await hold.done)).toBeGreaterThanOrEqual(WAITED_MS);
	});

	it.each(["setHistory", "releaseLaunch", "markResultAccepted"] as const)(
		"runs on while main serves the run's %s",
		async method => {
			const id = RUN_END_IDS[method];
			const hold = holdMain(method, args => args[0] === id && (method !== "setHistory" || writesOutputPath(args)));
			const result = await runSubprocess(runOptions(id, "ping"));
			expect(result.output).toBe("pong");
			const window = await withTimeout(hold.done, 20_000, `Main never served the run's ${method}`);
			expect(await workerStoppedMs(window)).toBeLessThan(WAITED_MS);
		},
	);

	it("starts a run that adopts main's artifact manager without a blocking read of its session directory", async () => {
		const id = "AdoptArtifacts";
		const artifacts = new ArtifactManager(path.join(root, "adopted", "local"), path.join(root, "adopted"));
		// Every read of the adopted manager's session directory holds main: the run's awaited read at the adoption,
		// and any later read main still answers, such as the first state the worker publishes for the session.
		const holds = holdMainInSessionDir(artifacts);
		const result = await runSubprocess(runOptions(id, "ping", { parentArtifactManager: artifacts }));
		expect(result.output).toBe("pong");
		expect(holds.windows.length).toBeGreaterThan(0);
		const stopped = await Promise.all(holds.windows.map(window => workerStoppedMs(window)));
		expect(Math.max(...stopped)).toBeLessThan(WAITED_MS);
	});

	it("revives a parked run that adopted main's artifact manager without a blocking read of its session directory", async () => {
		const id = "ReviveArtifacts";
		const artifacts = new ArtifactManager(path.join(root, "revived", "local"), path.join(root, "revived"));
		const first = await runSubprocess(runOptions(id, "ping", { parentArtifactManager: artifacts }));
		expect(first.output).toBe("pong");
		const mirror = mirrorOf(AgentRegistry.global().get(id)?.session);
		await waitFor(() => !mirror.ircWakesPending);
		await AgentLifecycleManager.global().park(id);
		expect(AgentRegistry.global().get(id)?.status).toBe("parked");
		// The warm revive adopts the manager again, in a session of its own.
		const holds = holdMainInSessionDir(artifacts);
		const followUp = await runSubagentFollowUpTurn({ id, agent: AGENT, message: "again" });
		expect(followUp.error).toBeUndefined();
		expect(followUp.output).toBe("pong");
		const stopped = await Promise.all(holds.windows.map(window => workerStoppedMs(window)));
		expect(stopped.filter(ms => ms >= WAITED_MS)).toEqual([]);
	});

	it("parks a structured run at its yield without a blocking read of main's owner wake", async () => {
		const id = "YieldPark";
		// Main is held in the first owner-wake read of the run's jobs after the model answers with `yield`. The yield's
		// park check runs in a synchronous listener: a blocking read of main there stops the worker for the hold.
		let answered = false;
		server.onYieldReply = () => {
			answered = true;
		};
		cleanups.push(() => {
			server.onYieldReply = undefined;
		});
		const hold = holdMain("getRunningJobs", args => answered && ownerOf(args[0]) === id);
		const result = await runSubprocess(runOptions(id, "ping", { outputSchema: {} }));
		expect(result.error).toBeUndefined();
		expect(result.exitCode).toBe(0);
		const window = await withTimeout(hold.done, 20_000, "Main never served the run's owner-wake read");
		expect(await workerStoppedMs(window)).toBeLessThan(WAITED_MS);
	});

	it("runs on while main serves a follow-up turn's markResultAccepted", async () => {
		const id = "FollowUpEnd";
		const first = await runSubprocess(runOptions(id, "ping"));
		expect(first.output).toBe("pong");
		const hold = holdMain("markResultAccepted", args => args[0] === id);
		const turn = await runSubagentFollowUpTurn({ id, agent: AGENT, message: "again" });
		expect(turn.output).toBe("pong");
		const window = await withTimeout(hold.done, 20_000, "Main never served the turn's markResultAccepted");
		expect(await workerStoppedMs(window)).toBeLessThan(WAITED_MS);
	});

	it("runs on while main serves a wake turn's markResultAccepted", async () => {
		const id = "WakeEnd";
		// A structured run: its agent has `yield`, and a wake turn's accepted yield is the agent's new result.
		const first = await runSubprocess(runOptions(id, "ping", { outputSchema: {} }));
		expect(first.error).toBeUndefined();
		expect(first.exitCode).toBe(0);
		const mirror = mirrorOf(AgentRegistry.global().get(id)?.session);
		await waitFor(() => !mirror.ircWakesPending);
		const hold = holdMain("markResultAccepted", args => args[0] === id);
		await IrcBus.global().send({ from: MAIN_AGENT_ID, to: id, body: "again" });
		const window = await withTimeout(hold.done, 20_000, "Main never served the wake turn's markResultAccepted");
		expect(await workerStoppedMs(window)).toBeLessThan(WAITED_MS);
		// Let the wake turn settle before teardown.
		await waitFor(() => !mirror.isStreaming && !mirror.ircWakesPending);
	});
});
