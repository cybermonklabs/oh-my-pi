/**
 * `omp --restore` revives a subagent with an unfinished read. The model sees
 * the unknown outcome, chooses to read again, and delivers its answer to the parent.
 */
import { expect, it, setSystemTime, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Effort } from "@oh-my-pi/pi-ai";
import type { AsyncJobRun } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as persistedAgents from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { isLocalAgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { recordSessionActivation } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
<<<<<<< HEAD
import { restoreSession } from "@oh-my-pi/pi-coding-agent/task/restore";
import { buildWorkPoolOutputSchema } from "@oh-my-pi/pi-coding-agent/task/workpool-yield";
||||||| 571236a1085b
import { restoreSession } from "@oh-my-pi/pi-coding-agent/task/restore";
=======
import { type RestoreOptions, restoreSession } from "@oh-my-pi/pi-coding-agent/task/restore";
import { persistedSpawnSpec, spawnSpecFromSpawn } from "@oh-my-pi/pi-coding-agent/task/spawn-spec";
>>>>>>> 899836acd5f0
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { quietWorkerSettings, useMockWorkspace } from "../helpers/Ucodingagen10";

const AGENT_ID = "Restored";
const MOCK_API_SOURCE = "test/restore-revive";
const workspace = useMockWorkspace("omp-restore-revive-", MOCK_API_SOURCE, { jobs: true });

const SPAWN_MODEL = "mock-model";
const BACKGROUND_RESULT = "background job finished";
const OPERATOR_PROMPT = "operator asks for a status";
const HANDOFF_MODEL = "mock-handoff";

/** The mock carries no effort ladder; without one every configured effort clamps away. */
const thinking = { mode: "effort", efforts: [Effort.Medium, Effort.High] } as const;

/**
 * Writes a main session whose subagent died inside its `read` call (no tool result, no
 * exit record), restores the session, and returns the answer the parent received with
 * the `read` results and efforts each model saw when the model requested a fresh read, and
 * the id of every job the parent received once all settled.
 * `handoff` records a prewalk handoff to `high` effort before the cut-off call;
 * `fallback` follows that handoff with a retry fallback hop back to the spawn model.
 * `yields` gives the subagent the `yield` tool, which it answers with.
 * `pause` makes the revived subagent start a background job and end its turn, pausing
 * its run until the job's result arrives: `async-result` lets the result wake it,
 * `user-prompt` first has the operator prompt it and get a `yield` in that pause.
 * The job is an eval cell, which holds the run; `backgroundKind: "bash"` starts a bash
 * job, which passes to the parent (`task.pendingJobs: handoff`) instead.
<<<<<<< HEAD
 * `workPoolBatch` makes the subagent a workpool worker cut off in its second batch: its
 * spawn recorded the first batch's keyed schema, its last model call the second batch's
 * item, which it answers with a keyed `yield`.
||||||| 571236a1085b
=======
 * `settings` go over the restoring process's settings. `rescanHeld` first runs the
 * child in this process and ends it, so the roster's background re-scan is what offers
 * it as parked again, and holds that re-scan while restore looks the child up.
 * `rosterScanHeld` holds a full roster scan that started before restore, which
 * restore must not wait for.
>>>>>>> 899836acd5f0
 */
async function restoreInterruptedChild(
	options: {
		transcript?: "handoff" | "fallback";
		yields?: boolean;
		pause?: "async-result" | "user-prompt";
		backgroundKind?: "eval" | "bash";
<<<<<<< HEAD
		workPoolBatch?: boolean;
||||||| 571236a1085b
=======
		settings?: Readonly<Record<string, unknown>>;
		wakeLimit?: number;
		directory?: "launch" | "kept" | "no-opt-in" | "independent";
		rescanHeld?: boolean;
		rosterScanHeld?: boolean;
>>>>>>> 899836acd5f0
	} = {},
) {
	const background = Promise.withResolvers<string>();
	const paused = Promise.withResolvers<void>();
	const cwd = workspace.join("home", "work");
	const launchCwd = workspace.join("home", "launch");
	const childCwd = options.directory === "independent" ? workspace.join("home", "child") : cwd;
	await fs.mkdir(cwd, { recursive: true });
	await Bun.write(
		path.join(childCwd, "notes.txt"),
		options.directory === "independent" ? "the independent child directory\n" : "the answer is 42\n",
	);
	if (options.directory) await Bun.write(path.join(launchCwd, "notes.txt"), "the launch directory\n");

	// The process that spawned the subagent recorded its activation before the crash.
	setSystemTime(new Date("2026-10-09T00:00:00Z"));
	const main = SessionManager.create(cwd, workspace.join("sessions"));
	recordSessionActivation(main);
	setSystemTime();
	main.appendMessage({ role: "user", content: "fan out", timestamp: Date.now() });
	const mainFile = main.getSessionFile();
	if (!mainFile) throw new Error("Expected a persisted session file");
<<<<<<< HEAD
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
	const workPoolItem = { id: "pool#3", index: 1 };
||||||| 571236a1085b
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
=======
	const childFile = path.join(mainFile.slice(0, -6), `${AGENT_ID}.jsonl`);
	const child = await SessionManager.open(childFile, undefined, undefined, {
		initialCwd: childCwd,
		parentSession: mainFile,
		suppressBreadcrumb: true,
	});
	const childId = child.getSessionId();
>>>>>>> 899836acd5f0
	child.appendSessionInit({
		systemPrompt: ["test"],
		task: "report what notes.txt says",
		tools: options.yields || options.workPoolBatch ? ["read", "yield"] : ["read"],
		agent: "task",
		resolvedModel: `mock/${SPAWN_MODEL}`,
<<<<<<< HEAD
		...(options.workPoolBatch
			? {
					outputSchema: buildWorkPoolOutputSchema([{ id: "pool#1", index: 1 }]),
					outputSchemaMode: "strict" as const,
					workPoolYieldItems: [workPoolItem],
				}
			: {}),
||||||| 571236a1085b
=======
		...(options.wakeLimit === undefined
			? {}
			: {
					spawnSpec: persistedSpawnSpec(
						spawnSpecFromSpawn({
							options: { cwd, toolNames: ["read"], requireYieldTool: false, enableLsp: false, enableMCP: false },
							prompt: {
								id: AGENT_ID,
								agentSystemPrompt: "test",
								context: "",
								planReference: "",
								planReferencePath: "",
								worktree: "",
								cwd,
								structured: false,
								outputSchema: undefined,
								outputSchemaOverridesAgent: false,
								ircEnabled: false,
							},
							wake: {
								id: AGENT_ID,
								agent: { name: "task", description: "restored task", systemPrompt: "test", source: "bundled" },
								index: 7,
								description: "saved wake",
								parentToolCallId: "call_spawn",
								maxRuntimeMs: options.wakeLimit,
								storeMaskCwd: cwd,
							},
							model: `mock/${SPAWN_MODEL}`,
							prewalk: undefined,
							perCallModel: false,
							exclusiveRetryFallbackRole: undefined,
							keepTodo: false,
							settings: { layers: { global: {}, overrides: {}, derived: true }, rootThresholds: undefined },
							mountedToolNames: [],
							customTools: [],
							liveInputs: [],
						}),
					),
				}),
>>>>>>> 899836acd5f0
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
	recordSessionActivation(main);
	await main.ensureOnDisk();
	await main.close();
	const active = await SessionManager.open(mainFile);
	if (options.directory) {
		active.setCwdWithoutRelocation(launchCwd, options.directory === "kept" ? workspace.join("sessions") : undefined);
	}

	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	const modelRegistry = new ModelRegistry(authStorage);
	const readResults: Record<string, string[]> = { [SPAWN_MODEL]: [], [HANDOFF_MODEL]: [] };
	const readEfforts: Record<string, (string | undefined)[]> = { [SPAWN_MODEL]: [], [HANDOFF_MODEL]: [] };
	let historySeen = false;
	const requestedAgain: string[] = [];
	const mocks = [SPAWN_MODEL, HANDOFF_MODEL].map(id =>
		Object.assign(
			createMockModel({
				id,
				reasoning: true,
				handler: (context, streamOptions) => {
					const last = context.messages.at(-1);
					if (last?.role === "toolResult" && last.toolName === "yield") return { content: ["done"] };
					if (last?.role === "toolResult" && last.toolName === "read" && last.isError) {
						requestedAgain.push(last.toolCallId);
						return { content: [{ type: "toolCall", name: "read", arguments: { path: "notes.txt" } }] };
					}
					if (options.pause) {
						const seen = JSON.stringify(last);
						for (const [cue, data] of [
							[BACKGROUND_RESULT, "final answer"],
							[OPERATOR_PROMPT, "status for the operator"],
						]) {
							if (seen.includes(cue))
								return { content: [{ type: "toolCall", name: "yield", arguments: { data } }] };
						}
						if (last?.role === "toolResult" && last.toolName === "read") {
							workspace.manager.register(
								options.backgroundKind ?? "eval",
								"background",
								() => background.promise,
								{
									id: "background",
									ownerId: AGENT_ID,
								},
							);
							queueMicrotask(paused.resolve);
							return { content: ["waiting on a background job"] };
						}
					}
					if (last?.role !== "toolResult" || last.toolName !== "read") return { content: ["label"] };
					readResults[id]!.push(JSON.stringify(last.content));
					historySeen = context.messages.some(
						message =>
							message.role === "user" &&
							JSON.stringify(message.content).includes("Keep this earlier project note."),
					);
					readEfforts[id]!.push(streamOptions?.reasoning);
					const answer = `restored: 42 (${id})`;
					if (options.workPoolBatch) {
						return { content: [{ type: "toolCall", name: "yield", arguments: { key: 1, data: answer } }] };
					}
					if (options.yields) {
						return { content: [{ type: "toolCall", name: "yield", arguments: { data: answer } }] };
					}
					return { content: [answer] };
				},
			}),
			{ thinking },
		),
	);
	const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [...mocks, ...catalogAvailable(kind)]);
	const catalogAll = modelRegistry.getAll.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAll").mockImplementation(() => [...mocks, ...catalogAll()]);
	const settings = quietWorkerSettings({
		"todo.enabled": false,
		modelRoles: { default: `mock/${SPAWN_MODEL}` },
		defaultThinkingLevel: Effort.Medium,
		...options.settings,
	});
	const session = {
		sessionManager: active,
		asyncJobManager: workspace.manager,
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
	const deliveredIds: string[] = [];
	workspace.manager.registerDeliverySink(MAIN_AGENT_ID, (jobId, text) => {
		deliveredIds.push(jobId);
		delivered.resolve(text);
	});

	try {
		const restoreOptions = options.rescanHeld ? await holdRescanOfEndedChild(mainFile, childFile) : {};
		const outcome = options.rosterScanHeld
			? await restoreWithHeldRosterScan(session, mainFile)
			: await restoreSession(session, restoreOptions);
		expect(outcome.subagents).toEqual([AGENT_ID]);
		if (options.pause) {
			await paused.promise;
			const child = AgentRegistry.global().get(AGENT_ID)?.session;
			if (!child || !isLocalAgentSession(child)) throw new Error("Expected the revived subagent to be live here");
			await child.waitForIdle();
			if (options.pause === "user-prompt") {
				await child.prompt(OPERATOR_PROMPT);
				await child.waitForIdle();
			}
			// A bash job passes to the parent: the answer arrives while it still runs.
			if (options.backgroundKind !== "bash") background.resolve(BACKGROUND_RESULT);
		}
		const text = await delivered.promise;
		const revivedSession = AgentRegistry.global().get(AGENT_ID)?.session;
		const revivedManager =
			revivedSession && isLocalAgentSession(revivedSession) ? revivedSession.sessionManager : undefined;
		expect(revivedManager?.getSessionFile()).toBe(childFile);
		expect(revivedManager?.getSessionId()).toBe(childId);
		background.resolve(BACKGROUND_RESULT);
		await workspace.manager.waitForAll();
		await workspace.manager.drainDeliveries({ filter: { ownerId: MAIN_AGENT_ID }, timeoutMs: 5_000 });
		return { delivered: text, deliveredIds, readResults, readEfforts, historySeen, requestedAgain };
	} finally {
		await active.close();
		authStorage.close();
	}
}

/**
 * Runs the cut-off child in this process and ends it, as a revive that ran and ended
 * does, so its ref is gone until the roster's background re-scan offers it as parked
 * again. That re-scan is then held until restore has looked the child up: restore's
 * subagent collection refreshes the session storage first, the re-scan second, and
 * only restore's own lookup of the child, after the collection, lets it go on.
 */
async function holdRescanOfEndedChild(mainFile: string, childFile: string): Promise<RestoreOptions> {
	const registry = AgentRegistry.global();
	const storage: SessionStorage = new FileSessionStorage();
	await persistedAgents.ensurePersistedRoster(registry, mainFile, storage);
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
	await persistedAgents.ensurePersistedRoster(registry, mainFile, storage);
	await persistedAgents.waitForPersistedRosterRefresh(registry);
	await running.close();
	expect(registry.unregister(AGENT_ID)).toBe(true);
	const gate = Promise.withResolvers<void>();
	let loads = 0;
	storage.refresh = async () => {
		loads++;
		if (loads === 2) await gate.promise;
	};
	const get = registry.get.bind(registry);
	vi.spyOn(registry, "get").mockImplementation(id => {
		if (id === AGENT_ID && loads >= 1) setTimeout(() => gate.resolve(), 20);
		return get(id);
	});
	return { storage };
}

async function restoreWithHeldRosterScan(session: AgentSession, mainFile: string) {
	const registry = AgentRegistry.global();
	const storage: SessionStorage = new FileSessionStorage();
	const ensureRoster = persistedAgents.ensurePersistedRoster;
	await ensureRoster(registry, mainFile, storage);
	expect(registry.get(AGENT_ID)?.status).toBe("parked");
	expect(registry.unregister(AGENT_ID)).toBe(true);

	const started = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	storage.refresh = async () => {
		started.resolve();
		await gate.promise;
	};
	const scan = ensureRoster(registry, mainFile, storage);
	await started.promise;
	expect(registry.get(AGENT_ID)).toBeUndefined();
	const joined = Promise.withResolvers<never>();
	const ensure = vi.spyOn(persistedAgents, "ensurePersistedRoster").mockImplementation((...args) => {
		joined.reject(new Error("restore joined the held full roster scan"));
		return ensureRoster(...args);
	});
	const restored = restoreSession(session);
	try {
		return await Promise.race([restored, joined.promise]);
	} finally {
		ensure.mockRestore();
		gate.resolve();
		await scan;
		await restored;
	}
}

it("relaunches a cut-off subagent without waiting for a held full roster scan", async () => {
	const { delivered } = await restoreInterruptedChild({ rosterScanHeld: true });
	expect(delivered).toContain(`restored: 42 (${SPAWN_MODEL})`);
}, 20_000);

it("does not start a queued restore turn after another journal takes its registry id", async () => {
	const expectedSessionFile = workspace.join("original", `${AGENT_ID}.jsonl`);
	const replacementFile = workspace.join("replacement", `${AGENT_ID}.jsonl`);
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
	const options = {
		id: AGENT_ID,
		agent: { name: AGENT_ID, description: "", systemPrompt: "test", source: "user" as const },
		message: "finish the original turn",
		storeMaskCwd: workspace.join("home"),
		restore: true,
		expectedSessionFile,
	};
	await expect(executorModule.runSubagentFollowUpTurn(options)).rejects.toThrow(
		"no longer names the journal selected by restore",
	);
	expect(revive).not.toHaveBeenCalled();
});

it("does not drive a live session that writes another journal than the one restore selected", async () => {
	// A revive attaches its session under the ref's own file, whatever file that session writes, so the ref can name
	// the selected journal while its live session writes another. If this regresses, the queued restore turn
	// installs its contract on that session and drives it.
	const expectedSessionFile = workspace.join("original", `${AGENT_ID}.jsonl`);
	const setWorkPoolYieldItems = vi.fn(async () => {});
	const live = {
		isStreaming: false,
		sessionManager: { getSessionFile: () => workspace.join("replacement", `${AGENT_ID}.jsonl`) },
		setWorkPoolYieldItems,
		dispose: async () => {},
	} as unknown as AgentSession;
	AgentRegistry.global().register({
		id: AGENT_ID,
		displayName: AGENT_ID,
		kind: "sub",
		parentId: MAIN_AGENT_ID,
		status: "idle",
		session: live,
		sessionFile: expectedSessionFile,
	});
	const options = {
		id: AGENT_ID,
		agent: { name: AGENT_ID, description: "", systemPrompt: "test", source: "user" as const },
		message: "finish the original turn",
		storeMaskCwd: workspace.join("home"),
		restore: true,
		expectedSessionFile,
	};
	await expect(executorModule.runSubagentFollowUpTurn(options)).rejects.toThrow(
		"no longer runs the journal selected by restore",
	);
	expect(setWorkPoolYieldItems).not.toHaveBeenCalled();
});

it("does not start a queued restore turn after its selected generation is killed", async () => {
	const cwd = workspace.join("home");
	const main = SessionManager.create(cwd, workspace.join("sessions"));
	setSystemTime(new Date(Date.now() - 1));
	recordSessionActivation(main);
	setSystemTime();
	main.appendMessage({ role: "user", content: "fan out", timestamp: Date.now() });
	const file = main.getSessionFile()!;
	await main.ensureOnDisk();
	await main.close();
	const childFile = path.join(file.slice(0, -".jsonl".length), `${AGENT_ID}.jsonl`);
	const child = await SessionManager.open(childFile, undefined, undefined, {
		initialCwd: cwd,
		parentSession: file,
		suppressBreadcrumb: true,
	});
	child.appendSessionInit({ systemPrompt: ["test"], task: "finish the turn", tools: ["read"] });
	child.appendMessage({ role: "user", content: "finish the turn", timestamp: Date.now() });
	await child.close();
	let queued: AsyncJobRun | undefined;
	vi.spyOn(workspace.manager, "register").mockImplementation((_type, _label, run) => {
		queued = run;
		return AGENT_ID;
	});
	const revive = vi.fn(async () => undefined);
	const lifecycle = AgentLifecycleManager.global();
	lifecycle.setPersistedSubagentReviverFactory(revive, () => 0);
	const active = await SessionManager.open(file);
	recordSessionActivation(active);
	try {
		const outcome = await restoreSession({
			sessionManager: active,
			asyncJobManager: workspace.manager,
			settings: quietWorkerSettings({}),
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
	} finally {
		await active.close();
	}
});

it("revives a subagent a crash cut off mid-call and delivers the result of its new read", async () => {
	const { delivered, readResults, requestedAgain } = await restoreInterruptedChild();

	expect(delivered).toContain(`restored: 42 (${SPAWN_MODEL})`);
	expect(requestedAgain).toEqual(["call_read"]);
	expect(readResults[SPAWN_MODEL]).toHaveLength(1);
	expect(readResults[SPAWN_MODEL]![0]).toContain("the answer is 42");
}, 20_000);

it("relaunches a cut-off subagent that ran here and ended, while the re-scan that offers it as parked is held", async () => {
	const { delivered } = await restoreInterruptedChild({ rescanHeld: true });

	expect(delivered).toContain(`restored: 42 (${SPAWN_MODEL})`);
}, 30_000);

it.each([
	{ directory: "launch", expected: "the launch directory" },
	{ directory: "kept", expected: "the launch directory" },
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

it("delivers a revived subagent's yielded answer to the parent once, as its restore job", async () => {
	const { delivered, deliveredIds, readResults } = await restoreInterruptedChild({ yields: true });

	expect(delivered).toContain(`restored: 42 (${SPAWN_MODEL})`);
	expect(readResults[SPAWN_MODEL]).toHaveLength(1);
	expect(deliveredIds).toEqual([AGENT_ID]);
	expect(workspace.manager.getAllJobs().map(job => job.id)).toEqual([AGENT_ID]);
}, 20_000);

it("hands a revived subagent's still-running bash job to the parent and delivers its answer at once", async () => {
	const { delivered, deliveredIds } = await restoreInterruptedChild({
		yields: true,
		pause: "async-result",
		backgroundKind: "bash",
	});

	expect(deliveredIds).toEqual([AGENT_ID, "background"]);
	expect(delivered).toMatch(/<handed-off-jobs>[\s\S]*`background`[\s\S]*<\/handed-off-jobs>/);
	expect(workspace.manager.getJob("background")?.ownerId).toBe(MAIN_AGENT_ID);
}, 20_000);

it("completes a revived workpool worker's later batch against that batch's items, not its first batch's", async () => {
	const { delivered, deliveredIds } = await restoreInterruptedChild({ workPoolBatch: true });

	expect(deliveredIds).toEqual([AGENT_ID]);
	expect(workspace.manager.getJob(AGENT_ID)?.status).toBe("completed");
	expect(delivered).not.toContain("schema_violation");
	expect(delivered).toContain(`restored: 42 (${SPAWN_MODEL})`);
}, 20_000);

// While the run waits on its background job the session is idle; a turn started then belongs to the same run.
it.each(["async-result", "user-prompt"] as const)(
	"delivers a revived subagent's answer once when a %s turn yields while its run is paused",
	async pause => {
		const { deliveredIds } = await restoreInterruptedChild({ yields: true, pause });

		expect(deliveredIds).toEqual([AGENT_ID]);
		expect(workspace.manager.getAllJobs().map(job => job.id)).not.toContain(`${AGENT_ID}-2`);
	},
	20_000,
);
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

it.each([
	{ stored: 30_000, live: 60_000, expected: 30_000 },
	{ stored: 60_000, live: 30_000, expected: 30_000 },
	{ stored: 30_000, live: 0, expected: 30_000 },
])(
	"restores the saved wake metadata and keeps the tighter runtime limit ($stored/$live)",
	async ({ stored, live, expected }) => {
		const followUp = vi.spyOn(executorModule, "runSubagentFollowUpTurn");
		const { delivered } = await restoreInterruptedChild({
			wakeLimit: stored,
			settings: { "task.maxRuntimeMs": live },
		});
		expect(delivered).toContain(`restored: 42 (${SPAWN_MODEL})`);
		expect(followUp).toHaveBeenCalledTimes(1);
		const [turn] = followUp.mock.calls[0] ?? [];
		expect(turn).toMatchObject({
			agent: { name: "task", description: "restored task", systemPrompt: "test", source: "bundled" },
			index: 7,
			description: "saved wake",
			parentToolCallId: "call_spawn",
			maxRuntimeMs: expected,
		});
	},
	20_000,
);
