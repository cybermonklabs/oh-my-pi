/**
 * A subagent `omp --restore` relaunches goes on with its cut-off turn under the session's directory, as a new subagent
 * run does: a move of that directory refuses while the relaunched turn runs, and a relaunch that starts while a move
 * holds the session waits for the hold's end.
 */
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { SingleResult } from "@oh-my-pi/pi-tui/tools/task";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { recordSessionActivation } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { SessionManager, SessionMoveRefusedError } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { holdSubagentStarts } from "@oh-my-pi/pi-coding-agent/session/subagent-start-gate";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import { restoreSession } from "@oh-my-pi/pi-coding-agent/task/restore";
import { __resetDirsFromEnvForTests, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const AGENT_ID = "Restored";
const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;

let savedEnv: Record<string, string | undefined> = {};
let root: string;
let jobs: AsyncJobManager;
const opened: { close(): Promise<void> }[] = [];
const sessions: AgentSession[] = [];

function restoreEnvValue(key: string, value: string | undefined): void {
	if (value === undefined) {
		delete process.env[key];
		delete Bun.env[key];
		return;
	}
	process.env[key] = value;
	Bun.env[key] = value;
}

beforeEach(async () => {
	savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-restore-relaunch-move-"));
	const home = path.join(root, "home");
	await fs.mkdir(home, { recursive: true });
	restoreEnvValue("HOME", home);
	vi.spyOn(os, "homedir").mockReturnValue(home);
	setAgentDir(path.join(home, ".omp", "agent"));
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	jobs = new AsyncJobManager({ maxRunningJobs: 4 });
	AsyncJobManager.setInstance(jobs);
});

afterEach(async () => {
	for (const session of sessions.splice(0).reverse()) await session.dispose();
	for (const manager of opened.splice(0).reverse()) await manager.close();
	await AgentLifecycleManager.global().dispose();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	AsyncJobManager.setInstance(undefined);
	await jobs.dispose({ timeoutMs: 1_000 });
	vi.restoreAllMocks();
	for (const key of ENV_KEYS) restoreEnvValue(key, savedEnv[key]);
	__resetDirsFromEnvForTests();
	AgentStorage.close();
	await removeWithRetries(root);
});

function relaunchResult(id: string): SingleResult {
	return {
		index: 0,
		id,
		agent: "task",
		agentSource: "bundled",
		task: "report what notes.txt says",
		exitCode: 0,
		output: "ok",
		stderr: "",
		truncated: false,
		durationMs: 1,
		tokens: 0,
		requests: 1,
	};
}

/**
 * A session on disk whose subagent a crash cut off inside its `read` call, reopened as `--restore` reopens it, and
 * what `restoreSession` takes for it.
 */
async function sessionWithCutOffChild() {
	const cwd = path.join(root, "home", "work");
	await fs.mkdir(cwd, { recursive: true });
	const main = SessionManager.create(cwd, path.join(root, "sessions"));
	recordSessionActivation(main); // the run the child was cut off in starts
	main.appendMessage({ role: "user", content: "fan out", timestamp: Date.now() });
	const mainFile = main.getSessionFile();
	if (!mainFile) throw new Error("Expected a persisted session file");
	await main.ensureOnDisk();
	await main.close();
	const child = await SessionManager.open(
		path.join(mainFile.slice(0, -6), `${AGENT_ID}.jsonl`),
		undefined,
		undefined,
		{
			initialCwd: cwd,
			parentSession: mainFile,
			suppressBreadcrumb: true,
		},
	);
	child.appendSessionInit({
		systemPrompt: ["test"],
		task: "report what notes.txt says",
		tools: ["read"],
		agent: "task",
		resolvedModel: "mock/mock-model",
	});
	child.appendMessage({ role: "user", content: "report what notes.txt says", timestamp: Date.now() });
	child.appendMessage({
		role: "assistant",
		content: [{ type: "toolCall", id: "call_read", name: "read", arguments: { path: "notes.txt" } }],
		api: "mock",
		provider: "mock",
		model: "mock-model",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: Date.now(),
	});
	await child.close();

	const manager = await SessionManager.open(mainFile, undefined, undefined, {
		suppressBreadcrumb: true,
		throwIfMissing: true,
	});
	recordSessionActivation(manager); // the restoring process starts, as `main.ts` records it
	opened.push(manager);
	const settings = Settings.isolated({ "advisor.enabled": false });
	const restoring = {
		sessionManager: manager,
		asyncJobManager: jobs,
		settings,
		restoreInterruptedTurn: async () => false,
	} as unknown as AgentSession;
	return { manager, mainFile, restoring };
}

it("refuses /move while a subagent --restore relaunched goes on with its turn, then moves once that turn ended", async () => {
	const { manager, mainFile, restoring } = await sessionWithCutOffChild();
	const started = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	vi.spyOn(executorModule, "runSubagentFollowUpTurn").mockImplementation(async options => {
		started.resolve();
		await finish.promise;
		return relaunchResult(options.id);
	});
	const outcome = await restoreSession(restoring);
	await started.promise;
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("expected a bundled model");
	const session = new AgentSession({
		agent: new Agent({ initialState: { model, systemPrompt: ["test"], tools: [] } }),
		sessionManager: manager,
		settings: Settings.isolated(),
		modelRegistry: new ModelRegistry(createInMemoryAuthStorage(), path.join(root, "models.yml")),
	});
	sessions.push(session);
	const elsewhere = path.join(root, "home", "elsewhere");
	await fs.mkdir(elsewhere, { recursive: true });

	const error = await session.moveSession(elsewhere).then(
		() => undefined,
		(err: unknown) => err,
	);
	const whileRunning = { refused: error instanceof SessionMoveRefusedError, sessionFile: manager.getSessionFile() };
	finish.resolve();
	await jobs.getJob(AGENT_ID)?.promise;
	await session.moveSession(elsewhere);

	expect(outcome.subagents).toEqual([AGENT_ID]);
	expect(whileRunning).toEqual({ refused: true, sessionFile: mainFile });
	expect(manager.getCwd()).toBe(elsewhere);
});

it("starts a subagent --restore relaunches while a move holds the session only once the hold ends", async () => {
	const { manager, restoring } = await sessionWithCutOffChild();
	const started = Promise.withResolvers<void>();
	const relaunch = vi.spyOn(executorModule, "runSubagentFollowUpTurn").mockImplementation(async options => {
		started.resolve();
		return relaunchResult(options.id);
	});
	const release = holdSubagentStarts(manager);

	const outcome = await restoreSession(restoring);
	const startedDuringHold = relaunch.mock.calls.length;
	release();
	await started.promise;

	expect({ subagents: outcome.subagents, startedDuringHold, started: relaunch.mock.calls.length }).toEqual({
		subagents: [AGENT_ID],
		startedDuringHold: 0,
		started: 1,
	});
});

it("holds a relaunch that waited out a move to the journal --restore read when another session took its id meanwhile", async () => {
	// If this regresses, the relaunched turn runs in the other session's subagent, or publishes its result there.
	const { manager, mainFile, restoring } = await sessionWithCutOffChild();
	const started = Promise.withResolvers<{ expected?: string; artifacts?: string }>();
	vi.spyOn(executorModule, "runSubagentFollowUpTurn").mockImplementation(async options => {
		started.resolve({ expected: options.expectedSessionFile, artifacts: options.artifactsDir });
		return relaunchResult(options.id);
	});
	const release = holdSubagentStarts(manager);
	await restoreSession(restoring);
	const registry = AgentRegistry.global();
	registry.unregister(AGENT_ID);
	registry.register({
		id: AGENT_ID,
		displayName: AGENT_ID,
		kind: "sub",
		status: "parked",
		session: null,
		sessionFile: path.join(root, "other", `${AGENT_ID}.jsonl`),
	});
	release();

	const artifacts = mainFile.slice(0, -".jsonl".length);
	expect(await started.promise).toEqual({ expected: path.join(artifacts, `${AGENT_ID}.jsonl`), artifacts });
});
