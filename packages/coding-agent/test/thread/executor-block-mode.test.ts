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
import { SubagentWorkerPool, setSubagentWorkerPoolForTests } from "../../src/thread/subagent-worker";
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
		"task.pendingJobs": "block",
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

/** Channel the pooled worker's meter answers on (`test/fixtures/subagent-meter-hook.ts`). */
const METER_CHANNEL = "omp-test-subagent-meter";

/** How long main's event loop is held while it serves one call of the worker's. */
const HOLD_MS = 2_000;

/** A worker whose event loop stopped for at least this long inside a hold waited for main. */
const WAITED_MS = HOLD_MS / 2;

/** The registry methods a row holds main in. */
type HeldMethod = "get" | "setHistory" | "releaseLaunch" | "markResultAccepted";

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
 * Hold main's event loop for {@link HOLD_MS} inside `method` of main's agent registry, in its first call whose args
 * `matches`, as a long synchronous task on main does. A worker's call reaches the method while main serves it.
 */
function holdMain(method: HeldMethod, matches: (args: unknown[]) => boolean): MainHold {
	const original: unknown = Reflect.get(AgentRegistry.prototype, method);
	if (typeof original !== "function") throw new Error(`AgentRegistry has no ${method}`);
	const done = Promise.withResolvers<HoldWindow>();
	const hold: MainHold = { calls: 0, done: done.promise };
	Reflect.set(AgentRegistry.prototype, method, function (this: AgentRegistry, ...args: unknown[]): unknown {
		if (matches(args) && hold.calls++ === 0) {
			const from = Date.now();
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, HOLD_MS);
			done.resolve({ from, to: Date.now() });
		}
		return Reflect.apply(original, this, args);
	});
	cleanups.push(() => Reflect.set(AgentRegistry.prototype, method, original));
	return hold;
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

	it("the pending-jobs barrier watches running jobs without stalling the pooled worker", async () => {
		const id = "BlockModeProbe";
		const release = Promise.withResolvers<string>();
		const jobId = jobs.register("bash", "already running", () => release.promise, { ownerId: id });
		const held = Promise.withResolvers<HoldWindow>();
		const subscribe = jobs.onJobsChanged.bind(jobs);
		let matched = false;
		vi.spyOn(jobs, "onJobsChanged").mockImplementation((listener, ids) => {
			if (!matched && ids?.includes(jobId)) {
				matched = true;
				const from = Date.now();
				Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, HOLD_MS);
				held.resolve({ from, to: Date.now() });
				queueMicrotask(() => release.resolve("finished"));
			}
			return subscribe(listener, ids);
		});
		const abort = new AbortController();
		const run = runSubprocess(runOptions(id, "ping", { signal: abort.signal }));
		try {
			const window = await withTimeout(held.promise, 20_000, "worker never subscribed to the block-mode job");
			expect(await workerStoppedMs(window)).toBeLessThan(WAITED_MS);
			const result = await run;
			expect(result.exitCode).toBe(0);
		} finally {
			release.resolve("finished");
			abort.abort();
			await run;
		}
	});
});
