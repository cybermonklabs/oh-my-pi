/**
 * A job's delivery parks on the owner's yield queue while the owner's turn holds a tool, and the row's retention ends
 * while it is parked (the eviction timer evicts a row whose in-flight delivery nobody suppressed). The delivery keeps
 * the evicted row's result and claims it by its registration, so each result reaches the owner exactly once: by the
 * delivery when no other route took it, or by a `wait` that took it first. A later job that takes the id while the
 * first result is still parked is another registration: a `wait` takes that one, and the parked delivery still
 * injects the first. The sleeps are real: retention is the timer under test.
 */
import { afterEach, expect, it, vi } from "bun:test";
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
		model: rows.sol,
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
		cwd: rows.dir,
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

it.each(["no other route", "a wait takes it first", "a later job takes the id and a wait takes that one"] as const)(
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
			} else {
				// A was never handed over by any route; B was handed over by the wait.
				expect(state).toEqual({
					parkedA: true,
					rowAfterRetention: false,
					aInTranscript: 1,
					aByWait: 0,
					bInTranscript: 0,
					bByWait: 1,
				});
			}
		} finally {
			go.resolve();
			await manager.dispose({ timeoutMs: 1_000 });
		}
	},
	30_000,
);
