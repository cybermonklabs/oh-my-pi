import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { type Agent, type AgentMessage, TOOL_INTERRUPT_ABORT_REASON } from "@oh-my-pi/pi-agent-core";
import { buildJobResult } from "@oh-my-pi/pi-coding-agent/async/job-control";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runEvalWait } from "@oh-my-pi/pi-coding-agent/eval/handle-bridge";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import * as daemonClient from "@oh-my-pi/pi-coding-agent/launch/client";
import type { DaemonBrokerClient } from "@oh-my-pi/pi-coding-agent/launch/client";
import { USER_AWAIT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-awaits";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { IrcBridge, type IrcBridgeHost } from "@oh-my-pi/pi-coding-agent/session/irc-bridge";
import type { CustomMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WaitTool } from "@oh-my-pi/pi-coding-agent/tools/wait";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import type { IrcMessage } from "@oh-my-pi/pi-tui/tools/irc";

function session(manager?: AsyncJobManager, agentId = "Main", launch = false): ToolSession {
	return {
		cwd: process.cwd(),
		settings: Settings.isolated({ "launch.enabled": launch }),
		agentRegistry: AgentRegistry.global(),
		asyncJobManager: manager,
		getAgentId: () => agentId,
	} as unknown as ToolSession;
}

// Lets every pending continuation run, so the wait reaches its next block before the test acts.
async function flushMicrotasks(): Promise<void> {
	for (let i = 0; i < 100; i++) await Promise.resolve();
}

/** Runs one wait that elapses with nothing new, asserting it blocks exactly `windowMs` under fake timers. */
async function elapse(tool: WaitTool, windowMs: number) {
	let settled = false;
	const waiting = tool.execute("idle-wait", {}).finally(() => {
		settled = true;
	});
	await flushMicrotasks();
	vi.advanceTimersByTime(windowMs - 1);
	await flushMicrotasks();
	expect(settled).toBe(false);
	vi.advanceTimersByTime(1);
	return waiting;
}

/** The progress reminder an elapsed wait appends after its own report, if any. */
function notice(result: { content: Array<{ type: string; text?: string }> }): string | undefined {
	return result.content.slice(1).find(block => block.type === "text")?.text;
}

/** An elapsed wait's own report: the snapshot and its timeout line. */
function report(result: { content: Array<{ type: string; text?: string }> }): string | undefined {
	return result.content.find(block => block.type === "text")?.text;
}

/** Whether `promise` is still pending once already-queued work has run. */
async function stillPending(promise: Promise<unknown>): Promise<boolean> {
	let settled = false;
	const mark = () => {
		settled = true;
	};
	void promise.then(mark, mark);
	const checked = Promise.withResolvers<void>();
	setImmediate(checked.resolve);
	await checked.promise;
	return !settled;
}

describe("wait", () => {
	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		AgentRegistry.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
	});

	test("a settling job is recovered once, suppressing its async duplicate", async () => {
		const manager = new AsyncJobManager({ onJobComplete: () => {} });
		const { promise, resolve } = Promise.withResolvers<string>();
		const id = manager.register("bash", "build", async () => promise, { ownerId: "Main" });
		const waiting = new WaitTool(session(manager)).execute("wait-1", {});
		resolve("build complete");
		const result = await waiting;
		expect(result.details?.jobs?.[0]).toMatchObject({ id, status: "completed", resultText: "build complete" });
		expect(manager.isJobResultConsumed(id)).toBe(true);
		expect(manager.isDeliverySuppressed(id)).toBe(true);
	});

	// Fake timers freeze the settle window: a wait that ends without the clock advancing added no delay.
	test("jobs finishing moments apart are reported by one wait", async () => {
		vi.useFakeTimers();
		const manager = new AsyncJobManager({ onJobComplete: () => {} });
		const a = Promise.withResolvers<string>();
		const b = Promise.withResolvers<string>();
		const first = manager.register("bash", "a", async () => a.promise, { ownerId: "Main" });
		const second = manager.register("bash", "b", async () => b.promise, { ownerId: "Main" });
		const waiting = new WaitTool(session(manager)).execute("wait-1", {});
		a.resolve("a done");
		await flushMicrotasks();
		b.resolve("b done");
		const jobs = (await waiting).details?.jobs ?? [];
		expect(jobs.find(job => job.id === first)).toMatchObject({ status: "completed", resultText: "a done" });
		expect(jobs.find(job => job.id === second)).toMatchObject({ status: "completed", resultText: "b done" });
	});

	test("a job still running past the settle window does not hold the settled one back", async () => {
		vi.useFakeTimers();
		const manager = new AsyncJobManager({ onJobComplete: () => {} });
		const slow = Promise.withResolvers<string>();
		const done = manager.register("bash", "a", async () => "a done", { ownerId: "Main" });
		const running = manager.register("bash", "b", async () => slow.promise, { ownerId: "Main" });
		let settled = false;
		const waiting = new WaitTool(session(manager)).execute("wait-1", {}).finally(() => {
			settled = true;
		});
		await flushMicrotasks();
		vi.advanceTimersByTime(1499);
		await flushMicrotasks();
		expect(settled).toBe(false);
		vi.advanceTimersByTime(1);
		const jobs = (await waiting).details?.jobs ?? [];
		slow.resolve("b done");
		expect(jobs.find(job => job.id === done)).toMatchObject({ status: "completed" });
		expect(jobs.find(job => job.id === running)).toMatchObject({ status: "running" });
	});

	test("a single job adds no settle delay", async () => {
		vi.useFakeTimers();
		const manager = new AsyncJobManager({ onJobComplete: () => {} });
		const id = manager.register("bash", "a", async () => "a done", { ownerId: "Main" });
		const result = await new WaitTool(session(manager)).execute("wait-1", {});
		expect(result.details?.jobs?.[0]).toMatchObject({ id, status: "completed" });
	});

	test("back-to-back idle waits climb the ladder and, from the 10s rung on, send the agent back to work", async () => {
		vi.useFakeTimers();
		const manager = new AsyncJobManager({ onJobComplete: () => {} });
		const build = Promise.withResolvers<string>();
		const id = manager.register("bash", "build", async () => build.promise, { ownerId: "Main" });
		const tool = new WaitTool(session(manager));
		const first = await elapse(tool, 5_000);
		expect(first.useless).toBe(true);
		expect(first.details?.jobs?.[0]).toMatchObject({ id, status: "running" });
		expect(notice(first)).toBeUndefined();
		expect(report(first)).toContain("within 5.0s");
		expect(report(first)).toContain("up to 10.0s");
		expect(notice(await elapse(tool, 10_000))).toContain("15.0s");
		expect(notice(await elapse(tool, 30_000))).toContain("45.0s");
		await elapse(tool, 60_000);
		await elapse(tool, 300_000);
		const capped = await elapse(tool, 300_000);
		expect(report(capped)).toContain("within 5m");
		expect(report(capped)).toContain("up to 5m");
		expect(notice(capped)).toContain("11m45s");
		build.resolve("done");
	});

	test("news or a minute away from wait restarts the ladder at the floor", async () => {
		vi.useFakeTimers();
		const manager = new AsyncJobManager({ onJobComplete: () => {} });
		const build = Promise.withResolvers<string>();
		manager.register("bash", "build", async () => build.promise, { ownerId: "Main" });
		const tool = new WaitTool(session(manager));
		await elapse(tool, 5_000);
		vi.advanceTimersByTime(60_000);
		expect(notice(await elapse(tool, 5_000))).toBeUndefined();
		await elapse(tool, 10_000);
		const lint = Promise.withResolvers<string>();
		manager.register("bash", "lint", async () => lint.promise, { ownerId: "Main" });
		const woke = tool.execute("wait-news", {});
		await flushMicrotasks();
		lint.resolve("clean");
		await flushMicrotasks();
		vi.advanceTimersByTime(1_500);
		expect((await woke).useless).toBeUndefined();
		expect(notice(await elapse(tool, 5_000))).toBeUndefined();
		build.resolve("done");
	});

	test("labels a job that finished during the wait as delivered by it", async () => {
		// The job settles mid-wait, so this call is what hands the result over.
		// The old wording ("not auto-delivered; recovered by this snapshot") read
		// as a lost completion push and produced delivery-reliability reports
		// (#16052).
		const manager = new AsyncJobManager({ onJobComplete: () => {} });
		const { promise, resolve } = Promise.withResolvers<string>();
		manager.register("bash", "build", async () => promise, { ownerId: "Main" });
		const waiting = new WaitTool(session(manager)).execute("wait-during", {});
		resolve("build complete");
		const result = await waiting;
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";

		expect(text).toContain("Delivery: delivered by this wait");
		expect(text).not.toContain("not auto-delivered");
	});

	test("reports a push this snapshot superseded instead of one still on the way", async () => {
		// The owner is mid-turn: the job settled before this call and its push is
		// parked on the yield queue. This wait is the result's consumer, so it
		// supersedes that push — the follow-up cannot arrive, and saying it is
		// "still on the way" would make the model expect a duplicate (#16135
		// review). A sink that never resolves pins the queued push.
		const parked = Promise.withResolvers<void>();
		const manager = new AsyncJobManager({ onJobComplete: () => {} });
		manager.registerDeliverySink("Main", () => parked.promise);
		const id = manager.register("bash", "queued", async () => "queued result", { ownerId: "Main" });
		await manager.getJob(id)?.promise;
		expect(manager.isDeliveryPending(id)).toBe(true);

		const result = await new WaitTool(session(manager)).execute("wait-pending", {});
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";

		expect(text).toContain("Delivery: handed over by this snapshot");
		expect(text).toContain("superseded its queued completion push");
		expect(text).not.toContain("still on the way");
		expect(text).not.toContain("not auto-delivered");
		parked.resolve();
	});

	test("reports a watched job's in-flight push as superseded, not missed", async () => {
		// A push already in flight when `watchJobs` ran is still on the way:
		// watching suppresses new enqueue attempts, not a delivery already
		// queued or in flight. Treating it as lost mislabels the result this
		// snapshot hands over (#18635).
		const parked = Promise.withResolvers<void>();
		const manager = new AsyncJobManager({ onJobComplete: () => {} });
		manager.registerDeliverySink("Main", () => parked.promise);
		const id = manager.register("bash", "watched", async () => "watched result", { ownerId: "Main" });
		await manager.getJob(id)?.promise;
		expect(manager.isDeliveryPending(id)).toBe(true);

		manager.watchJobs([id]);
		expect(manager.isDeliveryPending(id)).toBe(true);

		const result = buildJobResult(session(manager), manager, "wait", [manager.getJob(id)!], [], [], {
			startedAtMs: Date.now(),
			settledAtEntry: new Set([id]),
		});
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";

		expect(text).toContain("Delivery: handed over by this snapshot");
		expect(text).toContain("superseded its queued completion push");
		expect(text).not.toContain("not auto-delivered");
		parked.resolve();
	});

	test("keeps the missed-push wording, with the age, for a result that settled before the wait", async () => {
		// A genuinely late result: it settled before this call began with no push
		// on the way. The label must stay honest and say how long it had waited.
		const manager = new AsyncJobManager({ onJobComplete: () => {} });
		const id = manager.register("bash", "earlier", async () => "done earlier", { ownerId: "Main" });
		await manager.getJob(id)?.promise;
		const job = manager.getJob(id)!;
		job.endTime = Date.now() - 5_000;

		const result = await new WaitTool(session(manager)).execute("wait-late", {});
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";

		expect(text).toContain("Delivery: not auto-delivered; recovered by this snapshot");
		expect(text).toMatch(/already finished \d+(ms|\.\ds) before this call/);
		expect(text).not.toContain("delivered by this wait");
	});

	test("finds nothing to wait for in a subagent whose only running work is its parent's job on it", async () => {
		const registry = AgentRegistry.global();
		const streaming = { isStreaming: true } as never;
		registry.register({ id: "Main", displayName: "Main", kind: "main", session: streaming, status: "running" });
		registry.register({
			id: "Child",
			displayName: "Child",
			kind: "sub",
			parentId: "Main",
			session: streaming,
			status: "running",
		});
		// Subagents share the process job manager with their owner.
		const manager = new AsyncJobManager({ onJobComplete: () => {} });
		const childRun = Promise.withResolvers<string>();
		manager.register("task", "Child", async () => childRun.promise, {
			id: "Child",
			agentId: "Child",
			ownerId: "Main",
		});
		const result = await new WaitTool(session(manager, "Child")).execute("child-wait", {});
		expect(result.useless).toBe(true);
		expect(result.content[0]).toMatchObject({ text: expect.stringContaining("Nothing to wait for") });
		childRun.resolve("done");
	});

	test("an interrupted wait leaves later job completion auto-deliverable", async () => {
		const manager = new AsyncJobManager({ onJobComplete: () => {} });
		const delivered: string[] = [];
		manager.registerDeliverySink("Main", (_id, text) => {
			delivered.push(text);
		});
		const { promise, resolve } = Promise.withResolvers<string>();
		manager.register("bash", "still running", async () => promise, { ownerId: "Main" });
		const controller = new AbortController();
		const waiting = new WaitTool(session(manager)).execute("interrupted", {}, controller.signal);
		controller.abort();
		await expect(waiting).rejects.toThrow("Operation aborted");
		resolve("finished afterward");
		await manager.waitForAll();
		await manager.drainDeliveries({ timeoutMs: 500 });
		expect(delivered).toEqual(["finished afterward"]);
	});

	test("a message interrupt returns a non-error result and leaves the completion auto-deliverable", async () => {
		const manager = new AsyncJobManager({ onJobComplete: () => {} });
		const delivered: string[] = [];
		manager.registerDeliverySink("Main", (_id, text) => {
			delivered.push(text);
		});
		const { promise, resolve } = Promise.withResolvers<string>();
		manager.register("bash", "still running", async () => promise, { ownerId: "Main" });
		const controller = new AbortController();
		const waiting = new WaitTool(session(manager)).execute("interrupted-by-message", {}, controller.signal);
		controller.abort(TOOL_INTERRUPT_ABORT_REASON);
		const result = await waiting;
		expect(result.isError).toBeUndefined();
		expect(result.content).toEqual([{ type: "text", text: "Wait interrupted by message." }]);
		expect(result.details).toMatchObject({ op: "wait", interrupted: true });
		resolve("finished afterward");
		await manager.waitForAll();
		await manager.drainDeliveries({ timeoutMs: 500 });
		expect(delivered).toEqual(["finished afterward"]);
	});

	test("returns a settled job whose delivery has not reached the transcript yet", async () => {
		const manager = new AsyncJobManager({});
		// The owner's sink parks the result like a yield-queue receipt awaiting injection.
		const injected = Promise.withResolvers<void>();
		const sinkEntered = Promise.withResolvers<string>();
		manager.registerDeliverySink("Main", async (_id, text) => {
			sinkEntered.resolve(text);
			await injected.promise;
		});
		const id = manager.register("task", "EchoPeer", async () => "received=kestrel42", {
			ownerId: "Main",
			agentId: "EchoPeer",
		});
		expect(await sinkEntered.promise).toBe("received=kestrel42");

		const result = await new WaitTool(session(manager)).execute("wait-undelivered", {});
		expect(result.details?.jobs?.[0]).toMatchObject({ id, status: "completed", resultText: "received=kestrel42" });
		expect(manager.isDeliverySuppressed(id)).toBe(true);
		injected.resolve();
	});

	test("returns an incoming peer message while the watched job remains live", async () => {
		const registry = AgentRegistry.global();
		registry.register({ id: "Main", displayName: "Main", kind: "main", session: null });
		registry.register({ id: "Peer", displayName: "Peer", kind: "sub", parentId: "Main", session: null });
		const manager = new AsyncJobManager({ onJobComplete: () => {} });
		const { promise } = Promise.withResolvers<string>();
		const id = manager.register("bash", "unfinished", async () => promise, { ownerId: "Main" });
		const waiting = new WaitTool(session(manager)).execute("wait-3", {});
		await IrcBus.global().send({ from: "Peer", to: "Main", body: "the file is yours" });
		const result = await waiting;
		expect(result.details?.waited).toMatchObject([{ from: "Peer", body: "the file is yours" }]);
		expect(manager.getJob(id)?.status).toBe("running");
		manager.cancel(id);
	});

	describe("a caller mid-turn", () => {
		/** `Main` streaming through a real IRC bridge, so what reaches it queues for its next step boundary. */
		function streamingMain(): IrcBridge {
			const bridge = new IrcBridge({
				agent: { steer: () => {} } as unknown as Agent,
				isDisposed: () => false,
				isStreaming: () => true,
				planModeEnabled: () => false,
				emitSessionEvent: async () => {},
				wakeForIrc: () => {},
			} as unknown as IrcBridgeHost);
			const registry = AgentRegistry.global();
			const session = {
				isStreaming: true,
				deliverIrcMessage: (msg: IrcMessage) => bridge.deliver(msg),
				drainPendingIrcInboxMessages: (agentId: string, opts?: { ifAny?: (msg: IrcMessage) => boolean }) =>
					bridge.drainInboxMessages(agentId, opts),
			};
			registry.register({
				id: "Main",
				displayName: "Main",
				kind: "main",
				status: "running",
				session: session as unknown as AgentSession,
			});
			for (const id of ["Peer", "Other"]) {
				registry.register({ id, displayName: id, kind: "sub", parentId: "Main", session: null });
			}
			return bridge;
		}

		const details = (records: AgentMessage[]) => records.map(record => (record as CustomMessage).details);

		test("a broadcast and a progress note leave a wait on its own job blocking, and inject after it", async () => {
			const bridge = streamingMain();
			const manager = new AsyncJobManager({ onJobComplete: () => {} });
			const build = Promise.withResolvers<string>();
			const id = manager.register("bash", "build", async () => build.promise, { ownerId: "Main" });
			const waiting = new WaitTool(session(manager)).execute("wait-chatter", {});
			await IrcBus.global().send({ from: "Peer", to: "Main", body: "editing auth.ts", broadcast: true });
			await IrcBus.global().send({ from: "Other", to: "Main", body: "halfway", progress: true });
			expect(await stillPending(waiting)).toBe(true);
			// Nor may they cut the interruptible wait short from the agent loop.
			expect(bridge.hasInterrupts()).toBe(false);
			build.resolve("built");
			const result = await waiting;
			expect(result.details?.jobs?.[0]).toMatchObject({ id, status: "completed", resultText: "built" });
			expect(result.details?.waited).toBeUndefined();
			// Both still reach the caller, as asides at its next step boundary.
			expect(details(bridge.drainPending())).toMatchObject([
				{ from: "Peer", message: "editing auth.ts", broadcast: true },
				{ from: "Other", message: "halfway", progress: true },
			]);
		});

		test("a direct message still ends the wait, returning the chatter queued before it, oldest first", async () => {
			const bridge = streamingMain();
			const manager = new AsyncJobManager({ onJobComplete: () => {} });
			const id = manager.register("bash", "build", async () => Promise.withResolvers<string>().promise, {
				ownerId: "Main",
			});
			const waiting = new WaitTool(session(manager)).execute("wait-direct", {});
			await IrcBus.global().send({ from: "Peer", to: "Main", body: "editing auth.ts", broadcast: true });
			await IrcBus.global().send({ from: "Other", to: "Main", body: "halfway", progress: true });
			await IrcBus.global().send({ from: "Peer", to: "Main", body: "auth.ts is yours" });
			const result = await waiting;
			expect(result.details?.waited).toMatchObject([
				{ from: "Peer", body: "editing auth.ts", broadcast: true },
				{ from: "Other", body: "halfway", progress: true },
				{ from: "Peer", body: "auth.ts is yours" },
			]);
			expect(bridge.drainPending()).toEqual([]);
			expect(manager.getJob(id)?.status).toBe("running");
			manager.cancel(id);
		});

		test("returns every message queued before the wait in one result, oldest first", async () => {
			const bridge = streamingMain();
			const manager = new AsyncJobManager({ onJobComplete: () => {} });
			const id = manager.register("bash", "build", async () => Promise.withResolvers<string>().promise, {
				ownerId: "Main",
			});
			for (const body of ["one", "two", "three"]) {
				await IrcBus.global().send({ from: body === "two" ? "Other" : "Peer", to: "Main", body });
			}
			const result = await new WaitTool(session(manager)).execute("wait-queued", {});
			expect(result.details?.waited?.map(msg => msg.body)).toEqual(["one", "two", "three"]);
			const [text] = result.content;
			expect(text?.type === "text" ? text.text.split("\n\n") : []).toEqual([
				expect.stringContaining("Peer: one"),
				expect.stringContaining("Other: two"),
				expect.stringContaining("Peer: three"),
			]);
			expect(bridge.drainPending()).toEqual([]);
			manager.cancel(id);
		});

		test("does not return early for chatter alone queued before the wait", async () => {
			const bridge = streamingMain();
			const manager = new AsyncJobManager({ onJobComplete: () => {} });
			const build = Promise.withResolvers<string>();
			manager.register("bash", "build", async () => build.promise, { ownerId: "Main" });
			await IrcBus.global().send({ from: "Peer", to: "Main", body: "editing auth.ts", broadcast: true });
			const waiting = new WaitTool(session(manager)).execute("wait-chatter-queued", {});
			expect(await stillPending(waiting)).toBe(true);
			build.resolve("built");
			expect((await waiting).details?.waited).toBeUndefined();
			expect(details(bridge.drainPending())).toMatchObject([{ from: "Peer", broadcast: true }]);
		});
	});

	test("a hung daemon broker does not fail the wait; the job result still arrives", async () => {
		const hungBroker = {
			request: async () => {
				throw new Error("Daemon list request timed out");
			},
			onCompletion: () => () => {},
		} as unknown as DaemonBrokerClient;
		vi.spyOn(daemonClient, "daemonClientForProject").mockResolvedValue(hungBroker);
		const manager = new AsyncJobManager({ onJobComplete: () => {} });
		const { promise, resolve } = Promise.withResolvers<string>();
		const id = manager.register("bash", "build", async () => promise, { ownerId: "Main" });
		const waiting = new WaitTool(session(manager, "Main", true)).execute("wait-hung-broker", {});
		resolve("build complete");
		const result = await waiting;
		expect(result.details?.jobs?.[0]).toMatchObject({ id, status: "completed", resultText: "build complete" });
	});

	describe("an interrupt that aborts the service refresh", () => {
		beforeEach(() => {
			const broker = {
				request: async (_operation: unknown, signal?: AbortSignal) => {
					if (signal?.aborted) throw new Error("Daemon broker request aborted");
					return { op: "list", daemons: [] };
				},
				onCompletion: () => () => {},
			} as unknown as DaemonBrokerClient;
			vi.spyOn(daemonClient, "daemonClientForProject").mockResolvedValue(broker);
		});

		test("returns a settled job whose notice is still queued", async () => {
			const manager = new AsyncJobManager({});
			const injected = Promise.withResolvers<void>();
			const sinkEntered = Promise.withResolvers<void>();
			manager.registerDeliverySink("Main", async () => {
				sinkEntered.resolve();
				await injected.promise;
			});
			const id = manager.register("bash", "build", async () => "build complete", { ownerId: "Main" });
			await sinkEntered.promise;
			const controller = new AbortController();
			controller.abort(TOOL_INTERRUPT_ABORT_REASON);
			const result = await new WaitTool(session(manager, "Main", true)).execute(
				"interrupted-refresh-settled",
				{},
				controller.signal,
			);
			expect(result.details?.jobs?.[0]).toMatchObject({ id, status: "completed", resultText: "build complete" });
			injected.resolve();
		});

		test("returns a peer message that arrived and interrupted during the refresh", async () => {
			// Main's session inbox receives the message while the refresh is in flight.
			const inbox: IrcMessage[] = [];
			AgentRegistry.global().register({
				id: "Main",
				displayName: "Main",
				kind: "main",
				session: { drainPendingIrcInboxMessages: () => inbox.splice(0) } as unknown as AgentSession,
			});
			const controller = new AbortController();
			const broker = {
				request: async () => {
					inbox.push({ id: "m1", ts: 0, from: "Peer", to: "Main", body: "the file is yours" });
					controller.abort(TOOL_INTERRUPT_ABORT_REASON);
					throw new Error("Daemon broker request aborted");
				},
				onCompletion: () => () => {},
			} as unknown as DaemonBrokerClient;
			vi.spyOn(daemonClient, "daemonClientForProject").mockResolvedValue(broker);
			const manager = new AsyncJobManager({ onJobComplete: () => {} });
			const id = manager.register("bash", "unfinished", async () => Promise.withResolvers<string>().promise, {
				ownerId: "Main",
			});
			const result = await new WaitTool(session(manager, "Main", true)).execute(
				"interrupted-refresh-message",
				{},
				controller.signal,
			);
			expect(result.details?.waited).toMatchObject([{ from: "Peer", body: "the file is yours" }]);
			manager.cancel(id);
		});

		test("ends as an interrupted wait, as after the refresh, when only running jobs remain", async () => {
			const manager = new AsyncJobManager({ onJobComplete: () => {} });
			const id = manager.register("bash", "still running", async () => Promise.withResolvers<string>().promise, {
				ownerId: "Main",
			});
			const controller = new AbortController();
			controller.abort(TOOL_INTERRUPT_ABORT_REASON);
			const result = await new WaitTool(session(manager, "Main", true)).execute(
				"interrupted-refresh-running",
				{},
				controller.signal,
			);
			expect(result.isError).toBeUndefined();
			expect(result.details).toMatchObject({ op: "wait", jobs: [], interrupted: true });
			expect(manager.getJob(id)?.status).toBe("running");
			manager.cancel(id);
		});

		test("reports nothing to wait for, as after the refresh, when the caller has no work", async () => {
			const controller = new AbortController();
			controller.abort(TOOL_INTERRUPT_ABORT_REASON);
			const result = await new WaitTool(session(new AsyncJobManager({}), "Main", true)).execute(
				"interrupted-refresh-idle",
				{},
				controller.signal,
			);
			// The interrupt is news for the model, so the loop guard must not skip this poll.
			expect(result.useless).toBeUndefined();
			expect(result.content[0]).toMatchObject({ text: expect.stringContaining("Nothing to wait for") });
		});
	});

	describe("a reply wait", () => {
		/** A live session that takes IRC deliveries and can end its turn on demand. */
		function liveSession() {
			const listeners = new Set<(state: "running" | "idle") => void>();
			const state = { isStreaming: true, runStartedAt: 0, holdsQuestion: false };
			const session = {
				get isStreaming() {
					return state.isStreaming;
				},
				get runStartedAt() {
					return state.runStartedAt;
				},
				deliverIrcMessage: async () => "injected",
				waitForIrcReplies: async () => {},
				hasQueuedIrcFrom: () => state.holdsQuestion,
				subscribeRunState: (listener: (state: "running" | "idle") => void) => {
					listeners.add(listener);
					return () => listeners.delete(listener);
				},
			};
			return {
				session: session as unknown as AgentSession,
				state,
				endTurn: () => {
					state.isStreaming = false;
					for (const listener of listeners) listener("idle");
				},
			};
		}

		function registerParentAndChild() {
			const registry = AgentRegistry.global();
			const main = liveSession();
			const child = liveSession();
			registry.register({ id: "Main", displayName: "Main", kind: "main", session: main.session, status: "running" });
			registry.register({
				id: "Child",
				displayName: "Child",
				kind: "sub",
				parentId: "Main",
				session: child.session,
				status: "running",
			});
			return { registry, main, child };
		}

		function registerChildJob(manager: AsyncJobManager) {
			const run = Promise.withResolvers<string>();
			manager.register("task", "Child", async () => run.promise, { id: "Child", agentId: "Child", ownerId: "Main" });
			return run;
		}

		const ask = () => IrcBus.global().send({ from: "Child", to: "Main", body: "which codeword?" });
		const childWait = (manager = new AsyncJobManager({})) =>
			new WaitTool(session(manager, "Child")).execute("child-wait", {});
		/** Text of a wait that returned at once instead of blocking; never an error. */
		const idleText = async (
			waiting: Promise<{ isError?: boolean; content: Array<{ type: string; text?: string }> }>,
		) => {
			const result = await waiting;
			expect(result.isError).toBeUndefined();
			const [first] = result.content;
			return first?.type === "text" ? (first.text ?? "") : "";
		};

		test("blocks for the answer to a question the caller asked", async () => {
			registerParentAndChild();
			await ask();
			const waiting = childWait();
			await IrcBus.global().send({ from: "Main", to: "Child", body: "heliotrope" });
			const result = await waiting;
			expect(result.isError).toBeUndefined();
			expect(result.details?.waited).toMatchObject([{ from: "Main", body: "heliotrope" }]);
			// The answer settled the question: nothing is owed any more.
			expect(await idleText(childWait())).toContain("no agent you messaged this run owes a reply");
		});

		test.each([false, true])("keeps an accepted reply pending across idle (failed: %p)", async failed => {
			const { registry, main } = registerParentAndChild();
			const manager = new AsyncJobManager({});
			const bus = IrcBus.global();
			await ask();
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const original = bus.send.bind(bus);
			const spy = vi.spyOn(bus, "send").mockImplementation(async (...args) => {
				entered.resolve();
				await release.promise;
				if (failed) throw new Error("reply hand-off failed");
				return original(...args);
			});
			const abort = new AbortController();
			const wait = () => new WaitTool(session(manager, "Child")).execute("held-reply", {}, abort.signal);
			let waiting = failed ? undefined : wait();
			try {
				const write = new WriteTool({ ...session(manager), getSessionFile: () => null });
				await write.execute("queued-reply", { path: "agent://Child", content: "heliotrope" });
				await entered.promise;
				main.endTurn();
				registry.setStatus("Main", "idle");
				waiting ??= wait();
				expect(await stillPending(waiting)).toBe(true);
				release.resolve();
				await manager.waitForAll();
				const checkpoint = Promise.withResolvers<"blocked">();
				setImmediate(() => checkpoint.resolve("blocked"));
				const result = await Promise.race([waiting, checkpoint.promise]);
				if (result === "blocked") throw new Error("Reply wait remained pending after the job settled");
				if (failed) {
					expect(result.details).toEqual({ op: "wait", jobs: [] });
					expect(result.useless).toBeUndefined();
				} else {
					expect(result.details?.waited).toMatchObject([{ from: "Main", body: "heliotrope" }]);
				}
			} finally {
				release.resolve();
				abort.abort();
				await waiting;
				await manager.dispose();
				spy.mockRestore();
			}
		});

		test("blocks for a second question asked in the same millisecond its first was answered", async () => {
			registerParentAndChild();
			vi.spyOn(Date, "now").mockReturnValue(1_000_000);
			await ask();
			await IrcBus.global().send({ from: "Main", to: "Child", body: "heliotrope" });
			await IrcBus.global().send({ from: "Child", to: "Main", body: "and the second word?" });
			const waiting = childWait();
			await IrcBus.global().send({ from: "Main", to: "Child", body: "vermilion" });
			const result = await waiting;
			expect(result.isError).toBeUndefined();
			expect(result.details?.waited).toMatchObject([{ from: "Main", body: "vermilion" }]);
		});

		test("ends once the agent asked starts waiting on the caller's result instead of answering", async () => {
			registerParentAndChild();
			const manager = new AsyncJobManager({ onJobComplete: () => {} });
			const childRun = registerChildJob(manager);
			await ask();
			const waiting = childWait(manager);
			const parentWait = new WaitTool(session(manager, "Main")).execute("parent-wait", {});
			const result = await waiting;
			expect(result.isError).toBeUndefined();
			expect(result.content[0]).toMatchObject({
				text: expect.stringContaining("`Main` cannot reply before you finish"),
			});
			childRun.resolve("finished without the codeword");
			expect((await parentWait).details?.jobs?.[0]).toMatchObject({ id: "Child", status: "completed" });
		});

		test("keeps waiting while the agent asked waits on the caller or other work, whichever ends first", async () => {
			registerParentAndChild();
			const manager = new AsyncJobManager({ onJobComplete: () => {} });
			const childRun = registerChildJob(manager);
			const build = Promise.withResolvers<string>();
			manager.register("bash", "build", async () => build.promise, { ownerId: "Main" });
			await ask();
			const waiting = childWait(manager);
			const parentWait = new WaitTool(session(manager, "Main")).execute("parent-wait", {});
			build.resolve("built");
			await parentWait;
			await IrcBus.global().send({ from: "Main", to: "Child", body: "heliotrope" });
			expect((await waiting).details?.waited).toMatchObject([{ from: "Main", body: "heliotrope" }]);
			childRun.resolve("done");
		});

		test("keeps waiting when a stopped subagent handed the accepted question back to the IRC bus", async () => {
			const { registry, child } = registerParentAndChild();
			const bus = IrcBus.global() as IrcBus;
			let accepted: IrcMessage | undefined;
			vi.spyOn(child.session, "deliverIrcMessage").mockImplementation(async message => {
				accepted = message;
				return "injected";
			});
			expect((await bus.send({ from: "Main", to: "Child", body: "which codeword?" })).outcome).toBe("injected");
			if (!accepted) throw new Error("the question did not reach the recipient");
			const abort = new AbortController();
			let actual: string | undefined;
			// The row's own abort ends the wait with a rejection; any other end is what the wait returned.
			const settled = new WaitTool(session(new AsyncJobManager({}), "Main"))
				.execute("held-question", {}, abort.signal)
				.then(
					result => {
						const item = result.content[0];
						actual = item?.type === "text" ? item.text : "wait returned without text";
					},
					(error: unknown) => {
						if (!abort.signal.aborted) actual = `wait failed: ${String(error)}`;
					},
				);
			bus.holdUndelivered("Child", [accepted], { retryAtMs: Date.now() + 3_600_000, reason: "test route stop" });
			expect(bus.hasPendingDeliveries("Child")).toBe(true);
			child.endTurn();
			registry.setStatus("Child", "idle");
			try {
				// Let the turn-end re-check run (it waits on queued replies, a resolved promise here).
				const checked = Promise.withResolvers<void>();
				setImmediate(checked.resolve);
				await checked.promise;
				expect(actual).toBeUndefined();
			} finally {
				abort.abort();
				await settled;
			}
		});

		test("keeps the asking conversation ID in the reply ledger after replay", async () => {
			const { child } = registerParentAndChild();
			const bus = IrcBus.global() as IrcBus;
			let accepted: IrcMessage | undefined;
			vi.spyOn(child.session, "deliverIrcMessage").mockImplementation(async message => {
				accepted = message;
				return "injected";
			});
			const fromInstance = "review-asking-conversation";
			expect((await bus.send({ from: "Main", to: "Child", fromInstance, body: "question" })).outcome).toBe(
				"injected",
			);
			if (!accepted) throw new Error("the question did not reach the recipient");
			expect(accepted.fromInstance).toBe(fromInstance);
			bus.recordReply("Child", "Main", "a-different-conversation");
			expect(bus.unansweredSends("Main", 0)).toMatchObject([{ to: "Child" }]);
			// A stop that ended already: the bus's timer delivers the question again at once.
			bus.holdUndelivered("Child", [accepted], { retryAtMs: Date.now(), reason: "test route stop" });
			for (let i = 0; i < 100 && bus.hasPendingDeliveries("Child"); i++) await Bun.sleep(5);
			expect(bus.hasPendingDeliveries("Child")).toBe(false);
			bus.recordReply("Child", "Main", "a-different-conversation");
			expect(bus.unansweredSends("Main", 0)).toMatchObject([{ to: "Child" }]);
		});

		test("does not count an answer delivered again to another conversation of the asker's name", async () => {
			// If this regresses, a held answer the bus delivers again loses the session instance it went to: it settles a
			// question that another conversation of the asker's name asked, and that conversation's wait ends unanswered.
			const { registry, child } = registerParentAndChild();
			const bus = IrcBus.global() as IrcBus;
			let answer: IrcMessage | undefined;
			const deliveries = vi.spyOn(child.session, "deliverIrcMessage").mockImplementation(async message => {
				answer = message;
				return "injected";
			});
			// Child asked from a conversation it no longer runs; the answer goes to the one it runs now.
			const fromInstance = "child-asking-conversation";
			expect((await bus.send({ from: "Child", to: "Main", fromInstance, body: "which codeword?" })).outcome).toBe(
				"injected",
			);
			expect((await bus.send({ from: "Main", to: "Child", body: "heliotrope" })).outcome).toBe("injected");
			if (!answer) throw new Error("the answer did not reach the asker");
			const running = registry.get("Child")?.instanceId;
			expect(running).toEqual(expect.any(String));
			expect(running).not.toBe(fromInstance);
			expect(answer.toInstance).toBe(running);
			expect(bus.unansweredSends("Child", 0)).toMatchObject([{ to: "Main" }]);
			// Child's stop hands the answer back; the stop ended already, so the bus's timer delivers it again at once.
			bus.holdUndelivered("Child", [answer], { retryAtMs: Date.now(), reason: "test route stop" });
			for (let i = 0; i < 100 && bus.hasPendingDeliveries("Child"); i++) await Bun.sleep(5);
			expect(bus.hasPendingDeliveries("Child")).toBe(false);
			expect(deliveries).toHaveBeenCalledTimes(2);
			expect(bus.unansweredSends("Child", 0)).toMatchObject([{ to: "Main" }]);
		});

		test("ends once the agent asked finishes its turn without replying", async () => {
			const { main } = registerParentAndChild();
			await ask();
			const waiting = childWait();
			main.endTurn();
			const result = await waiting;
			expect(result.isError).toBeUndefined();
			expect(result.content[0]).toMatchObject({
				text: expect.stringContaining("`Main` finished its turn without replying"),
			});
		});

		test("keeps waiting when the agent asked ends its turn still holding the question for a turn of its own", async () => {
			const { main } = registerParentAndChild();
			await ask();
			const waiting = childWait();
			let settled = false;
			void waiting.then(() => {
				settled = true;
			});
			main.state.holdsQuestion = true;
			main.endTurn();
			// Let the turn-end re-check run (it waits on queued replies, a resolved promise here).
			const checked = Promise.withResolvers<void>();
			setImmediate(checked.resolve);
			await checked.promise;
			expect(settled).toBe(false);
			await IrcBus.global().send({ from: "Main", to: "Child", body: "heliotrope" });
			expect((await waiting).details?.waited).toMatchObject([{ from: "Main", body: "heliotrope" }]);
		});

		test("a progress note leaves the question owed, even once the agent asked goes idle", async () => {
			const { main } = registerParentAndChild();
			await ask();
			await IrcBus.global().send({ from: "Main", to: "Child", body: "on it", progress: true });
			main.endTurn();
			const waiting = childWait();
			let settled = false;
			void waiting.then(() => {
				settled = true;
			});
			const checked = Promise.withResolvers<void>();
			setImmediate(checked.resolve);
			await checked.promise;
			expect(settled).toBe(false);
			await IrcBus.global().send({ from: "Main", to: "Child", body: "heliotrope" });
			expect((await waiting).details?.waited).toMatchObject([{ from: "Main", body: "heliotrope" }]);
			expect(await idleText(childWait())).toContain("no agent you messaged this run owes a reply");
		});

		test("after a progress note, settling the job of the turn that sent it does not answer", async () => {
			registerParentAndChild();
			await IrcBus.global().send({ from: "Main", to: "Child", body: "which codeword?" });
			await IrcBus.global().send({ from: "Child", to: "Main", body: "checking", progress: true });
			IrcBus.recordReply("Child", "Main");
			expect(IrcBus.global().unansweredSends("Main", 0)).toEqual([
				{ to: "Child", sentAt: expect.any(Number), promised: true },
			]);
		});

		test("a progress note asks nothing back", async () => {
			registerParentAndChild();
			await IrcBus.global().send({ from: "Child", to: "Main", body: "halfway", progress: true });
			expect(await idleText(childWait())).toContain("no agent you messaged this run owes a reply");
		});

		test("returns at once when the agent asked runs the caller inline and cannot see the question", async () => {
			const { registry } = registerParentAndChild();
			const release = registry.awaits.hold("Main", ["Child"], { interruptible: false });
			await ask();
			expect(await idleText(childWait())).toContain("`Main` cannot reply before you finish");
			release();
		});

		test("returns at once while the agent asked waits on the caller's eval handle with no timeout", async () => {
			registerParentAndChild();
			const manager = new AsyncJobManager({ onJobComplete: () => {} });
			const childRun = registerChildJob(manager);
			const parentSession = { asyncJobManager: manager, getAgentId: () => "Main" } as unknown as ToolSession;
			const handleWait = runEvalWait({ items: [{ kind: "agent", id: "Child" }] }, { session: parentSession });
			await ask();
			expect(await idleText(childWait(manager))).toContain("`Main` cannot reply before you finish");
			childRun.resolve("done");
			await handleWait;
		});

		test("keeps waiting while the agent asked runs a timed eval handle wait on the caller", async () => {
			registerParentAndChild();
			const manager = new AsyncJobManager({ onJobComplete: () => {} });
			const childRun = registerChildJob(manager);
			const parentSession = { asyncJobManager: manager, getAgentId: () => "Main" } as unknown as ToolSession;
			const handleWait = runEvalWait(
				{ items: [{ kind: "agent", id: "Child" }], timeoutMs: 60_000 },
				{ session: parentSession },
			);
			await ask();
			const waiting = childWait(manager);
			await IrcBus.global().send({ from: "Main", to: "Child", body: "heliotrope" });
			expect((await waiting).details?.waited).toMatchObject([{ from: "Main", body: "heliotrope" }]);
			childRun.resolve("done");
			await handleWait;
		});

		test("a progress note from the agent asked keeps the wait blocking for its answer", async () => {
			registerParentAndChild();
			await ask();
			const waiting = childWait();
			await IrcBus.global().send({ from: "Main", to: "Child", body: "on it", progress: true });
			expect(await stillPending(waiting)).toBe(true);
			await IrcBus.global().send({ from: "Main", to: "Child", body: "heliotrope" });
			expect((await waiting).details?.waited).toMatchObject([{ from: "Main", body: "heliotrope" }]);
		});

		test("a broadcast from the agent asked answers the wait", async () => {
			registerParentAndChild();
			await ask();
			const waiting = childWait();
			await IrcBus.global().send({ from: "Main", to: "Child", body: "codeword is heliotrope", broadcast: true });
			expect((await waiting).details?.waited).toMatchObject([{ from: "Main", broadcast: true }]);
			expect(await idleText(childWait())).toContain("no agent you messaged this run owes a reply");
		});

		test("a broadcast from an agent not asked leaves the wait blocking", async () => {
			const { registry } = registerParentAndChild();
			registry.register({ id: "Peer", displayName: "Peer", kind: "sub", parentId: "Main", session: null });
			await ask();
			const waiting = childWait();
			await IrcBus.global().send({ from: "Peer", to: "Child", body: "editing auth.ts", broadcast: true });
			expect(await stillPending(waiting)).toBe(true);
			await IrcBus.global().send({ from: "Main", to: "Child", body: "heliotrope" });
			expect((await waiting).details?.waited).toMatchObject([{ from: "Main", body: "heliotrope" }]);
		});

		test("a broadcast owes the caller no reply", async () => {
			registerParentAndChild();
			await IrcBus.global().send({ from: "Child", to: "Main", body: "status: halfway", broadcast: true });
			expect(await idleText(childWait())).toContain("Nothing to wait for");
		});

		test("a question from the caller's previous run owes no reply in the next", async () => {
			const { child } = registerParentAndChild();
			await ask();
			child.state.runStartedAt = Date.now() + 1;
			expect(await idleText(childWait())).toContain("no agent you messaged this run owes a reply");
		});

		test("hands the turn back at the ladder floor while the agent asked has not answered", async () => {
			registerParentAndChild();
			await ask();
			vi.useFakeTimers();
			const tool = new WaitTool(session(new AsyncJobManager({}), "Child"));
			expect(await idleText(elapse(tool, 5_000))).toContain("No reply within 5.0s");
			expect(notice(await elapse(tool, 10_000))).toContain("15.0s");
		});

		test("returns at once while the agent asked waits on the user, and blocks again once they answer", async () => {
			const { registry } = registerParentAndChild();
			await ask();
			const closeDialog = registry.awaits.hold("Main", [USER_AWAIT_ID], { interruptible: false });
			expect(await idleText(childWait())).toContain("`Main` is waiting on the user");
			closeDialog();
			const waiting = childWait();
			await IrcBus.global().send({ from: "Main", to: "Child", body: "heliotrope" });
			expect((await waiting).details?.waited).toMatchObject([{ from: "Main", body: "heliotrope" }]);
		});

		test("ends once the agent asked opens a dialog that waits on the user", async () => {
			const { registry } = registerParentAndChild();
			await ask();
			const waiting = childWait();
			const closeDialog = registry.awaits.hold("Main", [USER_AWAIT_ID], { interruptible: false });
			expect(await idleText(waiting)).toContain("`Main` is waiting on the user");
			closeDialog();
		});
	});
});

describe("a wait watching a job its eviction would drop", () => {
	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
	});
	afterEach(() => {
		AgentRegistry.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
	});

	/** Starts a real `wait` on `manager`'s jobs of Main; resolves once it watches `id`, with the wait still running. */
	async function watching(manager: AsyncJobManager, id: string) {
		const waiting = new WaitTool(session(manager)).execute("watching", {});
		for (let i = 0; i < 100 && !manager.isDeliverySuppressed(id); i++) await Promise.resolve();
		expect(manager.isDeliverySuppressed(id)).toBe(true);
		return { waiting };
	}

	/**
	 * A job that fails while a real `wait` watches it, whose row an eviction would drop as it settles: a zero
	 * retention, or `evictCompletedJobs` run as it settles. The watched row is a delivery still pending, so it stays
	 * until the watch ends: the wait takes the result through its claim and shows it, no push follows, and the held
	 * eviction runs once the wait returns.
	 */
	test.each(["zero retention", "evicted as it settles", "default retention"] as const)(
		"hands over the result of a job that settles under it (%s)",
		async mode => {
			const manager = new AsyncJobManager(mode === "zero retention" ? { retentionMs: 0 } : {});
			const pushed: string[] = [];
			manager.registerDeliverySink("Main", (_id, text) => {
				pushed.push(text);
			});
			const release = Promise.withResolvers<void>();
			const id = manager.register(
				"bash",
				"fails under the wait",
				async () => {
					await release.promise;
					throw new Error("unmistakable failure 7f3");
				},
				{ ownerId: "Main" },
			);
			if (mode === "evicted as it settles") {
				manager.onJobSettled(() => manager.evictCompletedJobs({ ownerId: "Main" }));
			}
			try {
				const { waiting } = await watching(manager, id);
				release.resolve();
				const result = await waiting;
				await manager.waitForAll();
				await manager.drainDeliveries({ timeoutMs: 1_000 });
				const text = result.content[0]?.type === "text" ? result.content[0].text : "";
				const observed = {
					shown: text.includes("unmistakable failure 7f3"),
					line: text.includes("Delivery: delivered by this wait"),
					isError: result.isError === true,
					pushed,
					rowAfterWait: manager.getJob(id) !== undefined,
				};
				console.log(`watched eviction (${mode}): ${JSON.stringify({ ...observed, text })}`);
				expect(observed).toEqual({
					shown: true,
					line: true,
					isError: false,
					pushed: [],
					rowAfterWait: mode === "default retention",
				});
			} finally {
				release.resolve();
				await manager.dispose({ timeoutMs: 1_000 });
			}
		},
	);

	/**
	 * A result whose row goes under the wait by a route that keeps nothing (its registration retired as it settles)
	 * reached no one: the wait says it delivered nothing, as an error, never "delivered by this wait".
	 */
	test("reports a result whose row went under it as lost, as an error", async () => {
		const manager = new AsyncJobManager({});
		const release = Promise.withResolvers<void>();
		const id = manager.register(
			"bash",
			"retired under the wait",
			async () => {
				await release.promise;
				return "a result no one gets 9c1";
			},
			{ ownerId: "Main" },
		);
		const registration = manager.getJob(id)?.registration;
		if (registration === undefined) throw new Error("the job has no registration");
		manager.onJobSettled(() => manager.retireRegistrations([{ id, registration }], "Main"));
		try {
			const { waiting } = await watching(manager, id);
			release.resolve();
			const result = await waiting;
			const text = result.content[0]?.type === "text" ? result.content[0].text : "";
			const observed = {
				rowAfterWait: manager.getJob(id) !== undefined,
				isError: result.isError === true,
				saysNothingDelivered: text.includes("nothing was delivered"),
				saysDelivered: text.includes("Delivery: delivered by this wait"),
				shown: text.includes("a result no one gets 9c1"),
			};
			console.log(`retired under the wait: ${JSON.stringify({ ...observed, text })}`);
			expect(observed).toEqual({
				rowAfterWait: false,
				isError: true,
				saysNothingDelivered: true,
				saysDelivered: false,
				shown: false,
			});
		} finally {
			release.resolve();
			await manager.dispose({ timeoutMs: 1_000 });
		}
	});
});
