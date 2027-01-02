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
import {
	type AsyncJobDeliverySink,
	AsyncJobManager,
	BoundDeliveryRetryError,
	CLOSED_ASYNC_DELIVERY,
	deliveryJournalKey,
} from "../../src/async/job-manager";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { artifactsDirsFromRegistry } from "../../src/internal-urls/registry-helpers";
import { IrcBus } from "../../src/irc/bus";
import { AgentLifecycleManager } from "../../src/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "../../src/registry/agent-registry";
import { AgentSession } from "../../src/session/agent-session";
import type { AgentSessionHandle } from "../../src/session/agent-session-handle";
import { AgentStorage } from "../../src/session/agent-storage";
import type { AuthStorage } from "../../src/session/auth-storage";
import { CostGate } from "../../src/session/cost-gate";
import { convertToLlm } from "../../src/session/messages";
import { readSessionHeaderId } from "../../src/session/session-loader";
import { SessionManager } from "../../src/session/session-manager";
import { FileSessionStorage } from "../../src/session/session-storage";
import * as discoveryModule from "../../src/task/discovery";
import { type ExecutorOptions, runSubagentFollowUpTurn, runSubprocess } from "../../src/task/executor";
import { createPersistedSubagentReviverFactory } from "../../src/task/persisted-revive";
import { runStructuredSubagent } from "../../src/task/structured-subagent";
import { type AgentDefinition, TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "../../src/task/types";
import {
	type SubagentWorker,
	SubagentWorkerPool,
	setSubagentWorkerPoolForTests,
} from "../../src/thread/subagent-worker";
import type { ToolSession } from "../../src/tools";
import { EventBus } from "../../src/utils/event-bus";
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
 * the request is aborted. A tool result is answered with `tool said: …`; everything else
 * (the job's completion notice, side requests) → `pong`.
 */
class FakeModelServer {
	readonly #server: Bun.Server<undefined>;
	readonly #hangs: Array<() => void> = [];
	#hungRequest = Promise.withResolvers<void>();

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
		let reply: Reply = { text: "pong" };
		if (runTurn && last?.role === "tool") {
			reply = { text: `tool said: ${messageText(last.content)}` };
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

/**
 * A real main-thread session of agent `agentId` in a conversation of its own (in memory unless `sessionManager` names
 * one), as main.ts builds the root one.
 */
function mainSession(
	agentId: string,
	asyncJobManager?: AsyncJobManager,
	sessionManager: SessionManager = SessionManager.inMemory(cwd),
): AgentSession {
	const model = modelRegistry.find("fake", "fake-model");
	if (!model) throw new Error("fake model missing from the main registry");
	const agent = new Agent({ initialState: { model, systemPrompt: ["root"], tools: [] }, convertToLlm });
	const session = new AgentSession({
		agent,
		sessionManager,
		settings,
		modelRegistry,
		agentId,
		asyncJobManager,
	});
	cleanups.push(() => session.dispose());
	return session;
}

/**
 * A real main-thread root session, as main.ts hands the persisted reviver factory. With `asyncJobManager`, an agent it
 * revives registers its delivery sink there, as the process's manager in main.ts.
 */
function rootSession(asyncJobManager?: AsyncJobManager): AgentSession {
	return mainSession(MAIN_AGENT_ID, asyncJobManager);
}

/** A finished child `id` homed in a pooled worker, its home worker and its transcript. */
async function workerHomedChild(id: string): Promise<{ worker: SubagentWorker; sessionFile: string }> {
	const first = await runSubprocess(runOptions(id, "ping"));
	expect(first.output).toBe("pong");
	const ref = AgentRegistry.global().get(id);
	const worker = pool.forThread(mirrorOf(ref?.session).home);
	if (!worker || !ref?.sessionFile) throw new Error(`expected ${id} homed in a worker, with a transcript`);
	return { worker, sessionFile: ref.sessionFile };
}

/** A job main runs for `ownerId`; `finish` completes it with `result` and waits until its row has settled. */
function mainJobFor(ownerId: string): { jobId: string; finish: (result: string) => Promise<void> } {
	const work = Promise.withResolvers<string>();
	const jobId = jobs.register("bash", `main runs a job for ${ownerId}`, () => work.promise, { ownerId });
	return {
		jobId,
		finish: async result => {
			work.resolve(result);
			await waitFor(() => jobs.getJob(jobId)?.status === "completed");
		},
	};
}

/** The async-result entries in the journal at `file` whose content holds `marker`. */
async function keptResults(file: string, marker: string): Promise<number> {
	let count = 0;
	for (const line of (await Bun.file(file).text()).split("\n")) {
		if (!line.includes(marker)) continue;
		const entry: unknown = JSON.parse(line);
		if (typeof entry !== "object" || entry === null || Reflect.get(entry, "type") !== "custom_message") continue;
		if (Reflect.get(entry, "customType") !== "async-result") continue;
		if (JSON.stringify(Reflect.get(entry, "content")).includes(marker)) count++;
	}
	return count;
}

/** Route the manager's offers through `wrap` for every sink registered from here on. */
function wrapSinks(wrap: (sink: AsyncJobDeliverySink, ownerId: string) => AsyncJobDeliverySink): void {
	const register = jobs.registerDeliverySink.bind(jobs);
	const spy = vi
		.spyOn(jobs, "registerDeliverySink")
		.mockImplementation((ownerId, sink, notify, journal) => register(ownerId, wrap(sink, ownerId), notify, journal));
	cleanups.push(() => spy.mockRestore());
}

/**
 * For each sink registered for `ownerId` from here on, in order, what it did with each offer of the job `watched()`
 * names: `"taken"`, or the error it refused the offer with.
 */
function recordOffers(ownerId: string, watched: () => string | undefined): unknown[][] {
	const registrations: unknown[][] = [];
	wrapSinks((sink, owner) => {
		if (owner !== ownerId) return sink;
		const outcomes: unknown[] = [];
		registrations.push(outcomes);
		return async (jobId, text, job, journal) => {
			if (jobId !== watched()) return sink(jobId, text, job, journal);
			try {
				await sink(jobId, text, job, journal);
				outcomes.push("taken");
			} catch (error) {
				outcomes.push(error);
				throw error;
			}
		};
	});
	return registrations;
}

/** The key of the journal at `sessionFile` ({@link deliveryJournalKey}), by the header id it holds. */
async function journalOf(sessionFile: string): Promise<string> {
	const sessionId = await readSessionHeaderId(sessionFile);
	if (!sessionId) throw new Error(`expected a header in ${sessionFile}`);
	return deliveryJournalKey(sessionId, sessionFile);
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

	it("keeps a result that completes after its owner's worker died in the owner's transcript, once", async () => {
		const { worker, sessionFile } = await workerHomedChild("LostLinkLater");
		const job = mainJobFor("LostLinkLater");
		worker.terminate("worker crashed: boom");
		await worker.ended;
		expect(AgentRegistry.global().get("LostLinkLater")?.status).toBe("parked");
		const result = `result-after-the-loss-${SCRIPT_ID}`;
		await job.finish(result);
		expect(await jobs.drainDeliveries({ timeoutMs: 10_000 })).toBe(true);
		expect(await keptResults(sessionFile, result)).toBe(1);
	});

	it("keeps a result offered to its worker-homed owner as the worker dies in the owner's transcript, once", async () => {
		// The worker dies as main's manager offers the result to its sink: the offer never crosses.
		const offer: { dieOn?: string; home?: SubagentWorker } = {};
		wrapSinks(sink => (jobId, text, job, journal) => {
			if (jobId === offer.dieOn) offer.home?.terminate("worker crashed as main offered a result");
			return sink(jobId, text, job, journal);
		});
		const { worker, sessionFile } = await workerHomedChild("LostLinkOffer");
		offer.home = worker;
		const job = mainJobFor("LostLinkOffer");
		offer.dieOn = job.jobId;
		const result = `result-offered-at-the-loss-${SCRIPT_ID}`;
		await job.finish(result);
		expect(await jobs.drainDeliveries({ timeoutMs: 10_000 })).toBe(true);
		await worker.ended;
		expect(AgentRegistry.global().get("LostLinkOffer")?.status).toBe("parked");
		expect(await keptResults(sessionFile, result)).toBe(1);
	});

	it("gives the revived agent a result kept in its transcript after its worker died, once, with no turn", async () => {
		const { worker, sessionFile } = await workerHomedChild("LostLinkRevive");
		const job = mainJobFor("LostLinkRevive");
		worker.terminate("worker crashed: boom");
		await worker.ended;
		const result = `result-kept-for-the-revive-${SCRIPT_ID}`;
		await job.finish(result);
		expect(await jobs.drainDeliveries({ timeoutMs: 10_000 })).toBe(true);

		const lifecycle = AgentLifecycleManager.global();
		lifecycle.setPersistedSubagentReviverFactory(
			createPersistedSubagentReviverFactory({
				session: rootSession(jobs),
				authStorage,
				modelRegistry,
				settings,
				enableLsp: false,
				eventBus,
			}),
			() => 0,
		);
		const revived = mirrorOf(await lifecycle.ensureLive("LostLinkRevive"));
		expect(revived.home).not.toBe(worker.threadId);
		// The revived session's own sink is offered nothing again.
		expect(await jobs.drainDeliveries({ timeoutMs: 10_000 })).toBe(true);
		const kept = revived.messages.filter(
			message =>
				message.role === "custom" &&
				message.customType === "async-result" &&
				JSON.stringify(message.content).includes(result),
		);
		expect(kept).toHaveLength(1);
		expect(revived.isStreaming).toBe(false);
		expect(await keptResults(sessionFile, result)).toBe(1);
	});

	it("does not write again a result its dead worker's session recorded before its reply reached main", async () => {
		const lost: { replyOf?: string; home?: SubagentWorker; sessionFile: string } = { sessionFile: "" };
		wrapSinks(sink => async (jobId, text, job, journal) => {
			const receipt = Promise.resolve(sink(jobId, text, job, journal));
			if (jobId !== lost.replyOf) return receipt;
			lost.replyOf = undefined;
			receipt.catch(() => {});
			// The worker's session records the result in its turn; the worker then dies before its reply reaches main.
			await waitFor(async () => (await keptResults(lost.sessionFile, text)) === 1);
			lost.home?.terminate("worker crashed before its reply reached main");
			await lost.home?.ended;
			throw new Error("worker crashed before its reply reached main");
		});
		const child = await workerHomedChild("LostLinkRecorded");
		lost.home = child.worker;
		lost.sessionFile = child.sessionFile;
		const job = mainJobFor("LostLinkRecorded");
		lost.replyOf = job.jobId;
		const result = `result-recorded-before-the-loss-${SCRIPT_ID}`;
		await job.finish(result);
		expect(await jobs.drainDeliveries({ timeoutMs: 15_000 })).toBe(true);
		expect(AgentRegistry.global().get("LostLinkRecorded")?.status).toBe("parked");
		expect(await keptResults(lost.sessionFile, result)).toBe(1);
	});

	// As root, the unreadable transcript below reads anyway.
	it.skipIf(process.getuid?.() === 0)(
		"binds a kept result's retry to its journal when main cannot read it, and the revived session skips the run it holds",
		async () => {
			const id = "LostLinkUnread";
			const lifecycle = AgentLifecycleManager.global();
			if (!(lifecycle instanceof AgentLifecycleManager)) {
				throw new Error("expected the process's lifecycle manager");
			}
			const lost: {
				replyOf?: string;
				home?: SubagentWorker;
				sessionFile: string;
				revival?: Promise<AgentSessionHandle>;
			} = { sessionFile: "" };
			/** What each offer of the watched job came to, across every registration of the agent. */
			const outcomes: unknown[] = [];
			/** The registration (in the order the agent's sessions made them) each of those offers went to. */
			const offeredTo: number[] = [];
			const registered = { count: 0, beforeRevival: 0 };
			wrapSinks((sink, owner) => {
				if (owner !== id) return sink;
				const registration = ++registered.count;
				return async (jobId, text, job, journal) => {
					if (jobId !== lost.replyOf) return sink(jobId, text, job, journal);
					offeredTo.push(registration);
					if (outcomes.length === 0) {
						const receipt = Promise.resolve(sink(jobId, text, job, journal));
						receipt.catch(() => {});
						// The worker's session records the result; the worker dies before its reply reaches main, and
						// main then cannot read the transcript.
						await waitFor(async () => (await keptResults(lost.sessionFile, text)) === 1);
						lost.home?.terminate("worker crashed before its reply reached main");
						await lost.home?.ended;
						await fs.chmod(lost.sessionFile, 0o000);
						const crashed = new Error("worker crashed before its reply reached main");
						outcomes.push(crashed);
						throw crashed;
					}
					try {
						await sink(jobId, text, job, journal);
						outcomes.push("taken");
					} catch (error) {
						outcomes.push(error);
						if (outcomes.length === 2) {
							// The agent revives on the readable transcript before the manager retries.
							await fs.chmod(lost.sessionFile, 0o644);
							registered.beforeRevival = registered.count;
							lost.revival = lifecycle.ensureLive(id);
							await lost.revival;
						}
						throw error;
					}
				};
			});
			const child = await workerHomedChild(id);
			lost.home = child.worker;
			lost.sessionFile = child.sessionFile;
			cleanups.push(() => fs.chmod(child.sessionFile, 0o644).catch(() => {}));
			const journal = await journalOf(child.sessionFile);
			lifecycle.setPersistedSubagentReviverFactory(
				createPersistedSubagentReviverFactory({
					session: rootSession(jobs),
					authStorage,
					modelRegistry,
					settings,
					enableLsp: false,
					eventBus,
				}),
				() => 0,
			);
			const job = mainJobFor(id);
			lost.replyOf = job.jobId;
			const result = `result-kept-where-main-cannot-read-${SCRIPT_ID}`;
			await job.finish(result);
			expect(await jobs.drainDeliveries({ timeoutMs: 20_000 })).toBe(true);

			// Main could not read the transcript to keep the result: it bound the retry to the journal, not dropped it.
			expect(outcomes).toHaveLength(3);
			const unread = outcomes[1];
			if (!(unread instanceof BoundDeliveryRetryError)) throw new Error(`not a bound refusal: ${String(unread)}`);
			expect(unread.journal).toBe(journal);
			// The revived session served that journal, and took the retry through its own registration without writing
			// the run it holds again.
			expect(outcomes[2]).toBe("taken");
			expect(offeredTo[1]).toBe(offeredTo[0]);
			expect(offeredTo[2]).toBeGreaterThan(registered.beforeRevival);
			const revived = mirrorOf(await lost.revival);
			expect(revived.home).not.toBe(child.worker.threadId);
			// The session's events cross before its reply to the offer, which the drain waited for.
			const kept = revived.messages.filter(
				message =>
					message.role === "custom" &&
					message.customType === "async-result" &&
					JSON.stringify(message.content).includes(result),
			);
			expect(kept).toHaveLength(1);
			// Its release writes out what it holds.
			await lifecycle.release(id);
			expect(await keptResults(child.sessionFile, result)).toBe(1);
		},
	);

	it("counts a kept result as written once flushed, though releasing the transcript's claim then fails", async () => {
		const id = "LostLinkRelease";
		const watched: { jobId?: string } = {};
		const offers = recordOffers(id, () => watched.jobId);
		const { worker, sessionFile } = await workerHomedChild(id);
		const job = mainJobFor(id);
		watched.jobId = job.jobId;
		worker.terminate("worker crashed: boom");
		await worker.ended;
		const claim = FileSessionStorage.prototype.claimSession;
		/** The first claim main takes on the transcript: its release fails after it lets go. */
		const first: { taken: boolean; failed: number } = { taken: false, failed: 0 };
		const spy = vi.spyOn(FileSessionStorage.prototype, "claimSession").mockImplementation(function (
			this: FileSessionStorage,
			sessionId,
			sessionPath,
			options,
		) {
			const release = claim.call(this, sessionId, sessionPath, options);
			if (!release || first.taken || path.resolve(sessionPath) !== path.resolve(sessionFile)) return release;
			first.taken = true;
			return () => {
				release();
				first.failed++;
				throw new Error("releasing the transcript's claim failed");
			};
		});
		cleanups.push(() => spy.mockRestore());
		const result = `result-kept-as-its-claim-release-fails-${SCRIPT_ID}`;
		await job.finish(result);
		expect(await jobs.drainDeliveries({ timeoutMs: 10_000 })).toBe(true);
		expect(first.failed).toBe(1);
		// The entry was flushed: the keep took the result at its first offer, and no retry wrote it again.
		expect(offers.flat()).toEqual(["taken"]);
		expect(await keptResults(sessionFile, result)).toBe(1);
	});

	it.each(["the original transcript", "another transcript", "a copy of the original transcript"] as const)(
		"never retries a kept result into another journal that took its owner's id while the roster names %s",
		async names => {
			const id =
				names === "the original transcript"
					? "LostLinkHeld"
					: names === "another transcript"
						? "LostLinkRebound"
						: "LostLinkCopied";
			const watched: { jobId?: string } = {};
			const offers = recordOffers(id, () => watched.jobId);
			const { worker, sessionFile } = await workerHomedChild(id);
			const journal = await journalOf(sessionFile);
			const job = mainJobFor(id);
			watched.jobId = job.jobId;
			worker.terminate("worker crashed: boom");
			await worker.ended;
			// A revival that holds until the row ends: the kept result is left to the manager's retry.
			const lifecycle = AgentLifecycleManager.global();
			if (!(lifecycle instanceof AgentLifecycleManager)) {
				throw new Error("expected the process's lifecycle manager");
			}
			const held = Promise.withResolvers<never>();
			held.promise.catch(() => {});
			const endRevival = () => held.reject(new Error("the row ends the held revival"));
			cleanups.push(endRevival);
			lifecycle.setPersistedSubagentReviverFactory(
				async () => () => held.promise,
				() => 0,
			);
			const revival = lifecycle.ensureLive(id).catch(() => undefined);
			await waitFor(() => lifecycle.isReviving(id));
			const result = `result-kept-from-another-journal-${SCRIPT_ID}`;
			await job.finish(result);
			// Two failed offers to the dead worker's registration, each bound to the original journal.
			await waitFor(() => offers.some(outcomes => outcomes.length >= 2));
			for (const outcome of offers.find(outcomes => outcomes.length >= 2) ?? []) {
				if (!(outcome instanceof BoundDeliveryRetryError))
					throw new Error(`not a bound refusal: ${String(outcome)}`);
				expect(outcome.journal).toBe(journal);
			}

			// Within the retry's backoff, a session of another journal registers its sink under the id. The roster
			// still names the original transcript, or a refresh has put another transcript under the id, or a copy of
			// the original one (a fork's or a rewind's, with the same header id), which that session reopened.
			const registry = AgentRegistry.global();
			const ref = registry.get(id);
			if (!ref) throw new Error(`expected ${id} registered`);
			const rosterFile =
				names === "the original transcript"
					? sessionFile
					: path.join(
							path.dirname(sessionFile),
							names === "another transcript" ? "another-journal.jsonl" : `copy-of-${path.basename(sessionFile)}`,
						);
			let copied: SessionManager | undefined;
			if (names === "a copy of the original transcript") {
				await fs.copyFile(sessionFile, rosterFile);
				copied = await SessionManager.open(rosterFile, path.dirname(rosterFile));
			}
			// No await from the roster change to the other session's registration: a retry in between would find the
			// dead worker's registration with the roster naming another transcript, and drop the result.
			if (rosterFile !== sessionFile) {
				expect(registry.unregister(id, ref)).toBe(true);
				registry.register({
					id,
					displayName: id,
					kind: ref.kind,
					session: null,
					sessionFile: rosterFile,
					status: "parked",
				});
			}
			const registered = offers.length;
			const other = mainSession(id, jobs, copied);
			const onOther = offers[registered];
			if (!onOther) throw new Error("the other journal's session registered no sink");
			const otherJournal = deliveryJournalKey(
				other.sessionManager.getSessionId(),
				other.sessionManager.getSessionFile(),
			);
			expect(otherJournal).not.toBe(journal);
			// The copy keeps the header id: only its path tells the journals apart.
			if (names === "a copy of the original transcript") {
				const originalId = await readSessionHeaderId(sessionFile);
				expect(originalId).toBe(other.sessionManager.getSessionId());
			}
			expect(registry.get(id)?.sessionFile).toBe(rosterFile);

			expect(await jobs.drainDeliveries({ timeoutMs: 10_000 })).toBe(true);
			// Offered the retry, the other journal's session refused it and took nothing.
			expect(onOther.length).toBeGreaterThan(0);
			for (const outcome of onOther) {
				expect(outcome instanceof Error ? outcome.message : outcome).toBe(CLOSED_ASYNC_DELIVERY);
			}
			expect(other.messages.some(message => JSON.stringify(message).includes(result))).toBe(false);
			expect(await keptResults(sessionFile, result)).toBe(0);
			if (names === "a copy of the original transcript") {
				await other.sessionManager.flush();
				expect(await keptResults(rosterFile, result)).toBe(0);
			}
			endRevival();
			await revival;
		},
	);

	it("gives a result offered while its agent revives to the revived session, once", async () => {
		const id = "LostLinkReviving";
		const watched: { jobId?: string } = {};
		const offers = recordOffers(id, () => watched.jobId);
		const { worker, sessionFile } = await workerHomedChild(id);
		const journal = await journalOf(sessionFile);
		const job = mainJobFor(id);
		watched.jobId = job.jobId;
		worker.terminate("worker crashed: boom");
		await worker.ended;
		// A revival that reopens the transcript only once the row lets it.
		const lifecycle = AgentLifecycleManager.global();
		if (!(lifecycle instanceof AgentLifecycleManager)) throw new Error("expected the process's lifecycle manager");
		const revive = createPersistedSubagentReviverFactory({
			session: rootSession(jobs),
			authStorage,
			modelRegistry,
			settings,
			enableLsp: false,
			eventBus,
		});
		const release = Promise.withResolvers<void>();
		cleanups.push(() => release.resolve());
		lifecycle.setPersistedSubagentReviverFactory(
			async ref => {
				const reviver = await revive(ref);
				if (typeof reviver !== "function") return reviver;
				return async (expected, wait) => {
					await release.promise;
					return reviver(expected, wait);
				};
			},
			() => 0,
		);
		const revival = lifecycle.ensureLive(id);
		await waitFor(() => lifecycle.isReviving(id));
		const result = `result-offered-during-the-revive-${SCRIPT_ID}`;
		await job.finish(result);
		// While the agent revives, the dead worker's registration refuses the result, bound to its journal.
		await waitFor(() =>
			offers.some(outcomes => outcomes.some(outcome => outcome instanceof BoundDeliveryRetryError)),
		);
		const refused = offers.flat().find(outcome => outcome instanceof BoundDeliveryRetryError);
		expect(refused instanceof BoundDeliveryRetryError ? refused.journal : refused).toBe(journal);
		expect(await keptResults(sessionFile, result)).toBe(0);

		const beforeRevival = offers.length;
		release.resolve();
		const revived = mirrorOf(await revival);
		expect(revived.home).not.toBe(worker.threadId);
		expect(await jobs.drainDeliveries({ timeoutMs: 15_000 })).toBe(true);
		const kept = () =>
			revived.messages.filter(
				message =>
					message.role === "custom" &&
					message.customType === "async-result" &&
					JSON.stringify(message.content).includes(result),
			);
		await waitFor(() => kept().length > 0);
		// The revived session's own registration took it: the dead worker's refused each offer.
		expect(
			offers
				.slice(beforeRevival)
				.flat()
				.filter(outcome => outcome === "taken"),
		).toHaveLength(1);
		expect(offers.slice(0, beforeRevival).flat()).not.toContain("taken");
		expect(kept()).toHaveLength(1);
		// Its release writes out what it holds.
		await lifecycle.release(id);
		expect(await keptResults(sessionFile, result)).toBe(1);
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
							vi.advanceTimersByTime(1_000);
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
