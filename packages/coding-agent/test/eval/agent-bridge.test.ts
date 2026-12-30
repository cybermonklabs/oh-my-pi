import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	runEvalAgent,
	type EvalAgentBridgeOptions,
	type EvalAgentResult,
} from "@oh-my-pi/pi-coding-agent/eval/agent-bridge";
import { runEvalWait } from "@oh-my-pi/pi-coding-agent/eval/handle-bridge";
import {
	artifactsDirsFromRegistry,
	resetRegisteredArtifactDirsForTests,
} from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as taskDiscovery from "@oh-my-pi/pi-coding-agent/task/discovery";
import * as taskExecutor from "@oh-my-pi/pi-coding-agent/task/executor";
import * as isolationRunner from "@oh-my-pi/pi-coding-agent/task/isolation-runner";
import { runStructuredSubagent } from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import type { SingleResult } from "@oh-my-pi/pi-tui/tools/task";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { postmortem } from "@oh-my-pi/pi-utils";

import { cfgTaskIsolationEnabled } from "@oh-my-pi/pi-coding-agent/task/settings";

const jobManagers = new Set<AsyncJobManager>();

function isEvalAgentResult(value: unknown): value is EvalAgentResult {
	return (
		value !== null &&
		typeof value === "object" &&
		"details" in value &&
		"text" in value &&
		typeof value.text === "string" &&
		value.details !== null &&
		typeof value.details === "object"
	);
}

async function runEvalAgentAndWait(args: unknown, options: EvalAgentBridgeOptions): Promise<EvalAgentResult> {
	let manager = options.session.asyncJobManager;
	if (!manager) {
		const created = new AsyncJobManager({});
		Object.assign(options.session, { asyncJobManager: created });
		jobManagers.add(created);
		manager = created;
	}
	const handle = await runEvalAgent(args, options);
	const waited = await runEvalWait({ items: [{ kind: "agent", id: handle.id }] }, options);
	const snapshot = waited.items[0];
	if (!snapshot || snapshot.status === "running") throw new Error(`Agent handle ${handle.id} did not settle`);
	if (snapshot.status === "failed" || snapshot.status === "cancelled") {
		throw new Error(snapshot.error || `Agent handle ${handle.id} failed`);
	}
	const result = manager.getJob(handle.id)?.latestDetails?.evalResult;
	if (!isEvalAgentResult(result)) throw new Error(`Agent handle ${handle.id} returned no eval result`);
	return result;
}

function createResult(overrides: Partial<SingleResult> = {}): SingleResult {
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
		...overrides,
	};
}

function createUsage(output: number) {
	return {
		input: 9_000,
		output,
		cacheRead: 8_000,
		cacheWrite: 7_000,
		totalTokens: 24_000 + output,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

/** Ends the budget sessions the running case made, as a parent session ends: that removes their agents' leases. */
const budgetSessionEnds: Array<() => void> = [];

function createBudgetSession(sessionManager: SessionManager): ToolSession {
	const callbacks = new Set<() => void>();
	let disposed = false;
	budgetSessionEnds.push(() => {
		disposed = true;
		for (const callback of callbacks) callback();
		callbacks.clear();
	});
	return {
		cwd: "/tmp",
		settings: Settings.isolated(),
		getSessionSpawns: () => "*",
		getSessionFile: () => null,
		getTurnBudget: () => sessionManager.getTurnBudget(),
		recordEvalSubagentUsage: (output: number) => sessionManager.recordEvalSubagentOutput(output),
		registerDisposeCallback: (callback: () => void) => {
			callbacks.add(callback);
			return () => callbacks.delete(callback);
		},
		isDisposed: () => disposed,
	} as unknown as ToolSession;
}

/** End the running case's budget sessions; the eval agents' leases still on disk once their removals had time. */
async function endBudgetSessions(): Promise<string[]> {
	const leases = artifactsDirsFromRegistry().filter(dir => /omp-eval-agent-[^/]+$/.test(dir));
	for (const end of budgetSessionEnds.splice(0)) end();
	for (let turn = 0; turn < 200 && leases.some(lease => existsSync(lease)); turn++) await Bun.sleep(5);
	return leases.filter(lease => existsSync(lease));
}

describe("runEvalAgent", () => {
	// The case's own leases only: an earlier test file can leave others in the process-wide set.
	beforeEach(resetRegisteredArtifactDirsForTests);

	afterEach(async () => {
		vi.restoreAllMocks();
		await Promise.all([...jobManagers].map(manager => manager.dispose()));
		jobManagers.clear();
		// A case's parent session ends after it, as one does: no eval agent's lease may stay on disk then.
		expect(await endBudgetSessions()).toEqual([]);
	});

	it("updates the real turn budget by output tokens only", async () => {
		const agent: AgentDefinition = {
			name: "task",
			description: "Task agent",
			systemPrompt: "Handle task",
			source: "bundled",
		};
		const sessionManager = SessionManager.inMemory();
		sessionManager.beginTurnBudget(100_000, true);
		vi.spyOn(taskDiscovery, "discoverAgents").mockResolvedValue({ agents: [agent], projectAgentsDir: null });
		vi.spyOn(taskExecutor, "runSubprocess").mockResolvedValue(createResult({ usage: createUsage(1_234) }));

		await runEvalAgentAndWait({ prompt: "do work", agent: "task" }, { session: createBudgetSession(sessionManager) });

		expect(sessionManager.getTurnBudget()).toEqual({
			total: 100_000,
			spent: 1_234,
			hard: true,
		});
	});

	it("charges output exactly once when an eval-spawned subagent returns an error", async () => {
		const agent: AgentDefinition = {
			name: "task",
			description: "Task agent",
			systemPrompt: "Handle task",
			source: "bundled",
		};
		const sessionManager = SessionManager.inMemory();
		sessionManager.beginTurnBudget(100_000, false);
		vi.spyOn(taskDiscovery, "discoverAgents").mockResolvedValue({ agents: [agent], projectAgentsDir: null });
		vi.spyOn(taskExecutor, "runSubprocess").mockResolvedValue(
			createResult({
				exitCode: 1,
				error: "agent failed",
				stderr: "agent failed",
				usage: createUsage(2_345),
			}),
		);

		await expect(
			runEvalAgentAndWait({ prompt: "do work", agent: "task" }, { session: createBudgetSession(sessionManager) }),
		).rejects.toThrow("agent failed");

		expect(sessionManager.getTurnBudget().spent).toBe(2_345);
	});

	it("charges isolated output before a later cleanup failure", async () => {
		const agent: AgentDefinition = {
			name: "task",
			description: "Task agent",
			systemPrompt: "Handle task",
			source: "bundled",
		};
		const sessionManager = SessionManager.inMemory();
		sessionManager.beginTurnBudget(100_000, true);
		const session = createBudgetSession(sessionManager);
		cfgTaskIsolationEnabled.set(session.settings, true);
		vi.spyOn(taskDiscovery, "discoverAgents").mockResolvedValue({ agents: [agent], projectAgentsDir: null });
		vi.spyOn(isolationRunner, "prepareIsolationContext").mockResolvedValue({ repoRoot: "/tmp" });
		vi.spyOn(isolationRunner, "runIsolatedSubprocess").mockImplementation(async options => {
			options.onSubprocessResult?.(createResult({ usage: createUsage(4_567) }));
			throw new Error("cleanup failed");
		});

		await expect(
			runEvalAgentAndWait({ prompt: "do work", agent: "task", isolated: true }, { session }),
		).rejects.toThrow("cleanup failed");

		expect(sessionManager.getTurnBudget().spent).toBe(4_567);
	});

	it("does not route ordinary task subagents through the eval budget accumulator", async () => {
		const agent: AgentDefinition = {
			name: "task",
			description: "Task agent",
			systemPrompt: "Handle task",
			source: "bundled",
		};
		const recordEvalSubagentUsage = vi.fn();
		const session = {
			cwd: "/tmp",
			settings: Settings.isolated(),
			getSessionSpawns: () => "*",
			getSessionFile: () => null,
			recordEvalSubagentUsage,
		} as unknown as ToolSession;
		vi.spyOn(taskDiscovery, "discoverAgents").mockResolvedValue({ agents: [agent], projectAgentsDir: null });
		vi.spyOn(taskExecutor, "runSubprocess").mockResolvedValue(createResult({ usage: createUsage(3_456) }));

		await runStructuredSubagent({
			session,
			invocationKind: "task",
			assignment: "do work",
			agent: "task",
		});

		expect(recordEvalSubagentUsage).not.toHaveBeenCalled();
	});
});

describe("runEvalAgent temporary lease", () => {
	const agent: AgentDefinition = {
		name: "task",
		description: "Task agent",
		systemPrompt: "Handle task",
		source: "bundled",
	};

	// Each case owns the artifacts-dir set: an earlier case or test file can leave a lease in it.
	beforeEach(resetRegisteredArtifactDirsForTests);

	afterEach(async () => {
		vi.restoreAllMocks();
		await Promise.all([...jobManagers].map(manager => manager.dispose()));
		jobManagers.clear();
		resetRegisteredArtifactDirsForTests();
		budgetSessionEnds.length = 0;
	});

	/** A parent with no session file that reports its disposal, as an SDK session does, with its own job manager. */
	function disposableParent(): { session: ToolSession; dispose(): void } {
		const callbacks = new Set<() => void>();
		let disposed = false;
		const asyncJobManager = new AsyncJobManager({});
		jobManagers.add(asyncJobManager);
		const session = {
			...createBudgetSession(SessionManager.inMemory()),
			asyncJobManager,
			registerDisposeCallback: (callback: () => void) => {
				callbacks.add(callback);
				return () => callbacks.delete(callback);
			},
			isDisposed: () => disposed,
		} as unknown as ToolSession;
		return {
			session,
			dispose: () => {
				disposed = true;
				for (const callback of callbacks) callback();
				callbacks.clear();
			},
		};
	}

	/** Each lease removal a process exit waits for, by lease, with what the lease held when its removal began. */
	function captureRemovals(): Map<string, { held: string[]; wait: () => unknown }> {
		const removals = new Map<string, { held: string[]; wait: () => unknown }>();
		const register = postmortem.register;
		vi.spyOn(postmortem, "register").mockImplementation((id, callback, options) => {
			const prefix = "artifacts-removal:";
			if (id.startsWith(prefix)) {
				const lease = id.slice(prefix.length);
				removals.set(lease, {
					held: existsSync(lease) ? readdirSync(lease) : [],
					wait: () => callback(postmortem.Reason.EXIT),
				});
			}
			return register(id, callback, options);
		});
		return removals;
	}

	it("removes a session-less eval agent's lease from disk when its parent session ends", async () => {
		const parent = disposableParent();
		vi.spyOn(taskDiscovery, "discoverAgents").mockResolvedValue({ agents: [agent], projectAgentsDir: null });
		vi.spyOn(taskExecutor, "runSubprocess").mockImplementation(async options => createResult({ id: options.id }));
		const removals = captureRemovals();

		await runEvalAgentAndWait({ prompt: "do work", agent: "task" }, { session: parent.session });
		const leases = artifactsDirsFromRegistry().filter(dir => /omp-eval-agent-[^/]+$/.test(dir));
		expect(leases).toHaveLength(1);
		const lease = leases[0]!;
		expect(existsSync(lease)).toBe(true);
		expect(removals.has(lease)).toBe(false);

		parent.dispose();
		await removals.get(lease)?.wait();
		expect(removals.has(lease)).toBe(true);
		expect(existsSync(lease)).toBe(false);
		expect(artifactsDirsFromRegistry()).not.toContain(lease);
	});

	it("keeps an eval agent's lease for the recovery files its failure names, then removes it with its parent", async () => {
		// The failure's recovery hint writes the run's nested patches into the lease after the run returns. A parent
		// disposed before then must not have the lease removed under it, and must not leave it behind either.
		const parent = disposableParent();
		cfgTaskIsolationEnabled.set(parent.session.settings, true);
		vi.spyOn(taskDiscovery, "discoverAgents").mockResolvedValue({ agents: [agent], projectAgentsDir: null });
		vi.spyOn(isolationRunner, "prepareIsolationContext").mockResolvedValue({ repoRoot: "/tmp" });
		vi.spyOn(isolationRunner, "runIsolatedSubprocess").mockImplementation(async options => {
			parent.dispose();
			return createResult({
				id: options.agentId,
				exitCode: 1,
				error: "agent failed",
				nestedPatches: [{ relativePath: "sub", patch: "diff --git a/x b/x\n" }],
			});
		});
		const removals = captureRemovals();

		const handle = await runEvalAgent(
			{ prompt: "do work", agent: "task", isolated: true },
			{ session: parent.session },
		);
		const [snapshot] = (await runEvalWait({ items: [{ kind: "agent", id: handle.id }] }, { session: parent.session }))
			.items;
		const patch = `${handle.id}.nested-0-sub.patch`;
		expect(snapshot).toMatchObject({ status: "failed", error: expect.stringContaining(patch) });
		expect(removals.size).toBe(1);
		const [[lease, removal]] = [...removals];
		await removal.wait();
		expect(removal.held).toEqual([patch]);
		expect(existsSync(lease)).toBe(false);
		expect(artifactsDirsFromRegistry()).not.toContain(lease);
	});
});
