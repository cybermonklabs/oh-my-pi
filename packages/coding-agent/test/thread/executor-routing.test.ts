/**
 * Subagent runs routed into pooled worker threads, end to end: a real worker on the
 * direct-module entry with every thread service, a real child `AgentSession` homed there,
 * and a scripted OpenAI-compatible server the worker's model registry finds through
 * `models.yml` (the worker mirror re-reads it, so no spies reach into the worker).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fsSync from "node:fs";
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
import { AgentLifecycleManager } from "../../src/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "../../src/registry/agent-registry";
import { AgentSession } from "../../src/session/agent-session";
import type { AgentSessionHandle } from "../../src/session/agent-session-handle";
import { AgentStorage } from "../../src/session/agent-storage";
import type { AuthStorage } from "../../src/session/auth-storage";
import { CostGate } from "../../src/session/cost-gate";
import { hasRestorableTurn, INTERRUPTED_TURN_ERROR } from "../../src/session/exit-diagnostics";
import { convertToLlm } from "../../src/session/messages";
import { SessionManager } from "../../src/session/session-manager";
import { MemorySessionStorage } from "../../src/session/session-storage";
import { createEvalCustomTools } from "../../src/task/eval-tools";
import { type ExecutorOptions, runSubagentFollowUpTurn, runSubprocess } from "../../src/task/executor";
import { createPersistedSubagentReviverFactory } from "../../src/task/persisted-revive";
import { type AgentDefinition, TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "../../src/task/types";
import { RemoteAgentSession } from "../../src/thread/remote-agent-session";
import * as sessionMirror from "../../src/thread/session-mirror";
import { SubagentWorkerPool, setSubagentWorkerPoolForTests } from "../../src/thread/subagent-worker";
import { EventBus } from "../../src/utils/event-bus";
import type { ToolSession } from "../../src/tools";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { mintCommitPointWriter } from "@oh-my-pi/pi-coding-agent/config/selection-settings";

/** Model roles and the default effort take a selection settings writer: the session commit point's (INFRA-3570). */
const selectionWriter = mintCommitPointWriter();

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
/** The message every subagent death line carries, as `src/task/run-death.ts` sets it. */
const DEATH_MESSAGE = "Subagent run ended on an error";
/** A task the fake model server refuses with HTTP 400, so the routed run dies in its own drive. */
const REFUSED_TASK = `omp-test-scripted-refused-${SCRIPT_ID}`;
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
		} else if (runTurn && userText.includes(REFUSED_TASK)) {
			return Response.json({ error: { message: "the model refused this request" } }, { status: 400 });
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

/**
 * The death stages a reader of `directory` finds for `id`, each line read as far as it parses.
 * The rows about a log moved under the writer read this, not the sinks: a record a sink called
 * written is exactly what they are testing.
 */
async function deathStagesIn(directory: string, id: string): Promise<string[]> {
	const files = await fs.readdir(directory);
	const texts = await Promise.all(files.map(name => Bun.file(path.join(directory, name)).text()));
	return texts
		.join("")
		.split("\n")
		.filter(line => line.includes("Subagent run ended on an error") && line.includes(`"id":"${id}"`))
		.map(line => {
			try {
				return String((JSON.parse(line) as Record<string, unknown>).stage);
			} catch {
				return "unparseable";
			}
		});
}

/** What one run whose log was replaced under it left behind. */
interface ReplacedLogRun {
	/** The death stages a reader finds at the active pathname. */
	stages: string[];
	workerLost: boolean;
	/** Whether the replacement really happened: a row whose probe never fired proves nothing. */
	replaced: boolean;
}

/**
 * Run `id` into a worker that dies on its own death record, with the active log replaced under
 * the writer at `at` by whatever `craft` makes of that record and its launch token. The parent's
 * only honest reading of "is this run named on disk" is of the file the active pathname holds,
 * so every row here ends by reading that file.
 */
async function lostRunWithLogReplaced(
	id: string,
	at: "after the write" | "after the read-back" | "after the check",
	craft: (deathLine: string, token: string) => string,
): Promise<ReplacedLogRun> {
	const logsDir = path.join(root, `replaced-${id}`);
	const archived = path.join(root, `replaced-${id}-archive.log`);
	await fs.mkdir(logsDir, { recursive: true });
	cleanups.push(async () => {
		logger.setTransports({ console: false, file: true });
	});
	logger.setTransports({ console: false, file: logsDir });
	logger.error(`omp-test-opening-${id}`);
	logger.flush();
	const [active] = await fs.readdir(logsDir);
	const activePath = path.join(logsDir, active ?? "");

	let deathLine: string | undefined;
	let token: string | undefined;
	let replaced = false;
	const replace = (): void => {
		if (replaced || deathLine === undefined || token === undefined) return;
		replaced = true;
		fsSync.renameSync(activePath, archived);
		fsSync.writeFileSync(activePath, craft(deathLine, token));
	};
	const realWrite = fsSync.writeSync as unknown as (...args: unknown[]) => number;
	const realFstat = fsSync.fstatSync as unknown as (...args: unknown[]) => fsSync.Stats;
	const realRead = fsSync.readSync as unknown as (...args: unknown[]) => number;
	const spies = [
		vi.spyOn(fsSync, "writeSync").mockImplementation(((...args: unknown[]): number => {
			const taken = realWrite(...args);
			// One write can carry a batch of records: take the death's own LINE, or a craft that
			// parses it gets a batch, throws, and the row passes because the log went missing
			// rather than because the parent read it correctly.
			const batch = Buffer.isBuffer(args[1]) ? args[1].toString("utf8") : "";
			const own = batch.split("\n").find(entry => entry.includes(DEATH_MESSAGE) && entry.includes(`"id":"${id}"`));
			if (own !== undefined) {
				deathLine = own;
				token = /"launch":"([^"]+)"/.exec(own)?.[1];
				killWorker();
			}
			return taken;
		}) as unknown as typeof fsSync.writeSync),
		vi.spyOn(fsSync, "fstatSync").mockImplementation(((...args: unknown[]) => {
			const stats = realFstat(...args);
			if (at === "after the write") replace();
			return stats;
		}) as unknown as typeof fsSync.fstatSync),
		vi.spyOn(fsSync, "readSync").mockImplementation(((...args: unknown[]): number => {
			const read = realRead(...args);
			if (at === "after the read-back") replace();
			return read;
		}) as unknown as typeof fsSync.readSync),
	];
	cleanups.push(() => {
		for (const spy of spies) spy.mockRestore();
	});

	let killed = false;
	/**
	 * The worker this run is homed on, killed as its death record is written. Not from a sink:
	 * the parent's own handling of that record runs between the write and the sinks, and on a
	 * tree where that handling reads the log back, a kill behind it loses the race to the
	 * worker's reply and the row measures a run that was never lost. Not the first worker the
	 * pool holds either, and not all of them: one leaves the wrong worker running, the other
	 * leaves the rows after this one nothing to run in.
	 */
	function killWorker(): void {
		if (killed) return;
		killed = true;
		const homed = AgentRegistry.global().get(id)?.session;
		const home = homed instanceof RemoteAgentSession ? pool.forThread(homed.home) : undefined;
		(home ?? pool.workers()[0])?.terminate("worker crashed: boom");
	}

	cleanups.push(
		logger.registerLogSink(event => {
			if (event.message !== DEATH_MESSAGE || event.context?.id !== id) return;
			// The watch registers no sink of its own on this head — it reads the log when the loss
			// path asks — so this fires while the record is fresh and before anything asks: the
			// replacement is in place by the time the answer is read.
			if (at === "after the check") replace();
		}),
	);

	const result = await runSubprocess(runOptions(id, REFUSED_TASK));
	logger.flush();
	return { stages: await deathStagesIn(logsDir, id), workerLost: result.workerLost === true, replaced };
}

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
			// The run's own end path dies with its thread, so main names the death instead; a lead
			// reading the log can tell a lost subagent from one that went quiet (INFRA-9126).
			const deaths: Array<Record<string, unknown>> = [];
			cleanups.push(
				logger.registerLogSink(event => {
					if (event.message === "Subagent run ended on an error" && event.level === "error") {
						deaths.push({ ...event.context });
					}
				}),
			);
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
			const expectedDeath: Record<string, unknown> = {
				id: "Lost",
				agent: AGENT.name,
				stage: "worker-lost",
				sessionFile: ref?.sessionFile,
				// Written by the dead thread: main cannot read what the store holds of it.
				transcript: "unknown",
				errorClass: undefined,
				error: result.error,
				// The launch this death belongs to, which is what keeps one run named once.
				launch: true,
				durationMs: true,
			};
			const seenDeaths: Array<Record<string, unknown>> = deaths.map(death => ({
				...death,
				launch: typeof death.launch === "string" && death.launch.length > 0,
				durationMs: typeof death.durationMs === "number" && death.durationMs > 0,
			}));
			expect(seenDeaths).toEqual([expectedDeath]);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"names a run lost with its worker once: the worker's own line carries the launch it belongs to",
		async () => {
			// The worker's run dies in its own drive (the model refuses its request), writes its death
			// line there, and dies before its reply reaches main: main's loss path must read that line
			// as this launch's, by the token it carries, and add nothing.
			const deaths: Array<Record<string, unknown>> = [];
			let killed = false;
			cleanups.push(
				logger.registerLogSink(event => {
					if (event.message !== "Subagent run ended on an error") return;
					if (event.context?.id !== "LostTwice") return;
					deaths.push({ ...event.context });
					if (killed) return;
					killed = true;
					// The worker named this run's death; it dies before its reply can cross.
					pool.workers()[0]?.terminate("worker crashed: boom");
				}),
			);

			const result = await runSubprocess(runOptions("LostTwice", REFUSED_TASK));

			expect(result.workerLost).toBe(true);
			// One line for one run, carrying the launch main minted for it.
			expect(
				deaths.map(death => ({
					id: death.id,
					stage: death.stage,
					launch: typeof death.launch === "string" && death.launch.length > 0,
				})),
			).toEqual([{ id: "LostTwice", stage: "drive", launch: true }]);
		},
		TEST_TIMEOUT_MS,
	);

	// The instrument is a directory's mode bits: a privileged user is not constrained by them, so
	// `chmod 0o500` denies nothing and the row would pass for a reason of its own. Root is real
	// for a Docker-based local run and for a self-hosted runner, and CI's main-push runner is
	// self-hosted; Windows has no directory mode bits at all.
	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"writes a lost run's death to the log file when the worker's own line could not be written",
		async () => {
			// The run died in its worker and the log file refused that line, so the only record a
			// lead can still get is the one main's loss path writes: a line that reached the sinks
			// and no file may not silence it. The directory becomes writable again before that path
			// runs, which is what a full disk cleared mid-run, or a log directory whose permissions
			// were fixed, leaves behind.
			const logsDir = path.join(root, "refusing-logs");
			await fs.mkdir(logsDir, { recursive: true });
			cleanups.push(async () => {
				logger.setTransports({ console: false, file: true });
				await fs.chmod(logsDir, 0o700).catch(() => {});
			});
			logger.setTransports({ console: false, file: logsDir });
			// The transport can neither create nor open a file in a directory it cannot write.
			await fs.chmod(logsDir, 0o500);
			const seen: Array<Record<string, unknown>> = [];
			let killed = false;
			cleanups.push(
				logger.registerLogSink(event => {
					if (event.message !== "Subagent run ended on an error") return;
					if (event.context?.id !== "LostUnlogged") return;
					seen.push({ stage: event.context?.stage, file: event.file });
					if (killed) return;
					killed = true;
					// The log directory becomes writable again, and the worker dies before its reply
					// can cross.
					fsSync.chmodSync(logsDir, 0o700);
					pool.workers()[0]?.terminate("worker crashed: boom");
				}),
			);

			const result = await runSubprocess(runOptions("LostUnlogged", REFUSED_TASK));

			expect(result.workerLost).toBe(true);
			logger.flush();
			const files = await fs.readdir(logsDir);
			const texts = await Promise.all(files.map(name => Bun.file(path.join(logsDir, name)).text()));
			const onDisk = texts
				.join("")
				.split("\n")
				.filter(line => line.includes("Subagent run ended on an error") && line.includes('"id":"LostUnlogged"'))
				.map(line => JSON.parse(line) as Record<string, unknown>);
			// The worker's own line reached every sink and no file; the loss path's line reached both.
			expect(seen).toEqual([
				{ stage: "drive", file: "failed" },
				{ stage: "worker-lost", file: "written" },
			]);
			expect(onDisk.map(record => record.stage)).toEqual(["worker-lost"]);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"writes a lost run's death to the active log when the log is renamed as the record is appended",
		async () => {
			// The window a check before the write leaves open: the descriptor matched the pathname
			// when it was asked, and the name was taken away before the bytes went out. The record
			// then sits in a file nothing will open again while every call returns success — and a
			// watch that believes it suppresses the loss path, leaving the active log with nothing
			// for a run the parent lost. Whichever way it is answered, it may not be `written` with
			// the active log empty.
			const logsDir = path.join(root, "renamed-logs");
			const archived = path.join(root, "archived.log");
			await fs.mkdir(logsDir, { recursive: true });
			cleanups.push(async () => {
				logger.setTransports({ console: false, file: true });
			});
			logger.setTransports({ console: false, file: logsDir });
			// A first record opens the file, so the rename below has a descriptor to orphan.
			logger.error("omp-test-opening-record");
			logger.flush();
			const [active] = await fs.readdir(logsDir);
			const activePath = path.join(logsDir, active ?? "");

			const realWriteSync = fsSync.writeSync as unknown as (...args: unknown[]) => number;
			let renamed = false;
			const restoreWrite = vi.spyOn(fsSync, "writeSync").mockImplementation(((...args: unknown[]): number => {
				const record = Buffer.isBuffer(args[1]) ? args[1] : undefined;
				if (!renamed && record?.toString("utf8").includes("Subagent run ended on an error")) {
					renamed = true;
					// After the sink checked the descriptor against the name, before these bytes go
					// out: the name now holds another file, and this descriptor holds the old one.
					fsSync.renameSync(activePath, archived);
					fsSync.writeFileSync(activePath, "");
				}
				return realWriteSync(...args);
			}) as unknown as typeof fsSync.writeSync);
			cleanups.push(() => restoreWrite.mockRestore());

			const seen: Array<Record<string, unknown>> = [];
			let killed = false;
			cleanups.push(
				logger.registerLogSink(event => {
					if (event.message !== "Subagent run ended on an error") return;
					if (event.context?.id !== "LostRenamed") return;
					seen.push({ stage: event.context?.stage, file: event.file });
					if (killed) return;
					killed = true;
					pool.workers()[0]?.terminate("worker crashed: boom");
				}),
			);

			const result = await runSubprocess(runOptions("LostRenamed", REFUSED_TASK));

			expect({ workerLost: result.workerLost, renamed }).toEqual({ workerLost: true, renamed: true });
			logger.flush();
			const files = await fs.readdir(logsDir);
			const texts = await Promise.all(files.map(name => Bun.file(path.join(logsDir, name)).text()));
			const onDisk = texts
				.join("")
				.split("\n")
				.filter(line => line.includes("Subagent run ended on an error") && line.includes('"id":"LostRenamed"'))
				.map(line => {
					try {
						return String((JSON.parse(line) as Record<string, unknown>).stage);
					} catch {
						return "unparseable";
					}
				});
			// The run's death is in the file a reader opens, and no line claims `written` while
			// that file holds nothing for this run.
			expect(onDisk).not.toEqual([]);
			const claimedWritten = seen.filter(event => event.file === "written").map(event => String(event.stage));
			expect(new Set(onDisk)).toEqual(new Set(claimedWritten));
			// The renamed file keeps the copy the orphaned descriptor took; that is the duplicate
			// this costs, and it is not silence.
			expect(await Bun.file(archived).text()).toContain('"id":"LostRenamed"');
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"writes a lost run's death to the active log when the log is renamed after the write reports success",
		async () => {
			// The window no check can close: the append landed, the pathname and the descriptor were
			// both read and matched, and only then was the name re-pointed. The record is whole in a
			// file nothing will open again, the write reports `written`, and a watch that believed
			// it would suppress the one line left — leaving a lost run with nothing in the log a
			// lead opens. The parent reads the record back instead of believing the status.
			const logsDir = path.join(root, "resampled-logs");
			const archived = path.join(root, "resampled-archive.log");
			await fs.mkdir(logsDir, { recursive: true });
			cleanups.push(async () => {
				logger.setTransports({ console: false, file: true });
			});
			logger.setTransports({ console: false, file: logsDir });
			logger.error("omp-test-opening-record");
			logger.flush();
			const [active] = await fs.readdir(logsDir);
			const activePath = path.join(logsDir, active ?? "");

			// Armed by the death record's own append, fired by the last identity read of the write
			// that took it: the sink then compares values taken before this rename.
			let armed = false;
			let renamed = false;
			const realWrite = fsSync.writeSync as unknown as (...args: unknown[]) => number;
			const realFstat = fsSync.fstatSync as unknown as (...args: unknown[]) => fsSync.Stats;
			const writeSpy = vi.spyOn(fsSync, "writeSync").mockImplementation(((...args: unknown[]): number => {
				const taken = realWrite(...args);
				const record = Buffer.isBuffer(args[1]) ? args[1] : undefined;
				if (record?.toString("utf8").includes("Subagent run ended on an error")) armed = true;
				return taken;
			}) as unknown as typeof fsSync.writeSync);
			const fstatSpy = vi.spyOn(fsSync, "fstatSync").mockImplementation(((...args: unknown[]) => {
				const stats = realFstat(...args);
				if (armed && !renamed) {
					renamed = true;
					fsSync.renameSync(activePath, archived);
					fsSync.writeFileSync(activePath, "");
				}
				return stats;
			}) as unknown as typeof fsSync.fstatSync);
			cleanups.push(() => {
				writeSpy.mockRestore();
				fstatSpy.mockRestore();
			});

			const seen: Array<Record<string, unknown>> = [];
			let killed = false;
			cleanups.push(
				logger.registerLogSink(event => {
					if (event.message !== "Subagent run ended on an error") return;
					if (event.context?.id !== "LostResampled") return;
					seen.push({ stage: event.context?.stage, file: event.file });
					if (killed) return;
					killed = true;
					pool.workers()[0]?.terminate("worker crashed: boom");
				}),
			);

			const result = await runSubprocess(runOptions("LostResampled", REFUSED_TASK));

			expect({ workerLost: result.workerLost, renamed }).toEqual({ workerLost: true, renamed: true });
			// The window this row is named for: the write reported success for the record, and the
			// row is about what that is worth. Without this the row would pass on any failed write.
			expect(seen[0]).toEqual({ stage: "drive", file: "written" });
			logger.flush();
			const stages = await deathStagesIn(logsDir, "LostResampled");
			// The run's death is in the log a lead opens, written by the parent because the record
			// the sink called `written` could not be read back there.
			expect(stages).toContain("worker-lost");
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"names a run lost with its worker once when nothing moves the log under it",
		async () => {
			// The control for the row above: with the log where it was, the worker's own line is
			// read back and the loss path adds nothing. Reading back may never become a duplicate
			// on every ordinary death.
			const logsDir = path.join(root, "settled-logs");
			await fs.mkdir(logsDir, { recursive: true });
			cleanups.push(async () => {
				logger.setTransports({ console: false, file: true });
			});
			logger.setTransports({ console: false, file: logsDir });
			let killed = false;
			cleanups.push(
				logger.registerLogSink(event => {
					if (event.message !== "Subagent run ended on an error") return;
					if (event.context?.id !== "LostSettled") return;
					if (killed) return;
					killed = true;
					pool.workers()[0]?.terminate("worker crashed: boom");
				}),
			);

			const result = await runSubprocess(runOptions("LostSettled", REFUSED_TASK));

			expect(result.workerLost).toBe(true);
			logger.flush();
			expect(await deathStagesIn(logsDir, "LostSettled")).toEqual(["drive"]);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"names a lost run when the log holds another record that merely mentions its launch",
		async () => {
			// A log is JSONL and a launch token is a string: a record that is not a death at all
			// can carry it, here in a field of that very name one level down. Suppressing on it
			// loses the only record that this run died, so the parent must read the line as a
			// record and ask whether THAT record is the death.
			const run = await lostRunWithLogReplaced(
				"LostMentioned",
				"after the write",
				(_line, token) =>
					`${JSON.stringify({
						timestamp: new Date().toISOString(),
						level: "info",
						pid: process.pid,
						message: "an unrelated record of this process",
						nested: { launch: token },
					})}\n`,
			);
			expect({ workerLost: run.workerLost, replaced: run.replaced }).toEqual({ workerLost: true, replaced: true });
			expect(run.stages).toContain("worker-lost");
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"names a lost run when the log holds its death record torn in half",
		async () => {
			// What a torn write leaves is a fragment that still carries the token and parses as
			// nothing — the very failure this line exists for. A reader finds no death record
			// there, so the parent may not count the run as named.
			const run = await lostRunWithLogReplaced("LostTorn", "after the write", (line, token) =>
				line.slice(0, line.indexOf(token) + token.length + 1),
			);
			expect({ workerLost: run.workerLost, replaced: run.replaced }).toEqual({ workerLost: true, replaced: true });
			expect(run.stages).toContain("worker-lost");
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"names a lost run when the log is moved away between the parent's read and its answer",
		async () => {
			// The read-back has a window of its own: bytes read from an inode say nothing once the
			// name has let that inode go. The parent ties what it read to the file the name holds.
			const run = await lostRunWithLogReplaced("LostMoved", "after the read-back", () => "");
			expect({ workerLost: run.workerLost, replaced: run.replaced }).toEqual({ workerLost: true, replaced: true });
			expect(run.stages).toContain("worker-lost");
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"names a lost run when the log holds a forwarded record quoting the death message",
		async () => {
			// A record whose message merely begins with the death message is another record: a
			// warning forwarded from a worker, a mirror, a line about the death rather than the
			// death. Matching a prefix accepts all of them, and the subagent whose death that
			// line is not goes unnamed.
			const run = await lostRunWithLogReplaced(
				"LostForwarded",
				"after the write",
				(line, token) =>
					`${JSON.stringify({
						...(JSON.parse(line) as Record<string, unknown>),
						level: "warn",
						message: `${DEATH_MESSAGE} (forwarded from a worker)`,
						launch: token,
					})}\n`,
			);
			expect({ workerLost: run.workerLost, replaced: run.replaced }).toEqual({ workerLost: true, replaced: true });
			expect(run.stages).toContain("worker-lost");
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"names a lost run when the log holds the death message with none of the death's fields",
		async () => {
			// The message and the launch are two strings; the record a lead reads carries the
			// stage, the agent, the transcript, the error and the duration. An object with the
			// first two and none of the rest tells a lead nothing, so it may not stand in.
			const run = await lostRunWithLogReplaced(
				"LostHollow",
				"after the write",
				(_line, token) =>
					`${JSON.stringify({
						timestamp: new Date().toISOString(),
						level: "error",
						pid: process.pid,
						message: DEATH_MESSAGE,
						id: "LostHollow",
						launch: token,
					})}\n`,
			);
			expect({ workerLost: run.workerLost, replaced: run.replaced }).toEqual({ workerLost: true, replaced: true });
			expect(run.stages).toContain("worker-lost");
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"names a lost run when the log holds that record under another subagent's id",
		async () => {
			// One launch, one subagent. A whole death record carrying this launch under another
			// subagent's id is that subagent's line, and a lead reading the log for this one
			// finds nothing — so it may not be read as this one's.
			const run = await lostRunWithLogReplaced(
				"LostMirrored",
				"after the write",
				line => `${line.replace('"id":"LostMirrored"', '"id":"AnotherSubagent"')}\n`,
			);
			expect({ workerLost: run.workerLost, replaced: run.replaced }).toEqual({ workerLost: true, replaced: true });
			expect(run.stages).toContain("worker-lost");
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"names a lost run when only the tail of a torn line parses as its record",
		async () => {
			// A tail read opens where it opens, often inside a record, and the rest of that
			// record can be valid JSON on its own. A record with a torn write's leavings in
			// front of it is not a line a reader will parse, however well its suffix reads, so
			// the first fragment is dropped unless the window began at a line boundary.
			const run = await lostRunWithLogReplaced("LostFragment", "after the write", line => {
				const prefix = "unfinished-write:";
				// Pad after it so the 256 KiB window opens exactly ON the genuine object, which is
				// where its suffix becomes a line of its own: the file must end up
				// `prefix.length` bytes longer than the window.
				const padding = 256 * 1024 + prefix.length - (prefix.length + line.length + 1) - 1;
				return `${prefix}${line}\n${"y".repeat(Math.max(padding, 0))}\n`;
			});
			expect({ workerLost: run.workerLost, replaced: run.replaced }).toEqual({ workerLost: true, replaced: true });
			expect(run.stages).toContain("worker-lost");
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"names a lost run when the log is moved away after the parent's check and before its answer",
		async () => {
			// The last form of the same fault: a verdict is about the moment it was taken. The
			// check found the record, the name was re-pointed, and the loss path used the answer
			// afterwards — so the answer is read where it decides, not before.
			const run = await lostRunWithLogReplaced("LostAfterCheck", "after the check", () => "");
			expect({ workerLost: run.workerLost, replaced: run.replaced }).toEqual({ workerLost: true, replaced: true });
			expect(run.stages).toContain("worker-lost");
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"names a lost run when the log holds its launch only inside a quoted string",
		async () => {
			// The specificity control for the three rows above: a line whose text merely quotes
			// the launch field is not that field. It must read as "not there" too, and it does —
			// which is what makes those rows' failures about the record and not about the token.
			const run = await lostRunWithLogReplaced(
				"LostQuoted",
				"after the write",
				(_line, token) =>
					`${JSON.stringify({
						timestamp: new Date().toISOString(),
						level: "error",
						pid: process.pid,
						message: "a record quoting a launch",
						text: `"launch":"${token}"`,
					})}\n`,
			);
			expect({ workerLost: run.workerLost, replaced: run.replaced }).toEqual({ workerLost: true, replaced: true });
			expect(run.stages).toContain("worker-lost");
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"fails a turn whose worker dies with an error naming it, and cold-revives the agent in a new worker",
		async () => {
			// A later turn writes no death line of its own, but the loss of its home worker is main's
			// to name, and it does: the one line such a turn leaves behind.
			const deaths: Array<Record<string, unknown>> = [];
			cleanups.push(
				logger.registerLogSink(event => {
					if (event.message === "Subagent run ended on an error" && event.context?.id === "Crash") {
						deaths.push({ id: event.context?.id, stage: event.context?.stage });
					}
				}),
			);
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
			expect(deaths).toEqual([{ id: "Crash", stage: "worker-lost" }]);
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
			settings.setModelRole(selectionWriter, "task", MODEL);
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
			settings.setModelRole(selectionWriter, "task", "fake/fake-model-2");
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
});
