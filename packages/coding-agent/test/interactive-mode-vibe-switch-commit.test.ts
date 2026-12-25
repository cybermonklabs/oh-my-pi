/**
 * Contract: an interactive session's switch or reload ends nothing of the outgoing session before it commits.
 *
 * Until the switch publishes the target's journal, the outgoing Vibe workers (their turns and queued work), a live
 * worker the reloaded journal records as killed, and the live call keep running; a failure after the switch's reconcile
 * ran leaves all of them as they were. The commit suspends the workers the switch left, restores the target's workers
 * from its journal (ending a live worker it records as killed), and ends the live call that ran when the switch began,
 * not one started during it.
 */
// The SDK first, as the session runtime loads it: the thread services import it back.
import "@oh-my-pi/pi-coding-agent/sdk";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { type AsyncJob, AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { LiveSessionController } from "@oh-my-pi/pi-coding-agent/live/controller";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionTools } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import type { ExecutorOptions } from "@oh-my-pi/pi-coding-agent/task/executor";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { VIBE_TOOL_NAMES } from "@oh-my-pi/pi-coding-agent/tools/vibe";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { VIBE_LIFECYCLE_CUSTOM_TYPE, VIBE_LIFECYCLE_VERSION } from "@oh-my-pi/pi-coding-agent/vibe/lifecycle";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import type { SingleResult } from "@oh-my-pi/pi-tui/tools/task";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const LATE_FAILURE = "injected failure after the switch's reconcile";

/** A worker of the session in its first turn, with one message queued behind that turn. */
interface QueuedWorker {
	/** The session's journal (A), the worker's parent. */
	parentFile: string;
	/** The worker's transcript, beside A. */
	childFile: string;
	parent: ToolSession;
	id: string;
	ownerId: string;
	job: AsyncJob;
	/** The worker's live session: its dispose is the worker ending. */
	live: { isStreaming: boolean; steer: () => Promise<void>; dispose: Mock<() => Promise<void>> };
}

function stubTool(name: string): AgentTool {
	return {
		name,
		label: name,
		description: `${name} tool`,
		parameters: type({ value: "string" }),
		strict: true,
		async execute() {
			return { content: [{ type: "text", text: `${name} executed` }] };
		},
	};
}

function resultFor(options: {
	index: number;
	id: string;
	agent: ExecutorOptions["agent"];
	task: string;
}): SingleResult {
	return {
		index: options.index,
		id: options.id,
		agent: options.agent.name,
		agentSource: options.agent.source,
		task: options.task,
		exitCode: 0,
		output: "done",
		stderr: "",
		truncated: false,
		durationMs: 1,
		tokens: 0,
		requests: 0,
	};
}

describe("an interactive session's switch ends nothing of the outgoing session before its commit", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let manager: AsyncJobManager;
	let session: AgentSession;
	let mode: InteractiveMode;
	const releases: (() => void)[] = [];

	beforeAll(async () => {
		await initTheme();
		tempDir = TempDir.createSync("@pi-vibe-switch-commit-");
		authStorage = createInMemoryAuthStorage();
		modelRegistry = new ModelRegistry(authStorage);
	});

	beforeEach(async () => {
		resetSettingsForTest();
		VibeSessionRegistry.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 to exist in registry");
		vi.spyOn(modelRegistry, "getApiKey").mockResolvedValue("test-key");
		manager = new AsyncJobManager({ onJobComplete: () => {} });
		const registryTools = [stubTool("read"), stubTool("todo")];
		session = new AgentSession({
			agent: new Agent({
				initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
				convertToLlm,
			}),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings: Settings.isolated({}),
			modelRegistry,
			asyncJobManager: manager,
			toolRegistry: new Map(registryTools.map(tool => [tool.name, tool])),
			builtInToolNames: registryTools.map(tool => tool.name),
			createVibeTools: () => VIBE_TOOL_NAMES.map(stubTool),
		});
		mode = new InteractiveMode(session, "test", undefined, undefined, undefined, new EventBus());
	});

	afterEach(async () => {
		for (const release of releases.splice(0)) release();
		// While the mocks stand: a turn released here settles, and a follow-up it starts runs mocked.
		await manager.dispose({ timeoutMs: 1_000 });
		mode?.stop();
		await session?.dispose();
		VibeSessionRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		vi.restoreAllMocks();
		resetSettingsForTest();
	});

	afterAll(() => {
		authStorage.close();
		tempDir.removeSync();
	});

	/** A journal other than the session's, recording `mode`, for it to switch to. */
	async function otherJournal(recordedMode: "none" | "vibe"): Promise<string> {
		const target = SessionManager.create(tempDir.path(), tempDir.path());
		target.appendModeChange(recordedMode);
		await target.ensureOnDisk();
		const file = target.getSessionFile();
		if (!file) throw new Error("Expected the target's journal");
		await target.close();
		return file;
	}

	/** Fails the next switch right after its reconcile ran, before it publishes the target's journal. */
	function failNextSwitchLate(): void {
		vi.spyOn(SessionTools.prototype, "followBranchDeclarations").mockImplementationOnce(() => {
			throw new Error(LATE_FAILURE);
		});
	}

	/**
	 * Vibe mode on, and one worker spawned into journal A whose first turn runs (until its job is cancelled or the test
	 * ends), with a message queued behind it. The worker is registered live, as a spawned worker is.
	 */
	async function queuedWorker(): Promise<QueuedWorker> {
		await mode.init({ suppressWelcomeIntro: true });
		await mode.handleVibeModeCommand();
		await session.sessionManager.ensureOnDisk();
		const parentFile = session.sessionFile;
		if (!parentFile) throw new Error("Expected the session's journal");
		const turnStarted = Promise.withResolvers<void>();
		const turnEnds = Promise.withResolvers<void>();
		releases.push(() => turnEnds.resolve());
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			turnStarted.resolve();
			// A cancelled turn ends as a real one does: its signal stops it.
			const aborted = Promise.withResolvers<void>();
			options.signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
			await Promise.race([turnEnds.promise, aborted.promise]);
			return resultFor(options);
		});
		vi.spyOn(executorModule, "runSubagentFollowUpTurn").mockImplementation(async options =>
			resultFor({ index: 0, id: options.id, agent: options.agent, task: options.message }),
		);
		const ownerId = session.getAgentId() ?? MAIN_AGENT_ID;
		const parent = {
			cwd: tempDir.path(),
			settings: Settings.isolated(),
			asyncJobManager: manager,
			getAgentId: () => session.getAgentId() ?? null,
			getSessionId: () => session.sessionManager.getSessionId(),
			getSessionFile: () => session.sessionManager.getSessionFile() ?? null,
			getSessionTransitions: () => session,
			sessionManager: session.sessionManager,
			getArtifactsDir: () => null,
			taskDepth: 0,
			enableLsp: false,
		} as unknown as ToolSession;
		const registry = VibeSessionRegistry.global();
		const { id, jobId } = await registry.spawn(parent, { cli: "fast", prompt: "work" });
		const childFile = path.resolve(parentFile.slice(0, -6), `${id}.jsonl`);
		const live = { isStreaming: false, steer: async () => {}, dispose: vi.fn(async () => {}) };
		AgentRegistry.global().register({
			id,
			displayName: id,
			kind: "sub",
			parentId: ownerId,
			session: live as unknown as AgentSession,
			sessionFile: childFile,
			status: "idle",
		});
		await turnStarted.promise;
		expect(await registry.send(parent, { session: id, message: "queued work" })).toEqual({ id, mode: "queued" });
		await session.sessionManager.flush();
		const job = manager.getJob(jobId);
		if (!job) throw new Error("Expected the worker's turn job");
		return { parentFile, childFile, parent, id, ownerId, job, live };
	}

	/** What is left of `worker`: in the registry with its queue, its turn job, and its live session. */
	function workerState(worker: QueuedWorker) {
		const registry = VibeSessionRegistry.global();
		const ref = AgentRegistry.global().get(worker.id);
		return {
			alive: registry.listIdsByOwner(worker.ownerId).includes(worker.id),
			queued: registry.screens(worker.parent).find(screen => screen.id === worker.id)?.queued,
			job: worker.job.status,
			disposed: worker.live.dispose.mock.calls.length,
			ref: ref ? { status: ref.status, live: (ref.session as unknown) === worker.live } : undefined,
		};
	}

	// Mutations caught: suspendScope back in the before-switch reconciler, and #clearTransientModeState suspending at
	// once (the switch's reconcile leaves Vibe for the non-Vibe target before the injected failure).
	it("keeps a worker and its queued work through a switch that fails late, and suspends them at a commit", async () => {
		const worker = await queuedWorker();
		const registry = VibeSessionRegistry.global();
		const suspend = vi.spyOn(registry, "suspendScope");
		const leftVibe = vi.spyOn(session, "removeVibeToolsPreservingActive");
		const target = await otherJournal("none");

		failNextSwitchLate();
		await expect(session.switchSession(target)).rejects.toThrow(LATE_FAILURE);
		expect({
			// Control: the failure came after the reconcile left Vibe mode for the target.
			reconcileLeftVibe: leftVibe.mock.calls.length > 0,
			manager: session.sessionManager.getSessionFile(),
			vibe: mode.vibeModeEnabled,
			suspended: suspend.mock.calls.length,
			worker: workerState(worker),
		}).toEqual({
			reconcileLeftVibe: true,
			manager: worker.parentFile,
			vibe: true,
			suspended: 0,
			worker: { alive: true, queued: 1, job: "running", disposed: 0, ref: { status: "idle", live: true } },
		});

		expect(await session.switchSession(target)).toBe(true);
		expect({
			manager: session.sessionManager.getSessionFile(),
			vibe: mode.vibeModeEnabled,
			suspendedScopes: suspend.mock.calls.map(([scope]) => scope.parentSessionFile),
			alive: VibeSessionRegistry.global().listIdsByOwner(worker.ownerId).includes(worker.id),
			job: worker.job.status,
			disposed: worker.live.dispose.mock.calls.length,
			ref: AgentRegistry.global().get(worker.id),
		}).toEqual({
			manager: target,
			vibe: false,
			suspendedScopes: [path.resolve(worker.parentFile)],
			alive: false,
			job: "cancelled",
			disposed: 1,
			ref: undefined,
		});
	});

	/** The worker's transcript, as a restore accepts it (its header and the `session_init` a spawn writes). */
	async function writeWorkerTranscript(worker: QueuedWorker): Promise<void> {
		const now = new Date().toISOString();
		const header = { type: "session", version: 3, id: worker.id, timestamp: now, cwd: tempDir.path() };
		const init = {
			type: "session_init",
			id: "i1",
			parentId: null,
			timestamp: now,
			systemPrompt: "",
			task: "work",
			tools: [],
		};
		await Bun.write(worker.childFile, `${JSON.stringify(header)}\n${JSON.stringify(init)}\n`);
	}

	/**
	 * A's journal on disk gets the worker's kill record and a turn after the session's leaf: a reload of A finds a
	 * changed history. Appended as lines, not through a second manager, which would write a sibling of the journal the
	 * session holds.
	 */
	async function recordKillElsewhere(worker: QueuedWorker): Promise<void> {
		await session.sessionManager.flush();
		const timestamp = new Date().toISOString();
		const kill = {
			type: "custom",
			customType: VIBE_LIFECYCLE_CUSTOM_TYPE,
			data: {
				version: VIBE_LIFECYCLE_VERSION,
				id: worker.id,
				ownerId: worker.ownerId,
				parentSessionId: session.sessionManager.getSessionId(),
				action: "tombstone",
				reason: "explicit-kill",
			},
			id: "c0ffee10",
			parentId: session.sessionManager.getLeafId(),
			timestamp,
		};
		const turn = {
			type: "message",
			id: "c0ffee11",
			parentId: kill.id,
			timestamp,
			message: { role: "user", content: "MARK_RELOADED_TURN", timestamp: Date.now() },
		};
		await fs.promises.appendFile(worker.parentFile, `${JSON.stringify(kill)}\n${JSON.stringify(turn)}\n`);
	}

	// Mutation caught: VibeSessionRegistry.rehydrate back in #reconcileModeFromSession before the commit: the reloaded
	// journal's kill record ends the live worker (its dispose runs, its ref turns `aborted`) before the failure.
	it("keeps a live worker its reloaded journal records as killed through a reload that fails late", async () => {
		const worker = await queuedWorker();
		await writeWorkerTranscript(worker);
		await recordKillElsewhere(worker);
		const rehydrate = vi.spyOn(VibeSessionRegistry.global(), "rehydrate");

		failNextSwitchLate();
		await expect(session.switchSession(worker.parentFile)).rejects.toThrow(LATE_FAILURE);
		expect({
			manager: session.sessionManager.getSessionFile(),
			vibe: mode.vibeModeEnabled,
			rehydrated: rehydrate.mock.calls.length,
			worker: workerState(worker),
		}).toEqual({
			manager: worker.parentFile,
			vibe: true,
			rehydrated: 0,
			worker: { alive: true, queued: 1, job: "running", disposed: 0, ref: { status: "idle", live: true } },
		});
	});

	// Mutation caught: the rehydrate dropped instead of moved to the commit: the kill record leaves no terminal ref.
	// (The suspension alone unregisters the worker; only the restore from the journal leaves the `aborted` ref.)
	it("ends that worker when the reload commits, and records it as killed", async () => {
		const worker = await queuedWorker();
		await writeWorkerTranscript(worker);
		await recordKillElsewhere(worker);

		expect(await session.switchSession(worker.parentFile)).toBe(true);
		const ref = AgentRegistry.global().get(worker.id);
		expect({
			manager: session.sessionManager.getSessionFile(),
			alive: VibeSessionRegistry.global().listIdsByOwner(worker.ownerId).includes(worker.id),
			job: worker.job.status,
			disposed: worker.live.dispose.mock.calls.length,
			ref: ref ? { status: ref.status, session: ref.session, sessionFile: ref.sessionFile } : undefined,
		}).toEqual({
			manager: worker.parentFile,
			alive: false,
			job: "cancelled",
			disposed: 1,
			ref: { status: "aborted", session: null, sessionFile: worker.childFile },
		});
	});

	// Mutations caught: the live-command stop back in the before-switch reconciler (the failing switch ends the call),
	// dropped (the committing switch leaves it), and #commitSessionSwitch stopping whatever call is live instead of the
	// captured one (the call started during the third switch ends).
	it("keeps the live call through a switch that fails late, ends it at a commit, and keeps a call started during one", async () => {
		await mode.init({ suppressWelcomeIntro: true });
		await session.sessionManager.ensureOnDisk();
		const start = vi.spyOn(LiveSessionController.prototype, "start").mockResolvedValue();
		const stop = vi.spyOn(LiveSessionController.prototype, "stop").mockResolvedValue();
		await mode.handleLiveCommand();
		expect(start).toHaveBeenCalledTimes(1);
		const first = await otherJournal("none");

		failNextSwitchLate();
		await expect(session.switchSession(first)).rejects.toThrow(LATE_FAILURE);
		expect(stop).not.toHaveBeenCalled();

		expect(await session.switchSession(first)).toBe(true);
		expect(stop).toHaveBeenCalled();
		const stopsAfterCommit = stop.mock.calls.length;

		// A call started during a switch is not the one the switch began with.
		const second = await otherJournal("none");
		vi.spyOn(SessionTools.prototype, "followBranchDeclarations").mockImplementationOnce(() => {
			void mode.handleLiveCommand();
		});
		expect(await session.switchSession(second)).toBe(true);
		expect({ started: start.mock.calls.length, stops: stop.mock.calls.length }).toEqual({
			started: 2,
			stops: stopsAfterCommit,
		});
	});
});
