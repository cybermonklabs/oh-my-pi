import { expect, it } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { describeHostWork } from "@oh-my-pi/pi-utils/host-work";

it("reports a running background job and the earliest live scheduled wake to an extension", async () => {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Fixture model not found");
	const dir = TempDir.createSync("@pi-pending-work-");
	const auth = await AuthStorage.create(dir.join("auth.db"));
	const modelRegistry = new ModelRegistry(auth);
	const sessionManager = SessionManager.inMemory(dir.path());
	const runner = new ExtensionRunner([], new ExtensionRuntime(), dir.path(), sessionManager, modelRegistry);
	const jobs = new AsyncJobManager({});
	const session = new AgentSession({
		agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
		sessionManager,
		modelRegistry,
		settings: Settings.isolated(),
		extensionRunner: runner,
		asyncJobManager: jobs,
		agentId: "test",
	});
	const started = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<string>();
	const deliveryStarted = Promise.withResolvers<void>();
	const acknowledge = Promise.withResolvers<void>();
	jobs.registerDeliverySink("test", async () => {
		deliveryStarted.resolve();
		await acknowledge.promise;
	});
	try {
		const ctx = runner.createContext();
		expect(ctx.pendingWork()).toEqual({ turnRunning: false, backgroundJobs: 0, earliestWakeup: null });
		const id = jobs.register(
			"bash",
			"test job",
			async () => {
				started.resolve();
				return finish.promise;
			},
			{ ownerId: "test" },
		);
		await started.promise;
		const late = ctx.setTimeout(() => {}, 120_000);
		const before = Date.now();
		const early = ctx.setTimeout(() => {}, 60_000);
		const after = Date.now();
		const work = ctx.pendingWork();
		expect(work.backgroundJobs).toBe(1);
		const first = Date.parse(work.earliestWakeup ?? "");
		expect(first).toBeGreaterThanOrEqual(before + 60_000);
		expect(first).toBeLessThanOrEqual(after + 60_000);
		ctx.clearTimer(early);
		expect(Date.parse(ctx.pendingWork().earliestWakeup ?? "")).toBeGreaterThan(first);
		ctx.clearTimer(late);
		finish.resolve("done");
		await jobs.getJob(id)?.promise;
		await deliveryStarted.promise;
		expect(ctx.pendingWork()).toEqual({ turnRunning: true, backgroundJobs: 0, earliestWakeup: null });
		acknowledge.resolve();
		expect(await jobs.drainDeliveries()).toBe(true);
		expect(session.pendingWork()).toEqual({ turnRunning: false, backgroundJobs: 0, earliestWakeup: null });
	} finally {
		finish.resolve("done");
		acknowledge.resolve();
		await session.dispose();
		await jobs.dispose({ timeoutMs: 1000 });
		auth.close();
		dir.removeSync();
	}
});

it("reports every agent's work from the session that owns the job manager, and a subagent's own work", async () => {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Fixture model not found");
	const dir = TempDir.createSync("@pi-pending-work-");
	const auth = await AuthStorage.create(dir.join("auth.db"));
	const modelRegistry = new ModelRegistry(auth);
	const sessionManager = SessionManager.inMemory(dir.path());
	const runner = new ExtensionRunner([], new ExtensionRuntime(), dir.path(), sessionManager, modelRegistry);
	const retentionMs = 60_000;
	const consumedResultEvictionMs = 30_000;
	const jobs = new AsyncJobManager({ retentionMs, consumedResultEvictionMs });
	const main = new AgentSession({
		agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
		sessionManager,
		modelRegistry,
		// Services off: this session launches none of its own.
		settings: Settings.isolated({ "launch.enabled": false }),
		extensionRunner: runner,
		ownedAsyncJobManager: jobs,
		agentId: "Main",
	});
	const child = new AgentSession({
		agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
		sessionManager: SessionManager.inMemory(dir.path()),
		modelRegistry,
		settings: Settings.isolated(),
		asyncJobManager: jobs,
		agentId: "Child",
		agentKind: "sub",
	});
	const childStarted = Promise.withResolvers<void>();
	const childFinish = Promise.withResolvers<string>();
	const mainStarted = Promise.withResolvers<void>();
	const mainFinish = Promise.withResolvers<string>();
	const deliveryStarted = Promise.withResolvers<void>();
	const acknowledge = Promise.withResolvers<void>();
	jobs.registerDeliverySink("Child", async () => {
		deliveryStarted.resolve();
		await acknowledge.promise;
	});
	try {
		const ctx = runner.createContext();
		const childJob = jobs.register(
			"bash",
			"child job",
			async () => {
				childStarted.resolve();
				return childFinish.promise;
			},
			{ ownerId: "Child" },
		);
		await childStarted.promise;
		// A `wait` or workpool turn watching the job suppresses its delivery: the child has nothing to wake it.
		jobs.watchJobs([childJob]);
		expect(ctx.pendingWork()).toEqual({ turnRunning: false, backgroundJobs: 1, earliestWakeup: null });
		const mainJob = jobs.register(
			"bash",
			"main job",
			async () => {
				mainStarted.resolve();
				return mainFinish.promise;
			},
			{ ownerId: "Main" },
		);
		await mainStarted.promise;
		expect(ctx.pendingWork().backgroundJobs).toBe(2);
		expect(child.pendingWork()).toEqual({ turnRunning: false, backgroundJobs: 1, earliestWakeup: null });
		jobs.unwatchJobs([childJob]);
		const beforeChildFinished = Date.now();
		childFinish.resolve("done");
		await jobs.getJob(childJob)?.promise;
		await deliveryStarted.promise;
		const whileDelivering = ctx.pendingWork();
		const duringDelivery = Date.now();
		expect(whileDelivering, Bun.inspect(describeHostWork())).toEqual({
			turnRunning: true,
			backgroundJobs: 1,
			earliestWakeup: expect.any(String),
		});
		const retentionDeadline = Date.parse(whileDelivering.earliestWakeup!);
		expect(retentionDeadline, "the completed child job's retention deadline").toBeGreaterThanOrEqual(
			beforeChildFinished + retentionMs,
		);
		expect(retentionDeadline, "the completed child job's retention deadline").toBeLessThanOrEqual(
			duringDelivery + retentionMs,
		);
		expect(child.pendingWork()).toEqual({ turnRunning: true, backgroundJobs: 0, earliestWakeup: null });
		const beforeAcknowledgement = Date.now();
		acknowledge.resolve();
		expect(await jobs.drainDeliveries()).toBe(true);
		const afterAcknowledgement = Date.now();
		// Cancelled, the job settles without a delivery to the main session.
		expect(jobs.cancel(mainJob)).toBe(true);
		mainFinish.resolve("done");
		await jobs.getJob(mainJob)?.promise;
		const settled = ctx.pendingWork();
		expect(settled, Bun.inspect(describeHostWork())).toEqual({
			turnRunning: false,
			backgroundJobs: 0,
			earliestWakeup: expect.any(String),
		});
		const consumedResultDeadline = Date.parse(settled.earliestWakeup!);
		expect(consumedResultDeadline, "the consumed child result's eviction deadline").toBeGreaterThanOrEqual(
			beforeAcknowledgement + consumedResultEvictionMs,
		);
		expect(consumedResultDeadline, "the consumed child result's eviction deadline").toBeLessThanOrEqual(
			afterAcknowledgement + consumedResultEvictionMs,
		);
	} finally {
		childFinish.resolve("done");
		mainFinish.resolve("done");
		acknowledge.resolve();
		await child.dispose();
		await main.dispose();
		await jobs.dispose({ timeoutMs: 1000 });
		auth.close();
		dir.removeSync();
	}
});
