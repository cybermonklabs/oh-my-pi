/**
 * A progress snapshot the worker link refuses must not end the worker.
 *
 * In a worker, the task tool's `onProgress` is a callback imported over the link, so each call returns a
 * promise that rejects when the snapshot holds a value the link cannot send (here a class instance or a
 * detached ArrayBuffer in yield data, planted by test/fixtures/progress-refusal-worker.ts). The executor
 * must handle that rejection: drop the snapshot, warn once for the run, and keep the worker and its other
 * runs going. The planted run's result carries the same value, so its caller still gets the reply's
 * visible refusal error (the result path is not changed here).
 *
 * The rejection reason can be any thrown value, including one whose conversion to a string throws
 * (`{ toString: null, valueOf: null }`): a yield-data getter can throw it while the link encodes the
 * snapshot, and the caller's callback can throw it on main. The warning must not throw for such a reason.
 *
 * Real pooled worker, real child session, scripted OpenAI-compatible model server.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import type { AgentProgress, SingleResult } from "@oh-my-pi/pi-tui/tools/task";
import { __resetDirsFromEnvForTests, logger, removeWithRetries } from "@oh-my-pi/pi-utils";
import { AsyncJobManager } from "../../src/async/job-manager";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { IrcBus } from "../../src/irc/bus";
import { AgentLifecycleManager } from "../../src/registry/agent-lifecycle";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { AgentStorage } from "../../src/session/agent-storage";
import type { AuthStorage } from "../../src/session/auth-storage";
import { CostGate } from "../../src/session/cost-gate";
import { type ExecutorOptions, runSubprocess } from "../../src/task/executor";
import type { AgentDefinition } from "../../src/task/types";
import { RemoteAgentSession } from "../../src/thread/remote-agent-session";
import { SubagentWorkerPool, setSubagentWorkerPoolForTests } from "../../src/thread/subagent-worker";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
const MODEL = "fake/fake-model";
/**
 * Bound for one run, and for the setup and teardown around each test. Generous: a run takes a few seconds,
 * but the box running these may be heavily loaded (setup past Bun's 5 s hook default has been seen).
 */
const RUN_BOUND_MS = 120_000;
const TEST_TIMEOUT_MS = 300_000;
const SCRIPT_ID = Bun.randomUUIDv7("hex");
const AGENT_MARKER = `omp-progress-refusal-agent-${SCRIPT_ID}`;
const PROGRESS_WARN = "Subagent progress callback failed; snapshot dropped";
const WORKER_ENTRY = new URL("../fixtures/progress-refusal-worker.ts", import.meta.url);
const CLEAN_DATA = { verdict: "clean", n: 1 };
const REFUSAL_TEXT = { class: "Cannot send RefusedValue instance", detached: "DataCloneError" } as const;
/** A thrown value whose conversion to a string throws (`TypeError: No default value`). */
const UNPRINTABLE = { toString: null, valueOf: null };
const UNPRINTABLE_TEXT = "<object that cannot be converted to a string>";

/** `String(value)`, or a fixed text when that conversion throws. */
function text(value: unknown): string {
	try {
		return String(value);
	} catch {
		return "<unprintable>";
	}
}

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

function chunks(reply: { text: string } | { yieldData: Record<string, unknown> }): string {
	const base = { id: "chatcmpl-fake", object: "chat.completion.chunk", created: 0, model: "fake-model" };
	const delta =
		"text" in reply
			? { role: "assistant", content: reply.text }
			: {
					role: "assistant",
					tool_calls: [
						{
							index: 0,
							id: "call_yield",
							type: "function",
							function: { name: "yield", arguments: JSON.stringify({ data: reply.yieldData }) },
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

interface Script {
	yieldData: Record<string, unknown>;
	/** Resolves when the model may answer; the run is held mid-turn until then. */
	hold?: Promise<void>;
	/** Called when the run's first model request arrives. */
	onRequest?: () => void;
}

/**
 * Scripted model. A request is a run's own turn when its system prompt carries {@link AGENT_MARKER}. Such a
 * turn whose last user message contains a registered task sentinel calls `yield` with that script's data;
 * a turn ending on a tool result gets `done`; everything else gets `pong`.
 */
class FakeModelServer {
	readonly #server: Bun.Server<undefined>;
	readonly scripts = new Map<string, Script>();

	constructor() {
		this.#server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => this.#fetch(request) });
	}

	async writeModelsYml(agentDir: string): Promise<string> {
		const file = path.join(agentDir, "models.yml");
		await Bun.write(
			file,
			[
				"providers:",
				"  fake:",
				`    baseUrl: http://127.0.0.1:${this.#server.port}/v1`,
				"    auth: none",
				"    api: openai-completions",
				"    models:",
				"      - id: fake-model",
				"        name: Fake Model",
				"        reasoning: false",
				"        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }",
				"",
			].join("\n"),
		);
		return file;
	}

	stop(): void {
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
		const lastUser = messages.findLast(message => message.role === "user");
		const userText = lastUser ? messageText(lastUser.content) : "";
		const systemText = messages
			.filter(message => message.role === "system" || message.role === "developer")
			.map(message => messageText(message.content))
			.join("\n");
		let reply: { text: string } | { yieldData: Record<string, unknown> } = { text: "pong" };
		if (systemText.includes(AGENT_MARKER) && messages.at(-1)?.role === "tool") {
			reply = { text: "done" };
		} else if (systemText.includes(AGENT_MARKER)) {
			for (const [sentinel, script] of this.scripts) {
				if (!userText.includes(sentinel)) continue;
				script.onRequest?.();
				if (script.hold) await script.hold;
				reply = { yieldData: script.yieldData };
				break;
			}
		}
		return new Response(chunks(reply), { headers: { "content-type": "text/event-stream" } });
	}
}

const AGENT: AgentDefinition = {
	name: "task",
	description: "progress refusal test agent",
	systemPrompt: `You are a test agent (${AGENT_MARKER}).`,
	source: "bundled",
	tools: ["read", "yield"],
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
let warnings: Array<{ message: string; context: Record<string, unknown> | undefined }>;
let unregisterSink: () => void;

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
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-progress-refusal-"));
	const home = path.join(root, "home");
	const agentDir = path.join(home, ".omp", "agent");
	cwd = path.join(root, "work");
	await fs.mkdir(agentDir, { recursive: true });
	await fs.mkdir(cwd, { recursive: true });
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
	// One worker, never the main thread: every run of a test shares that worker.
	pool = new SubagentWorkerPool({
		maxWorkers: () => 1,
		idleMs: 600_000,
		hostsOnMain: false,
		worker: { initTimeoutMs: RUN_BOUND_MS, entry: WORKER_ENTRY },
	});
	setSubagentWorkerPoolForTests(pool);
	// Main re-logs each worker record, so the worker's warnings and crash reports land here.
	warnings = [];
	unregisterSink = logger.registerLogSink(event => {
		if (event.level === "warn" || event.level === "error") {
			warnings.push({ message: event.message, context: event.context });
		}
	});
}, RUN_BOUND_MS);

afterEach(async () => {
	unregisterSink();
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
}, RUN_BOUND_MS);

interface Run {
	id: string;
	/** The caller's view: the result, or the rejection's text. */
	outcome: Promise<{ result?: SingleResult; error?: string }>;
	/** Snapshots the caller's `onProgress` received. */
	progress: AgentProgress[];
}

/** `callback`, when given, also receives each snapshot after the run records it. */
function startRun(id: string, script: Script, callback?: (snapshot: AgentProgress) => void): Run {
	const task = `omp-progress-refusal-task-${SCRIPT_ID}-${id}`;
	server.scripts.set(task, script);
	const progress: AgentProgress[] = [];
	const options: ExecutorOptions = {
		cwd,
		agent: AGENT,
		task,
		index: 0,
		id,
		description: `progress refusal ${id}`,
		modelOverride: MODEL,
		// Accept any yield data: some lines give the child a `yield` tool only when a schema is set.
		outputSchema: {},
		settings,
		authStorage,
		modelRegistry,
		costGate,
		asyncJobManager: jobs,
		sessionFile: path.join(root, "artifacts", `${id}.jsonl`),
		artifactsDir: path.join(root, "artifacts"),
		enableLsp: false,
		enableMCP: false,
		taskDepth: 0,
		onProgress: snapshot => {
			progress.push(snapshot);
			callback?.(snapshot);
		},
	};
	const outcome = runSubprocess(options).then(
		result => ({ result }),
		(error: unknown) => ({ error: text(error) }),
	);
	return { id, outcome, progress };
}

async function settled(run: Run): Promise<{ result?: SingleResult; error?: string }> {
	const timeout = Bun.sleep(RUN_BOUND_MS).then(() => ({ error: `run ${run.id} did not end in ${RUN_BOUND_MS} ms` }));
	return Promise.race([run.outcome, timeout]);
}

function workerHome(id: string): string | undefined {
	const session = AgentRegistry.global().get(id)?.session;
	return session instanceof RemoteAgentSession ? String(session.home) : undefined;
}

function yieldData(result: SingleResult | undefined): unknown {
	return (result?.extractedToolData?.yield?.[0] as { data?: unknown } | undefined)?.data;
}

function progressWarnings(id: string): Array<Record<string, unknown> | undefined> {
	return warnings.filter(record => record.message === PROGRESS_WARN && record.context?.id === id).map(r => r.context);
}

/** Each worker crash main logged, with the error and its frame in src/task/executor.ts when it has one. */
function workerCrashes(): string[] {
	return warnings
		.filter(record => record.message.startsWith("Uncaught error in subagent worker"))
		.map(record => {
			const err = record.context?.err as { name?: unknown; message?: unknown; stack?: unknown } | undefined;
			const at = text(err?.stack)
				.split("\n")
				.find(line => line.includes("src/task/executor.ts"))
				?.trim();
			return `${record.message}: ${text(err?.name)}: ${text(err?.message)}${at ? ` ${at}` : ""}`;
		});
}

function expectFinished(outcome: { result?: SingleResult; error?: string }): void {
	expect(outcome.error).toBeUndefined();
	expect(outcome.result?.exitCode).toBe(0);
	expect(outcome.result?.error ?? "").not.toContain("exited mid-run");
	expect(yieldData(outcome.result)).toEqual(CLEAN_DATA);
}

describe("subagent progress the worker link refuses", () => {
	it(
		"[clean] a run with sendable yield data: no warning; the caller gets its result and yield data",
		async () => {
			const run = startRun("Clean", { yieldData: CLEAN_DATA });
			expectFinished(await settled(run));
			expect(run.progress.some(snapshot => (snapshot.extractedToolData?.yield?.length ?? 0) > 0)).toBe(true);
			expect(warnings.filter(record => record.message === PROGRESS_WARN)).toEqual([]);
			expect(workerCrashes()).toEqual([]);
		},
		TEST_TIMEOUT_MS,
	);

	for (const kind of ["class", "detached"] as const) {
		it(
			`[${kind}] yield data holds a ${kind} value: one warning, the worker survives, the next run on it finishes`,
			async () => {
				const run = startRun(`Refused${kind}`, { yieldData: { verdict: "refused", refuse: kind } });
				const outcome = await settled(run);
				const home = workerHome(run.id);
				const next = startRun(`Next${kind}`, { yieldData: CLEAN_DATA });
				const nextOutcome = await settled(next);

				expect(workerCrashes()).toEqual([]);
				const warned = progressWarnings(run.id);
				expect(warned).toHaveLength(1);
				expect(text(warned[0]?.error)).toContain(REFUSAL_TEXT[kind]);
				// The result carries the same value, so the reply refuses it: a visible error, not a lost worker.
				expect(outcome.result?.error ?? "").not.toContain("exited mid-run");
				expect(outcome.error ?? "").toContain(REFUSAL_TEXT[kind]);
				// The worker kept serving: the next run lands on it and its progress reaches the callback.
				expectFinished(nextOutcome);
				expect(home).toBeDefined();
				expect(workerHome(next.id)).toBe(home);
				expect(next.progress.some(snapshot => (snapshot.extractedToolData?.yield?.length ?? 0) > 0)).toBe(true);
				expect(progressWarnings(next.id)).toEqual([]);
			},
			TEST_TIMEOUT_MS,
		);
	}

	it(
		"[sibling] a run on the same worker while the refused yield lands: the sibling finishes with its result and yield data",
		async () => {
			const release = Promise.withResolvers<void>();
			const asked = Promise.withResolvers<void>();
			const sibling = startRun("Sibling", {
				yieldData: CLEAN_DATA,
				hold: release.promise,
				onRequest: asked.resolve,
			});
			await asked.promise;
			const run = startRun("RefusedSib", { yieldData: { verdict: "refused", refuse: "class" } });
			const outcome = await settled(run);
			release.resolve();
			const siblingOutcome = await settled(sibling);

			expect(workerCrashes()).toEqual([]);
			expect(progressWarnings(run.id)).toHaveLength(1);
			expect(outcome.error ?? "").toContain(REFUSAL_TEXT.class);
			expectFinished(siblingOutcome);
			expect(workerHome(sibling.id)).toBe(workerHome(run.id));
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"[getter] a yield-data getter throws an unprintable value on its first read: one warning, the worker survives, the run finishes",
		async () => {
			const run = startRun("Getter", { yieldData: { verdict: "getter", refuse: "getter" } });
			const outcome = await settled(run);
			const home = workerHome(run.id);
			const next = startRun("NextGetter", { yieldData: CLEAN_DATA });
			const nextOutcome = await settled(next);

			expect(workerCrashes()).toEqual([]);
			const warned = progressWarnings(run.id);
			expect(warned).toHaveLength(1);
			expect(warned[0]?.error).toBe(UNPRINTABLE_TEXT);
			// Only the first read throws: the result, sent later, carries the getter's later value.
			expect(outcome.error).toBeUndefined();
			expect(outcome.result?.exitCode).toBe(0);
			expect(yieldData(outcome.result)).toEqual({
				verdict: "getter",
				refuse: "getter",
				value: { value: "later read" },
			});
			expectFinished(nextOutcome);
			expect(home).toBeDefined();
			expect(workerHome(next.id)).toBe(home);
		},
		TEST_TIMEOUT_MS,
	);

	for (const [label, reason, warnedText] of [
		["callback-error", new Error("caller callback threw"), "Error: caller callback threw"],
		["callback-unprintable", UNPRINTABLE, UNPRINTABLE_TEXT],
	] as const) {
		it(
			`[${label}] the caller's callback throws on its first call: one warning, later snapshots arrive, the run finishes`,
			async () => {
				let calls = 0;
				const run = startRun(`Callback${label}`, { yieldData: CLEAN_DATA }, () => {
					calls++;
					if (calls === 1) throw reason;
				});
				const outcome = await settled(run);

				expect(workerCrashes()).toEqual([]);
				expect(progressWarnings(run.id)).toEqual([expect.objectContaining({ error: warnedText })]);
				expectFinished(outcome);
				expect(workerHome(run.id)).toBeDefined();
				// The callback kept receiving snapshots after the one it threw on, up to the yield.
				expect(calls).toBeGreaterThan(1);
				expect(run.progress.slice(1).some(snapshot => (snapshot.extractedToolData?.yield?.length ?? 0) > 0)).toBe(
					true,
				);
			},
			TEST_TIMEOUT_MS,
		);
	}
});
