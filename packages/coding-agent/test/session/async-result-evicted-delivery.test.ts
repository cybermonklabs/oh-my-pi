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
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WaitTool } from "@oh-my-pi/pi-coding-agent/tools/wait";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { useRouteRows } from "../helpers/model-route-rows";

const rows = useRouteRows({ name: "async-result-evicted-delivery" });
const parent = "GoneParent";
const JOB_ID = "GoneJob";
const MARK_A = "FIRST-JOB-RESULT-3141";
const MARK_B = "LATER-JOB-RESULT-2718";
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
			if (variant === "a wait takes it first") {
				const text = textOf(await new WaitTool(toolSession(live, manager)).execute("wait-first", {}));
				waitA = text.includes(MARK_A) ? 1 : 0;
			}
			await Bun.sleep(RETENTION_MS * 4);
			const rowAfterRetention = manager.getJob(JOB_ID) !== undefined;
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
				if (variant === "a later job takes the id and a wait takes that one") {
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
				later.resolve();
				await manager.waitForAll();
				await manager.drainDeliveries({ timeoutMs: 3_000 });
				const state = {
					rowAfterRetention,
					aDelivered: delivered.filter(text => text === MARK_A).length,
					bDelivered: delivered.filter(text => text === MARK_B).length,
					consumedB,
				};
				console.log(`evicted retry (${variant}): ${JSON.stringify(state)}`);
				expect(state).toEqual({
					rowAfterRetention: false,
					aDelivered: 1,
					bDelivered: variant === "a later job holds the id when the retry runs" ? 1 : 0,
					consumedB: variant === "a later job takes the id and a wait takes that one" ? 1 : 0,
				});
			} finally {
				later.resolve();
				await manager.dispose({ timeoutMs: 1_000 });
			}
		},
		15_000,
	);
});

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
				manager.watchJobs([JOB_ID]);
				manager.register("bash", "later", async () => MARK_B, { id: JOB_ID });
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
