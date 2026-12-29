import { afterEach, describe, expect, it, vi } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import * as fs from "node:fs/promises";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runEvalAgent } from "@oh-my-pi/pi-coding-agent/eval/agent-bridge";
import { runEvalBudget } from "@oh-my-pi/pi-coding-agent/eval/budget-bridge";
import { runEvalWait } from "@oh-my-pi/pi-coding-agent/eval/handle-bridge";
import {
	artifactsDirsFromRegistry,
	resetRegisteredArtifactDirsForTests,
} from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as taskDiscovery from "@oh-my-pi/pi-coding-agent/task/discovery";
import * as taskExecutor from "@oh-my-pi/pi-coding-agent/task/executor";
import * as isolationRunner from "@oh-my-pi/pi-coding-agent/task/isolation-runner";
import { cfgTaskIsolationEnabled } from "@oh-my-pi/pi-coding-agent/task/settings";
import { runStructuredSubagent } from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import type { SingleResult } from "@oh-my-pi/pi-coding-agent/task/task-details";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { sdkDisposeCallbacks } from "../helpers/dispose-callbacks";
import { liveAfterGc } from "../helpers/gc";

const managers = new Set<AsyncJobManager>();

function createResult(output: number, overrides: Partial<SingleResult> = {}): SingleResult {
	return {
		index: 0,
		id: "0-Task",
		agent: "task",
		agentSource: "bundled",
		task: "do work",
		exitCode: 0,
		output: "done",
		stderr: "",
		truncated: false,
		durationMs: 1,
		tokens: 0,
		requests: 0,
		usage: {
			input: 9_000,
			output,
			cacheRead: 8_000,
			cacheWrite: 7_000,
			totalTokens: 24_000 + output,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		...overrides,
	};
}

function createBudgetSession(sessionManager: SessionManager): ToolSession {
	const asyncJobManager = new AsyncJobManager({});
	managers.add(asyncJobManager);
	return {
		cwd: "/tmp",
		settings: Settings.isolated(),
		asyncJobManager,
		getSessionSpawns: () => "*",
		getSessionFile: () => null,
		getTurnBudget: () => sessionManager.getTurnBudget(),
		recordEvalSubagentUsage: (output: number) => sessionManager.recordEvalSubagentOutput(output),
	} as unknown as ToolSession;
}

afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.all([...managers].map(manager => manager.dispose()));
	managers.clear();
});

function mockTaskAgent() {
	return vi.spyOn(taskDiscovery, "discoverAgents").mockResolvedValue({
		agents: [{ name: "task", description: "Task agent", systemPrompt: "Handle task", source: "bundled" }],
		projectAgentsDir: null,
	});
}

describe("runEvalAgent turn budget", () => {
	it.each([
		{
			name: "a successful run",
			isolated: false,
			mock: () => vi.spyOn(taskExecutor, "runSubprocess").mockResolvedValue(createResult(1_234)),
			error: undefined,
			spent: 1_234,
		},
		{
			name: "a failed run, exactly once",
			isolated: false,
			mock: () =>
				vi
					.spyOn(taskExecutor, "runSubprocess")
					.mockResolvedValue(createResult(2_345, { exitCode: 1, error: "agent failed", stderr: "agent failed" })),
			error: "agent failed",
			spent: 2_345,
		},
		{
			name: "an isolated run before a later cleanup failure",
			isolated: true,
			mock: () => {
				vi.spyOn(isolationRunner, "prepareIsolationContext").mockResolvedValue({ repoRoot: "/tmp" });
				return vi.spyOn(isolationRunner, "runIsolatedSubprocess").mockImplementation(async options => {
					options.onSubprocessResult?.(createResult(4_567));
					throw new Error("cleanup failed");
				});
			},
			error: "cleanup failed",
			spent: 4_567,
		},
	])("charges output tokens only for $name", async ({ isolated, mock, error, spent }) => {
		const sessionManager = SessionManager.inMemory();
		sessionManager.beginTurnBudget(100_000, true);
		const session = createBudgetSession(sessionManager);
		if (isolated) cfgTaskIsolationEnabled.set(session.settings, true);
		mockTaskAgent();
		mock();

		const handle = await runEvalAgent({ prompt: "do work", agent: "task", isolated }, { session });
		const [snapshot] = (await runEvalWait({ items: [{ kind: "agent", id: handle.id }] }, { session })).items;
		if (error) expect(snapshot).toMatchObject({ status: "failed", error: expect.stringContaining(error) });
		else expect(snapshot?.status).toBe("completed");
		expect(sessionManager.getTurnBudget()).toEqual({ total: 100_000, spent, hard: true });
	});

	it("blocks agent() once the Goal Mode budget budget() reports as hard is exhausted", async () => {
		const discover = vi.spyOn(taskDiscovery, "discoverAgents");
		const session = {
			...createBudgetSession(SessionManager.inMemory()),
			getGoalModeState: () => ({ enabled: true, goal: { tokenBudget: 20, tokensUsed: 20 } }),
		} as unknown as ToolSession;

		expect(await runEvalBudget({}, { session })).toEqual({ total: 20, spent: 20, hard: true });
		await expect(runEvalAgent({ prompt: "do work", agent: "task" }, { session })).rejects.toThrow(
			"Goal Mode token budget exhausted (20/20 tokens)",
		);
		expect(discover).not.toHaveBeenCalled();
	});

	it("does not route ordinary task subagents through the eval budget accumulator", async () => {
		const recordEvalSubagentUsage = vi.fn();
		const session = {
			cwd: "/tmp",
			settings: Settings.isolated(),
			getSessionSpawns: () => "*",
			getSessionFile: () => null,
			recordEvalSubagentUsage,
		} as unknown as ToolSession;
		mockTaskAgent();
		vi.spyOn(taskExecutor, "runSubprocess").mockResolvedValue(createResult(3_456));

		await runStructuredSubagent({ session, invocationKind: "task", assignment: "do work", agent: "task" });

		expect(recordEvalSubagentUsage).not.toHaveBeenCalled();
	});
});

describe("runEvalAgent retained lease", () => {
	afterEach(() => resetRegisteredArtifactDirsForTests());

	it("keeps an agent's temporary lease for the recovery files its failure names, then goes with its parent", async () => {
		// The failure's recovery hint writes the run's nested patches into the lease after the run returns. A parent
		// with no session file that was disposed before then must not remove the lease under it, and must not leave
		// the lease behind either.
		const { registerDisposeCallback, isDisposed, dispose: disposeParent } = sdkDisposeCallbacks();
		const session = {
			...createBudgetSession(SessionManager.inMemory()),
			registerDisposeCallback,
			isDisposed,
		} as unknown as ToolSession;
		cfgTaskIsolationEnabled.set(session.settings, true);
		mockTaskAgent();
		vi.spyOn(isolationRunner, "prepareIsolationContext").mockResolvedValue({ repoRoot: "/tmp" });
		vi.spyOn(isolationRunner, "runIsolatedSubprocess").mockImplementation(async options => {
			disposeParent();
			return createResult(1, {
				id: options.agentId,
				exitCode: 1,
				error: "agent failed",
				nestedPatches: [{ relativePath: "sub", patch: "diff --git a/x b/x\n" }],
			});
		});
		/** Each lease removal, with what the lease held when its removal began. */
		const removed = new Map<string, string[]>();
		const removals: Array<Promise<unknown>> = [];
		const rm = fs.rm;
		vi.spyOn(fs, "rm").mockImplementation((target, options) => {
			const dir = String(target);
			if (/omp-eval-agent-[^/]+$/.test(dir)) removed.set(dir, existsSync(dir) ? readdirSync(dir) : []);
			const removal = rm(target, options);
			removals.push(removal.catch(() => undefined));
			return removal;
		});

		const handle = await runEvalAgent({ prompt: "do work", agent: "task", isolated: true }, { session });
		const [snapshot] = (await runEvalWait({ items: [{ kind: "agent", id: handle.id }] }, { session })).items;
		await Promise.all(removals);

		const patch = `${handle.id}.nested-0-sub.patch`;
		expect(snapshot).toMatchObject({ status: "failed", error: expect.stringContaining(patch) });
		expect([...removed.values()]).toEqual([[patch]]);
		const [lease] = removed.keys();
		expect(artifactsDirsFromRegistry()).not.toContain(lease);
		expect(existsSync(lease!)).toBe(false);
	});

	it("keeps no job record alive in the cleanup it hands a live parent", async () => {
		// The parent keeps the cleanup until it ends; each finished job's record (its result and progress) must still
		// go once the job manager evicts it.
		const { registerDisposeCallback, isDisposed, dispose } = sdkDisposeCallbacks();
		const session = {
			...createBudgetSession(SessionManager.inMemory()),
			registerDisposeCallback,
			isDisposed,
		} as unknown as ToolSession;
		mockTaskAgent();
		vi.spyOn(taskExecutor, "runSubprocess").mockImplementation(async options => createResult(1, { id: options.id }));
		const manager = session.asyncJobManager!;
		const jobs: WeakRef<object>[] = [];
		for (let i = 0; i < 3; i++) {
			const handle = await runEvalAgent({ prompt: "do work", agent: "task" }, { session });
			await runEvalWait({ items: [{ kind: "agent", id: handle.id }] }, { session });
			jobs.push(new WeakRef(manager.getJob(handle.id)!));
		}
		expect(manager.evictCompletedJobs()).toBe(3);
		// The spy's call log holds each run's options.
		vi.restoreAllMocks();
		const leases = artifactsDirsFromRegistry();
		const removals: Array<Promise<unknown>> = [];
		try {
			// A leak pins every record; the conservative stack scan may pin the last one dropped (see liveAfterGc).
			expect(await liveAfterGc(jobs)).toBeLessThanOrEqual(1);
			expect(isDisposed()).toBe(false);
		} finally {
			const rm = fs.rm;
			vi.spyOn(fs, "rm").mockImplementation((target, options) => {
				const removal = rm(target, options);
				removals.push(removal.catch(() => undefined));
				return removal;
			});
			dispose();
			await Promise.all(removals);
		}
		expect(leases).toHaveLength(3);
		expect(artifactsDirsFromRegistry()).toEqual([]);
		for (const lease of leases) expect(existsSync(lease)).toBe(false);
	});
});
