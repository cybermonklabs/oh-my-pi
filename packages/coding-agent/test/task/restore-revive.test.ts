/**
 * `omp --restore` end to end for a subagent: a transcript a crash cut off mid tool
 * call is revived from disk, its cut-off call runs again, the agent answers, and the
 * parent receives the answer as the subagent's job.
 */
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { Effort } from "@oh-my-pi/pi-ai";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { AsyncJobManager, type AsyncJobRun } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import {
	ensurePersistedRoster,
	waitForPersistedRosterRefresh,
} from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { recordSessionActivation } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import { restoreSession } from "@oh-my-pi/pi-coding-agent/task/restore";
import { __resetDirsFromEnvForTests, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { restoringSessionManager } from "../helpers/restoring-session-manager";
import { commitOffer, resultOwner } from "../helpers/async-result-owner";

const AGENT_ID = "Restored";
const MOCK_API_SOURCE = "test/restore-revive";
const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;

let savedEnv: Record<string, string | undefined> = {};
let root: string;
let manager: AsyncJobManager;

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
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-restore-revive-"));
	const home = path.join(root, "home");
	await fs.mkdir(home, { recursive: true });
	restoreEnvValue("HOME", home);
	vi.spyOn(os, "homedir").mockReturnValue(home);
	setAgentDir(path.join(home, ".omp", "agent"));
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	registerMockApi(MOCK_API_SOURCE);
	manager = new AsyncJobManager({ maxRunningJobs: 4 });
	AsyncJobManager.setInstance(manager);
});

afterEach(async () => {
	await AgentLifecycleManager.global().dispose();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	AsyncJobManager.setInstance(undefined);
	await manager.dispose({ timeoutMs: 1_000 });
	unregisterCustomApis(MOCK_API_SOURCE);
	vi.restoreAllMocks();
	for (const key of ENV_KEYS) restoreEnvValue(key, savedEnv[key]);
	__resetDirsFromEnvForTests();
	AgentStorage.close();
	closeModelCache();
	await removeWithRetries(root);
});

const SPAWN_MODEL = "mock-model";
const HANDOFF_MODEL = "mock-handoff";

/** The mock carries no effort ladder; without one every configured effort clamps away. */
const thinking = { mode: "effort", efforts: [Effort.Medium, Effort.High] } as const;

/**
 * Writes a main session whose subagent died inside its `read` call (no tool result, no
 * exit record), restores the session, and returns the answer the parent received with
 * the `read` results and efforts each model saw when the cut-off call ran again.
 * `handoff` records a prewalk handoff to `high` effort before the cut-off call;
 * `fallback` follows that handoff with a retry fallback hop back to the spawn model.
 * `settings` go over the restoring process's settings. `rescanHeld` first runs the
 * child in this process and ends it, so the roster's background re-scan is what offers
 * it as parked again, and holds that re-scan while restore looks the child up.
 */
async function restoreInterruptedChild(
	options: {
		transcript?: "handoff" | "fallback";
		directory?: "launch" | "no-opt-in" | "independent";
		settings?: Readonly<Record<string, unknown>>;
		rescanHeld?: boolean;
	} = {},
) {
	const cwd = path.join(root, "home", "work");
	const launchCwd = path.join(root, "home", "launch");
	const childCwd = options.directory === "independent" ? path.join(root, "home", "child") : cwd;
	await fs.mkdir(cwd, { recursive: true });
	await Bun.write(
		path.join(childCwd, "notes.txt"),
		options.directory === "independent" ? "the independent child directory\n" : "the answer is 42\n",
	);
	if (options.directory) await Bun.write(path.join(launchCwd, "notes.txt"), "the launch directory\n");

	const main = SessionManager.create(cwd, path.join(root, "sessions"));
	recordSessionActivation(main); // the run the crash ends starts, as `main.ts` records it
	main.appendMessage({ role: "user", content: "fan out", timestamp: Date.now() });
	const mainFile = main.getSessionFile();
	if (!mainFile) throw new Error("Expected a persisted session file");
	await main.ensureOnDisk();
	await main.close();
	const childFile = path.join(mainFile.slice(0, -6), `${AGENT_ID}.jsonl`);
	const child = await SessionManager.open(childFile, undefined, undefined, {
		initialCwd: childCwd,
		parentSession: mainFile,
		suppressBreadcrumb: true,
	});
	const childId = child.getSessionId();
	child.appendSessionInit({
		systemPrompt: ["test"],
		task: "report what notes.txt says",
		tools: ["read"],
		agent: "task",
		resolvedModel: `mock/${SPAWN_MODEL}`,
	});
	child.appendMessage({ role: "user", content: "Keep this earlier project note.", timestamp: Date.now() });
	child.appendMessage({ role: "user", content: "report what notes.txt says", timestamp: Date.now() });
	if (options.transcript) {
		child.appendModelChange(`mock/${HANDOFF_MODEL}`, "prewalk");
		child.appendThinkingLevelChange(Effort.High, Effort.High);
	}
	if (options.transcript === "fallback") child.appendModelChange(`mock/${SPAWN_MODEL}`, "fallback");
	const servingModel = options.transcript === "handoff" ? HANDOFF_MODEL : SPAWN_MODEL;
	child.appendMessage({
		role: "assistant",
		content: [{ type: "toolCall", id: "call_read", name: "read", arguments: { path: "notes.txt" } }],
		api: "mock",
		provider: "mock",
		model: servingModel,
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

	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	const modelRegistry = new ModelRegistry(authStorage);
	const readResults: Record<string, string[]> = { [SPAWN_MODEL]: [], [HANDOFF_MODEL]: [] };
	const readEfforts: Record<string, (string | undefined)[]> = { [SPAWN_MODEL]: [], [HANDOFF_MODEL]: [] };
	let historySeen = false;
	const mocks = [SPAWN_MODEL, HANDOFF_MODEL].map(id =>
		Object.assign(
			createMockModel({
				id,
				reasoning: true,
				handler: (context, streamOptions) => {
					const last = context.messages.at(-1);
					if (last?.role !== "toolResult" || last.toolName !== "read") return { content: ["label"] };
					readResults[id]!.push(JSON.stringify(last.content));
					historySeen = context.messages.some(
						message =>
							message.role === "user" &&
							JSON.stringify(message.content).includes("Keep this earlier project note."),
					);
					readEfforts[id]!.push(streamOptions?.reasoning);
					return { content: [`restored: 42 (${id})`] };
				},
			}),
			{ thinking },
		),
	);
	const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [...mocks, ...catalogAvailable(kind)]);
	const settings = Settings.isolated({
		"task.agentIdleTtlMs": 0,
		"compaction.enabled": false,
		"retry.enabled": false,
		"todo.enabled": false,
		"todo.reminders": false,
		"advisor.enabled": false,
		modelRoles: { default: `mock/${SPAWN_MODEL}` },
		defaultThinkingLevel: Effort.Medium,
		...options.settings,
	});
	const reopenedMain = await SessionManager.open(mainFile, undefined, undefined, {
		suppressBreadcrumb: true,
		throwIfMissing: true,
	});
	if (options.directory) reopenedMain.setCwdWithoutRelocation(launchCwd);
	recordSessionActivation(reopenedMain); // the restoring process starts
	const session = {
		sessionManager: reopenedMain,
		asyncJobManager: manager,
		settings,
		effectiveExtensionRoots: { explicit: [], mode: "merge", configured: [], configuredLevel: "user" },
		preparedExtensions: undefined,
		restoreInterruptedTurn: async () => false,
	} as unknown as AgentSession;
	const context = {
		session,
		authStorage,
		modelRegistry,
		settings,
		enableLsp: false,
		resumeInCwd: options.directory === "launch" || options.directory === "independent",
	};
	AgentLifecycleManager.global().setPersistedSubagentReviverFactory(
		createPersistedSubagentReviverFactory(context),
		() => 0,
	);
	const delivered = Promise.withResolvers<string>();
	manager.registerDeliverySink(resultOwner(MAIN_AGENT_ID), (_jobId, text, _job, receipt) => {
		delivered.resolve(text);
		return commitOffer(manager, receipt);
	});

	let releaseRescan: (() => Promise<void>) | undefined;
	try {
		if (options.rescanHeld) releaseRescan = await holdRescanOfEndedChild(mainFile, childFile);
		const outcome = await restoreSession(session);
		expect(outcome.subagents).toEqual([AGENT_ID]);
		const text = await delivered.promise;
		const revivedManager = AgentRegistry.global().get(AGENT_ID)?.session?.sessionManager;
		expect(revivedManager?.getSessionFile()).toBe(childFile);
		expect(revivedManager?.getSessionId()).toBe(childId);
		return { delivered: text, readResults, readEfforts, historySeen };
	} finally {
		await releaseRescan?.();
		await reopenedMain.close();
		authStorage.close();
	}
}

/** End a local run, then hold the full roster scan before it can offer that journal again. */
async function holdRescanOfEndedChild(mainFile: string, childFile: string): Promise<() => Promise<void>> {
	const registry = AgentRegistry.global();
	const storage: SessionStorage = new FileSessionStorage();
	await ensurePersistedRoster(registry, mainFile, storage);
	expect(registry.get(AGENT_ID)?.status).toBe("parked");
	const running = await SessionManager.open(childFile, path.dirname(childFile), new FileSessionStorage(), {
		suppressBreadcrumb: true,
		throwIfMissing: true,
	});
	running.claimForWriting();
	const live = {
		isStreaming: false,
		deliverIrcMessage: async () => "injected" as const,
		emitIrcRelayObservation: () => {},
		dispose: async () => {},
	} as unknown as AgentSession;
	expect(registry.attachSession(AGENT_ID, live, childFile)).toBe(true);
	await ensurePersistedRoster(registry, mainFile, storage);
	await waitForPersistedRosterRefresh(registry);
	await running.close();
	expect(registry.unregister(AGENT_ID)).toBe(true);
	const started = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	storage.load = async ({ dirs }) => {
		if (!dirs?.includes(mainFile.slice(0, -6))) return;
		started.resolve();
		await gate.promise;
	};
	const scan = ensurePersistedRoster(registry, mainFile, storage).then(() => waitForPersistedRosterRefresh(registry));
	await started.promise;
	return async () => {
		gate.resolve();
		await scan;
	};
}

it("revives a subagent a crash cut off mid tool call, runs the call again, and delivers its answer to the parent", async () => {
	const { delivered, readResults } = await restoreInterruptedChild();

	expect(delivered).toContain(`restored: 42 (${SPAWN_MODEL})`);
	expect(readResults[SPAWN_MODEL]).toHaveLength(1);
	expect(readResults[SPAWN_MODEL]![0]).toContain("the answer is 42");
}, 20_000);

it("relaunches a cut-off subagent that ran here and ended without waiting for a held full roster scan", async () => {
	const { delivered } = await restoreInterruptedChild({ rescanHeld: true });

	expect(delivered).toContain(`restored: 42 (${SPAWN_MODEL})`);
}, 30_000);

it("does not start a queued restore turn after another journal takes its registry id", async () => {
	const expectedSessionFile = path.join(root, "original", `${AGENT_ID}.jsonl`);
	const replacementFile = path.join(root, "replacement", `${AGENT_ID}.jsonl`);
	AgentRegistry.global().register({
		id: AGENT_ID,
		displayName: AGENT_ID,
		kind: "sub",
		parentId: MAIN_AGENT_ID,
		status: "parked",
		session: null,
		sessionFile: replacementFile,
	});
	const revive = vi.fn(async () => undefined);
	AgentLifecycleManager.global().setPersistedSubagentReviverFactory(revive, () => 0);

	await expect(
		executorModule.runSubagentFollowUpTurn({
			id: AGENT_ID,
			agent: { name: AGENT_ID, description: "", systemPrompt: "test", source: "user" },
			message: "finish the original turn",
			storeMaskCwd: root,
			restore: true,
			expectedSessionFile,
		}),
	).rejects.toThrow("no longer names the journal selected by restore");
	expect(revive).not.toHaveBeenCalled();
});

it("does not start a queued restore turn after its selected generation is killed", async () => {
	const main = SessionManager.create(root, path.join(root, "sessions"));
	main.appendMessage({ role: "user", content: "fan out", timestamp: Date.now() });
	const file = main.getSessionFile()!;
	await main.close();
	const childFile = path.join(file.slice(0, -".jsonl".length), `${AGENT_ID}.jsonl`);
	const child = await SessionManager.open(childFile, undefined, undefined, {
		initialCwd: root,
		parentSession: file,
		suppressBreadcrumb: true,
	});
	child.appendSessionInit({ systemPrompt: ["test"], task: "finish the turn", tools: ["read"] });
	child.appendMessage({ role: "user", content: "finish the turn", timestamp: Date.now() });
	await child.close();
	let queued: AsyncJobRun | undefined;
	vi.spyOn(manager, "register").mockImplementation((_type, _label, run) => {
		queued = run;
		return AGENT_ID;
	});
	const revive = vi.fn(async () => undefined);
	const lifecycle = AgentLifecycleManager.global();
	lifecycle.setPersistedSubagentReviverFactory(revive, () => 0);
	const outcome = await restoreSession({
		sessionManager: restoringSessionManager(file, main.getEntries(), main.getLeafId()),
		asyncJobManager: manager,
		settings: Settings.isolated(),
		restoreInterruptedTurn: async () => false,
	} as unknown as AgentSession);
	expect(outcome.subagents).toEqual([AGENT_ID]);
	const ref = AgentRegistry.global().get(AGENT_ID);
	expect(ref?.sessionFile).toBe(childFile);
	expect(await lifecycle.release(AGENT_ID, ref, { tombstone: true })).toBe(true);
	expect(AgentRegistry.global().get(AGENT_ID)?.status).toBe("aborted");
	if (!queued) throw new Error("Expected restore to queue a follow-up turn");

	await expect(
		queued({
			jobId: AGENT_ID,
			signal: new AbortController().signal,
			reportProgress: async () => {},
			markRunning: () => {},
		}),
	).rejects.toThrow("no longer names the journal selected by restore");
	expect(revive).not.toHaveBeenCalled();
});

it.each([
	{ directory: "launch", expected: "the launch directory" },
	{ directory: "no-opt-in", expected: "the answer is 42" },
	{ directory: "independent", expected: "the independent child directory" },
] as const)(
	"replays a child's relative read in the $directory case",
	async ({ directory, expected }) => {
		const { readResults, historySeen } = await restoreInterruptedChild({ directory });
		expect(readResults[SPAWN_MODEL]).toHaveLength(1);
		expect(readResults[SPAWN_MODEL]![0]).toContain(expected);
		expect(historySeen).toBe(true);
	},
	20_000,
);

it("revives a subagent on the model and effort a prewalk handoff switched it to, not its spawn model", async () => {
	const { delivered, readResults, readEfforts } = await restoreInterruptedChild({ transcript: "handoff" });

	expect(delivered).toContain(`restored: 42 (${HANDOFF_MODEL})`);
	expect(readResults[HANDOFF_MODEL]).toHaveLength(1);
	expect(readResults[SPAWN_MODEL]).toEqual([]);
	expect(readEfforts[HANDOFF_MODEL]).toEqual([Effort.High]);
}, 20_000);

it("revives a subagent whose handoff target failed over on the spawn model, not the failed target", async () => {
	const { delivered, readResults } = await restoreInterruptedChild({ transcript: "fallback" });

	expect(delivered).toContain(`restored: 42 (${SPAWN_MODEL})`);
	expect(readResults[SPAWN_MODEL]).toHaveLength(1);
	expect(readResults[HANDOFF_MODEL]).toEqual([]);
}, 20_000);

it("omp --restore of a subagent whose record has no spawn spec runs its turn on the record's agent and the live wake limit", async () => {
	const followUp = vi.spyOn(executorModule, "runSubagentFollowUpTurn");
	const { delivered } = await restoreInterruptedChild({ settings: { "task.maxRuntimeMs": 60_000 } });

	expect(delivered).toContain(`restored: 42 (${SPAWN_MODEL})`);
	expect(followUp).toHaveBeenCalledTimes(1);
	const [turn] = followUp.mock.calls[0] ?? [];
	// The record's own agent name and prompt, with the runtime-neutral source and no spawn's description,
	// index or spawning tool call; the live wake limit.
	expect(turn?.agent).toEqual({ name: AGENT_ID, description: "", systemPrompt: "test", source: "user" });
	expect(turn?.description).toBeUndefined();
	expect(turn?.index ?? 0).toBe(0);
	expect(turn?.parentToolCallId).toBeUndefined();
	expect(turn?.maxRuntimeMs).toBe(60_000);
}, 20_000);
