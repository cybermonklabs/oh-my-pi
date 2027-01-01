// Contracts: task tool spawn routing (rework-contracts.md §3): detached job delivery and the
// task.maxConcurrency spawn semaphore. Param validation lives in task-schema.test.ts.
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { snapshotJobs } from "@oh-my-pi/pi-coding-agent/async/job-control";
import { type AsyncJob, AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { createAgentsHubDeps } from "@oh-my-pi/pi-coding-agent/modes/agents-hub-deps";
import * as registryHelpers from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, type RegisterInput } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import * as isolationRunner from "@oh-my-pi/pi-coding-agent/task/isolation-runner";
import { Semaphore } from "@oh-my-pi/pi-coding-agent/task/parallel";
import {
	cfgTaskAgentModelOverrides,
	cfgTaskBatch,
	cfgTaskMaxConcurrency,
} from "@oh-my-pi/pi-coding-agent/task/settings";
import * as structuredSubagentModule from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import type { AgentProgress, SingleResult, TaskParams } from "@oh-my-pi/pi-coding-agent/task/task-details";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { RpcTimeoutError } from "@oh-my-pi/pi-coding-agent/thread/rpc";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WaitTool } from "@oh-my-pi/pi-coding-agent/tools/wait";
import { logger } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const taskAgent: AgentDefinition = {
	name: "task",
	description: "General-purpose task agent",
	systemPrompt: "You are a task agent.",
	source: "bundled",
};

function makeResult(id: string, overrides: Partial<SingleResult> = {}): SingleResult {
	return {
		index: 0,
		id,
		agent: "task",
		agentSource: "bundled",
		task: "task prompt",
		assignment: "Do the thing.",
		exitCode: 0,
		output: "All done.",
		stderr: "",
		truncated: false,
		durationMs: 5,
		tokens: 0,
		requests: 1,
		...overrides,
	};
}

function getJobProgress(job: AsyncJob): AgentProgress | undefined {
	const progress = job.latestDetails?.progress;
	return Array.isArray(progress) ? progress[0] : undefined;
}

async function pollUntil(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
	const start = Date.now();
	while (!predicate()) {
		if (Date.now() - start > timeoutMs) throw new Error("pollUntil timed out");
		await Bun.sleep(5);
	}
}

function registerAgent(id: string, session: object, extra: Partial<RegisterInput> = {}): void {
	AgentRegistry.global().register({
		id,
		displayName: id,
		kind: "sub",
		parentId: "Main",
		session: session as never,
		...extra,
	});
}

function useAgent(overrides: Partial<AgentDefinition>): void {
	vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
		agents: [{ ...taskAgent, ...overrides }],
		projectAgentsDir: null,
	});
}

function mockRuns(): Mock<typeof executorModule.runSubprocess> {
	return vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => makeResult(options.id ?? "?"));
}

/** Holds each job body inside the executor until `release(id)`. */
function mockGatedRuns() {
	const started: string[] = [];
	const gates = new Map<string, PromiseWithResolvers<void>>();
	const gate = (id: string) => gates.get(id) ?? gates.set(id, Promise.withResolvers<void>()).get(id)!;
	const spy = vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
		const id = options.id ?? "?";
		started.push(id);
		await gate(id).promise;
		return makeResult(id);
	});
	return { spy, started, release: (id: string) => gate(id).resolve() };
}

/** Whether the `n`th job to ask for a spawn permit still waits for one, once every microtask of a grant has run. */
function trackPermits() {
	const acquire = vi.spyOn(Semaphore.prototype, "acquire");
	return async (n: number): Promise<boolean> => {
		await pollUntil(() => acquire.mock.results.length >= n);
		const settled = Promise.withResolvers<void>();
		setImmediate(settled.resolve);
		await settled.promise;
		return Bun.peek.status(acquire.mock.results[n - 1]!.value) === "pending";
	};
}

/** Emits `initial` progress, then exposes `publish(metadata)` until released with `settled` results. */
function mockProgressRun(initial: Partial<AgentProgress>, settled: Partial<SingleResult> = {}) {
	const gate = Promise.withResolvers<void>();
	let publish: ((metadata: Partial<AgentProgress>) => void) | undefined;
	vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
		const progress: AgentProgress = {
			...makeResult(options.id ?? "?"),
			status: "running",
			recentTools: [],
			recentOutput: [],
			toolCount: 0,
			cost: 0,
			...initial,
		};
		options.onProgress?.(progress);
		publish = metadata => options.onProgress?.({ ...progress, ...metadata });
		await gate.promise;
		return makeResult(options.id ?? "?", settled);
	});
	return {
		ready: () => pollUntil(() => publish !== undefined),
		publish: (metadata: Partial<AgentProgress>) => publish!(metadata),
		release: () => gate.resolve(),
	};
}

/** Runs `body` and returns the rejections nobody handled while it ran, after the microtasks it left settle. */
async function unhandledRejections(body: () => Promise<void>): Promise<unknown[]> {
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => {
		unhandled.push(reason);
	};
	process.on("unhandledRejection", onUnhandled);
	try {
		await body();
		await Bun.sleep(10);
	} finally {
		process.off("unhandledRejection", onUnhandled);
	}
	return unhandled;
}

/** A native promise whose `key` getter throws, as one from another realm or behind a proxy can. */
function withThrowingGetter(key: "constructor" | "then"): Promise<void> {
	const promise = Promise.resolve();
	Object.defineProperty(promise, key, {
		get() {
			throw new Error(`${key} read failed`);
		},
	});
	return promise;
}

/** A thrown value that cannot be inspected: a revoked proxy throws on `instanceof` and on every read. */
function uninspectable(): unknown {
	const { proxy, revoke } = Proxy.revocable({}, {});
	revoke();
	return proxy;
}

/**
 * Promise-like values a report or update callback can return, with the error each fails with: the first two throw
 * when read; the next two fail only through the rejected promise they fulfil with, and the second of them then
 * answers again, which a promise ignores; the fifth fulfils with itself, a cycle the helper must end. The last is a
 * control: the longest chain the helper follows (its bound is 32 adoptions after the first value), which settles.
 */
const hostileResults = [
	[
		"a promise whose constructor getter throws",
		(): unknown => withThrowingGetter("constructor"),
		"constructor read failed",
	],
	["a promise whose then getter throws", (): unknown => withThrowingGetter("then"), "then read failed"],
	[
		"a thenable that fulfils with a rejected promise",
		(): unknown => ({
			then: (fulfil: (value: unknown) => void) => {
				fulfil(Promise.reject(new Error("inner report failed")));
			},
		}),
		"inner report failed",
	],
	[
		"a thenable that answers again after it fulfils with a rejected promise",
		(): unknown => ({
			then: (fulfil: (value: unknown) => void, reject: (error: unknown) => void) => {
				fulfil(Promise.reject(new Error("first answer failed")));
				fulfil(undefined);
				reject(new Error("second answer"));
				throw new Error("late throw");
			},
		}),
		"first answer failed",
	],
	[
		"a thenable that fulfils with itself",
		(): unknown => {
			// The test's own valve: past 1,000 calls it fulfils with no thenable, so a helper without a bound ends too.
			let calls = 0;
			const cycle: { then(fulfil: (value: unknown) => void): void } = {
				then: fulfil => {
					calls++;
					fulfil(calls < 1_000 ? cycle : undefined);
				},
			};
			return cycle;
		},
		"thenables in a row fulfilled with a thenable",
	],
	[
		"a chain of 33 thenables that ends in a plain object",
		(): unknown => {
			let link: unknown = { done: true };
			for (let made = 0; made < 33; made++) {
				const next = link;
				link = {
					then: (fulfil: (value: unknown) => void) => {
						fulfil(next);
					},
				};
			}
			return link;
		},
		undefined,
	],
] as const;

/**
 * Whether `warn` logged that the optional `step` failed with an error whose text holds `error`; with no `error`,
 * whether it logged that the step failed at all.
 */
function loggedFailure(warn: { mock: { calls: unknown[][] } }, step: string, error = ""): boolean {
	return warn.mock.calls.some(([message, context]) => {
		const fields: { readonly error?: unknown } = Object(context);
		return message === `task: ${step} failed` && String(fields.error).includes(error);
	});
}

describe("task spawn routing", () => {
	const managers: AsyncJobManager[] = [];

	async function setup(
		settings: Record<string, unknown> = {},
		extra: Partial<ToolSession> = {},
		managerOptions: { retentionMs?: number; retainedArtifactsCleanupGraceMs?: number } = {},
	) {
		const manager = new AsyncJobManager({ onJobComplete: () => {}, ...managerOptions });
		managers.push(manager);
		const session = {
			cwd: "/tmp",
			hasUI: false,
			settings: Settings.isolated(settings),
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			asyncJobManager: manager,
			...extra,
		} as unknown as ToolSession;
		const tool = await TaskTool.create(session);
		const spawn = async (name: string, params: Partial<TaskParams> = {}) => {
			const result = await tool.execute(`tc-${name}`, { agent: "task", name, task: `Work ${name}.`, ...params });
			const job = manager.getJob(result.details?.async?.jobId ?? "");
			if (!job) throw new Error(`${name} did not spawn`);
			return job;
		};
		const settle = async (name: string, params: Partial<TaskParams> = {}) => {
			const job = await spawn(name, params);
			await job.promise;
			return job;
		};
		return { manager, session, tool, spawn, settle };
	}

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
		useAgent({});
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		for (const manager of managers.splice(0)) await manager.dispose({ timeoutMs: 1000 });
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
	});

	it("returns immediately on spawn and delivers the follow-up hint when the job completes", async () => {
		useAgent({ model: ["anthropic/claude-sonnet-4"] });
		const runs = mockGatedRuns();
		const { manager, tool } = await setup({ "task.agentModelOverrides": { task: "openai/gpt-4.1-mini" } });
		const result = await tool.execute("tc-spawn", { agent: "task", name: "Spawnling", task: "Do the thing." });
		const text = result.content.find(part => part.type === "text")?.text ?? "";
		const jobId = result.details!.async!.jobId;
		expect(text).toContain("Spawned agent `Spawnling`");
		expect(text).toContain(`job \`${jobId}\``);
		const job = manager.getJob(jobId)!;
		expect(job.status).toBe("running");
		expect(job.resultText).toBeUndefined();

		// A finished run leaves its agent registered, idle, with its session live.
		registerAgent("Spawnling", { isStreaming: false }, { status: "idle" });
		runs.release("Spawnling");
		await job.promise;
		expect(job.status).toBe("completed");
		expect(job.resultText).toContain("history://Spawnling");
		expect(runs.spy.mock.calls.map(([options]) => options.modelOverride)).toEqual([["openai/gpt-4.1-mini"]]);
	});

	it("records on the spawned job the call that launched it, for a move of the conversation to follow", async () => {
		mockRuns();
		const { settle } = await setup();
		expect((await settle("Launched")).toolCallId).toBe("tc-Launched");
	});

	it("owes the parent no reply once the spawn job of the child it messaged has delivered", async () => {
		const runs = mockGatedRuns();
		const registry = AgentRegistry.global();
		const { session: parent, spawn } = await setup(
			{ "launch.enabled": false },
			{ agentRegistry: registry, getAgentId: () => "Main" },
		);
		const mainSession = { isStreaming: true, hasIrcInterrupts: () => false };
		registerAgent("Main", mainSession, { kind: "main", parentId: undefined, status: "running" });
		const job = await spawn("Spawnling");
		// The child is mid-run when its parent sends it a follow-up.
		const child = { isStreaming: true, deliverIrcMessage: async () => "injected" as const };
		registerAgent("Spawnling", child);
		const receipt = await IrcBus.global().send({ from: "Main", to: "Spawnling", body: "check the mask path too" });
		expect(receipt.outcome).toBe("injected");
		const waiting = new WaitTool(parent).execute("wait-job", {});
		child.isStreaming = false;
		runs.release("Spawnling");
		expect((await waiting).details?.jobs?.[0]).toMatchObject({ id: job.id, status: "completed" });

		// The job carried the child's result: it did not end without replying, and nothing is owed.
		const again = await new WaitTool(parent).execute("wait-again", {});
		expect(again.content[0]).toMatchObject({
			text: expect.stringContaining("no agent you messaged this run owes a reply"),
		});
	});

	it("uses the persisted /agents model after replacing a session-only task selection", async () => {
		useAgent({ model: ["@task"] });
		const runSpy = mockRuns();
		const { session, settle } = await setup();
		const auth = createInMemoryAuthStorage();
		try {
			const deps = createAgentsHubDeps(session.cwd, session.settings, new ModelRegistry(auth), () => ({
				explicit: [],
				configured: [],
				configuredLevel: "user",
				mode: "explicit-only",
			}));
			cfgTaskAgentModelOverrides.override(session.settings, { task: "anthropic/claude-opus-5" });
			await settle("Old");
			deps.setAgentOverride("model", "task", "anthropic/claude-opus-5-5");
			await settle("New");
			expect(runSpy.mock.calls.map(([options]) => options.modelOverride)).toEqual([
				["anthropic/claude-opus-5"],
				["anthropic/claude-opus-5-5"],
			]);
		} finally {
			auth.close();
		}
	});

	it("fires before_subagent_spawn once per child even though the task preflight resolves policy first", async () => {
		useAgent({ model: ["anthropic/claude-sonnet-4"] });
		const runSpy = mockRuns();
		const signals: Array<AbortSignal | undefined> = [];
		const { settle } = await setup(
			{},
			{
				emitBeforeSubagentSpawn: async (_event, signal) => {
					signals.push(signal);
					return { model: `openai/gpt-4.1-mini-${signals.length}`, note: `pool ${signals.length}` };
				},
			},
		);
		await settle("Routed");
		expect(signals).toHaveLength(1);
		expect(signals[0]).toBeInstanceOf(AbortSignal);
		expect(runSpy.mock.calls[0]?.[0]).toMatchObject({
			modelOverride: ["openai/gpt-4.1-mini-1"],
			modelRoute: "pool 1",
		});
	});

	it.each([
		["tells the parent an isolated agent cannot be messaged instead of calling it idle", {}, false],
		// The runner keeps the workspace when captured changes could not be written; the hint must
		// not contradict that recovery path, and a run needing manual recovery is not "completed".
		[
			"does not claim the worktree is gone when the runner retained it",
			{
				patchPath: undefined,
				error: "Patch capture failed: EACCES. Isolation workspace retained at /wt/sandboxed/m — recover the changes from it; `omp worktree clear` reclaims it once this session has exited.",
			},
			true,
		],
	] as const)("%s", async (_label, runnerOverrides, retained) => {
		vi.spyOn(isolationRunner, "prepareIsolationContext").mockResolvedValue({ repoRoot: "/repo-root" });
		vi.spyOn(isolationRunner, "runIsolatedSubprocess").mockImplementation(async opts => ({
			...makeResult(opts.agentId),
			isolated: true,
			patchPath: `${opts.artifactsDir}/${opts.agentId}.patch`,
			...runnerOverrides,
		}));
		const { settle } = await setup({ "task.isolation.enabled": true, "task.isolation.apply": false });
		const job = await settle("Sandboxed", { isolated: true });
		const delivered = `${job.resultText ?? ""}${job.errorText ?? ""}`;
		expect(delivered).toContain("Sandboxed ran isolated and cannot be resumed or messaged");
		expect(delivered).toContain("history://Sandboxed");
		for (const stale of ["is now idle", "message it via", "removed"]) expect(delivered).not.toContain(stale);
		expect(job.status).toBe(retained ? "failed" : "completed");
		if (retained) expect(delivered).toContain("Isolation workspace retained at /wt/sandboxed/m");
	});

	it.each([
		["retains an attached advisor through teardown", true, undefined, true],
		["publishes an advisor attached at completion", undefined, true, true],
		["omits an explicitly inactive advisor", false, false, undefined],
	] as const)("%s in detached job snapshots", async (_label, liveAdvisor, settledAdvisor, expectedAdvisor) => {
		// Configuration alone must not claim an attached runtime.
		useAgent({ advisor: true });
		const resolved = {
			resolvedModel: "custom/coding-router:max:high",
			resolvedModelIdentity: "custom/coding-router:max",
			resolvedThinkingLevel: ThinkingLevel.High,
		};
		const run = mockProgressRun({ ...resolved, tokens: 1 }, { ...resolved, advisor: settledAdvisor });
		const { session, spawn } = await setup();
		const job = await spawn("Advised");
		const snapshot = () => snapshotJobs(session, [job])[0];
		try {
			await pollUntil(() => snapshot()?.resolvedModel === resolved.resolvedModel);
			expect(snapshot()).toMatchObject({ id: job.id, status: "running", ...resolved });
			expect(snapshot()?.advisor).toBeUndefined();

			run.publish({ tokens: 2, advisor: liveAdvisor });
			await pollUntil(() => getJobProgress(job)?.tokens === 2);
			expect(snapshot()?.advisor).toBe(liveAdvisor === true ? true : undefined);
			expect(snapshot()?.status).toBe("running");
		} finally {
			run.release();
			await job.promise;
		}
		expect(snapshot()).toMatchObject({ status: "completed", ...resolved });
		expect(snapshot()?.advisor).toBe(expectedAdvisor);
	});

	it.each([
		["streams the generated label into", "Trace the flaky retry", undefined, "Trace the flaky retry"],
		["keeps a label that lands only at completion in", undefined, "Fix the cache key", "Fix the cache key"],
	] as const)("%s detached job progress", async (_label, liveLabel, settledLabel, expectedLabel) => {
		// Background spawns copy child progress into the job row field by field; the
		// generated task label must survive that copy or job rows show the raw brief.
		const run = mockProgressRun({ tokens: 1 }, { description: settledLabel });
		const { spawn } = await setup();
		const job = await spawn("Labelled");
		try {
			await run.ready();
			expect(getJobProgress(job)?.description).toBeUndefined();
			run.publish({ tokens: 2, description: liveLabel });
			await pollUntil(() => getJobProgress(job)?.tokens === 2);
			expect(getJobProgress(job)?.description).toBe(liveLabel);
		} finally {
			run.release();
			await job.promise;
		}
		expect(getJobProgress(job)).toMatchObject({ status: "completed", description: expectedLabel });
	});

	it("forwards current-call fields and clears stale model metadata and fallback state from detached progress", async () => {
		const run = mockProgressRun({
			resolvedModel: "custom/coding-router:max:high",
			resolvedModelIdentity: "custom/coding-router:max",
			resolvedThinkingLevel: ThinkingLevel.High,
			resolvedModelIsFallback: true,
		});
		const { session, spawn } = await setup();
		const job = await spawn("Metadata");
		const snapshot = () => snapshotJobs(session, [job])[0];
		const progress = () => getJobProgress(job);
		const cleared = { resolvedModel: undefined, resolvedModelIdentity: undefined, resolvedThinkingLevel: undefined };
		try {
			await run.ready();
			const call = {
				currentToolArgs: "needle",
				currentToolArgsKey: "pattern",
				currentToolIntent: "Searching for the symbol",
				currentToolStartMs: 1234,
			};
			run.publish({ currentTool: "grep", ...call, lastIntent: "Searching for the symbol" });
			await pollUntil(() => progress()?.currentTool === "grep");
			expect(progress()).toMatchObject(call);
			// A following call without an intent must not keep the previous call's.
			run.publish({
				currentTool: "read",
				currentToolArgsKey: "path",
				currentToolIntent: undefined,
				currentToolStartMs: 5678,
				lastIntent: "Searching for the symbol",
			});
			await pollUntil(() => progress()?.currentTool === "read");
			expect(progress()?.currentToolIntent).toBeUndefined();
			expect(progress()).toMatchObject({ currentToolArgsKey: "path", currentToolStartMs: 5678 });

			expect(snapshot()?.resolvedThinkingLevel).toBe(ThinkingLevel.High);
			expect(progress()?.resolvedModelIsFallback).toBe(true);
			run.publish({ ...cleared, resolvedModelIsFallback: true });
			await pollUntil(() => snapshot()?.resolvedModel === undefined);
			expect(progress()?.resolvedModelIsFallback).toBeUndefined();

			run.publish({});
			await pollUntil(() => progress()?.resolvedModelIsFallback === true);
			run.publish({ ...cleared, resolvedModel: "custom/legacy:low", resolvedModelIsFallback: undefined });
			await pollUntil(() => snapshot()?.resolvedModel === "custom/legacy:low");
			expect(snapshot()?.resolvedModelIdentity ?? snapshot()?.resolvedThinkingLevel).toBeUndefined();
			expect(progress()?.resolvedModelIsFallback).toBeUndefined();

			run.publish({ resolvedModelIsFallback: false });
			await pollUntil(() => progress()?.resolvedModelIsFallback === false);
			run.publish({});
			await pollUntil(() => progress()?.resolvedModelIsFallback === true);
		} finally {
			run.release();
			await job.promise;
		}
		const settled = snapshot();
		expect(settled?.status).toBe("completed");
		expect(
			settled?.resolvedModel ?? settled?.resolvedModelIdentity ?? settled?.resolvedThinkingLevel,
		).toBeUndefined();
		expect(progress()?.resolvedModelIsFallback).toBeUndefined();
	});

	it.each([undefined, false, true])(
		"uses the settled model's authoritative fallback state (%s), not the previous model's",
		async settledFallback => {
			const model = (id: string, fallback: boolean | undefined) => ({
				resolvedModel: id,
				resolvedModelIdentity: id,
				resolvedModelIsFallback: fallback,
			});
			const run = mockProgressRun(
				model("custom/previous", settledFallback !== true),
				model("custom/settled", settledFallback),
			);
			const { spawn } = await setup();
			const job = await spawn("Fallback");
			try {
				await pollUntil(() => getJobProgress(job)?.resolvedModel === "custom/previous");
				expect(getJobProgress(job)?.resolvedModelIsFallback).toBe(settledFallback !== true);
			} finally {
				run.release();
				await job.promise;
			}
			expect(job.status).toBe("completed");
			expect(getJobProgress(job)).toMatchObject(model("custom/settled", settledFallback));
		},
	);

	it("cleans up the retained artifacts directory once the job is evicted", async () => {
		// Regression (PR #10625): retained artifacts must be deleted once the job leaves the manager.
		const runSpy = mockRuns();
		const artifactsDir = () => runSpy.mock.calls[0]?.[0].artifactsDir;
		// Cleanup runs fire-and-forget; await the real `fs.rm` of the artifacts dir instead of sleeping.
		const rmCalled = Promise.withResolvers<void>();
		const realRm = fs.rm.bind(fs);
		vi.spyOn(fs, "rm").mockImplementation(async (target, opts) => {
			await realRm(target, opts);
			if (target === artifactsDir()) rmCalled.resolve();
		});
		const { manager, settle } = await setup({}, {}, { retentionMs: 0, retainedArtifactsCleanupGraceMs: 0 });
		const job = await settle("Evictling");
		expect(artifactsDir()).toBeTruthy();
		expect(manager.getJob(job.id)).toBeUndefined();
		await rmCalled.promise;
		await expect(fs.stat(artifactsDir()!)).rejects.toThrow();
	});

	it("retains a completed spawn's artifacts and attaches their cleanup to the collision-suffixed job", async () => {
		// Regressions (PR #10625): an in-memory session's temp artifacts dir must survive completion
		// (async deliveries advertise `agent://<id>` handles), and when register() suffixes a colliding
		// job id, cleanup must attach to the new task, not the row still holding the requested id.
		const runSpy = mockRuns();
		const { manager, spawn } = await setup();
		const placeholderGate = Promise.withResolvers<void>();
		manager.register(
			"bash",
			"placeholder",
			async () => {
				await placeholderGate.promise;
				return "placeholder done";
			},
			{ id: "Foo" },
		);
		const job = await spawn("Foo");
		expect(job.id).toBe("Foo-2");
		await job.promise;
		expect(job.status).toBe("completed");
		expect(job.retainedArtifacts?.held).toBe(true);
		expect(manager.getJob("Foo")!.retainedArtifacts).toBeUndefined();
		const artifactsDir = runSpy.mock.calls[0]![0].artifactsDir!;
		expect((await fs.stat(artifactsDir)).isDirectory()).toBe(true);
		placeholderGate.resolve();
		// The row's own slot removes the directory once, when the manager lets the row go: no step looks it up by id.
		await manager.dispose({ timeoutMs: 1000 });
		await pollUntil(() => !existsSync(artifactsDir), 5_000);
		expect(job.retainedArtifacts).toBeUndefined();
		await fs.rm(artifactsDir, { recursive: true, force: true });
	});

	it("serializes job bodies at the cap and settles a cancelled queued spawn without leaking a permit", async () => {
		const runs = mockGatedRuns();
		const waitsForPermit = trackPermits();
		const { manager, spawn } = await setup({ "task.maxConcurrency": 1 });

		const first = await spawn("First");
		await pollUntil(() => runs.started.length === 1);
		// B parks at the semaphore (queued: markRunning never ran) and settles when cancelled there.
		const second = await spawn("Second");
		expect(second.queued).toBe(true);
		expect(manager.cancel(second.id)).toBe(true);
		await second.promise;
		expect(second.status).toBe("cancelled");

		// C must stay parked while A holds the cap: a phantom release from B would admit it.
		const third = await spawn("Third");
		expect(await waitsForPermit(3)).toBe(true);
		expect(runs.started).toEqual(["First"]);
		expect(third.queued).toBe(true);

		runs.release("First");
		await first.promise;
		await pollUntil(() => runs.started.length === 2);
		expect(runs.started).toEqual(["First", "Third"]);

		runs.release("Third");
		await third.promise;
		expect([first.status, third.status]).toEqual(["completed", "completed"]);
	});

	it.each([0, 0.5])("runs spawn job bodies unbounded when task.maxConcurrency is %s", async maxConcurrency => {
		const runs = mockGatedRuns();
		const { spawn } = await setup({ "task.maxConcurrency": maxConcurrency });
		const names = ["First", "Second", "Third"];
		const jobs = [];
		for (const name of names) jobs.push(await spawn(name));
		await pollUntil(() => runs.started.length === 3);
		expect(runs.started.sort()).toEqual(names);
		for (const name of names) runs.release(name);
		await Promise.all(jobs.map(job => job.promise));
	});

	it("says of a spawn behind the cap that it is queued, in the reply and in the job's progress, until a slot frees", async () => {
		const runs = mockGatedRuns();
		const { manager, tool } = await setup({ "task.maxConcurrency": 1 });
		// A worker thread's manager runs a job's body only after `register` returned.
		const register = manager.register.bind(manager);
		vi.spyOn(manager, "register").mockImplementation((type, label, run, options) =>
			register(type, label, context => Bun.sleep(0).then(() => run(context)), options),
		);
		const text = async (name: string) =>
			(await tool.execute(`tc-${name}`, { agent: "task", name, task: `Work ${name}.` })).content
				.map(part => (part.type === "text" ? part.text : ""))
				.join("");

		expect(await text("First")).not.toContain("queued");
		expect(await text("Second")).toContain(
			"Spawned agent `Second` (job `Second`), queued: no subagent slot is free (task.maxConcurrency 1); it starts when one frees.",
		);
		const second = manager.getJob("Second")!;
		await pollUntil(() => second.progressText?.startsWith("Queued") === true);
		expect(second.progressText).toBe(
			"Queued for a subagent slot (task.maxConcurrency 1, all held); Second starts when one frees.",
		);
		runs.release("First");
		await pollUntil(() => second.progressText === "Running background task Second...");
		runs.release("Second");
		await second.promise;
	});

	it("marks in a batch's reply the spawns that wait for a slot, and only those", async () => {
		const runs = mockGatedRuns();
		const { manager, tool } = await setup({ "task.maxConcurrency": 2, "task.batch": true });
		const names = ["Alpha", "Beta", "Gamma"];
		const result = await tool.execute("tc-batch", {
			context: "Three pieces of one change.",
			tasks: names.map(name => ({ agent: "task", name, task: `Do ${name}.` })),
		} as TaskParams);
		const lines = result.content
			.map(part => (part.type === "text" ? part.text : ""))
			.join("")
			.split("\n");
		expect(lines[0]).toContain(
			"1 of them is queued: no subagent slot is free (task.maxConcurrency 2); it starts when one frees.",
		);
		expect(lines.filter(line => line.startsWith("- `"))).toEqual([
			"- `Alpha` (job `Alpha`)",
			"- `Beta` (job `Beta`)",
			"- `Gamma` (job `Gamma`), queued for a subagent slot",
		]);
		for (const name of names) runs.release(name);
		await Promise.all(names.map(name => manager.getJob(name)!.promise));
	});

	it("starts no subagent for a spawn whose job the manager refuses, and gives its slot back", async () => {
		const runs = mockRuns();
		const { manager, tool, settle } = await setup({ "task.maxConcurrency": 1 });
		vi.spyOn(manager, "register").mockImplementationOnce(() => {
			throw new Error("Background job limit reached (1).");
		});
		const refused = await tool.execute("tc-refused", { agent: "task", name: "Refused", task: "Work." });
		expect(refused.content[0]).toMatchObject({ text: expect.stringContaining("Background job limit reached (1).") });
		expect((await settle("Next")).status).toBe("completed");
		expect(runs.mock.calls.map(([options]) => options.id)).toEqual(["Next"]);
	});

	it("applies a lowered maxConcurrency to work already queued in the semaphore", async () => {
		const runs = mockGatedRuns();
		const waitsForPermit = trackPermits();
		const release = vi.spyOn(Semaphore.prototype, "release");
		const { session, spawn } = await setup({ "task.maxConcurrency": 4 });
		const names = ["First", "Second", "Third", "Fourth", "Fifth"];
		const jobs: AsyncJob[] = [];
		for (const name of names) jobs.push(await spawn(name));
		const fifth = jobs[4]!;

		await pollUntil(() => runs.started.length === 4);
		expect(runs.started).not.toContain("Fifth");
		expect(fifth.queued).toBe(true);

		cfgTaskMaxConcurrency.override(session.settings, 1);
		runs.release("First");
		await jobs[0]!.promise;
		await pollUntil(() => release.mock.calls.length === 1);
		expect(await waitsForPermit(5)).toBe(true);
		expect(runs.started).toHaveLength(4);
		expect(fifth.queued).toBe(true);

		for (const name of ["Second", "Third", "Fourth"]) runs.release(name);
		await pollUntil(() => runs.started.length === 5);
		runs.release("Fifth");
		await Promise.all(jobs.map(job => job.promise));
	});

	/** Whether `promise` settles within `ms`: a deadline, so a job that never settles fails its row, not the run. */
	async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
		const late = Promise.withResolvers<boolean>();
		const timer = setTimeout(() => late.resolve(false), ms);
		try {
			const settled = promise.then(
				() => true,
				() => true,
			);
			return await Promise.race([settled, late.promise]);
		} finally {
			clearTimeout(timer);
		}
	}

	it.each([
		["answers", true],
		["never answers", false],
	] as const)(
		"delivers a job's result when the follow-up hint's transcript lookup %s",
		async (_, answers) => {
			mockRuns();
			const lookup = vi.spyOn(registryHelpers, "hasResolvableTranscript").mockImplementation(() => {
				return answers ? Promise.resolve(false) : Promise.withResolvers<boolean>().promise;
			});
			const { spawn } = await setup();
			const job = await spawn("Hintless");
			// The hint waits at most 5 s for its lookups; without that bound the job waits on this one for good.
			expect(await settlesWithin(job.promise, 8_000)).toBe(true);
			expect(lookup).toHaveBeenCalled();
			expect(job.status).toBe("completed");
			expect(job.resultText).toContain("All done.");
			if (answers) expect(job.resultText).toContain("Hintless stopped and cannot be messaged");
			else expect(job.resultText).not.toContain("Hintless stopped");
		},
		15_000,
	);

	it("fails a job whose run could not get a subagent slot with that fault, not as aborted before it ran", async () => {
		const runs = mockRuns();
		const slot = Promise.withResolvers<void>();
		vi.spyOn(Semaphore.prototype, "acquire").mockImplementationOnce(() => {
			return slot.promise;
		});
		const registry = AgentRegistry.global();
		const lookup = registry.get.bind(registry);
		let armed = false;
		let looked = 0;
		// The failure's hint looks the agent up; on a worker that is a call to main, which can fail too.
		vi.spyOn(registry, "get").mockImplementation(id => {
			if (!armed || id !== "Slotless") return lookup(id);
			looked++;
			throw new Error("agent lookup timed out");
		});
		const { spawn } = await setup();
		const job = await spawn("Slotless");
		armed = true;
		slot.reject(new Error("slot table corrupt"));
		await job.promise;
		armed = false;
		expect(job.status).toBe("failed");
		expect(job.errorText).toContain("slot table corrupt");
		expect(job.errorText).not.toContain("Aborted before execution");
		expect(job.errorText).not.toContain("agent lookup timed out");
		expect(looked).toBeGreaterThan(0);
		expect(getJobProgress(job)?.status).toBe("failed");
		expect(runs).not.toHaveBeenCalled();
	});

	it("settles a job cancelled while its run waits for a slot as aborted before execution (control)", async () => {
		const runs = mockGatedRuns();
		const waitsForPermit = trackPermits();
		const { manager, spawn } = await setup({ "task.maxConcurrency": 1 });
		const first = await spawn("First");
		await pollUntil(() => runs.started.length === 1);
		const second = await spawn("Second");
		expect(await waitsForPermit(2)).toBe(true);
		expect(manager.cancel(second.id)).toBe(true);
		await second.promise;
		expect(second.status).toBe("cancelled");
		expect(second.errorText).toBe("Aborted before execution");
		expect(getJobProgress(second)?.status).toBe("aborted");
		runs.release("First");
		await first.promise;
		expect(runs.started).toEqual(["First"]);
	});

	it("settles a job with its run's result while its progress reports never answer", async () => {
		mockRuns();
		const { manager, spawn } = await setup();
		const register = manager.register.bind(manager);
		let reports = 0;
		vi.spyOn(manager, "register").mockImplementation((type, label, run, options) => {
			return register(
				type,
				label,
				context => {
					// On a worker a report is a call to main, which has no deadline: these never answer.
					const reportProgress: typeof context.reportProgress = (text, details) => {
						reports++;
						void context.reportProgress(text, details);
						return Promise.withResolvers<void>().promise;
					};
					return run({ ...context, reportProgress });
				},
				options,
			);
		});
		const job = await spawn("Unheard");
		expect(await settlesWithin(job.promise, 5_000)).toBe(true);
		expect(reports).toBeGreaterThan(0);
		expect(job.status).toBe("completed");
		expect(job.resultText).toContain("All done.");
		expect(job.progressText).toBe("Background task Unheard complete.");
	});

	it("frees a run's slot, and keeps its job's result, when the settings read before the release throws", async () => {
		const runs = mockGatedRuns();
		const waitsForPermit = trackPermits();
		const release = vi.spyOn(Semaphore.prototype, "release");
		const { spawn } = await setup({ "task.maxConcurrency": 1 });
		const first = await spawn("First");
		await pollUntil(() => runs.started.length === 1);
		const second = await spawn("Second");
		expect(await waitsForPermit(2)).toBe(true);
		const read = cfgTaskMaxConcurrency.get.bind(cfgTaskMaxConcurrency);
		let armed = true;
		let thrown = 0;
		// The release resizes the slots from the settings first; that read fails once.
		vi.spyOn(cfgTaskMaxConcurrency, "get").mockImplementation(settings => {
			if (!armed) return read(settings);
			armed = false;
			thrown++;
			throw new Error("settings read failed");
		});
		runs.release("First");
		await first.promise;
		expect(thrown).toBe(1);
		await pollUntil(() => runs.started.length === 2);
		expect(release).toHaveBeenCalledTimes(1);
		expect(first.status).toBe("completed");
		expect(first.resultText).toContain("All done.");
		runs.release("Second");
		await second.promise;
		expect(second.status).toBe("completed");
	});

	it("fails a run with its error payload, not a rejection, when the settings read in its body throws", async () => {
		const runs = mockGatedRuns();
		const acquire = Semaphore.prototype.acquire;
		let grants = 0;
		let armed = false;
		// The second run's body starts once the first run frees its slot: arm the settings read for that body alone.
		vi.spyOn(Semaphore.prototype, "acquire").mockImplementation(async function (this: Semaphore, signal) {
			await acquire.call(this, signal);
			grants++;
			if (grants === 2) armed = true;
		});
		const read = cfgTaskBatch.get.bind(cfgTaskBatch);
		let thrown = 0;
		vi.spyOn(cfgTaskBatch, "get").mockImplementation(settings => {
			if (!armed) return read(settings);
			armed = false;
			thrown++;
			throw new Error("settings read failed");
		});
		const { spawn } = await setup({ "task.maxConcurrency": 1 });
		const first = await spawn("First");
		await pollUntil(() => runs.started.length === 1);
		const second = await spawn("Second");
		runs.release("First");
		await first.promise;
		await second.promise;

		expect(thrown).toBe(1);
		expect(first.status).toBe("completed");
		expect(second.status).toBe("failed");
		// The run's own failure text: a rejected body would give the bare error instead.
		expect(second.errorText).toStartWith("Task execution failed: Error: settings read failed");
		expect(runs.started).toEqual(["First"]);
	});

	it.each([
		["a value that cannot be inspected", (): unknown => uninspectable(), "Task execution failed: ", 0],
		[
			"its own failure whose cause cannot be inspected",
			(): unknown => {
				const message = "Subagent execution failed: boom";
				return new structuredSubagentModule.StructuredSubagentError("execution", message, {
					cause: uninspectable(),
					result: makeResult("Thrower", { exitCode: 1, tokens: 4242 }),
				});
			},
			"Task execution failed: Subagent execution failed: boom",
			4242,
		],
	] as const)(
		"fails a run with its error payload, not a rejection, when the run throws %s",
		async (_, thrown, text, tokens) => {
			vi.spyOn(structuredSubagentModule, "runStructuredSubagent").mockImplementation(async () => {
				throw thrown();
			});
			const { settle } = await setup();
			const job = await settle("Thrower");

			expect(job.status).toBe("failed");
			// The run's own failure text: a check that threw on the value would reject the body with its TypeError.
			expect(job.errorText).toStartWith(text);
			// The child's salvaged result, when it had one, reaches the job's progress row.
			expect(getJobProgress(job)?.tokens).toBe(tokens);
		},
	);

	it("answers with the preflight failure when a preflight throws a value that cannot be inspected", async () => {
		vi.spyOn(structuredSubagentModule, "resolveEffectiveSubagentPolicy").mockImplementation(async () => {
			throw uninspectable();
		});
		const { tool } = await setup();
		const reply = await tool.execute("tc-checked", { agent: "task", name: "Checked", task: "Work." });

		expect(reply.isError).toBe(true);
		// task.batch is on by default, so the reply names the item that failed its preflight.
		const text = reply.content.find(part => part.type === "text")?.text ?? "";
		expect(text).toStartWith("Task Checked failed preflight: ");
	});

	it("reports the error of a stopped run whose body began, when its failure cannot be read", async () => {
		const entered = Promise.withResolvers<void>();
		vi.spyOn(structuredSubagentModule, "runStructuredSubagent").mockImplementation(async request => {
			const stopped = Promise.withResolvers<void>();
			if (request.signal?.aborted) stopped.resolve();
			request.signal?.addEventListener("abort", () => stopped.resolve(), { once: true });
			entered.resolve();
			await stopped.promise;
			// A failure whose salvaged result throws when read: the run's catch fails, and its body rejects.
			const failure = new structuredSubagentModule.StructuredSubagentError("execution", "Subagent stopped");
			Object.defineProperty(failure, "result", {
				get() {
					throw new Error("result read failed");
				},
			});
			throw failure;
		});
		const { manager, spawn } = await setup();
		const job = await spawn("Stopped");
		await entered.promise;
		expect(manager.cancel(job.id)).toBe(true);
		await job.promise;

		// The body began, so the job names the failure; "not started" would hide a run that did work.
		expect(job.errorText).toContain("result read failed");
		expect(job.errorText).not.toContain("Aborted before execution");
	});

	it("stops a job's run when the job settles without ever running its body", async () => {
		const started = Promise.withResolvers<void>();
		const aborted = Promise.withResolvers<void>();
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			const gate = Promise.withResolvers<void>();
			const stop = () => {
				aborted.resolve();
				gate.resolve();
			};
			options.signal?.addEventListener("abort", stop, { once: true });
			started.resolve();
			await gate.promise;
			return makeResult(options.id ?? "?");
		});
		const { manager, spawn } = await setup();
		const register = manager.register.bind(manager);
		// On a worker main runs the body; a main that fails first (a lost link) settles the row without it.
		vi.spyOn(manager, "register").mockImplementation((type, label, _run, options) => {
			return register(
				type,
				label,
				async () => {
					await started.promise;
					return "settled without the body";
				},
				options,
			);
		});
		const job = await spawn("Bodiless");
		await job.promise;
		expect(job.resultText).toBe("settled without the body");
		expect(await settlesWithin(aborted.promise, 5_000)).toBe(true);
	});

	it("discards a run whose registration reply was lost, and main's admitted row never runs it", async () => {
		const runs = mockRuns();
		const { manager, tool } = await setup();
		const register = manager.register.bind(manager);
		// The stated limit: on a worker the reply to `register` can time out after main admitted the row.
		vi.spyOn(manager, "register").mockImplementationOnce((type, label, run, options) => {
			register(type, label, run, options);
			throw new RpcTimeoutError("Sync RPC register on main got no reply within 120000ms");
		});
		const reply = await tool.execute("tc-lost", { agent: "task", name: "Lost", task: "Work." });
		const text = "Failed to start background task job: Lost: Sync RPC register on main got no reply within 120000ms";
		// A fresh run waits for its job before its body: the caller learns it never started.
		expect(reply.content[0]).toMatchObject({ text: `${text} (run not started)` });
		const admitted = manager.getJob("Lost");
		expect(admitted).toBeDefined();
		await admitted!.promise;
		expect(admitted!.status).toBe("failed");
		expect(admitted!.errorText).toBe("Aborted before execution");
		expect(runs).not.toHaveBeenCalled();
	});

	it("stops a job's run when its body never ran and each lookup of the job after registration throws", async () => {
		const started = Promise.withResolvers<void>();
		const aborted = Promise.withResolvers<void>();
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			const gate = Promise.withResolvers<void>();
			options.signal?.addEventListener(
				"abort",
				() => {
					aborted.resolve();
					gate.resolve();
				},
				{ once: true },
			);
			started.resolve();
			await gate.promise;
			return makeResult(options.id ?? "?");
		});
		const { manager, tool } = await setup();
		const register = manager.register.bind(manager);
		const lookup = manager.getJob.bind(manager);
		let armed = false;
		vi.spyOn(manager, "register").mockImplementation((type, label, _run, options) => {
			// Main settles the row without the body, as a main that fails before calling it does.
			const jobId = register(
				type,
				label,
				async () => {
					await started.promise;
					return "settled without the body";
				},
				options,
			);
			armed = true;
			return jobId;
		});
		// From the registration on, every lookup of the job fails, as a call to main that times out does on a worker.
		vi.spyOn(manager, "getJob").mockImplementation(id => {
			if (armed) throw new Error("job lookup timed out");
			return lookup(id);
		});
		// Held for the agent, which never registers: the job's settling must drop it, or a later agent of the id gets it.
		IrcBus.global().park({ from: "Main", to: "Lookless", body: "Are you there?" });
		const reply = await tool.execute("tc-lookless", { agent: "task", name: "Lookless", task: "Work." });
		armed = false;
		const job = lookup("Lookless");

		expect(reply.isError).not.toBe(true);
		await job?.promise;
		expect(job?.resultText).toBe("settled without the body");
		expect(await settlesWithin(aborted.promise, 5_000)).toBe(true);
		expect(IrcBus.global().take("Lookless")).toBeUndefined();
	});

	it("keeps at most one progress report in flight, and sends the job's last report at once", async () => {
		const run = mockProgressRun({});
		const { manager, spawn } = await setup();
		const register = manager.register.bind(manager);
		const sent: string[] = [];
		vi.spyOn(manager, "register").mockImplementation((type, label, body, options) => {
			return register(
				type,
				label,
				context => {
					// On a worker a report is a call to main; on a stalled link none answers.
					const reportProgress: typeof context.reportProgress = (text, details) => {
						sent.push(text);
						void context.reportProgress(text, details);
						return Promise.withResolvers<void>().promise;
					};
					return body({ ...context, reportProgress });
				},
				options,
			);
		});
		const job = await spawn("Chatty");
		await run.ready();
		await pollUntil(() => sent.length > 0);
		for (let count = 1; count <= 5; count++) run.publish({ toolCount: count });
		run.release();

		expect(await settlesWithin(job.promise, 5_000)).toBe(true);
		// The first report never answers: the updates behind it wait as one, and only the job's last report goes past.
		expect(sent).toHaveLength(2);
		expect(sent[1]).toBe("Background task Chatty complete.");
		expect(job.progressText).toBe("Background task Chatty complete.");
		expect(job.resultText).toContain("All done.");
	});

	it.each(hostileResults)(
		"settles a job with its run's result when its last report returns %s",
		async (_, hostileResult, failure) => {
			mockRuns();
			const { manager, spawn } = await setup();
			const warn = vi.spyOn(logger, "warn");
			const register = manager.register.bind(manager);
			let hostile = 0;
			vi.spyOn(manager, "register").mockImplementation((type, label, body, options) => {
				return register(
					type,
					label,
					context => {
						const reportProgress: typeof context.reportProgress = (text, details) => {
							const sent = context.reportProgress(text, details);
							if (text !== "Background task Hostile complete.") return sent;
							hostile++;
							// Not a well-formed promise, whatever the callback's type says.
							return hostileResult() as Promise<void>;
						};
						return body({ ...context, reportProgress });
					},
					options,
				);
			});
			let job: AsyncJob | undefined;
			const unhandled = await unhandledRejections(async () => {
				job = await spawn("Hostile");
				expect(await settlesWithin(job.promise, 5_000)).toBe(true);
			});

			expect(hostile).toBe(1);
			expect(unhandled).toEqual([]);
			expect(job?.status).toBe("completed");
			expect(job?.resultText).toContain("All done.");
			expect(job?.errorText).toBeUndefined();
			expect(loggedFailure(warn, "a background task's progress report", failure)).toBe(failure !== undefined);
		},
	);

	it("logs a progress update its caller's callback rejects, and names the job it started", async () => {
		mockRuns();
		const { manager, tool } = await setup();
		let updates = 0;
		const unhandled = await unhandledRejections(async () => {
			const reply = await tool.execute(
				"tc-refusing",
				{ agent: "task", name: "Refusing", task: "Work." },
				undefined,
				() => {
					updates++;
					return Promise.reject(new Error("update refused"));
				},
			);
			expect(reply.isError).not.toBe(true);
			expect(reply.content[0]).toMatchObject({ text: expect.stringContaining("Refusing") });
			await manager.getJob("Refusing")?.promise;
		});

		expect(updates).toBeGreaterThan(0);
		expect(unhandled).toEqual([]);
		expect(manager.getJob("Refusing")?.resultText).toContain("All done.");
	});

	it.each(hostileResults)(
		"handles a progress update whose callback returns %s, and names the job it started",
		async (_, hostileResult, failure) => {
			mockRuns();
			const { manager, tool } = await setup();
			const warn = vi.spyOn(logger, "warn");
			let updates = 0;
			const unhandled = await unhandledRejections(async () => {
				const reply = await tool.execute(
					"tc-hostile",
					{ agent: "task", name: "Hostile", task: "Work." },
					undefined,
					() => {
						updates++;
						// Not a well-formed promise, whatever the callback's type says.
						return hostileResult() as Promise<void>;
					},
				);
				expect(reply.isError).not.toBe(true);
				expect(reply.content[0]).toMatchObject({ text: expect.stringContaining("Hostile") });
				await manager.getJob("Hostile")?.promise;
			});

			expect(updates).toBeGreaterThan(0);
			expect(unhandled).toEqual([]);
			expect(manager.getJob("Hostile")?.resultText).toContain("All done.");
			expect(loggedFailure(warn, "a task call's progress update", failure)).toBe(failure !== undefined);
		},
	);
});
