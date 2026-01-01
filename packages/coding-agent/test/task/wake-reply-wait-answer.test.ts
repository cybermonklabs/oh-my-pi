/**
 * Contract: a parent that asks a subagent mid-turn and then waits for the reply gets the subagent's report as the
 * wait's own result, once. The report is a job result: the subagent's wake turn registers its job for the parent's
 * conversation only when the parent's message joins that turn, after the parent's wait began.
 */
import { afterEach, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { sessionNameOf } from "@oh-my-pi/pi-coding-agent/irc/owner-report";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { attachIrcWakeTurnMonitor } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WaitTool } from "@oh-my-pi/pi-coding-agent/tools/wait";
import type { CoordinationDetails } from "@oh-my-pi/pi-tui/tools/wait";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { useRouteRows } from "../helpers/model-route-rows";

const rows = useRouteRows({ name: "wake-reply-wait-answer" });
const parent = "WakeParent";
const child = "WakeChild";
const sibling = "WakeSibling";
const marker = "REPORT-FOR-THE-WAITING-CONVERSATION-5203";

afterEach(() => {
	vi.restoreAllMocks();
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

const called = (name: string) => ({ content: [{ type: "toolCall" as const, name, arguments: {} }] });

/** A kept-alive child of `parent` whose wake turn holds in a tool call until `go`, then reports the marker. */
function heldChild(manager: AsyncJobManager) {
	const ready = Promise.withResolvers<void>();
	const go = Promise.withResolvers<void>();
	const step: AgentTool = {
		name: "hold_step",
		label: "hold",
		description: "hold until released",
		parameters: type({}),
		execute: async () => {
			ready.resolve();
			await go.promise;
			return { content: [{ type: "text", text: "done" }] };
		},
	};
	let calls = 0;
	const { live } = rows.session({
		model: rows.sol,
		tools: [step],
		extra: { agentId: child, agentKind: "sub", asyncJobManager: manager },
		answer: () => (++calls === 1 ? called(step.name) : { content: [marker] }),
	});
	AgentRegistry.global().register({
		id: child,
		displayName: child,
		kind: "sub",
		parentId: parent,
		session: live,
		status: "idle",
	});
	attachIrcWakeTurnMonitor(live, {
		id: child,
		agent: { name: "task", description: "test", systemPrompt: "test", source: "bundled" },
		structured: false,
		storeMaskCwd: rows.dir,
		artifactsDir: rows.dir,
	});
	return { live, ready, go };
}

/** The messages of `live`'s transcript that hold the marker. */
function markerRecords(live: AgentSession): number {
	return live.agent.state.messages.filter(message => JSON.stringify(message).includes(marker)).length;
}

it("returns the report of a peer-woken child's turn that the waiting parent's message joined, once", async () => {
	// If this regresses, the parent's wait reads its jobs only when it starts, reports that the child finished its
	// turn without replying, and the report arrives afterwards as a separate delivery.
	const manager = new AsyncJobManager({});
	const registry = AgentRegistry.global();
	const bus = IrcBus.global();
	const { live, ready, go } = heldChild(manager);
	let waited: AgentToolResult<CoordinationDetails> | undefined;
	let asked = false;
	// The parent's turn messages the running child and waits for the reply in one tool call.
	const askAndWait: AgentTool = {
		name: "ask_and_wait",
		label: "ask and wait",
		description: "ask the child, then wait for its reply",
		parameters: type({}),
		execute: async (id, _args, signal) => {
			asked = true;
			const tool = new WaitTool({
				agentRegistry: registry,
				getAgentId: () => parent,
				getAgentSession: () => main,
				settings: main.settings,
				asyncJobManager: manager,
			} as unknown as ToolSession);
			const steer = await bus.send({
				from: parent,
				to: child,
				body: "report here",
				fromInstance: main.instanceId,
				fromSession: sessionNameOf(main),
			});
			if (steer.outcome !== "injected") throw new Error(`steer ${steer.outcome}`);
			const waiting = tool.execute(id, {}, signal);
			go.resolve();
			waited = await waiting;
			return waited;
		},
	};
	const { live: main } = rows.session({
		model: rows.sol,
		tools: [askAndWait],
		extra: { agentId: parent, agentKind: "main", asyncJobManager: manager },
		answer: () => (asked ? { content: ["done"] } : called(askAndWait.name)),
	});
	registry.register({ id: parent, kind: "main", status: "idle", displayName: parent, session: main });
	const { live: peer } = rows.session({
		model: rows.sol,
		extra: { agentId: sibling, agentKind: "sub" },
		answer: () => ({ content: ["peer done"] }),
	});
	registry.register({
		id: sibling,
		displayName: sibling,
		kind: "sub",
		parentId: parent,
		session: peer,
		status: "idle",
	});
	try {
		const woke = await bus.send({
			from: sibling,
			to: child,
			body: "work",
			fromInstance: peer.instanceId,
			fromSession: sessionNameOf(peer),
		});
		expect(woke.outcome).toBe("woken");
		await withTimeout(ready.promise, 3_000, "the child's turn did not start");
		// A peer's wake gives the parent no job to wait on when its wait starts.
		expect(manager.getJob(child)).toBeUndefined();
		await withTimeout(main.prompt("ask the subagent", { attribution: "user", throwOnDrop: true }), 7_000, "prompt");
		await withTimeout(live.waitForIdle(), 5_000, "the child did not finish");
		await withTimeout(live.waitForIrcReplies(), 5_000, "the child's relay did not settle");
		await manager.waitForAll();
		await manager.drainDeliveries({ filter: { ownerId: parent } });
		await withTimeout(main.waitForIdle(), 5_000, "the parent did not finish");
		const text = JSON.stringify(waited?.content ?? []);
		expect(text).not.toContain("finished its turn without replying");
		expect(text).toContain(marker);
		expect(text).toContain("Delivery: delivered by this wait");
		expect(manager.getJob(child)?.ownerInstanceId).toBe(main.instanceId);
		// The wait's result is the one record of the report: no second delivery of it.
		expect(markerRecords(main)).toBe(1);
	} finally {
		go.resolve();
		await manager.dispose({ timeoutMs: 1_000 });
	}
});
