/**
 * `omp --restore` and a subagent whose turn ended on a key it could not resolve, after its parent
 * got that failure and went on. A parent that got it from a `task` call holds it, so `--restore`
 * leaves the subagent (the control). A parent whose JavaScript eval cell got it through
 * `tool.task` holds it the same way, and `--restore` leaves that subagent too.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { readFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { disposeAllVmContexts } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import * as toolBridge from "@oh-my-pi/pi-coding-agent/eval/js/tool-bridge";
import { disposeAllKernelSessions } from "@oh-my-pi/pi-coding-agent/eval/py/executor";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	endsOnCredentialUnavailableTurn,
	hasRestorableTurn,
	SESSION_EXIT_CUSTOM_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	type SessionStorage,
	type SessionStorageWriter,
	type WriteTextAtomicOptions,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { collectSubSessions } from "@oh-my-pi/pi-coding-agent/session/sub-sessions";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import { restoreSession } from "@oh-my-pi/pi-coding-agent/task/restore";
import {
	readDiscardedLaunch,
	TASK_LAUNCH_DISCARDED_CUSTOM_TYPE,
} from "@oh-my-pi/pi-coding-agent/task/speculative-launch";
import * as structured from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import { WorkPoolRegistry } from "@oh-my-pi/pi-coding-agent/task/workpool";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import type { SingleResult } from "@oh-my-pi/pi-tui/tools/task";
import { attachTestResultOwner, commitOffer } from "./helpers/async-result-owner";
import * as piUtils from "@oh-my-pi/pi-utils";
import { $which, __resetDirsFromEnvForTests, isRecord, logger, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { restoringSessionManager } from "./helpers/restoring-session-manager";
import { restoreEnvValue } from "./helpers/settings-test-state";

const MOCK_API_SOURCE = "restore-after-eval-cell-result-test";
const LOGIN_DISABLED_CAUSE = 'oauth refresh failed: HTTP 400 {"error":"invalid_grant"}';
const NOTES_FILE = "notes.txt";
const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
let savedEnv: Record<string, string | undefined> = {};
let root: TempDir;
const cleanups: Array<() => unknown> = [];

beforeEach(async () => {
	savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
	root = TempDir.createSync("@pi-restore-after-eval-cell-result-");
	const home = root.join("home");
	await fs.mkdir(path.join(home, "work"), { recursive: true });
	restoreEnvValue("HOME", home);
	vi.spyOn(os, "homedir").mockReturnValue(home);
	setAgentDir(path.join(home, ".omp", "agent"));
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
	registerMockApi(MOCK_API_SOURCE);
	// Every wait passes at once. Turn recovery's backoff sleeps through sleepLong/sleepUntil, which recheck
	// the real clock: with only scheduler.wait replaced they call it again and again until the real
	// deadline, and the spy keeps every call (millions, many GiB).
	vi.spyOn(scheduler, "wait").mockImplementation(async (_delayMs, options) => {
		options?.signal?.throwIfAborted();
	});
	vi.spyOn(piUtils, "sleepLong").mockImplementation(async (_delayMs, signal) => {
		signal?.throwIfAborted();
	});
	vi.spyOn(piUtils, "sleepUntil").mockImplementation(async (_deadlineMs, signal) => {
		signal?.throwIfAborted();
	});
});

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	await AgentLifecycleManager.global().dispose();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	unregisterCustomApis(MOCK_API_SOURCE);
	vi.restoreAllMocks();
	for (const key of ENV_KEYS) restoreEnvValue(key, savedEnv[key]);
	__resetDirsFromEnvForTests();
	AgentStorage.close();
	closeModelCache();
	root.removeSync();
});

const WORKER: AgentDefinition = {
	name: "keyed-worker",
	description: "Reads the file it is given",
	systemPrompt: "Read the file you are given and report what it says.",
	tools: ["read"],
	model: ["anthropic/mock-claude"],
	source: "bundled",
};

const TASK_ARGS = {
	context: "The notes need a review.",
	tasks: [{ name: "Worker", agent: WORKER.name, task: `Read ${NOTES_FILE} and report it.` }],
};

/** A cell that runs the worker as an `agent()` job and takes its result with `wait()`. */
const AGENT_CELL = [
	`const handle = await agent(${JSON.stringify(TASK_ARGS.tasks[0]!.task)}, { agent: ${JSON.stringify(WORKER.name)} });`,
	"try { print(await wait([handle])); } catch (error) { print(String(error)); }",
].join("\n");

/** A cell that runs the worker as an `agent()` job and takes its result with the bridged `tool.wait`. */
const AGENT_TOOL_WAIT_CELL = [
	`await agent(${JSON.stringify(TASK_ARGS.tasks[0]!.task)}, { agent: ${JSON.stringify(WORKER.name)} });`,
	"try { print(await tool.wait({})); } catch (error) { print(String(error)); }",
].join("\n");

const DELEGATIONS = {
	"a task call": { type: "toolCall" as const, id: "call_task", name: "task", arguments: TASK_ARGS },
	"an eval cell's tool.task": {
		type: "toolCall" as const,
		id: "call_eval",
		name: "eval",
		arguments: { language: "js", code: `print(await tool.task(${JSON.stringify(TASK_ARGS)}))`, timeout: 0 },
	},
	"a Python eval cell's tool.task": {
		type: "toolCall" as const,
		id: "call_python_eval",
		name: "eval",
		arguments: { language: "py", code: `print(await tool.task(${JSON.stringify(TASK_ARGS)}))`, timeout: 0 },
	},
	"an eval cell's agent() and wait()": {
		type: "toolCall" as const,
		id: "call_agent_eval",
		name: "eval",
		arguments: { language: "js", code: AGENT_CELL, timeout: 0 },
	},
	"a backgrounded eval cell's agent() and wait()": {
		type: "toolCall" as const,
		id: "call_agent_background_eval",
		name: "eval",
		arguments: { language: "js", code: AGENT_CELL, timeout: 0 },
	},
	"an eval cell's agent() and tool.wait()": {
		type: "toolCall" as const,
		id: "call_agent_tool_wait_eval",
		name: "eval",
		arguments: { language: "js", code: AGENT_TOOL_WAIT_CELL, timeout: 0 },
	},
};

/** A work-pool item whose worker runs until its pool is stopped. */
const SLOW_ITEM = "Read the slow notes.";

/**
 * Runs a parent turn whose model makes `call`, then answers. Waits for the session's jobs to settle and their results
 * to be delivered, unless `leaveJobsRunning` (a work pool the test stops by a session change).
 */
async function runParent(
	call: { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> },
	options: {
		leaveJobsRunning?: boolean;
		deferPrompt?: boolean;
		workerReply?: (messages: string) => string | Promise<string>;
		followUpCall?: () => Promise<{ type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> }>;
		sessionStorage?: SessionStorage;
		/** Runs on the parent session before its prompt, such as a switch to another session. */
		beforePrompt?: (session: AgentSession) => Promise<void>;
	} = {},
) {
	const python = "language" in call.arguments && call.arguments.language === "py";
	const interpreter = Bun.env.PYTHON ?? $which("python3") ?? $which("python") ?? "";
	if (python && !interpreter) throw new Error("The Python eval case needs python3 or python on PATH, or PYTHON set");
	const cwd = root.join("home", "work");
	await Bun.write(path.join(cwd, NOTES_FILE), "the notes\n");
	const authStorage = await AuthStorage.create(root.join("parentauth.db"), { usageProviderResolver: () => undefined });
	cleanups.push(() => authStorage.close());
	authStorage.keys.setRuntime("mock", "test-key");
	await authStorage.credentials.set("anthropic", [
		{
			type: "oauth",
			access: "access-acc-live",
			refresh: "refresh-acc-live",
			expires: Date.now() + 3_600_000,
			accountId: "acc-live",
			email: "acc-live@example.com",
		},
	]);
	const modelRegistry = new ModelRegistry(authStorage, root.join("models.yml"));
	let sentFixtureCall = false;
	let sentFollowUp = false;
	const parentModel = createMockModel({
		id: "parent-model",
		handler: async context => {
			if (!(context.tools ?? []).some(tool => tool.name === "task")) return { content: ["label"] };
			if (
				options.followUpCall &&
				!sentFollowUp &&
				context.messages.some(message => message.role === "toolResult" && message.toolCallId === call.id)
			) {
				sentFollowUp = true;
				return { content: [await options.followUpCall()], stopReason: "toolUse" };
			}
			if (options.deferPrompt && sentFixtureCall) return { content: ["The ledger check is finished."] };
			if (context.messages.some(message => message.role === "toolResult")) {
				return { content: ["The worker could not read the notes."] };
			}
			sentFixtureCall = true;
			return { content: [call], stopReason: "toolUse" };
		},
	});
	// A worker given `SLOW_ITEM` answers only once its run is stopped. Its request resolved its key before the other
	// worker's first turn disables the login, which waits for it.
	const hasSlowItem = JSON.stringify(call.arguments).includes(SLOW_ITEM);
	const slowWorkerAsked = Promise.withResolvers<void>();
	const workerModel = createMockModel({
		provider: "anthropic",
		id: "mock-claude",
		handler: async context => {
			if (!(context.tools ?? []).some(tool => tool.name === "read")) return { content: ["label"] };
			if (options.workerReply) return { content: [await options.workerReply(JSON.stringify(context.messages))] };
			if (JSON.stringify(context.messages).includes(SLOW_ITEM)) {
				slowWorkerAsked.resolve();
				return { content: ["the slow notes"], delayMs: 3_600_000 };
			}
			if (!context.messages.some(message => message.role === "toolResult")) {
				if (hasSlowItem) await slowWorkerAsked.promise;
				for (const account of authStorage.oauth.accounts("anthropic")) {
					await authStorage.credentials.disable(account.credentialId, LOGIN_DISABLED_CAUSE);
				}
				return {
					content: [{ type: "toolCall", id: "call_read", name: "read", arguments: { path: NOTES_FILE } }],
					stopReason: "toolUse",
				};
			}
			return { content: ["the notes"] };
		},
	});
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(() => [parentModel, workerModel]);
	vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [WORKER], projectAgentsDir: null });
	const { session } = await createAgentSession({
		cwd,
		agentDir: path.join(root.join("home"), ".omp", "agent"),
		authStorage,
		modelRegistry,
		model: parentModel,
		sessionManager: SessionManager.create(cwd, root.join("parent-sessions"), options.sessionStorage),
		settings: Settings.isolated({
			"async.enabled": call.id.startsWith("call_agent"),
			"task.batch": true,
			"task.enableLsp": false,
			"task.completionProbe": false,
			"compaction.enabled": false,
			"retry.maxRetries": 2,
			"retry.baseDelayMs": 5_000,
			"retry.modelFallback": false,
			"todo.enabled": false,
			"todo.reminders": false,
			"advisor.enabled": false,
			"autolearn.enabled": false,
			"eval.py": python,
			"python.interpreter": interpreter,
			"eval.autoBackground.enabled": call.id === "call_agent_background_eval",
			"eval.autoBackground.thresholdMs": 1,
		}),
		toolNames:
			call.name !== "eval"
				? ["task"]
				: [
						"eval",
						"task",
						...(options.followUpCall ? ["wait", "write"] : []),
						...(call.id === "call_agent_tool_wait_eval" || String(call.arguments.code ?? "").includes("tool.wait")
							? ["wait"]
							: []),
						// A cell reads and kills a job through `proc://`, which the read and write tools serve.
						...(JSON.stringify(call.arguments).includes("proc://") ? ["read", "write"] : []),
					],
		spawns: "*",
		disableExtensionDiscovery: true,
		skills: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		rules: [],
		enableMCP: false,
		enableLsp: false,
		skipPythonPreflight: true,
	});
	cleanups.push(() => session.dispose());
	if (call.name === "eval") cleanups.push(() => disposeAllVmContexts());
	if (python) cleanups.push(() => disposeAllKernelSessions());
	if (options.beforePrompt) await options.beforePrompt(session);
	if (options.deferPrompt) return session;
	await session.prompt("Delegate reading the notes.");
	await session.waitForIdle();
	if (options.leaveJobsRunning) return session;
	// A backgrounded cell finishes as a job, and its result reaches the parent as a delivery.
	await Promise.allSettled((session.asyncJobManager?.getRunningJobs() ?? []).map(job => job.promise));
	await session.asyncJobManager?.drainDeliveries({ timeoutMs: 10_000 });
	await session.waitForIdle();
	return session;
}

/**
 * Ends the parent's process normally, then has a new process restore its session from the file: `parentFile`,
 * else the one the parent writes now.
 */
async function restoreInNewProcess(parent: AgentSession, parentFile = parent.sessionManager.getSessionFile()) {
	if (!parentFile) throw new Error("Expected a persisted parent session file");
	const parentText = parent.agent.state.messages
		.filter(message => message.role === "assistant")
		.flatMap(message => message.content.filter(part => part.type === "text").map(part => part.text));
	// A cell that moved to the background answers its call with the job marker (`details.async`).
	const backgrounded = parent.agent.state.messages.some(
		message =>
			message.role === "toolResult" &&
			message.toolName === "eval" &&
			(message.details as { async?: unknown } | undefined)?.async !== undefined,
	);
	await parent.dispose();
	await AgentLifecycleManager.global().dispose();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	const reopened = await SessionManager.open(parentFile, undefined, undefined, { suppressBreadcrumb: true });
	const parentEntries = reopened.getEntries();
	const leafId = reopened.getLeafId();
	await reopened.close();
	const manager = new AsyncJobManager({});
	cleanups.push(() => manager.dispose({ timeoutMs: 1000 }));
	attachTestResultOwner(manager, MAIN_AGENT_ID, (_id, _text, _job, receipt) => commitOffer(manager, receipt));
	vi.spyOn(executorModule, "runSubagentFollowUpTurn").mockImplementation(
		async options => ({ index: 0, id: options.id, exitCode: 0, output: "the notes" }) as SingleResult,
	);
	const outcome = await restoreSession({
		sessionManager: restoringSessionManager(parentFile, parentEntries, leafId),
		asyncJobManager: manager,
		settings: Settings.isolated(),
		restoreInterruptedTurn: vi.fn(async () => false),
	} as unknown as AgentSession);
	for (const id of outcome.subagents) await manager.getJob(id)?.promise;
	// What `--restore` could go on with: a subagent whose own transcript is restorable, and whether its turn ended on
	// its key (so `--restore` judges it by its parent's records, not as a cut-off turn).
	const subagents = Object.values(await collectSubSessions(parentFile)).map(sub => ({
		id: sub.agentId,
		restorableAlone: hasRestorableTurn(sub.entries),
		keyStranded: endsOnCredentialUnavailableTurn(sub.entries),
	}));
	return { backgrounded, outcome, parentText, parentEntries, subagents };
}

describe("omp --restore after the parent got its subagent's failed key turn and went on", () => {
	for (const [name, call] of Object.entries(DELEGATIONS)) {
		it(`leaves the subagent when the parent got the failure from ${name}`, async () => {
			const parent = await runParent(call);
			const { backgrounded, outcome, parentText, subagents } = await restoreInNewProcess(parent);
			expect(backgrounded).toBe(call.id === "call_agent_background_eval");
			expect(subagents).toEqual([{ id: expect.any(String), restorableAlone: true, keyStranded: true }]);
			expect(parentText).toContain("The worker could not read the notes.");
			expect(outcome.subagents).toEqual([]);
		}, 60_000);
	}
});

/** Cell lines that make the work pool "notes" of `WORKER`. */
const POOL_HEAD = `const pool = await workpool(${JSON.stringify(WORKER.name)}, { name: "notes" });`;
/**
 * Cell lines that wait until the pool's own job has settled, reading its `proc://` page (a read never takes a
 * job's result): its first line is `<id> [<type>] — <state> — …`.
 */
const WAIT_FOR_POOL_SETTLED = [
	'let state = (await read("proc://notes")).split("\\n")[0];',
	"while (/— (running|queued) —/.test(state)) {",
	"\tawait new Promise(resolve => setTimeout(resolve, 10));",
	'\tstate = (await read("proc://notes")).split("\\n")[0];',
	"}",
	"print(state);",
].join("\n");
/**
 * A cell's kill of the job `notes` through `proc://notes/kill`, with the bridged write tool. The prelude's `write()`
 * writes files only here: it rejects a protocol path that has no local root, such as `proc://`.
 */
const KILL_POOL = 'await tool.write({ path: "proc://notes/kill", content: "" });';

function killCall(code: string) {
	return { type: "toolCall" as const, id: "call_kill", name: "eval", arguments: { language: "js", code, timeout: 0 } };
}

function toolResultDetails(entries: readonly SessionEntry[], toolCallId: string): Record<string, unknown> | undefined {
	const entry = entries.find(
		candidate =>
			candidate.type === "message" &&
			candidate.message.role === "toolResult" &&
			candidate.message.toolCallId === toolCallId,
	);
	if (entry?.type !== "message" || entry.message.role !== "toolResult") return undefined;
	return entry.message.details as Record<string, unknown> | undefined;
}

describe("omp --restore after a cell killed its work pool through proc://<id>/kill", () => {
	it("leaves the worker of a settled pool the cell killed with tool.write, whose kill result handed over the pool's report", async () => {
		// If this regresses, the bridge records the handovers of a `task` and a `wait` call only: the kill takes the
		// settled pool's result, so no delivery follows, the eval result names no worker, and `--restore` relaunches
		// the worker whose failure the kill showed the cell.
		const cell = [
			POOL_HEAD,
			`await pool.push(${JSON.stringify(`Read ${NOTES_FILE} and report it.`)});`,
			WAIT_FOR_POOL_SETTLED,
			KILL_POOL,
		].join("\n");
		const parent = await runParent(killCall(cell));
		const { outcome, parentEntries, subagents } = await restoreInNewProcess(parent);

		expect(subagents).toEqual([{ id: expect.any(String), restorableAlone: true, keyStranded: true }]);
		expect(outcome.subagents).toEqual([]);
		// The pool had settled: the kill result's job report holds its worker's result, and the cell recorded it.
		expect(toolResultDetails(parentEntries, "call_kill")?.agentResults).toEqual(
			expect.arrayContaining([expect.objectContaining({ id: subagents[0]!.id })]),
		);
	}, 60_000);

	it("leaves a running pool's worker whose turn had already ended on its key: the kill records it discarded", async () => {
		// If this regresses, the kill stops the worker still running, but not the worker whose batch had already failed
		// on its key (its batch settled, so its cancel does nothing). The kill hands nothing over (the pool had not
		// drained) and the cancelled pool is never delivered, so `--restore` relaunches that worker for a pool the
		// parent killed.
		const cell = [
			POOL_HEAD,
			`await pool.push(${JSON.stringify(`Read ${NOTES_FILE} and report it.`)}, ${JSON.stringify(SLOW_ITEM)});`,
			"let status = await pool.status();",
			"while (status.items.failed === 0) {",
			"\tawait new Promise(resolve => setTimeout(resolve, 10));",
			"\tstatus = await pool.status();",
			"}",
			KILL_POOL,
			"print(JSON.stringify(status.items));",
		].join("\n");
		const parent = await runParent(killCall(cell));
		const { outcome, parentEntries, subagents } = await restoreInNewProcess(parent);

		const stranded = subagents.filter(subagent => subagent.keyStranded);
		expect(subagents).toHaveLength(2);
		expect(stranded).toEqual([{ id: expect.any(String), restorableAlone: true, keyStranded: true }]);
		expect(outcome.subagents).toEqual([]);
		const discarded = parentEntries.flatMap(entry =>
			entry.type === "custom" &&
			entry.customType === TASK_LAUNCH_DISCARDED_CUSTOM_TYPE &&
			isRecord(entry.data) &&
			typeof entry.data.agentId === "string"
				? [entry.data.agentId]
				: [],
		);
		expect(discarded.sort()).toEqual(subagents.map(subagent => subagent.id).sort());
	}, 60_000);
});

/**
 * A cell that makes the pool, pushes an item whose worker ends on its key and the slow item, and returns once the
 * first has failed: the pool still runs, with one worker stranded on its key and one waiting.
 */
const RUNNING_POOL_CELL = [
	POOL_HEAD,
	`await pool.push(${JSON.stringify(`Read ${NOTES_FILE} and report it.`)}, ${JSON.stringify(SLOW_ITEM)});`,
	"let status = await pool.status();",
	"while (status.items.failed === 0) {",
	"\tawait new Promise(resolve => setTimeout(resolve, 10));",
	"\tstatus = await pool.status();",
	"}",
	"print(JSON.stringify(status.items));",
].join("\n");

function poolCall() {
	return {
		type: "toolCall" as const,
		id: "call_pool",
		name: "eval",
		arguments: { language: "js", code: RUNNING_POOL_CELL, timeout: 0 },
	};
}

/** The subagent ids the entries record as discarded spawns. */
function discardedIds(entries: ReadonlyArray<{ type?: unknown; customType?: unknown; data?: unknown }>): string[] {
	return entries.flatMap(entry => readDiscardedLaunch(entry as SessionEntry) ?? []).sort();
}

/** The subagent ids a session file records as discarded spawns, read through a session manager. */
async function discardedIn(file: string): Promise<string[]> {
	const manager = await SessionManager.open(file, undefined, undefined, { suppressBreadcrumb: true });
	const ids = discardedIds(manager.getEntries());
	await manager.close();
	return ids;
}

/** The same, read straight from the file at once: no wait for an append still running. */
function discardedOnDisk(file: string): string[] {
	return discardedIds(
		readFileSync(file, "utf8")
			.split("\n")
			.filter(line => line.length > 0)
			.map(line => JSON.parse(line) as { type?: unknown; customType?: unknown; data?: unknown }),
	);
}

/** A file store whose reads wait 300 ms, so an append through it ends well after the call that started it. */
class SlowReadStorage extends FileSessionStorage {
	override async readText(sessionPath: string): Promise<string> {
		await Bun.sleep(300);
		return super.readText(sessionPath);
	}
}

/** Starts the parent with a running pool, one worker stranded on its key; returns it, its file and the pool's job. */
async function parentWithRunningPool(sessionStorage?: SessionStorage) {
	const parent = await runParent(poolCall(), { leaveJobsRunning: true, sessionStorage });
	const parentFile = parent.sessionManager.getSessionFile();
	if (!parentFile) throw new Error("Expected a persisted parent session file");
	const pool = parent.asyncJobManager?.getJob("notes");
	expect(pool?.status).toBe("running");
	return { parent, parentFile, pool };
}

/**
 * Another session on disk, next to `nextTo`, whose one entry is a user message, as another writer makes it: no
 * model or reminder entry comes before that message.
 */
async function anotherSession(cwd: string, nextTo: string): Promise<string> {
	const target = SessionManager.create(cwd, path.dirname(nextTo));
	target.appendMessage({ role: "user", content: "another session", timestamp: 1 });
	// A session with no assistant message is written only when asked.
	await target.ensureOnDisk();
	await target.flush();
	const targetFile = target.getSessionFile();
	await target.close();
	if (!targetFile) throw new Error("Expected the other session's file");
	return targetFile;
}

describe("omp --restore after the parent resumed another session while its work pool ran", () => {
	it("leaves the pool's key-stranded worker: the switch's stop records the discards in the pool's own session", async () => {
		// If this regresses, `switchSession` points the session's manager at the resumed file before it cancels the
		// session's jobs, so the stopped pool writes its discards there: the session it was made in keeps its worker's
		// spawn record and no discard, its `--restore` relaunches the worker that ended on its key, and the resumed
		// session gains records that are not its own. Its reads are slow, so only the pool's job waiting for the
		// discards it appends to its own file makes them be there when the job settles.
		const { parent, parentFile, pool } = await parentWithRunningPool(new SlowReadStorage());
		const targetFile = await anotherSession(parent.sessionManager.getCwd(), parentFile);

		expect(await parent.switchSession(targetFile)).toBe(true);
		await pool?.promise.catch(() => {});
		expect(discardedOnDisk(parentFile)).toHaveLength(2);
		expect(await discardedIn(targetFile)).toEqual([]);
		const { outcome, subagents } = await restoreInNewProcess(parent, parentFile);

		expect(subagents).toHaveLength(2);
		expect(subagents.filter(subagent => subagent.keyStranded)).toHaveLength(1);
		expect(await discardedIn(parentFile)).toEqual(subagents.map(subagent => subagent.id).sort());
		expect(outcome.subagents).toEqual([]);
	}, 60_000);

	it("keeps the discards on the branch it goes on with when it resumes the pool's session again at once", async () => {
		// If this regresses, the resume back loads the pool's session before the stop's discards are in it, and its
		// next entry follows the old last entry: the discards end up on a side branch `--restore` does not read.
		const { parent, parentFile, pool } = await parentWithRunningPool();
		const targetFile = await anotherSession(parent.sessionManager.getCwd(), parentFile);

		expect(await parent.switchSession(targetFile)).toBe(true);
		expect(await parent.switchSession(parentFile, { keepModel: true })).toBe(true);
		const checkpoint = parent.sessionManager.appendCustomEntry("after-resume", {});
		await parent.sessionManager.flush();
		await pool?.promise.catch(() => {});

		const reopened = await SessionManager.open(parentFile, undefined, undefined, { suppressBreadcrumb: true });
		const branch = reopened.getBranch();
		await reopened.close();
		const checkpointIndex = branch.findIndex(entry => entry.id === checkpoint);
		expect(checkpointIndex).toBeGreaterThanOrEqual(0);
		expect(discardedIds(branch.slice(0, checkpointIndex))).toHaveLength(2);
	}, 60_000);
});

describe("omp --restore after the parent forked or moved its session while its work pool ran", () => {
	it("leaves the worker in the fork the user goes on with: a later stop records the discards there", async () => {
		// If this regresses, the pool picks where to write by the file it was made in: after a whole-session fork, a
		// later stop writes the discards into the file before the fork, and the fork keeps the spawn records and no
		// discard, so its `--restore` relaunches the worker that ended on its key.
		const { parent, parentFile, pool } = await parentWithRunningPool();
		expect(await parent.fork()).toBe(true);
		const forkFile = parent.sessionManager.getSessionFile();
		if (!forkFile) throw new Error("Expected the fork's file");
		expect(forkFile).not.toBe(parentFile);

		expect(await parent.newSession()).toBe(true);
		await pool?.promise.catch(() => {});
		const { outcome, subagents } = await restoreInNewProcess(parent, forkFile);

		expect(subagents).toHaveLength(2);
		expect(subagents.filter(subagent => subagent.keyStranded)).toHaveLength(1);
		// Neither worker is relaunched: not the one stranded on its key, and not the one the fork copied mid-run,
		// whose copy reads as cut off.
		expect(outcome.subagents).toEqual([]);
		const ids = subagents.map(subagent => subagent.id).sort();
		expect(await discardedIn(forkFile)).toEqual(ids);
		expect(await discardedIn(parentFile)).toEqual(ids);
	}, 60_000);

	it("leaves the worker in the moved session: a later stop records the discards at its new path", async () => {
		// If this regresses, a stop after `/move` appends to the path the pool was made at, which the move emptied:
		// nothing is written, and the moved session's `--restore` relaunches the worker that ended on its key.
		const { parent, parentFile, pool } = await parentWithRunningPool();
		const movedCwd = root.join("home", "moved");
		await fs.mkdir(movedCwd, { recursive: true });
		await parent.moveSession(movedCwd, root.join("moved-sessions"));
		const movedFile = parent.sessionManager.getSessionFile();
		if (!movedFile) throw new Error("Expected the moved session's file");
		expect(movedFile).not.toBe(parentFile);

		expect(await parent.newSession()).toBe(true);
		await pool?.promise.catch(() => {});
		const { outcome, subagents } = await restoreInNewProcess(parent, movedFile);

		expect(subagents).toHaveLength(2);
		expect(subagents.filter(subagent => subagent.keyStranded)).toHaveLength(1);
		expect(outcome.subagents).toEqual([]);
		expect(await discardedIn(movedFile)).toEqual(subagents.map(subagent => subagent.id).sort());
	}, 60_000);
});

/** A user message after the pool's spawn records: the parent's second prompt, while the pool still runs. */
async function secondPromptEntryId(parent: AgentSession): Promise<string> {
	await parent.prompt("Say done.");
	await parent.waitForIdle();
	const entry = parent.sessionManager
		.getBranch()
		.findLast(candidate => candidate.type === "message" && candidate.message.role === "user");
	if (!entry) throw new Error("Expected the second prompt's entry");
	return entry.id;
}

/** The answer a /btw promotes into its branch. */
function btwAnswer(): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "A side answer." }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 1,
			output: 2,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 3,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

describe("omp --restore after the parent branched off its session from an entry while its work pool ran", () => {
	it("leaves the worker in the session a fork from an entry makes: the fork's stop records the discards there", async () => {
		// If this regresses, the fork cancels the session's jobs before it makes the new session: the stopped pool
		// writes its discards at the old session's leaf, and the fork copies the path up to the entry, the pool's spawn
		// records with it but not the discards, and the worker transcripts, so its `--restore` relaunches the worker
		// that ended on its key.
		const { parent, parentFile, pool } = await parentWithRunningPool();
		const entryId = await secondPromptEntryId(parent);
		expect(await parent.fork(entryId)).toBe(true);
		const newFile = parent.sessionManager.getSessionFile();
		if (!newFile) throw new Error("Expected the new session's file");
		expect(newFile).not.toBe(parentFile);
		await pool?.promise.catch(() => {});
		await parent.sessionManager.flush();
		const { outcome, subagents } = await restoreInNewProcess(parent, newFile);

		expect(subagents).toHaveLength(2);
		expect(subagents.filter(subagent => subagent.keyStranded)).toHaveLength(1);
		expect(outcome.subagents).toEqual([]);
		const ids = subagents.map(subagent => subagent.id).sort();
		expect(await discardedIn(newFile)).toEqual(ids);
		expect(await discardedIn(parentFile)).toEqual(ids);
	}, 60_000);

	it("records the discards in the session a branch from an entry makes, and in the one it left", async () => {
		// A branch copies the path up to the entry's parent, the pool's spawn records with it, but no worker
		// transcripts, so its own `--restore` has no worker to relaunch; the discards still go where the records are.
		const { parent, parentFile, pool } = await parentWithRunningPool();
		const entryId = await secondPromptEntryId(parent);
		expect((await parent.branch(entryId)).cancelled).toBe(false);
		const newFile = parent.sessionManager.getSessionFile();
		if (!newFile) throw new Error("Expected the new session's file");
		expect(newFile).not.toBe(parentFile);
		await pool?.promise.catch(() => {});
		await parent.sessionManager.flush();
		const { outcome, subagents } = await restoreInNewProcess(parent, parentFile);

		expect(outcome.subagents).toEqual([]);
		const ids = subagents.map(subagent => subagent.id).sort();
		expect(ids).toHaveLength(2);
		expect(await discardedIn(parentFile)).toEqual(ids);
		expect(await discardedIn(newFile)).toEqual(ids);
	}, 60_000);

	it("records the discards in the session a branch from its first entry, a user message, leaves for an empty one", async () => {
		// If this regresses, the session manager starts the empty session without recording the one it left: the
		// branch cancels the session's jobs only after that, the new session holds no spawn record, and the stopped
		// pool writes its discards nowhere, so the left session's `--restore` relaunches the worker that ended on its
		// key.
		// A session omp starts records its model, thinking level and date reminder before the first user message, so
		// the parent resumes a session another writer made, which starts with its user message, and runs the pool there.
		const parent = await runParent(poolCall(), {
			leaveJobsRunning: true,
			beforePrompt: async session => {
				const cwd = session.sessionManager.getCwd();
				const target = await anotherSession(cwd, root.join("parent-sessions", "placeholder.jsonl"));
				expect(await session.switchSession(target)).toBe(true);
			},
		});
		const sessionFile = parent.sessionManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected the resumed session's file");
		const pool = parent.asyncJobManager?.getJob("notes");
		expect(pool?.status).toBe("running");
		const firstPrompt = parent.sessionManager
			.getBranch()
			.find(entry => entry.type === "message" && entry.message.role === "user");
		if (!firstPrompt) throw new Error("Expected the first user message's entry");
		// The message is the root entry, so the branch takes the path that makes an empty session.
		expect(firstPrompt.parentId).toBeNull();
		expect((await parent.branch(firstPrompt.id)).cancelled).toBe(false);
		const newFile = parent.sessionManager.getSessionFile();
		if (!newFile) throw new Error("Expected the new session's file");
		expect(newFile).not.toBe(sessionFile);
		await pool?.promise.catch(() => {});
		await parent.sessionManager.flush();
		const { outcome, subagents } = await restoreInNewProcess(parent, sessionFile);

		expect(subagents).toHaveLength(2);
		expect(subagents.filter(subagent => subagent.keyStranded)).toHaveLength(1);
		expect(outcome.subagents).toEqual([]);
		expect(await discardedIn(sessionFile)).toEqual(subagents.map(subagent => subagent.id).sort());
		expect(await discardedIn(newFile)).toEqual([]);
	}, 60_000);

	it("promotes a /btw answer into a new session while the pool runs, and records the discards in both sessions", async () => {
		// If this regresses, the /btw branch cancels the session's jobs first: the stopped pool appends its discards at
		// the leaf the branch is pinned to, and the branch refuses with "session changed since /btw started".
		const { parent, parentFile, pool } = await parentWithRunningPool();
		const leafId = parent.sessionManager.getLeafId();
		if (!leafId) throw new Error("Expected a leaf");
		const result = await parent.branchFromBtw(
			"A side question?",
			btwAnswer(),
			leafId,
			parent.sessionManager.getSessionId(),
		);
		expect(result.cancelled).toBe(false);
		const newFile = result.sessionFile;
		if (!newFile) throw new Error("Expected the /btw session's file");
		expect(newFile).not.toBe(parentFile);
		await pool?.promise.catch(() => {});
		await parent.sessionManager.flush();
		const { outcome, subagents } = await restoreInNewProcess(parent, parentFile);

		expect(outcome.subagents).toEqual([]);
		const ids = subagents.map(subagent => subagent.id).sort();
		expect(ids).toHaveLength(2);
		expect(await discardedIn(parentFile)).toEqual(ids);
		expect(await discardedIn(newFile)).toEqual(ids);
	}, 60_000);
});

describe("omp --restore after the parent went through several sessions while its work pool ran", () => {
	/** Forks the whole live session and returns the fork's file. */
	async function forkWhole(parent: AgentSession, from: string): Promise<string> {
		expect(await parent.fork()).toBe(true);
		const forkFile = parent.sessionManager.getSessionFile();
		if (!forkFile || forkFile === from) throw new Error("Expected a new fork file");
		return forkFile;
	}

	it("records the discards in the pool's session and the fork it left, not in the session it resumed", async () => {
		// If this regresses, the stop reaches only the live session and the pool's own: the fork B the parent left for
		// another session D keeps the spawn records and no discard, and its `--restore` relaunches the worker.
		const { parent, parentFile, pool } = await parentWithRunningPool();
		const forkB = await forkWhole(parent, parentFile);
		const otherD = await anotherSession(parent.sessionManager.getCwd(), parentFile);
		expect(await parent.switchSession(otherD)).toBe(true);
		await pool?.promise.catch(() => {});
		const { outcome, subagents } = await restoreInNewProcess(parent, forkB);

		expect(outcome.subagents).toEqual([]);
		const ids = subagents.map(subagent => subagent.id).sort();
		expect(ids).toHaveLength(2);
		expect(await discardedIn(forkB)).toEqual(ids);
		expect(await discardedIn(parentFile)).toEqual(ids);
		expect(await discardedIn(otherD)).toEqual([]);
	}, 60_000);

	it("records the discards in every session it left since the pool was made: two forks, then a resume", async () => {
		// If this regresses, the manager remembers only the last session it left: the first fork B, left for the
		// second fork C, gets no discards.
		const { parent, parentFile, pool } = await parentWithRunningPool();
		const forkB = await forkWhole(parent, parentFile);
		const forkC = await forkWhole(parent, forkB);
		const otherD = await anotherSession(parent.sessionManager.getCwd(), parentFile);
		expect(await parent.switchSession(otherD)).toBe(true);
		await pool?.promise.catch(() => {});
		const { outcome, subagents } = await restoreInNewProcess(parent, forkB);

		expect(outcome.subagents).toEqual([]);
		const ids = subagents.map(subagent => subagent.id).sort();
		expect(ids).toHaveLength(2);
		for (const file of [parentFile, forkB, forkC]) expect(await discardedIn(file)).toEqual(ids);
		expect(await discardedIn(otherD)).toEqual([]);
	}, 60_000);

	it("records the discards at the moved session's new path after a move, a fork and a resume", async () => {
		// If this regresses, the stop looks for the pool's session at the path it had when the pool was made, which the
		// move emptied, and the fork that came after is the only left session remembered.
		const { parent, parentFile, pool } = await parentWithRunningPool();
		const movedCwd = root.join("home", "moved");
		await fs.mkdir(movedCwd, { recursive: true });
		await parent.moveSession(movedCwd, root.join("moved-sessions"));
		const movedFile = parent.sessionManager.getSessionFile();
		if (!movedFile || movedFile === parentFile) throw new Error("Expected the moved session's file");
		const forkB = await forkWhole(parent, movedFile);
		const otherD = await anotherSession(parent.sessionManager.getCwd(), forkB);
		expect(await parent.switchSession(otherD)).toBe(true);
		await pool?.promise.catch(() => {});
		const { outcome, subagents } = await restoreInNewProcess(parent, movedFile);

		expect(outcome.subagents).toEqual([]);
		const ids = subagents.map(subagent => subagent.id).sort();
		expect(ids).toHaveLength(2);
		expect(await discardedIn(movedFile)).toEqual(ids);
		expect(await discardedIn(forkB)).toEqual(ids);
	}, 60_000);

	it("does not try the session the parent left before the pool existed", async () => {
		// If this regresses, a stop also tries the never-written draft the parent left for the session the pool runs in,
		// and logs that it could not record its discards there.
		const warn = vi.spyOn(logger, "warn");
		const parent = await runParent(poolCall(), {
			leaveJobsRunning: true,
			beforePrompt: async session => {
				const cwd = session.sessionManager.getCwd();
				const target = await anotherSession(cwd, root.join("parent-sessions", "placeholder.jsonl"));
				expect(await session.switchSession(target)).toBe(true);
			},
		});
		const pool = parent.asyncJobManager?.getJob("notes");
		expect(pool?.status).toBe("running");
		expect(await parent.newSession()).toBe(true);
		await pool?.promise.catch(() => {});

		const poolWarnings = warn.mock.calls.filter(([message]) => String(message).startsWith("workpool:"));
		expect(poolWarnings).toEqual([]);
	}, 60_000);
});

const RECEIPT_REPLY = "The worker found the blue ledger.";
const RECEIPT_CELL_PRINT = "cell received: ";

type ReceiptLanguage = "js" | "py";

function receiptCell(language: ReceiptLanguage, js: string, py: string) {
	return {
		type: "toolCall" as const,
		id: `call_agent_receipt_${language}`,
		name: "eval",
		arguments: { language, code: language === "js" ? js : py, timeout: 0 },
	};
}

function receiptWaitCell(language: ReceiptLanguage, readStatusAfterWait = false) {
	const agent = JSON.stringify(WORKER.name);
	return receiptCell(
		language,
		[
			`const h = await agent("Check the ledger.", {agent: ${agent}, label: "Ledger"});`,
			`print(${JSON.stringify(RECEIPT_CELL_PRINT)} + await h.wait());`,
			...(readStatusAfterWait ? ["await h.status();"] : []),
		].join("\n"),
		[
			`h = agent("Check the ledger.", agent=${agent}, label="Ledger")`,
			`print(${JSON.stringify(RECEIPT_CELL_PRINT)} + h.wait())`,
			...(readStatusAfterWait ? ["h.status()"] : []),
		].join("\n"),
	);
}

function receiptMarkers(entries: readonly SessionEntry[], state: "owed" | "delivered") {
	return entries.filter(
		entry =>
			entry.type === "custom" &&
			entry.customType === "eval-agent-job" &&
			isRecord(entry.data) &&
			entry.data.state === state,
	);
}

function receiptPushes(entries: readonly SessionEntry[], text: string): SessionEntry[] {
	return entries.filter(
		entry =>
			entry.type === "custom_message" &&
			entry.customType === "async-result" &&
			JSON.stringify(entry.content).includes(text),
	);
}

function receiptOutput(entries: readonly SessionEntry[], toolCallId: string): string {
	const result = entries.find(
		entry =>
			entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === toolCallId,
	);
	return result?.type === "message" && result.message.role === "toolResult"
		? JSON.stringify(result.message.content)
		: "";
}

function receiptExposed(entries: readonly SessionEntry[], toolCallId: string, text: string): boolean {
	const output = receiptOutput(entries, toolCallId);
	return output.includes(RECEIPT_CELL_PRINT) && output.includes(text);
}

function holdHostReply(matches: (name: string, args: unknown) => boolean) {
	const entered = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	const realCall = toolBridge.callSessionTool;
	vi.spyOn(toolBridge, "callSessionTool").mockImplementation(async (name, args, options) => {
		const answer = await realCall(name, args, options);
		if (!matches(name, args)) return answer;
		entered.resolve();
		await released.promise;
		return answer;
	});
	return { entered: entered.promise, release: released.resolve };
}

async function reachDuringPrompt(gate: Promise<unknown>, prompt: Promise<boolean>, description: string) {
	await Promise.race([
		gate,
		prompt.then(() => {
			throw new Error(`Parent prompt finished before ${description}`);
		}),
	]);
}

describe("Eval result receipt through the real worker", () => {
	it.each(["js", "py"] as const)(
		"%s recovers a result whose completed wait reply never reached the worker",
		async language => {
			const cell = receiptWaitCell(language);
			const parent = await runParent(cell, { deferPrompt: true, workerReply: () => RECEIPT_REPLY });
			const reply = holdHostReply(name => name === "__wait__");
			const prompt = parent.prompt("Check the ledger.");
			let premature: SessionEntry[] = [];
			try {
				await reachDuringPrompt(reply.entered, prompt, "the completed wait reply reached transport");
				expect(receiptMarkers(parent.sessionManager.getBranch(), "owed")).toHaveLength(1);
				premature = receiptMarkers(parent.sessionManager.getBranch(), "delivered");
				const stop = parent.abort();
				await stop;
			} finally {
				reply.release();
				await prompt;
			}
			await parent.settleAsyncWork();
			await parent.sessionManager.flush();
			const entries = parent.sessionManager.getBranch();
			expect({
				prematureMarkers: premature.length,
				cellSawValue: receiptExposed(entries, cell.id, RECEIPT_REPLY),
				pushes: receiptPushes(entries, RECEIPT_REPLY).length,
			}).toEqual({ prematureMarkers: 0, cellSawValue: false, pushes: 1 });
		},
	);

	it.each(["js", "py"] as const)(
		"%s control: a worker interrupted after the wait returned leaves one marker and no push",
		async language => {
			const cell = receiptWaitCell(language, true);
			const parent = await runParent(cell, { deferPrompt: true, workerReply: () => RECEIPT_REPLY });
			// status() is a separate call the real prelude can make only after wait() returned.
			const reply = holdHostReply(name => name === "__status__");
			const prompt = parent.prompt("Check the ledger.");
			try {
				await reachDuringPrompt(reply.entered, prompt, "the worker called status after receiving the wait result");
				expect(receiptMarkers(parent.sessionManager.getBranch(), "delivered")).toHaveLength(1);
				await parent.abort();
			} finally {
				reply.release();
				await prompt;
			}
			await parent.settleAsyncWork();
			expect(receiptPushes(parent.sessionManager.getBranch(), RECEIPT_REPLY)).toEqual([]);
		},
	);

	it("py aborts after the provisional reply and before acceptance stages a marker", async () => {
		const cell = receiptWaitCell("py");
		const parent = await runParent(cell, { deferPrompt: true, workerReply: () => RECEIPT_REPLY });
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const realCall = toolBridge.callSessionTool;
		vi.spyOn(toolBridge, "callSessionTool").mockImplementation(async (name, args, options) => {
			if (name === "__accept__") {
				entered.resolve();
				await release.promise;
			}
			return realCall(name, args, options);
		});
		const prompt = parent.prompt("Check the ledger.");
		try {
			const active = await Promise.race([entered.promise.then(() => true), prompt.then(() => false)]);
			if (active) await parent.abort();
		} finally {
			release.resolve();
			await prompt;
		}
		await parent.settleAsyncWork();
		const entries = await readReceiptJournal(receiptFile(parent));
		expect(receiptMarkers(entries, "owed")).toHaveLength(1);
		expect({
			exposed: receiptExposed(entries, cell.id, RECEIPT_REPLY),
			markers: receiptMarkers(entries, "delivered").length,
			pushes: receiptPushes(entries, RECEIPT_REPLY).length,
		}).toEqual({ exposed: false, markers: 0, pushes: 1 });
	});
});

function receiptMultiWaitCell(language: ReceiptLanguage) {
	const agent = JSON.stringify(WORKER.name);
	return receiptCell(
		language,
		[
			`const a = await agent("Check the original ledger.", {agent: ${agent}, label: "Original"});`,
			`const b = await agent("Check the second ledger.", {agent: ${agent}, label: "Second"});`,
			'try { print("wait results: " + JSON.stringify(await wait([a, b]))); }',
			'catch { print("wait rejected"); }',
		].join("\n"),
		[
			`a = agent("Check the original ledger.", agent=${agent}, label="Original")`,
			`b = agent("Check the second ledger.", agent=${agent}, label="Second")`,
			"try:",
			'    print("wait results: " + repr(wait([a, b])))',
			"except RuntimeError:",
			'    print("wait rejected")',
		].join("\n"),
	);
}

describe("Eval result receipt across a reused job label", () => {
	it.each([
		{ language: "js", replacementOwner: MAIN_AGENT_ID },
		{ language: "py", replacementOwner: MAIN_AGENT_ID },
		{ language: "js", replacementOwner: "Sibling" },
	] as const)(
		"$language multi-handle wait cannot take a replacement owned by $replacementOwner",
		async ({ language, replacementOwner }) => {
			const cell = receiptMultiWaitCell(language);
			const original = Promise.withResolvers<string>();
			const second = Promise.withResolvers<string>();
			const parent = await runParent(cell, {
				deferPrompt: true,
				workerReply: messages =>
					messages.includes("Check the original ledger.") ? original.promise : second.promise,
			});
			const manager = parent.asyncJobManager;
			if (!manager) throw new Error("Expected the parent's job manager");
			const entered = Promise.withResolvers<void>();
			const realCall = toolBridge.callSessionTool;
			vi.spyOn(toolBridge, "callSessionTool").mockImplementation((name, args, options) => {
				const answer = realCall(name, args, options);
				// Both handles have been resolved by the time the bridge waits for their jobs.
				if (name === "__wait__") entered.resolve();
				return answer;
			});
			const replacement = "This private replacement ledger belongs to a different run.";
			const prompt = parent.prompt("Compare the two ledgers.");
			try {
				await reachDuringPrompt(entered.promise, prompt, "the multi-handle wait entered the host");
				const first = manager.getRunningJobs().find(job => job.id.includes("Original"));
				const other = manager.getRunningJobs().find(job => job.id.includes("Second"));
				if (!first || !other) throw new Error("Both real agent handles must start before id reuse");
				original.resolve(RECEIPT_REPLY);
				await first.promise;
				manager.evictCompletedJobs({ ownerId: MAIN_AGENT_ID });
				expect(manager.getJob(first.id)).toBeUndefined();
				expect(
					manager.publishCompleted(
						"task",
						"replacement",
						{ text: replacement },
						{
							id: first.id,
							ownerId: replacementOwner,
							agentId: `Replacement-${replacementOwner}`,
						},
					),
				).toBe(first.id);
				expect(manager.getJob(first.id)?.resultText).toBe(replacement);
				expect(manager.getJob(other.id)?.status).toBe("running");
			} finally {
				original.resolve(RECEIPT_REPLY);
				second.resolve("The second ledger was empty.");
				await prompt;
			}
			const entries = parent.sessionManager.getBranch();
			const output = receiptOutput(entries, cell.id);
			expect(output).not.toContain(replacement);
			expect(output).toMatch(/(?:wait rejected|The worker found the blue ledger\.)/);
			for (const entry of receiptMarkers(entries, "delivered")) {
				expect(JSON.stringify(entry)).not.toContain(`Replacement-${replacementOwner}`);
			}
		},
	);
});

function receiptFile(parent: AgentSession): string {
	const file = parent.sessionManager.getSessionFile();
	if (!file) throw new Error("The receipt test needs a persistent parent journal");
	return file;
}

async function readReceiptJournal(file: string): Promise<SessionEntry[]> {
	const records = Bun.JSONL.parse(await Bun.file(file).text()) as SessionEntry[];
	if (records.length < 2) throw new Error(`No entries in the parent journal at ${file}`);
	return records;
}

function disposeWithInjectedFailure(parent: AgentSession): Promise<void> {
	const disposal = parent.dispose();
	const repeat = disposal.catch(() => {});
	vi.spyOn(parent, "dispose").mockImplementation(() => repeat);
	return disposal;
}

async function restoreReceiptJournal(file: string): Promise<{ subagents: string[]; registrations: string[] }> {
	return (await runReceiptRestore(file)) as { subagents: string[]; registrations: string[] };
}

async function runReceiptRestore(...files: string[]): Promise<unknown> {
	const child = Bun.spawn(
		[process.execPath, path.join(import.meta.dir, "fixtures/eval-receipt-restore-process.ts"), ...files],
		{
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	try {
		const [out, error, status] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		if (status !== 0) throw new Error(`Fresh restore failed for ${files.join(", ")}: ${error}`);
		return JSON.parse(out);
	} finally {
		if (child.exitCode == null) child.kill();
	}
}

function expectSubmittedMarkerToBlockCompetingClaim(parent: AgentSession): void {
	const manager = parent.asyncJobManager;
	if (!manager) throw new Error("Expected the parent's async job manager");
	// The plain bases can run the same publication failure without holding an exact claim.
	if (typeof manager.getPendingResultMarkers !== "function") return;
	const owner = manager.getResultOwnerBinding(MAIN_AGENT_ID)?.owner;
	if (!owner) throw new Error("Expected the marker writer's owner");
	const pending = manager.getPendingResultMarkers(owner);
	expect(pending).toHaveLength(1);
	const { claim, writerFenced } = pending[0]!;
	expect(writerFenced).toBe(false);
	const competing = manager.claim(claim, "replacement eval receiver", owner)?.token;
	if (competing) manager.abandon(competing);
	expect(competing).toBeUndefined();
	expect(manager.isCurrentClaim(claim)).toBe(true);
}

class GatedEvalMarkerStorage extends FileSessionStorage {
	readonly entered = Promise.withResolvers<void>();
	readonly reply = Promise.withResolvers<void>();
	repairFailed = false;
	file: string | undefined;
	failRepair = false;
	land = false;
	#started = false;

	override openWriter(
		file: string,
		options?: { flags?: "a" | "w"; onError?: (err: Error) => void },
	): SessionStorageWriter {
		const writer = super.openWriter(file, options);
		return {
			append: async line => {
				if (
					file === this.file &&
					!this.#started &&
					receiptMarkers(Bun.JSONL.parse(line) as SessionEntry[], "delivered").length > 0
				) {
					this.#started = true;
					if (this.land) await writer.append(line);
					this.entered.resolve();
					await this.reply.promise;
					throw new Error("injected failure acknowledging the eval marker");
				}
				return writer.append(line);
			},
			flush: writer.flush.bind(writer),
			flushSync: writer.flushSync?.bind(writer),
			isOpen: writer.isOpen.bind(writer),
			close: writer.close.bind(writer),
			getError: writer.getError.bind(writer),
		};
	}

	override async writeTextAtomic(file: string, body: string, options?: WriteTextAtomicOptions): Promise<void> {
		if (file !== this.file) return await super.writeTextAtomic(file, body, options);
		const marker = receiptMarkers(Bun.JSONL.parse(body) as SessionEntry[], "delivered").length > 0;
		if (!this.#started && marker) {
			this.#started = true;
			if (this.land) await super.writeTextAtomic(file, body, options);
			this.entered.resolve();
			await this.reply.promise;
			throw new Error("injected failure acknowledging the eval marker");
		}
		if (this.#started && !marker && this.failRepair) {
			this.repairFailed = true;
			throw new Error("injected failure repairing the eval marker");
		}
		await super.writeTextAtomic(file, body, options);
	}
}

describe("Eval result receipt marker publication", () => {
	it("keeps an accepted key-stranded run settled across a final-close failure", async () => {
		const parent = await runParent(DELEGATIONS["an eval cell's agent() and wait()"], { deferPrompt: true });
		const started = Date.now();
		await parent.prompt("Check the ledger.");
		const ended = Date.now();
		await parent.settleAsyncWork();
		const file = receiptFile(parent);
		const close = parent.sessionManager.close.bind(parent.sessionManager);
		vi.spyOn(parent.sessionManager, "close").mockImplementationOnce(async () => {
			await close();
			throw new Error("injected final-close failure after writer release");
		});
		await expect(disposeWithInjectedFailure(parent)).rejects.toThrow(
			"injected final-close failure after writer release",
		);
		const entries = await readReceiptJournal(file);
		const [owed] = receiptMarkers(entries, "owed");
		const markers = receiptMarkers(entries, "delivered");
		const child = Object.values(await collectSubSessions(file)).find(run =>
			endsOnCredentialUnavailableTurn(run.entries),
		);
		expect(child).toBeDefined();
		expect(await restoreReceiptJournal(file)).toMatchObject({ subagents: [], registrations: [] });
		const childTurn = child?.entries.find(
			entry => entry.type === "message" && entry.message.role === "user" && entry.message.durableRunId !== undefined,
		);
		expect(childTurn).toMatchObject({ message: { durableRunId: owed?.id } });
		expect(receiptPushes(entries, "No API key")).toEqual([]);
		expect(markers).toEqual([
			expect.objectContaining({
				data: expect.objectContaining({
					durableRunId: owed?.id,
					agentId: child?.agentId,
					handedAt: expect.any(Number),
				}),
			}),
		]);
		const marker = markers[0];
		if (marker?.type !== "custom" || !isRecord(marker.data)) throw new Error("Expected the durable receipt data");
		expect(marker.data.handedAt).toBeGreaterThanOrEqual(started);
		expect(marker.data.handedAt).toBeLessThanOrEqual(ended);
	});

	it("withholds a real wait value when the append returns a marker id after seal", async () => {
		const cell = receiptWaitCell("js");
		const parent = await runParent(cell, { deferPrompt: true, workerReply: () => RECEIPT_REPLY });
		const file = receiptFile(parent);
		const journal = parent.sessionManager;
		const append = journal.appendCustomEntry.bind(journal);
		let returned: string | undefined;
		let inserted: boolean | undefined;
		vi.spyOn(journal, "appendCustomEntry").mockImplementation((kind, data) => {
			if (kind !== "eval-agent-job" || !isRecord(data) || data.state !== "delivered") return append(kind, data);
			journal.seal({ keepEntries: true });
			returned = append(kind, data);
			inserted = journal.getEntry(returned) !== undefined;
			return returned;
		});
		let output = "";
		parent.subscribe(event => {
			if (event.type === "tool_execution_end" && event.toolCallId === cell.id) output = JSON.stringify(event.result);
		});
		await parent.prompt("Check the ledger.");
		expect(typeof returned).toBe("string");
		expect(inserted).toBe(false);
		expect(receiptMarkers(await readReceiptJournal(file), "delivered")).toEqual([]);
		expect(output).not.toContain(RECEIPT_CELL_PRINT + RECEIPT_REPLY);
	});

	it("withholds a real wait value when the append returns an id without inserting the marker", async () => {
		const cell = receiptWaitCell("js");
		const parent = await runParent(cell, { deferPrompt: true, workerReply: () => RECEIPT_REPLY });
		const journal = parent.sessionManager;
		const append = journal.appendCustomEntry.bind(journal);
		const missingMarker = "0000abcd";
		let refused = false;
		vi.spyOn(journal, "appendCustomEntry").mockImplementation((kind, data) => {
			if (kind === "eval-agent-job" && isRecord(data) && data.state === "delivered") {
				refused = true;
				return missingMarker;
			}
			return append(kind, data);
		});
		await parent.prompt("Check the ledger.");
		await parent.settleAsyncWork();
		const entries = await readReceiptJournal(receiptFile(parent));
		expect(refused).toBe(true);
		expect(entries.some(entry => entry.id === missingMarker)).toBe(false);
		expect(receiptMarkers(entries, "delivered")).toEqual([]);
		expect(receiptExposed(entries, cell.id, RECEIPT_REPLY)).toBe(false);
		expect(receiptPushes(entries, RECEIPT_REPLY)).toHaveLength(1);
	});

	it("keeps a landed marker fenced against disposal until its rejected acknowledgement and repair settle", async () => {
		const storage = new GatedEvalMarkerStorage();
		storage.land = true;
		const cell = receiptWaitCell("js");
		const parent = await runParent(cell, {
			deferPrompt: true,
			workerReply: () => RECEIPT_REPLY,
			sessionStorage: storage,
		});
		const file = receiptFile(parent);
		storage.file = file;
		const seal = parent.sessionManager.seal.bind(parent.sessionManager);
		const disposalRequested = Promise.withResolvers<void>();
		const beginDispose = parent.beginDispose.bind(parent);
		vi.spyOn(parent, "beginDispose").mockImplementation(() => {
			beginDispose();
			disposalRequested.resolve();
		});
		vi.spyOn(parent.sessionManager, "seal").mockImplementation(options => {
			sealedBeforeOutcome = !releaseObserved;
			seal(options);
		});
		const prompt = parent.prompt("Check the ledger.");
		let close: Promise<unknown> | undefined;
		let releaseObserved = false;
		let sealedBeforeOutcome = false;
		try {
			const publication = await Promise.race([
				storage.entered.promise.then(() => "held"),
				prompt.then(() => "worker returned"),
			]);
			const durable = await readReceiptJournal(file);
			expect(receiptMarkers(durable, "delivered")).toHaveLength(1);
			expect(receiptExposed(durable, cell.id, RECEIPT_REPLY)).toBe(false);
			expect(publication).toBe("held");
			// The disposal request has entered the real teardown before the acknowledgement is rejected.
			close = disposeWithInjectedFailure(parent).catch(error => error);
			await disposalRequested.promise;
		} finally {
			releaseObserved = true;
			storage.reply.resolve();
			await prompt;
			await close;
		}
		expect(sealedBeforeOutcome).toBe(false);
		expect(receiptMarkers(await readReceiptJournal(file), "delivered")).toEqual([]);
	});

	it.each([false, true])(
		"withholds a wait value if marker acknowledgement and repair fail (landed=%s)",
		async land => {
			const storage = new GatedEvalMarkerStorage();
			storage.land = land;
			storage.failRepair = true;
			const cell = receiptWaitCell("js");
			const parent = await runParent(cell, { deferPrompt: true, sessionStorage: storage });
			const file = receiptFile(parent);
			storage.file = file;
			const openFile = Bun.file.bind(Bun);
			let repairReadbackFailures = 0;
			const failReadback = vi.spyOn(Bun, "file").mockImplementation(((...args: Parameters<typeof Bun.file>) => {
				const handle = openFile(...args);
				const target: unknown = args[0];
				if (target === file && storage.repairFailed && repairReadbackFailures === 0) {
					Object.defineProperty(handle, "stream", {
						value: () => {
							repairReadbackFailures++;
							throw new Error("injected failure reading back the eval marker repair");
						},
					});
				}
				return handle;
			}) as typeof Bun.file);
			const bridgeReturned = Promise.withResolvers<void>();
			const deliverReply = Promise.withResolvers<void>();
			const handleCall = toolBridge.callSessionTool;
			const hasAcceptance = typeof parent.asyncJobManager?.getPendingResultMarkers === "function";
			vi.spyOn(toolBridge, "callSessionTool").mockImplementation(async (name, args, options) => {
				try {
					return await handleCall(name, args, options);
				} finally {
					if (name === (hasAcceptance ? "__accept__" : "__wait__")) {
						bridgeReturned.resolve();
						await deliverReply.promise;
					}
				}
			});
			const prompt = parent.prompt("Check the ledger.");
			try {
				await reachDuringPrompt(storage.entered.promise, prompt, "the marker writer was held");
				expectSubmittedMarkerToBlockCompetingClaim(parent);
				expect(receiptMarkers(await readReceiptJournal(file), "delivered")).toHaveLength(land ? 1 : 0);
				storage.reply.resolve();
				await reachDuringPrompt(bridgeReturned.promise, prompt, "the marker gate returned after the failed repair");
				expectSubmittedMarkerToBlockCompetingClaim(parent);
				if (hasAcceptance) {
					expect(storage.repairFailed).toBe(true);
					expect(repairReadbackFailures).toBe(1);
				}
				parent.sessionManager.seal({ keepEntries: true });
			} finally {
				storage.reply.resolve();
				deliverReply.resolve();
				await prompt;
				failReadback.mockRestore();
			}
			const entries = await readReceiptJournal(file);
			expect(receiptExposed(entries, cell.id, "No API key")).toBe(false);
			expect(receiptMarkers(entries, "delivered")).toHaveLength(land ? 1 : 0);
			expect(receiptPushes(entries, "No API key")).toEqual([]);
			await disposeWithInjectedFailure(parent).catch(() => {});
			const saved = await readReceiptJournal(file);
			expect(receiptPushes(saved, "No API key")).toEqual([]);
			const children = Object.values(await collectSubSessions(file));
			const child = children.find(run => endsOnCredentialUnavailableTurn(run.entries));
			if (!child) throw new Error("Expected a credential-stranded child in the reopened journal");
			const registrations = land ? [] : [child.agentId];
			expect(await restoreReceiptJournal(file)).toMatchObject({ subagents: registrations, registrations });
		},
	);
});

describe("Eval result receipt before a conversation switch", () => {
	for (const workerReceivedReply of [false, true]) {
		const boundary = workerReceivedReply ? "before staging acceptance" : "before delivering the provisional reply";
		it(`keeps a completed reply private when switching wins ${boundary}`, async () => {
			const cell = receiptWaitCell("js");
			const parent = await runParent(cell, { deferPrompt: true });
			const outgoing = receiptFile(parent);
			const later = await anotherSession(parent.sessionManager.getCwd(), outgoing);
			const reached = Promise.withResolvers<string>();
			const release = Promise.withResolvers<void>();
			const call = toolBridge.callSessionTool;
			vi.spyOn(toolBridge, "callSessionTool").mockImplementation(async (name, args, options) => {
				if (workerReceivedReply && name === "__accept__") {
					reached.resolve(name);
					await release.promise;
				}
				const answer = await call(name, args, options);
				if (name === "__wait__" && (!workerReceivedReply || !isRecord(answer) || !("__ompEvalAccept" in answer))) {
					reached.resolve(name);
					await release.promise;
				}
				return answer;
			});
			const prompt = parent.prompt("Check the ledger.");
			let agentId = "";
			try {
				await reachDuringPrompt(reached.promise, prompt, "the runtime reached the switch boundary");
				if (workerReceivedReply && typeof parent.asyncJobManager?.getPendingResultMarkers === "function") {
					expect(await reached.promise).toBe("__accept__");
				}
				const branch = parent.sessionManager.getBranch();
				const [owed] = receiptMarkers(branch, "owed");
				const assistant = branch.findLast(entry => entry.type === "message" && entry.message.role === "assistant");
				if (
					owed?.type !== "custom" ||
					!isRecord(owed.data) ||
					typeof owed.data.agentId !== "string" ||
					assistant?.type !== "message" ||
					assistant.message.role !== "assistant"
				) {
					throw new Error("Expected the outgoing child's owed entry and its parent's tool call");
				}
				agentId = owed.data.agentId;
				expect(await parent.switchSession(later, { keepModel: true })).toBe(true);
				const targetOwed = parent.sessionManager.appendCustomEntry("eval-agent-job", { agentId, state: "owed" });
				await parent.sessionManager.flush();
				const unrelated = await SessionManager.open(
					path.join(later.slice(0, -6), `${agentId}.jsonl`),
					undefined,
					undefined,
					{
						parentSession: later,
						initialCwd: parent.sessionManager.getCwd(),
						suppressBreadcrumb: true,
					},
				);
				unrelated.appendSessionInit({
					systemPrompt: ["Separate ledger"],
					task: "Check a different ledger",
					tools: ["yield"],
				});
				unrelated.appendMessage({
					role: "user",
					content: "Check a different ledger",
					timestamp: Date.now(),
					attribution: "agent",
					durableRunId: targetOwed,
				});
				unrelated.appendMessage({
					...assistant.message,
					content: [],
					timestamp: Date.now(),
					stopReason: "error",
					errorMessage: "No API key for provider: anthropic",
					credentialUnavailable: true,
				});
				unrelated.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, {
					reason: "dispose",
					kind: "normal",
					recordedAt: new Date().toISOString(),
				});
				await unrelated.close();
			} finally {
				release.resolve();
				await prompt;
			}
			await parent.settleAsyncWork();
			await parent.sessionManager.flush();
			const laterEntries = await readReceiptJournal(later);
			expect(receiptMarkers(laterEntries, "owed")).toHaveLength(1);
			expect(await parent.switchSession(outgoing, { keepModel: true })).toBe(true);
			await parent.settleAsyncWork();
			await parent.sessionManager.flush();
			const outgoingEntries = await readReceiptJournal(outgoing);
			expect(receiptMarkers(outgoingEntries, "owed")).toHaveLength(1);
			expect({
				outgoingMarkers: receiptMarkers(outgoingEntries, "delivered").length,
				laterMarkers: receiptMarkers(laterEntries, "delivered").length,
				outgoingPushes: receiptPushes(outgoingEntries, "No API key").length,
				laterPushes: receiptPushes(laterEntries, "No API key").length,
				cellSawValue: receiptExposed(outgoingEntries, cell.id, "No API key"),
			}).toEqual({ outgoingMarkers: 0, laterMarkers: 0, outgoingPushes: 1, laterPushes: 0, cellSawValue: false });
			await parent.dispose();
			const sourceChild = (await collectSubSessions(outgoing))[agentId];
			expect(sourceChild && endsOnCredentialUnavailableTurn(sourceChild.entries)).toBe(true);
			const targetChild = (await collectSubSessions(later))[agentId];
			expect(targetChild && endsOnCredentialUnavailableTurn(targetChild.entries)).toBe(true);
			expect(await runReceiptRestore(outgoing, later)).toMatchObject([
				{ registrations: [] },
				{ subagents: [agentId], registrations: [agentId] },
			]);
		});
	}
});

describe("Eval result receipt through a workpool peek", () => {
	it.each([
		{ language: "js", disconnect: true },
		{ language: "py", disconnect: true },
		{ language: "js", disconnect: false },
		{ language: "py", disconnect: false },
	] as const)(
		"$language peek writes a worker marker only when acceptance reaches the host (disconnect=$disconnect)",
		async ({ language, disconnect }) => {
			const agent = JSON.stringify(WORKER.name);
			const item = JSON.stringify(`Read ${NOTES_FILE} and report it.`);
			const slow = JSON.stringify(SLOW_ITEM);
			const cell = receiptCell(
				language,
				[
					`const pool = await workpool(${agent}, {name: "receipt-notes"});`,
					`await pool.push(${item}, ${slow});`,
					'print("peek returned: " + JSON.stringify(await pool.peek()));',
				].join("\n"),
				[
					`pool = workpool(${agent}, name="receipt-notes")`,
					`pool.push(${item}, ${slow})`,
					'print("peek returned: " + repr(pool.peek()))',
				].join("\n"),
			);
			const parent = await runParent(cell, { deferPrompt: true });
			const manager = parent.asyncJobManager;
			if (!manager) throw new Error("Expected the parent pool's job manager");
			const batchRegistered = Promise.withResolvers<string>();
			const register = manager.register.bind(manager);
			vi.spyOn(manager, "register").mockImplementation((type, label, run, options) => {
				const id = register(type, label, run, options);
				if (options?.agentId) batchRegistered.resolve(id);
				return id;
			});
			const reached = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const realCall = toolBridge.callSessionTool;
			vi.spyOn(toolBridge, "callSessionTool").mockImplementation(async (name, args, options) => {
				if (name !== "__workpool__" || !isRecord(args) || args.op !== "peek") return realCall(name, args, options);
				const id = await batchRegistered.promise;
				await manager.getJob(id)?.promise;
				const reply = await realCall(name, args, options);
				reached.resolve();
				await release.promise;
				return reply;
			});
			const prompt = parent.prompt("Check the two ledgers.");
			try {
				await reachDuringPrompt(reached.promise, prompt, "a peek of the settled worker was ready");
				const batches = WorkPoolRegistry.global().get(MAIN_AGENT_ID, "receipt-notes")?.peek().batches;
				expect(batches?.filter(batch => batch.status === "failed")).toHaveLength(1);
				expect(batches?.some(batch => batch.status === "running")).toBe(true);
				if (disconnect) await parent.abort();
			} finally {
				release.resolve();
				await prompt;
			}
			const entries = parent.sessionManager.getBranch();
			expect(receiptMarkers(entries, "delivered")).toHaveLength(disconnect ? 0 : 1);
			expect(receiptOutput(entries, cell.id).includes("peek returned: ")).toBe(!disconnect);
			expect(receiptMarkers(entries, "owed")).toHaveLength(2);
		},
	);

	it("accepts the captured batch after the same worker starts a later owed batch", async () => {
		const agent = JSON.stringify(WORKER.name);
		const item = JSON.stringify(`Read ${NOTES_FILE} and report it.`);
		const cell = receiptCell(
			"js",
			[
				`const pool = await workpool(${agent}, {name: "late-peek"});`,
				`await pool.push(${item}, ${JSON.stringify(SLOW_ITEM)});`,
				'print("peek returned: " + JSON.stringify(await pool.peek()));',
			].join("\n"),
			"",
		);
		const parent = await runParent(cell, { deferPrompt: true });
		const manager = parent.asyncJobManager!;
		const first = Promise.withResolvers<string>();
		const next = Promise.withResolvers<string>();
		const register = manager.register.bind(manager);
		let firstId: string | undefined;
		let secondBatchRequested = false;
		vi.spyOn(manager, "register").mockImplementation((type, label, run, options) => {
			const id = register(type, label, run, options);
			if (options?.agentId) {
				if (secondBatchRequested) next.resolve(id);
				else if (!firstId) {
					firstId = id;
					first.resolve(id);
				}
			}
			return id;
		});
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const realCall = toolBridge.callSessionTool;
		vi.spyOn(toolBridge, "callSessionTool").mockImplementation(async (name, args, options) => {
			if (name !== "__workpool__" || !isRecord(args) || args.op !== "peek") return realCall(name, args, options);
			await manager.getJob(await first.promise)!.promise;
			const value = await realCall(name, args, options);
			entered.resolve();
			await release.promise;
			return value;
		});
		const prompt = parent.prompt("Check both ledgers.");
		const file = receiptFile(parent);
		let worker = "";
		try {
			await reachDuringPrompt(entered.promise, prompt, "the first batch's peek reply was ready");
			const pool = WorkPoolRegistry.global().get(MAIN_AGENT_ID, "late-peek")!;
			worker = pool.batches.find(batch => batch.jobId === firstId)!.agentId;
			secondBatchRequested = true;
			pool.push(["Check the later ledger."], cell.id);
			const job = manager.getJob(await next.promise)!;
			expect(job.agentId).toBe(worker);
			await job.promise;
			expect(
				receiptMarkers(parent.sessionManager.getBranch(), "owed").filter(
					entry => entry.type === "custom" && isRecord(entry.data) && entry.data.agentId === worker,
				),
			).toHaveLength(2);
		} finally {
			release.resolve();
			await prompt;
		}
		await parent.dispose({ ownedJobsEnd: "shutdown" });
		const entries = await readReceiptJournal(file);
		const owed = receiptMarkers(entries, "owed").filter(
			entry => entry.type === "custom" && isRecord(entry.data) && entry.data.agentId === worker,
		);
		expect(receiptMarkers(entries, "delivered")).toEqual([
			expect.objectContaining({ data: expect.objectContaining({ agentId: worker, durableRunId: owed[0]?.id }) }),
		]);
		expect(receiptOutput(entries, cell.id)).toContain("peek returned: ");
		const restored = await restoreReceiptJournal(file);
		expect(restored.registrations).toContain(worker);
		expect(receiptPushes(entries, "No API key")).toEqual([]);
	});
});

describe("Eval result receipt in an ordinary result entry", () => {
	it.each([
		{ method: "wait", aggregate: false },
		{ method: "kill", aggregate: false },
		{ method: "push", aggregate: false },
		{ method: "wait", aggregate: true },
		{ method: "kill", aggregate: true },
		{ method: "push", aggregate: true },
	] as const)(
		"$method restores with the exact owed id on the published result (aggregate=$aggregate)",
		async ({ method, aggregate }) => {
			const agent = JSON.stringify(WORKER.name);
			const cell = receiptCell(
				"js",
				aggregate
					? `const p = await workpool(${agent}, {name: "receipt-aggregate"}); await p.push("Inspect the ledger.");`
					: `await agent("Inspect the ledger.", {agent: ${agent}, label: "Ledger"});`,
				"",
			);
			const delivered = Promise.withResolvers<void>();
			const ownedJob = Promise.withResolvers<string>();
			const followUpId = "call_ordinary_receipt";
			const parent: AgentSession = await runParent(cell, {
				deferPrompt: true,
				...(method === "push"
					? {}
					: {
							followUpCall: async () => {
								const id = await ownedJob.promise;
								const job = parent.asyncJobManager?.getJob(id);
								if (!job) throw new Error("Expected the real job the eval cell started");
								await job.promise;
								return method === "wait"
									? { type: "toolCall", id: followUpId, name: "wait", arguments: {} }
									: {
											type: "toolCall",
											id: followUpId,
											name: "write",
											arguments: { path: `proc://${id}/kill`, content: "" },
										};
							},
						}),
			});
			const manager = parent.asyncJobManager;
			if (!manager) throw new Error("Expected the owner's async job manager");
			const register = manager.register.bind(manager);
			vi.spyOn(manager, "register").mockImplementation((type, label, run, options) => {
				const id = register(type, label, run, options);
				if (aggregate ? options?.id === "receipt-aggregate" : options?.agentId !== undefined) ownedJob.resolve(id);
				return id;
			});
			if (method !== "push") {
				const enqueue = parent.yieldQueue.enqueueWithReceipt.bind(parent.yieldQueue);
				vi.spyOn(parent.yieldQueue, "enqueueWithReceipt").mockImplementation(async (kind, entry) => {
					if (kind === "async-result") await delivered.promise;
					return await enqueue(kind, entry);
				});
			}
			try {
				await parent.prompt("Inspect the ledger.");
			} finally {
				delivered.resolve();
			}
			await parent.settleAsyncWork();
			const file = receiptFile(parent);
			await parent.dispose();
			const entries = await readReceiptJournal(file);
			const owed = receiptMarkers(entries, "owed");
			expect(owed).toHaveLength(1);
			expect(receiptMarkers(entries, "delivered")).toEqual([]);
			const pushes = entries.filter(entry => entry.type === "custom_message" && entry.customType === "async-result");
			expect(pushes).toHaveLength(method === "push" ? 1 : 0);
			const child = Object.values(await collectSubSessions(file)).find(run =>
				endsOnCredentialUnavailableTurn(run.entries),
			);
			if (!child) throw new Error("The actual eval child must have reached a recoverable credential failure");
			expect(await restoreReceiptJournal(file)).toMatchObject({ subagents: [], registrations: [] });
			const details =
				method === "push" && pushes[0]?.type === "custom_message"
					? pushes[0].details
					: toolResultDetails(entries, followUpId);
			expect(details).toBeDefined();
			expect(JSON.stringify(details)).toContain(`"durableRunId":${JSON.stringify(owed[0]!.id)}`);
		},
	);
});

describe("a nested eval wait publishes its whole reply", () => {
	it.each([false, true])("accepts all claims together when the second claim is revoked=%s", async revokeSecond => {
		const prefix = "nested received: ";
		const cell = receiptCell("js", `print(${JSON.stringify(prefix)} + JSON.stringify(await tool.wait({})));`, "");
		const parent = await runParent(cell, { deferPrompt: true });
		const journal = parent.sessionManager;
		const manager = parent.asyncJobManager!;
		const ownerId = parent.getAgentId()!;
		const queue = parent.yieldQueue;
		const enqueue = queue.enqueueWithReceipt.bind(queue);
		const releasePushes = Promise.withResolvers<void>();
		vi.spyOn(queue, "enqueueWithReceipt").mockImplementation(async (kind, entry) => {
			if (kind === "async-result") await releasePushes.promise;
			return enqueue(kind, entry);
		});
		const labels = ["nested-first-734", "nested-second-516"];
		const owedIds = labels.map(label => {
			const owed = journal.appendCustomEntry("eval-agent-job", { state: "owed", agentId: label });
			const id = manager.publishCompleted(
				"task",
				label,
				{ text: label },
				{ ownerId, agentId: label, durableRunId: owed },
			);
			expect(manager.getJob(id)?.resultText).toBe(label);
			return owed;
		});
		let attemptedBatch = 0;
		if (typeof manager.markClaimsSubmitted === "function") {
			const submit = manager.markClaimsSubmitted.bind(manager);
			vi.spyOn(manager, "markClaimsSubmitted").mockImplementation((claims, markerEntryId) => {
				attemptedBatch = claims.length;
				if (revokeSecond && claims[1]) expect(manager.abandon(claims[1])).toBe(true);
				return submit(claims, markerEntryId);
			});
		}
		try {
			await parent.prompt("Collect both reports.");
		} finally {
			releasePushes.resolve();
		}
		await parent.settleAsyncWork();
		const file = receiptFile(parent);
		await parent.dispose();
		const entries = await readReceiptJournal(file);
		const output = receiptOutput(entries, cell.id);
		const markers = receiptMarkers(entries, "delivered");
		if (revokeSecond) {
			expect({
				payloads: labels.filter(label => output.includes(label)),
				markers: markers.length,
				pushes: labels.map(label => receiptPushes(entries, label).length),
			}).toEqual({ payloads: [], markers: 0, pushes: [1, 1] });
			const blocks = JSON.parse(output || "[]") as Array<{ type: string; text?: string }>;
			const printed = blocks.find(block => block.type === "text" && block.text?.startsWith(prefix))?.text;
			if (printed === undefined) throw new Error(`The nested wait did not return a value: ${output}`);
			expect(JSON.parse(printed.slice(prefix.length))).toMatch(/pending delivery/i);
		} else {
			expect(output).toContain(prefix);
			for (const label of labels) {
				expect(output).toContain(label);
				expect(receiptPushes(entries, label)).toHaveLength(0);
			}
			expect(markers).toEqual([
				expect.objectContaining({
					data: expect.objectContaining({
						receipts: owedIds.map(durableRunId =>
							expect.objectContaining({
								handovers: [expect.objectContaining({ durableRunId })],
							}),
						),
					}),
				}),
			]);
		}
		expect(attemptedBatch).toBe(2);
	});
});

describe("Eval result receipt after refusal or publisher supersession", () => {
	it("recovers a private wait result after the landed marker is rolled back", async () => {
		const storage = new GatedEvalMarkerStorage();
		storage.land = true;
		const cell = receiptWaitCell("js");
		const parent = await runParent(cell, {
			deferPrompt: true,
			workerReply: () => RECEIPT_REPLY,
			sessionStorage: storage,
		});
		const file = receiptFile(parent);
		storage.file = file;
		const prompt = parent.prompt("Check the ledger.");
		try {
			await Promise.race([storage.entered.promise, prompt]);
			expect(receiptMarkers(await readReceiptJournal(file), "delivered")).toHaveLength(1);
		} finally {
			storage.reply.resolve();
			await prompt;
		}
		await parent.settleAsyncWork();
		await parent.sessionManager.flush();
		const entries = await readReceiptJournal(file);
		expect({
			cellSawValue: receiptExposed(entries, cell.id, RECEIPT_REPLY),
			markers: receiptMarkers(entries, "delivered").length,
			pushes: receiptPushes(entries, RECEIPT_REPLY).length,
		}).toEqual({ cellSawValue: false, markers: 0, pushes: 1 });
	});

	it.each([true, false])(
		"restores using the captured journal after a superseded publisher fails (landed=%s)",
		async land => {
			const storage = new GatedEvalMarkerStorage();
			storage.land = land;
			const cell = DELEGATIONS["an eval cell's agent() and wait()"];
			const parent = await runParent(cell, { deferPrompt: true, sessionStorage: storage });
			const file = receiptFile(parent);
			storage.file = file;
			const prompt = parent.prompt("Check the ledger.");
			try {
				const markerHeld = await Promise.race([storage.entered.promise.then(() => true), prompt.then(() => false)]);
				if (markerHeld) {
					parent.sessionManager.seal({ keepEntries: true });
					expectSubmittedMarkerToBlockCompetingClaim(parent);
				}
			} finally {
				storage.reply.resolve();
				await prompt;
			}
			await disposeWithInjectedFailure(parent).catch(() => {});
			const entries = await readReceiptJournal(file);
			expect(receiptPushes(entries, "No API key")).toEqual([]);
			const children = Object.values(await collectSubSessions(file));
			const child = children.find(run => endsOnCredentialUnavailableTurn(run.entries));
			if (!child) throw new Error("The real worker must be eligible for restore before considering a parent marker");
			const receipt = toolResultDetails(entries, cell.id);
			const restored = await restoreReceiptJournal(file);
			expect({
				workerReportedAcceptance: Array.isArray(receipt?.agentResults) && receipt.agentResults.length > 0,
				markers: receiptMarkers(entries, "delivered").length,
				relaunched: restored.registrations,
			}).toEqual({
				workerReportedAcceptance: false,
				markers: land ? 1 : 0,
				relaunched: land ? [] : [child.agentId],
			});
		},
	);
});

describe("Eval result receipt with a suffixed agent job", () => {
	it.each(["js", "py"] as const)(
		"%s waits on the job id returned by register when the requested id is occupied",
		async language => {
			const cell = receiptWaitCell(language);
			const parent = await runParent(cell, { deferPrompt: true, workerReply: () => RECEIPT_REPLY });
			const manager = parent.asyncJobManager;
			if (!manager) throw new Error("Expected the parent's async job manager");
			const register = manager.register.bind(manager);
			const occupiedPayload = "The unrelated job produced this value.";
			let occupiedId: string | undefined;
			let registeredId: string | undefined;
			vi.spyOn(manager, "register").mockImplementation((type, label, run, options) => {
				if (type !== "task" || !options?.agentId || !options.id) return register(type, label, run, options);
				occupiedId = manager.publishCompleted(
					"bash",
					"already running",
					{ text: occupiedPayload, silent: true },
					{
						id: options.id,
						ownerId: MAIN_AGENT_ID,
					},
				);
				registeredId = register(type, label, run, options);
				return registeredId;
			});
			await parent.prompt("Check the ledger.");
			if (!occupiedId || !registeredId) throw new Error("Expected a real collision on the requested job id");
			expect(registeredId).not.toBe(occupiedId);
			const output = receiptOutput(parent.sessionManager.getBranch(), cell.id);
			expect(output).toContain(RECEIPT_CELL_PRINT);
			expect(output).toContain(RECEIPT_REPLY);
		},
	);
});

it("Eval result receipt records a new handover when another conversation reuses both labels", async () => {
	const firstReply = "First journal received the blue ledger.";
	const laterReply = "Second journal received the red ledger.";
	const workerId = "ReceiptCacheWorker";
	const cell = receiptWaitCell("js");
	let answer = firstReply;
	const parent = await runParent(cell, { deferPrompt: true, workerReply: () => answer });
	const manager = parent.asyncJobManager;
	if (!manager) throw new Error("Expected the owner's async manager");
	const outgoing = receiptFile(parent);
	const later = await anotherSession(parent.sessionManager.getCwd(), outgoing);
	// Reuse the same real child address after releasing its first incarnation.
	vi.spyOn(structured, "reserveStructuredSubagentId").mockResolvedValue(workerId);
	await parent.prompt("Check the first ledger.");
	await parent.settleAsyncWork();
	const original = await readReceiptJournal(outgoing);
	expect(receiptExposed(original, cell.id, firstReply)).toBe(true);
	expect(receiptMarkers(original, "delivered")).toHaveLength(1);
	expect(manager.getJob(workerId)?.agentId).toBe(workerId);
	const originalChild = AgentRegistry.global().get(workerId)?.session;
	await originalChild?.dispose();
	if (AgentRegistry.global().get(workerId)) AgentRegistry.global().unregister(workerId);
	expect(await parent.switchSession(later, { keepModel: true })).toBe(true);
	expect(manager.getJob(workerId)).toBeUndefined();
	answer = laterReply;

	// Execute a second real cell with the same tools and journal manager. Hold the competing
	// push until this direct eval call has had a chance to take its result.
	const release = Promise.withResolvers<void>();
	const enqueue = parent.yieldQueue.enqueueWithReceipt.bind(parent.yieldQueue);
	vi.spyOn(parent.yieldQueue, "enqueueWithReceipt").mockImplementation(async (kind, entry) => {
		if (kind === "async-result") await release.promise;
		return await enqueue(kind, entry);
	});
	const evalTool = parent.getToolByName("eval");
	if (!evalTool) throw new Error("Expected a real eval tool on the resumed session");
	try {
		const result = await evalTool.execute("call_receipt_cache_later", cell.arguments);
		expect(JSON.stringify(result.content)).toContain(RECEIPT_CELL_PRINT);
		expect(JSON.stringify(result.content)).toContain(laterReply);
		expect(manager.getJob(workerId)?.agentId).toBe(workerId);
	} finally {
		release.resolve();
	}
	await parent.settleAsyncWork();
	await parent.sessionManager.flush();
	const replacement = await readReceiptJournal(later);
	expect(receiptMarkers(replacement, "owed")).toHaveLength(1);
	expect(receiptMarkers(replacement, "delivered")).toHaveLength(1);
	expect(receiptPushes(replacement, laterReply)).toEqual([]);
	expect(receiptMarkers(await readReceiptJournal(outgoing), "delivered")).toHaveLength(1);
});
