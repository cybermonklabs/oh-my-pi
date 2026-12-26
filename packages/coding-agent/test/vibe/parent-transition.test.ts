/**
 * Contract: a Vibe worker whose turn ends while its parent session switches is settled by the journal the switch
 * publishes or rolls back to, never by the provisional journal the parent's manager holds before that decision.
 *
 * Until the decision the worker's report waits: its turn job keeps running, the worker is not dead, and the provisional
 * journal gets nothing of it. A rollback writes its `turn-settled` record to the parent it had and keeps it alive. A
 * commit writes nothing of it to the new journal; the worker, whose parent moved away, ends.
 */
// The SDK first, as the session runtime loads it: the thread services import it back.
import "@oh-my-pi/pi-coding-agent/sdk";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { type AsyncJob, AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionTools } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import type { ExecutorOptions } from "@oh-my-pi/pi-coding-agent/task/executor";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import type { SessionTransitionView, ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { VIBE_LIFECYCLE_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/vibe/lifecycle";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import type { SingleResult } from "@oh-my-pi/pi-tui/tools/task";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

/** A spawned worker in its first turn, with its parent's journal (A) and its turn job. */
interface WorkerMidTurn {
	parentFile: string;
	id: string;
	job: AsyncJob;
	endTurn: () => void;
	/** Resolves when a report of the worker starts waiting for the parent's transition. */
	waiting: Promise<"waiting">;
}

const LATE_FAILURE = "injected failure after the switch's reconcile";

function resultFor(options: ExecutorOptions): SingleResult {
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

/** The lifecycle actions written for worker `id` among `entries`, in order. */
function actionsIn(entries: readonly unknown[], id: string): string[] {
	const actions: string[] = [];
	for (const entry of entries) {
		const record = entry as { type?: string; customType?: string; data?: { id?: string; action?: string } };
		if (record.type !== "custom" || record.customType !== VIBE_LIFECYCLE_CUSTOM_TYPE) continue;
		if (record.data?.id === id && record.data.action) actions.push(record.data.action);
	}
	return actions;
}

/** The lifecycle actions journal `file` holds on disk for worker `id`. */
async function actionsOnDisk(file: string, id: string): Promise<string[]> {
	const entries: unknown[] = [];
	for (const line of (await Bun.file(file).text()).split("\n")) {
		if (!line.trim()) continue;
		try {
			entries.push(JSON.parse(line));
		} catch {
			// A torn line holds no record of the worker.
		}
	}
	return actionsIn(entries, id);
}

describe("a Vibe worker whose turn ends while its parent switches", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession;
	let manager: AsyncJobManager;
	const releases: (() => void)[] = [];

	beforeAll(() => {
		tempDir = TempDir.createSync("@pi-vibe-parent-transition-");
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
		manager = new AsyncJobManager({ onJobComplete: () => {} });
		session = new AgentSession({
			agent: new Agent({
				initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
				convertToLlm,
			}),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings: Settings.isolated({}),
			modelRegistry,
			toolRegistry: new Map(),
			builtInToolNames: [],
		});
	});

	afterEach(async () => {
		for (const release of releases.splice(0)) release();
		await manager.dispose({ timeoutMs: 1_000 });
		await session.dispose();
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

	/** A journal other than the session's, for it to switch to. */
	async function otherJournal(): Promise<string> {
		const target = SessionManager.create(tempDir.path(), tempDir.path());
		target.appendModeChange("none");
		await target.ensureOnDisk();
		const file = target.getSessionFile();
		if (!file) throw new Error("Expected the target's journal");
		await target.close();
		return file;
	}

	/**
	 * A worker of the session, spawned into its journal A, whose first turn runs until `endTurn`. `waiting` resolves when
	 * a report of the worker starts waiting for the parent's transition: it reaches that wait only while one is pending.
	 */
	async function workerMidTurn(): Promise<WorkerMidTurn> {
		await session.sessionManager.ensureOnDisk();
		const parentFile = session.sessionFile;
		if (!parentFile) throw new Error("Expected the parent's journal");
		const turnStarted = Promise.withResolvers<void>();
		const turnEnds = Promise.withResolvers<void>();
		releases.push(() => turnEnds.resolve());
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			turnStarted.resolve();
			await turnEnds.promise;
			return resultFor(options);
		});
		const waiting = Promise.withResolvers<"waiting">();
		// The session's own transition state, passed through: only the wait's registration is observed.
		const transitions: SessionTransitionView = {
			get isSessionTransitioning() {
				return session.isSessionTransitioning;
			},
			get publishedSessionFile() {
				return session.publishedSessionFile;
			},
			onSessionTransitionsSettled(callback) {
				waiting.resolve("waiting");
				session.onSessionTransitionsSettled(callback);
			},
		};
		const parent = {
			cwd: tempDir.path(),
			settings: Settings.isolated(),
			asyncJobManager: manager,
			getAgentId: () => MAIN_AGENT_ID,
			getSessionId: () => session.sessionManager.getSessionId(),
			getSessionFile: () => session.sessionManager.getSessionFile() ?? null,
			getSessionTransitions: () => transitions,
			sessionManager: session.sessionManager,
			getArtifactsDir: () => null,
			taskDepth: 0,
			enableLsp: false,
		} as unknown as ToolSession;
		const registry = VibeSessionRegistry.global();
		const { id, jobId } = await registry.spawn(parent, { cli: "fast", prompt: "work" });
		// The worker's transcript, idle between turns: a turn that settles keeps it resumable.
		AgentRegistry.global().register({
			id,
			displayName: id,
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session: null,
			sessionFile: path.resolve(parentFile.slice(0, -6), `${id}.jsonl`),
			status: "idle",
		});
		const job = manager.getJob(jobId);
		if (!job) throw new Error("Expected the worker's turn job");
		await turnStarted.promise;
		return { parentFile, id, job, endTurn: () => turnEnds.resolve(), waiting: waiting.promise };
	}

	/**
	 * Ends the worker's turn from inside the switch, after the session's manager took the target's journal and before
	 * the switch publishes it, and records what the worker did by the time its report reached a decision.
	 */
	function endTurnMidSwitch(worker: WorkerMidTurn) {
		const seen = Promise.withResolvers<{
			report: "waiting" | "settled";
			managerFile: string | undefined;
			published: string | undefined;
			job: string;
			alive: boolean;
			inProvisionalJournal: string[];
		}>();
		let armed = true;
		session.setSessionSwitchReconciler(async () => {
			if (!armed) return;
			armed = false;
			worker.endTurn();
			const settled = worker.job.promise.then(
				() => "settled" as const,
				() => "settled" as const,
			);
			const report = await Promise.race([worker.waiting, settled]);
			seen.resolve({
				report,
				managerFile: session.sessionManager.getSessionFile(),
				published: session.publishedSessionFile,
				job: worker.job.status,
				alive: VibeSessionRegistry.global().listIdsByOwner(MAIN_AGENT_ID).includes(worker.id),
				inProvisionalJournal: actionsIn(session.sessionManager.getEntries(), worker.id),
			});
		});
		return seen.promise;
	}

	// Mutation caught: #finishTurn without #parentTransitionsSettled (the report checked against the provisional
	// journal) — the job settles inside the switch and the worker is dead before the decision.
	it("waits out a switch that fails late, then reports to the parent it had and stays alive", async () => {
		const worker = await workerMidTurn();
		const target = await otherJournal();
		const midSwitch = endTurnMidSwitch(worker);
		vi.spyOn(SessionTools.prototype, "followBranchDeclarations").mockImplementationOnce(() => {
			throw new Error(LATE_FAILURE);
		});

		await expect(session.switchSession(target)).rejects.toThrow(LATE_FAILURE);
		expect(await midSwitch).toEqual({
			report: "waiting",
			managerFile: target,
			published: worker.parentFile,
			job: "running",
			alive: true,
			inProvisionalJournal: [],
		});

		await worker.job.promise;
		expect({
			manager: session.sessionManager.getSessionFile(),
			job: worker.job.status,
			alive: VibeSessionRegistry.global().listIdsByOwner(MAIN_AGENT_ID).includes(worker.id),
			inParent: actionsIn(session.sessionManager.getEntries(), worker.id),
			parentOnDisk: await actionsOnDisk(worker.parentFile, worker.id),
			targetOnDisk: await actionsOnDisk(target, worker.id),
		}).toEqual({
			manager: worker.parentFile,
			job: "completed",
			alive: true,
			inParent: ["spawn", "turn-started", "turn-settled"],
			parentOnDisk: ["spawn", "turn-started", "turn-settled"],
			targetOnDisk: [],
		});
	});

	// Mutations caught: the same wait removed (the report settles inside the switch), and the scope check after the wait
	// dropped, so the report goes to whatever journal the manager holds (B would get A's worker's `turn-settled`).
	it("waits out a switch that commits, and writes nothing of the old parent's worker to the new journal", async () => {
		const worker = await workerMidTurn();
		const target = await otherJournal();
		const midSwitch = endTurnMidSwitch(worker);

		expect(await session.switchSession(target)).toBe(true);
		expect(await midSwitch).toEqual({
			report: "waiting",
			managerFile: target,
			published: worker.parentFile,
			job: "running",
			alive: true,
			inProvisionalJournal: [],
		});

		await worker.job.promise;
		await session.sessionManager.flush();
		expect({
			manager: session.sessionManager.getSessionFile(),
			alive: VibeSessionRegistry.global().listIdsByOwner(MAIN_AGENT_ID).includes(worker.id),
			inTarget: actionsIn(session.sessionManager.getEntries(), worker.id),
			targetOnDisk: await actionsOnDisk(target, worker.id),
			parentOnDisk: await actionsOnDisk(worker.parentFile, worker.id),
		}).toEqual({
			manager: target,
			alive: false,
			inTarget: [],
			targetOnDisk: [],
			parentOnDisk: ["spawn", "turn-started"],
		});
	});

	// Mutation caught: suspendScope without waking the worker's wait (`parentWaits`): the suspension then waits out
	// its whole teardown grace for a turn that waits for the switch the suspension is part of, and returns unsettled.
	it("ends the wait at once when the commit suspends the worker, as interactive mode's commit does", async () => {
		const worker = await workerMidTurn();
		const target = await otherJournal();
		const scope = {
			ownerId: MAIN_AGENT_ID,
			parentSessionId: session.sessionManager.getSessionId(),
			parentSessionFile: path.resolve(worker.parentFile),
		};
		let jobSettled = false;
		void worker.job.promise.finally(() => {
			jobSettled = true;
		});
		let suspendedInSwitch: { suspended: number; jobSettled: boolean; job: string } | undefined;
		let armed = true;
		session.setSessionSwitchReconciler(async () => {
			if (!armed) return;
			armed = false;
			worker.endTurn();
			await worker.waiting;
			const suspended = await VibeSessionRegistry.global().suspendScope(scope, manager);
			suspendedInSwitch = { suspended, jobSettled, job: worker.job.status };
		});

		expect(await session.switchSession(target)).toBe(true);
		expect(suspendedInSwitch).toEqual({ suspended: 1, jobSettled: true, job: "cancelled" });
		await session.sessionManager.flush();
		expect({
			alive: VibeSessionRegistry.global().listIdsByOwner(MAIN_AGENT_ID).includes(worker.id),
			targetOnDisk: await actionsOnDisk(target, worker.id),
			parentOnDisk: await actionsOnDisk(worker.parentFile, worker.id),
		}).toEqual({ alive: false, targetOnDisk: [], parentOnDisk: ["spawn", "turn-started"] });
	});
});
