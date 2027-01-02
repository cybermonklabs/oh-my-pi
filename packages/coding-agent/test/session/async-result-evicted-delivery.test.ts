/**
 * A job's result can outlive its row: retention evicts the row while the result's push is parked on the owner's
 * yield queue, or waits to retry. A later job may then take the id. The earlier push still carries the earlier
 * result, and every check on it reads that job's own marks: a `wait` that takes the later job, or a push of the
 * later job, says nothing of the earlier result. Each result reaches the owner exactly once. The sleeps are real:
 * retention and the retry delay are the timers under test, a parked push waits on a real agent turn, and the retry
 * reads `Date.now()`.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as os from "node:os";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { executeCancel } from "@oh-my-pi/pi-coding-agent/async/job-control";
import { type AsyncJob, AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionHandle } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import type { RemoteObject, RpcServe } from "@oh-my-pi/pi-coding-agent/thread/rpc";
import type { WorkerPeer } from "@oh-my-pi/pi-coding-agent/thread/services";
import { asyncJobsThreadService } from "@oh-my-pi/pi-coding-agent/thread/services/async-jobs";
import type { AsyncJobManagerProtocol } from "@oh-my-pi/pi-coding-agent/thread/services/async-jobs-protocol";
import { RemoteAsyncJobManager } from "@oh-my-pi/pi-coding-agent/thread/services/async-jobs-remote";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WaitTool } from "@oh-my-pi/pi-coding-agent/tools/wait";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { useRouteRows } from "../helpers/model-route-rows";

const rows = useRouteRows({ name: "async-result-evicted-delivery" });
const parent = "GoneParent";
const JOB_ID = "GoneJob";
const MARK_A = ["FIRST-JOB-RESULT", "3141"].join("-");
const MARK_B = ["LATER-JOB-RESULT", "2718"].join("-");
const RETENTION_MS = 150;

afterEach(() => {
	vi.restoreAllMocks();
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

function heldParent(manager: AsyncJobManager) {
	const ready = Promise.withResolvers<void>();
	const go = Promise.withResolvers<void>();
	const hold: AgentTool = {
		name: "hold_step",
		label: "hold",
		description: "hold until released",
		parameters: type({}),
		execute: async () => {
			ready.resolve();
			await go.promise;
			return { content: [{ type: "text", text: "held step done" }] };
		},
	};
	let calls = 0;
	const { live } = rows.session({
		model: rows.gpt,
		tools: [hold],
		extra: { agentId: parent, agentKind: "main", asyncJobManager: manager },
		answer: (): MockResponse => {
			const call = ++calls;
			if (call === 1) return { content: [{ type: "toolCall" as const, name: hold.name, arguments: {} }] };
			return { content: ["parent done"] };
		},
	});
	AgentRegistry.global().register({ id: parent, kind: "main", displayName: parent, status: "idle", session: live });
	return { live, ready, go };
}

function toolSession(live: AgentSession, manager: AsyncJobManager): ToolSession {
	return {
		cwd: os.tmpdir(),
		hasUI: false,
		taskDepth: 0,
		settings: Settings.isolated({ "launch.enabled": false }),
		getAgentId: () => parent,
		getAgentSession: () => live,
		getSessionFile: () => null,
		asyncJobManager: manager,
		agentRegistry: AgentRegistry.global(),
	} as unknown as ToolSession;
}

function settledJob(manager: AsyncJobManager, text: string): Promise<unknown> {
	const id = manager.register("bash", `job ${text}`, async () => ({ text }), { ownerId: parent, id: JOB_ID });
	expect(id).toBe(JOB_ID);
	return manager.getJob(id)!.promise;
}

const countIn = (live: AgentSession, mark: string): number =>
	live.agent.state.messages.filter(message => JSON.stringify(message).includes(mark)).length;

const textOf = (result: { content: Array<{ type: string; text?: string }> }): string =>
	result.content.map(block => block.text ?? "").join("\n");

it.each([
	"no other route",
	"a wait takes it first",
	"a wait takes it first and a later job takes the id",
	"a later job takes the id and a wait takes that one",
	"a later job takes the id and its own push goes out",
] as const)(
	"a result whose row is evicted while its delivery is parked reaches the owner once: %s",
	async variant => {
		const manager = new AsyncJobManager({ retentionMs: RETENTION_MS });
		const { live, ready, go } = heldParent(manager);
		try {
			const turn = live.prompt("start the held turn");
			await withTimeout(ready.promise, 5_000, "the parent's turn did not reach its held tool");
			await settledJob(manager, MARK_A);
			await Bun.sleep(20);
			const parkedA = manager.isDeliveryPending(JOB_ID);
			let waitA = 0;
			let waitB = 0;
			if (variant.startsWith("a wait takes it first")) {
				const text = textOf(await new WaitTool(toolSession(live, manager)).execute("wait-first", {}));
				waitA = text.includes(MARK_A) ? 1 : 0;
			}
			await Bun.sleep(RETENTION_MS * 4);
			const rowAfterRetention = manager.getJob(JOB_ID) !== undefined;
			if (variant === "a wait takes it first and a later job takes the id") {
				// A clear drops the row the wait left while A's push is still parked; then B takes the id.
				manager.evictCompletedJobs({ ownerId: parent });
				await settledJob(manager, MARK_B);
			}
			if (variant === "a later job takes the id and a wait takes that one") {
				await settledJob(manager, MARK_B);
				await Bun.sleep(20);
				const text = textOf(await new WaitTool(toolSession(live, manager)).execute("wait-later", {}));
				waitA = text.includes(MARK_A) ? 1 : 0;
				waitB = text.includes(MARK_B) ? 1 : 0;
			}
			if (variant === "a later job takes the id and its own push goes out") await settledJob(manager, MARK_B);
			go.resolve();
			await withTimeout(turn, 10_000, "the parent's turn did not end");
			await withTimeout(live.waitForIdle(), 5_000, "the parent did not go idle");
			await manager.drainDeliveries({ timeoutMs: 3_000, filter: { ownerId: parent } });
			await Bun.sleep(RETENTION_MS * 4);
			await manager.drainDeliveries({ timeoutMs: 3_000, filter: { ownerId: parent } });
			await withTimeout(live.waitForIdle(), 5_000, "the parent did not go idle after the drain");
			const state = {
				parkedA,
				rowAfterRetention,
				aInTranscript: countIn(live, MARK_A),
				aByWait: waitA,
				bInTranscript: countIn(live, MARK_B),
				bByWait: waitB,
			};
			console.log(`evicted delivery (${variant}): ${JSON.stringify(state)}`);
			if (variant === "no other route") {
				expect(state).toEqual({
					parkedA: true,
					rowAfterRetention: false,
					aInTranscript: 1,
					aByWait: 0,
					bInTranscript: 0,
					bByWait: 0,
				});
			} else if (variant === "a wait takes it first") {
				expect(state).toMatchObject({ parkedA: true, aInTranscript: 0, aByWait: 1 });
			} else if (variant === "a wait takes it first and a later job takes the id") {
				// The wait took A, so A's parked push stays taken after its row is gone; B's own push goes out.
				expect(state).toMatchObject({
					parkedA: true,
					aInTranscript: 0,
					aByWait: 1,
					bInTranscript: 1,
					bByWait: 0,
				});
			} else if (variant === "a later job takes the id and a wait takes that one") {
				// A was never handed over by any route; B was handed over by the wait.
				expect(state).toEqual({
					parkedA: true,
					rowAfterRetention: false,
					aInTranscript: 1,
					aByWait: 0,
					bInTranscript: 0,
					bByWait: 1,
				});
			} else {
				// Each push carries its own job's result: both reach the owner, once each.
				expect(state).toEqual({
					parkedA: true,
					rowAfterRetention: false,
					aInTranscript: 1,
					aByWait: 0,
					bInTranscript: 1,
					bByWait: 0,
				});
			}
		} finally {
			go.resolve();
			await manager.dispose({ timeoutMs: 1_000 });
		}
	},
	30_000,
);

describe("a result whose row is evicted while its push waits for a retry", () => {
	/** The first attempt fails, so the push waits for its retry (500 ms or more) while retention evicts the row. */
	function retryingManager() {
		const delivered: string[] = [];
		let attempts = 0;
		const manager = new AsyncJobManager({
			retentionMs: 50,
			onJobComplete: (_jobId, text) => {
				attempts += 1;
				if (attempts === 1) throw new Error("the owner could not take the result yet");
				delivered.push(text);
			},
		});
		return { manager, delivered };
	}

	it.each([
		"no later job",
		"a later job takes the id and a wait takes that one",
		"a later job holds the id when the retry runs",
		"a later job comes and goes before the retry",
		"a later job is gone before a wait's acknowledgement of it arrives",
		"a later job is gone before a wait's watch of it arrives",
	] as const)(
		"reaches the owner once: %s",
		async variant => {
			const { manager, delivered } = retryingManager();
			const later = Promise.withResolvers<void>();
			try {
				manager.register("bash", "first", async () => MARK_A, { id: JOB_ID });
				await manager.waitForAll();
				await Bun.sleep(200);
				const rowAfterRetention = manager.getJob(JOB_ID) !== undefined;
				let consumedB = 0;
				let rowBBeforeTheWait: boolean | undefined;
				const laterGone = variant.startsWith("a later job comes and goes") || variant.includes("is gone before");
				if (laterGone) {
					// B's push goes out at once, and retention then evicts its row.
					expect(manager.publishCompleted("bash", "later", { text: MARK_B }, { id: JOB_ID })).toBe(JOB_ID);
					const generationB = manager.getJob(JOB_ID)!.generation;
					await Bun.sleep(150);
					rowBBeforeTheWait = manager.getJob(JOB_ID) !== undefined;
					// A worker's `wait` read B; its call reaches the manager only now, naming the job it read.
					if (variant.includes("acknowledgement")) {
						consumedB = manager.consumeJobResults([JOB_ID], { [JOB_ID]: generationB });
					}
					if (variant.includes("watch")) manager.watchJobs([JOB_ID]);
				} else if (variant === "a later job takes the id and a wait takes that one") {
					expect(manager.publishCompleted("bash", "later", { text: MARK_B }, { id: JOB_ID })).toBe(JOB_ID);
					// What a `wait` does when it hands the later job's result over in its own output.
					consumedB = manager.consumeJobResults([JOB_ID]);
				} else if (variant === "a later job holds the id when the retry runs") {
					const run = async () => {
						await later.promise;
						return MARK_B;
					};
					expect(manager.register("bash", "later", run, { id: JOB_ID })).toBe(JOB_ID);
				}
				await Bun.sleep(1_000);
				if (variant.includes("watch")) manager.unwatchJobs([JOB_ID]);
				later.resolve();
				await manager.waitForAll();
				await manager.drainDeliveries({ timeoutMs: 3_000 });
				const state = {
					rowAfterRetention,
					aDelivered: delivered.filter(text => text === MARK_A).length,
					bDelivered: delivered.filter(text => text === MARK_B).length,
					consumedB,
					...(laterGone ? { rowBBeforeTheWait } : {}),
				};
				console.log(`evicted retry (${variant}): ${JSON.stringify(state)}`);
				expect(state).toEqual({
					rowAfterRetention: false,
					aDelivered: 1,
					bDelivered: variant === "a later job holds the id when the retry runs" || laterGone ? 1 : 0,
					consumedB: variant === "a later job takes the id and a wait takes that one" ? 1 : 0,
					...(laterGone ? { rowBBeforeTheWait: false } : {}),
				});
			} finally {
				later.resolve();
				await manager.dispose({ timeoutMs: 1_000 });
			}
		},
		15_000,
	);
});

it("a later job reaches the owner when a wait's watch of the earlier job arrives after it took the id", async () => {
	const delivered: string[] = [];
	const manager = new AsyncJobManager({ retentionMs: 50, onJobComplete: (_jobId, text) => void delivered.push(text) });
	try {
		manager.register("bash", "first", async () => MARK_A, { id: JOB_ID });
		// A worker's `wait` read A; its watch reaches the manager only after A is gone and B holds the id.
		const generationA = manager.getJob(JOB_ID)!.generation;
		await manager.waitForAll();
		await Bun.sleep(200);
		const rowAfterRetention = manager.getJob(JOB_ID) !== undefined;
		const settle = Promise.withResolvers<void>();
		const run = async () => {
			await settle.promise;
			return MARK_B;
		};
		manager.register("bash", "later", run, { id: JOB_ID });
		manager.watchJobs([JOB_ID], { [JOB_ID]: generationA });
		settle.resolve();
		await manager.waitForAll();
		// B settles and retention evicts its row before the wait ends.
		await Bun.sleep(200);
		manager.unwatchJobs([JOB_ID], { [JOB_ID]: generationA });
		await manager.drainDeliveries({ timeoutMs: 3_000 });
		const state = {
			rowAfterRetention,
			aDelivered: delivered.filter(text => text === MARK_A).length,
			bDelivered: delivered.filter(text => text === MARK_B).length,
		};
		console.log(`late watch: ${JSON.stringify(state)}`);
		expect(state).toEqual({ rowAfterRetention: false, aDelivered: 1, bDelivered: 1 });
	} finally {
		await manager.dispose({ timeoutMs: 1_000 });
	}
}, 15_000);

it("a result a wait watched is not taken when its row expires before the wait reads it", async () => {
	const delivered: string[] = [];
	const manager = new AsyncJobManager({ retentionMs: 50, onJobComplete: (_jobId, text) => void delivered.push(text) });
	try {
		const settle = Promise.withResolvers<void>();
		const run = async () => {
			await settle.promise;
			return MARK_A;
		};
		manager.register("bash", "watched", run, { id: JOB_ID });
		const generationA = manager.getJob(JOB_ID)!.generation;
		manager.watchJobs([JOB_ID], { [JOB_ID]: generationA });
		settle.resolve();
		await manager.waitForAll();
		// A worker's `wait` holds A's settled snapshot; retention evicts the row before the wait reads its state.
		await Bun.sleep(200);
		const state = {
			rowAfterRetention: manager.getJob(JOB_ID) !== undefined,
			consumed: manager.isJobResultConsumed(JOB_ID, generationA),
			suppressed: manager.isDeliverySuppressed(JOB_ID, generationA),
			aDelivered: delivered.filter(text => text === MARK_A).length,
		};
		manager.unwatchJobs([JOB_ID], { [JOB_ID]: generationA });
		console.log(`watched then expired: ${JSON.stringify(state)}`);
		expect(state).toEqual({ rowAfterRetention: false, consumed: false, suppressed: false, aDelivered: 0 });
	} finally {
		await manager.dispose({ timeoutMs: 1_000 });
	}
}, 15_000);

describe("a later job whose watch ends without taking its result", () => {
	it.each(["the earlier push was taken", "the earlier push is still out"] as const)(
		"still pushes its result: %s",
		async variant => {
			const receipt = Promise.withResolvers<void>();
			const delivered: string[] = [];
			const manager = new AsyncJobManager({
				retentionMs: 50,
				onJobComplete: (_jobId, text) => {
					delivered.push(text);
					// The owner holds the earlier result's receipt (a busy turn) until the test releases it.
					if (text === MARK_A) return receipt.promise;
				},
			});
			try {
				manager.register("bash", "first", async () => MARK_A, { id: JOB_ID });
				await manager.waitForAll();
				if (variant === "the earlier push was taken") receipt.resolve();
				await Bun.sleep(200);
				const rowAfterRetention = manager.getJob(JOB_ID) !== undefined;
				// A `wait` watches the later job while it settles, then ends without taking its result (interrupted).
				const settle = Promise.withResolvers<void>();
				const run = async () => {
					await settle.promise;
					return MARK_B;
				};
				manager.register("bash", "later", run, { id: JOB_ID });
				manager.watchJobs([JOB_ID]);
				settle.resolve();
				await manager.waitForAll();
				manager.unwatchJobs([JOB_ID]);
				receipt.resolve();
				await Bun.sleep(100);
				await manager.drainDeliveries({ timeoutMs: 3_000 });
				const state = {
					rowAfterRetention,
					aDelivered: delivered.filter(text => text === MARK_A).length,
					bDelivered: delivered.filter(text => text === MARK_B).length,
				};
				console.log(`watched later job (${variant}): ${JSON.stringify(state)}`);
				expect(state).toEqual({ rowAfterRetention: false, aDelivered: 1, bDelivered: 1 });
			} finally {
				receipt.resolve();
				await manager.dispose({ timeoutMs: 1_000 });
			}
		},
		15_000,
	);
});

describe("a result whose push is still out when the manager drops its row", () => {
	// A clear (a session's dispose or `/new`), an interactive close or a retire stops a push but takes no result: the
	// owner's dispose keeps a push still out, so once the row is gone the result must not read as taken. A result a
	// `wait` took before the clear stays taken.
	it.each([
		"a clear",
		"an interactive close and a clear",
		"a retire",
		"control: a wait took it before the clear",
	] as const)(
		"reads as taken only when a caller took it: %s",
		async variant => {
			const reached = Promise.withResolvers<void>();
			const receipt = Promise.withResolvers<void>();
			const manager = new AsyncJobManager({ retentionMs: 60_000 });
			// The owner holds the result's receipt (a format step still running), so its push stays out.
			manager.registerDeliverySink(parent, () => {
				reached.resolve();
				return receipt.promise;
			});
			try {
				const shellChild = variant === "an interactive close and a clear" || variant === "a retire";
				manager.register("bash", "out", async () => MARK_A, {
					id: JOB_ID,
					ownerId: parent,
					...(shellChild ? { origin: "shellChild" as const } : {}),
				});
				const generationA = manager.getJob(JOB_ID)!.generation;
				await manager.waitForAll();
				await withTimeout(reached.promise, 5_000, "the push did not reach the owner");
				const pushOut = manager.isDeliveryPending(JOB_ID);
				const taken = variant.startsWith("control");
				if (taken) manager.consumeJobResults([JOB_ID], { [JOB_ID]: generationA });
				if (variant === "a retire") manager.closeOwnerJobs(parent, "externalHost");
				else {
					if (variant === "an interactive close and a clear") manager.closeOwnerJobs(parent, "interactive");
					manager.evictCompletedJobs({ ownerId: parent });
				}
				const state = {
					pushOut,
					rowGone: manager.getJob(JOB_ID) === undefined,
					suppressed: manager.isDeliverySuppressed(JOB_ID, generationA),
					consumed: manager.isJobResultConsumed(JOB_ID, generationA),
				};
				console.log(`dropped row (${variant}): ${JSON.stringify(state)}`);
				expect(state).toEqual({ pushOut: true, rowGone: true, suppressed: taken, consumed: taken });
			} finally {
				receipt.resolve();
				await manager.dispose({ timeoutMs: 1_000 });
			}
		},
		15_000,
	);
});

it("a release of waves names the job of each push it queued", async () => {
	// A session counts the released pushes that reach it, and a push of an earlier job under the id is not one of them.
	const manager = new AsyncJobManager({ retentionMs: 60_000 });
	manager.registerDeliverySink(parent, () => {});
	const gate = Promise.withResolvers<void>();
	try {
		const wave = { ownerId: parent, deliveryGroup: "wave:launch" };
		manager.register("task", "runner", () => gate.promise.then(() => MARK_B), { id: "WaveRunner", ...wave });
		manager.register("task", "held", async () => MARK_A, { id: JOB_ID, ...wave });
		// The job's promise settles after its settle path, which holds its push for the wave.
		await manager.getJob(JOB_ID)!.promise;
		const generation = manager.getJob(JOB_ID)!.generation;
		const held = manager.getJob(JOB_ID)?.waveHeldUntil !== undefined;
		const released = await manager.releaseOwnerWaves(parent);
		console.log(`wave release: ${JSON.stringify({ held, released, generation })}`);
		expect({ held, released }).toEqual({ held: true, released: [{ id: JOB_ID, generation }] });
	} finally {
		gate.resolve();
		await manager.dispose({ timeoutMs: 1_000 });
	}
}, 15_000);

/**
 * A worker's job manager proxy over `manager`: each call reaches the handlers main's job service exports for a worker's
 * link (here a fake link, which calls them at once). `heard`: main's answer to the worker's wait for a run's end, a
 * message, comes only once it resolves.
 */
function workerProxy(manager: AsyncJobManager, heard?: Promise<void>): RemoteAsyncJobManager {
	type Handlers = RpcServe<AsyncJobManager, AsyncJobManagerProtocol>;
	let served: Handlers | undefined;
	const link = {
		exportClass: (_kind: string, _guard: unknown, handlers: Handlers) => {
			served = handlers;
		},
	} as unknown as WorkerPeer["link"];
	asyncJobsThreadService.installMain?.({ threadId: "w1", link });
	if (!served) throw new Error("the service exported no job manager");
	const handlers = served as unknown as Record<string, (target: AsyncJobManager, ...args: unknown[]) => unknown>;
	const answer = (method: string, ...args: unknown[]): unknown => {
		const handler = handlers[method];
		if (!handler) throw new Error(`main serves no ${method}`);
		return handler(manager, ...args);
	};
	const remote = {
		id: 1,
		callSync: answer,
		call: async (method: string, ...args: unknown[]) => {
			const value = await answer(method, ...args);
			if (method === "whenSettled" && heard) await heard;
			return value;
		},
		notify: answer,
	};
	return new RemoteAsyncJobManager(remote as unknown as RemoteObject<AsyncJobManagerProtocol>);
}

it.each(["main's job manager", "a worker's proxy of it, through main's job service"] as const)(
	"an interrupted kill tells the owner of the job it cancelled, not of a later job that took the id: %s",
	async variant => {
		const delivered: string[] = [];
		const manager = new AsyncJobManager({
			retentionMs: 300,
			onJobComplete: (_jobId, text) => void delivered.push(text),
		});
		const teller = variant === "main's job manager" ? manager : workerProxy(manager);
		const settleA = Promise.withResolvers<void>();
		const settleB = Promise.withResolvers<void>();
		try {
			manager.register("bash", "first", () => settleA.promise.then(() => MARK_A), { id: JOB_ID });
			const generationA = manager.getJob(JOB_ID)!.generation;
			const cancelledA = manager.cancel(JOB_ID);
			settleA.resolve();
			await manager.waitForAll();
			// Retention evicts A's row (its real timer: the eviction is what frees the id); B takes the id and is cancelled
			// in its turn, by a cancel that reports it itself.
			const evictedBy = Date.now() + 5_000;
			while (manager.getJob(JOB_ID) !== undefined && Date.now() < evictedBy) await Bun.sleep(10);
			const rowAfterRetention = manager.getJob(JOB_ID) !== undefined;
			manager.register("bash", "later", () => settleB.promise.then(() => MARK_B), { id: JOB_ID });
			const generationB = manager.getJob(JOB_ID)!.generation;
			const cancelledB = manager.cancel(JOB_ID);
			settleB.resolve();
			await manager.waitForAll();
			// The kill of A, whose caller stopped waiting for its report, tells A's owner only now.
			const toldA = teller.tellOwnerOfCancel(JOB_ID, generationA);
			const bTellsOwner = manager.getJob(JOB_ID)?.tellsOwnerOfCancel === true;
			await manager.drainDeliveries({ timeoutMs: 1_000 });
			const deliveredAfterA = delivered.length;
			// Control: the same word for B's own generation reaches B's owner.
			const toldB = teller.tellOwnerOfCancel(JOB_ID, generationB);
			await manager.drainDeliveries({ timeoutMs: 1_000 });
			const state = {
				cancelledA,
				cancelledB,
				rowAfterRetention,
				toldA,
				bTellsOwner,
				deliveredAfterA,
				toldB,
				deliveredAfterB: delivered.length,
			};
			console.log(`interrupted kill (${variant}): ${JSON.stringify(state)}`);
			expect(state).toEqual({
				cancelledA: true,
				cancelledB: true,
				rowAfterRetention: false,
				toldA: false,
				bTellsOwner: false,
				deliveredAfterA: 0,
				toldB: true,
				deliveredAfterB: 1,
			});
		} finally {
			settleA.resolve();
			settleB.resolve();
			await manager.dispose({ timeoutMs: 1_000 });
		}
	},
	15_000,
);

/** Resolve once `ready` holds, polling; throw, naming `what`, after `timeoutMs`. */
async function until(ready: () => boolean, what: string, timeoutMs = 1_500): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!ready()) {
		if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
		await Bun.sleep(5);
	}
}

/**
 * Register the parent's subagent `agentId`, running, with a session whose tools run nothing and whose close does not
 * end until the returned `closing` resolves: a kill waits for that close until its caller stops waiting.
 */
function killableAgent(agentId: string): PromiseWithResolvers<void> {
	const closing = Promise.withResolvers<void>();
	const agentSession = {
		abort: async () => {},
		dispose: () => closing.promise,
		agent: { state: { messages: [], pendingToolCalls: new Set<string>() } },
	};
	AgentRegistry.global().register({
		id: agentId,
		displayName: agentId,
		kind: "sub",
		parentId: parent,
		status: "running",
		session: agentSession as unknown as AgentSessionHandle,
	});
	return closing;
}

/**
 * Which of a kill's jobs tell their owner of a cancel (`A`, the job the kill cancelled; `B`, a later job under its id),
 * read off the rows themselves, which keep their marks once retention evicts them; and which results reached the owner.
 */
function killState(jobs: { A: AsyncJob; B?: AsyncJob }, delivered: readonly string[]) {
	return {
		toldOf: (["A", "B"] as const).filter(name => jobs[name]?.tellsOwnerOfCancel === true),
		delivered: delivered.map(text => (text.includes(MARK_A) ? "A" : text.includes(MARK_B) ? "B" : text)),
	};
}

/** Which of a kill's jobs holds the id in `manager` now. */
function idHeldBy(manager: AsyncJobManager, id: string, jobs: { A: AsyncJob; B?: AsyncJob }): string {
	const row = manager.getJob(id);
	return row === undefined ? "none" : row === jobs.A ? "A" : row === jobs.B ? "B" : "another job";
}

// A kill of a subagent whose caller stops waiting for the report tells the owner of the job the kill cancelled, once
// that job's run has ended. Retention may have evicted that row by then, and a later job taken the id: the kill has
// nothing to tell of that job, whose own cancel reports itself.
it.each([
	["control: the job the kill cancelled still holds the id", false],
	["a later job took the id", true],
] as const)(
	"a kill whose caller stops waiting tells the owner of the job it cancelled only: %s",
	async (_, later) => {
		const agentId = "KilledAgent";
		const delivered: string[] = [];
		// Retention evicts the cancelled job's row only where a later job is to take the id.
		const manager = new AsyncJobManager({ retentionMs: later ? 100 : 60_000 });
		manager.registerDeliverySink(parent, (_jobId, text) => void delivered.push(text));
		const closing = killableAgent(agentId);
		const settleB = Promise.withResolvers<void>();
		const caller = new AbortController();
		try {
			const ran = ({ signal }: { signal: AbortSignal }): Promise<string> => {
				const { promise, resolve } = Promise.withResolvers<string>();
				signal.addEventListener("abort", () => resolve(MARK_A), { once: true });
				return promise;
			};
			manager.register("task", agentId, ran, { id: agentId, ownerId: parent, agentId });
			const jobs: { A: AsyncJob; B?: AsyncJob } = { A: manager.getJob(agentId)! };
			const session = { agentRegistry: AgentRegistry.global() } as unknown as ToolSession;
			const cancelling = executeCancel(session, manager, parent, [agentId], { signal: caller.signal }).then(
				() => "answered",
				() => "interrupted",
			);
			await until(() => jobs.A.endTime !== undefined, "the cancelled job's run ends");
			const cancelledA = jobs.A.status === "cancelled";
			if (later) {
				// Retention evicts A's row (its real timer); B takes the id and is cancelled by a cancel that reports it itself.
				await until(() => manager.getJob(agentId) === undefined, "retention evicts the cancelled job's row");
				manager.register("bash", "later", () => settleB.promise.then(() => MARK_B), {
					id: agentId,
					ownerId: parent,
				});
				jobs.B = manager.getJob(agentId)!;
				manager.cancel(agentId);
				settleB.resolve();
				await jobs.B.promise;
			}
			// The kill tells at once, as its caller stops waiting: the run of the job it cancelled has ended.
			const heldBy = idHeldBy(manager, agentId, jobs);
			caller.abort();
			const outcome = await cancelling;
			await manager.drainDeliveries({ timeoutMs: 1_000 });
			const state = { cancelledA, outcome, heldBy, ...killState(jobs, delivered) };
			console.log(
				`kill whose caller stopped waiting (${later ? "later job" : "control"}): ${JSON.stringify(state)}`,
			);
			expect(state).toEqual(
				later
					? { cancelledA: true, outcome: "interrupted", heldBy: "B", toldOf: [], delivered: [] }
					: { cancelledA: true, outcome: "interrupted", heldBy: "A", toldOf: ["A"], delivered: ["A"] },
			);
		} finally {
			caller.abort();
			settleB.resolve();
			closing.resolve();
			await manager.dispose({ timeoutMs: 1_000 });
		}
	},
	15_000,
);

// A subagent on a worker thread kills its own subagent: the kill reads the job on main through the worker's proxy, and
// when its caller stops waiting while the cancelled job's run still goes on, it waits for main's word that the run
// ended. That word can come after retention evicted the row and a later job took the id. The tell then names the
// cancelled job's generation, and main's job service passes it on: the owner hears nothing of the later job.
it.each([
	["control: no later job takes the id", false],
	["a later job takes the id before the word comes", true],
] as const)(
	"a worker's kill whose caller stops waiting tells, once the run's end reaches it, the owner of the job it cancelled only: %s",
	async (_, later) => {
		const agentId = "KilledAgent";
		const delivered: string[] = [];
		const manager = new AsyncJobManager({ retentionMs: later ? 100 : 60_000 });
		manager.registerDeliverySink(parent, (_jobId, text) => void delivered.push(text));
		const closing = killableAgent(agentId);
		// As the agent lifecycle: this agent's release does not end, so the tell waits for the run's end; an id it holds
		// no release of has nothing to wait for.
		const released = Promise.withResolvers<boolean>();
		const lifecycle = {
			release: (id: string) => (id === agentId ? released.promise : Promise.resolve(false)),
			whenReleased: (id: string) => (id === agentId ? released.promise.then(() => {}) : Promise.resolve()),
		};
		const session = {
			agentRegistry: AgentRegistry.global(),
			agentLifecycle: () => lifecycle,
		} as unknown as ToolSession;
		const heard = Promise.withResolvers<void>();
		const settleA = Promise.withResolvers<void>();
		const settleB = Promise.withResolvers<void>();
		const caller = new AbortController();
		try {
			// The run ignores the abort: it ends when the test lets it.
			manager.register("task", agentId, () => settleA.promise.then(() => MARK_A), {
				id: agentId,
				ownerId: parent,
				agentId,
			});
			const jobs: { A: AsyncJob; B?: AsyncJob } = { A: manager.getJob(agentId)! };
			const worker = workerProxy(manager, heard.promise);
			const cancelling = executeCancel(session, worker, parent, [agentId], { signal: caller.signal }).then(
				() => "answered",
				() => "interrupted",
			);
			await until(() => jobs.A.status === "cancelled", "the kill cancels the job");
			caller.abort();
			const outcome = await cancelling;
			const runEndedAtAbort = jobs.A.endTime !== undefined;
			settleA.resolve();
			await jobs.A.promise;
			if (later) {
				await until(() => manager.getJob(agentId) === undefined, "retention evicts the cancelled job's row");
				manager.register("bash", "later", () => settleB.promise.then(() => MARK_B), {
					id: agentId,
					ownerId: parent,
				});
				jobs.B = manager.getJob(agentId)!;
				manager.cancel(agentId);
				settleB.resolve();
				await jobs.B.promise;
			}
			// Main's word that the cancelled job's run ended reaches the worker only now, and the tell follows it within
			// the same turn of the event loop: no timer, a row's eviction among them, runs between.
			const heldBy = idHeldBy(manager, agentId, jobs);
			heard.resolve();
			await Bun.sleep(0);
			await manager.drainDeliveries({ timeoutMs: 1_000 });
			const state = { outcome, runEndedAtAbort, heldBy, ...killState(jobs, delivered) };
			console.log(
				`worker's kill whose caller stopped waiting (${later ? "later job" : "control"}): ${JSON.stringify(state)}`,
			);
			expect(state).toEqual(
				later
					? { outcome: "interrupted", runEndedAtAbort: false, heldBy: "B", toldOf: [], delivered: [] }
					: { outcome: "interrupted", runEndedAtAbort: false, heldBy: "A", toldOf: ["A"], delivered: ["A"] },
			);
		} finally {
			caller.abort();
			settleA.resolve();
			settleB.resolve();
			heard.resolve();
			released.resolve(true);
			closing.resolve();
			await manager.dispose({ timeoutMs: 1_000 });
		}
	},
	15_000,
);
