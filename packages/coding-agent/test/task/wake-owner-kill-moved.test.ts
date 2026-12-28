/**
 * A kill (`executeCancel`) is bound to the owner conversation that asks it, not to the job's name: a settled job
 * that moved to another conversation of the owner's name gives a kill from the conversation it moved away from no
 * result (the result's claim refuses another session instance), and that result reaches the conversation it moved
 * to once. Here the first conversation kills the child's job after the job moved to the second conversation, while
 * the second conversation's delivery is parked behind its running tool call.
 */
import { afterEach, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { executeCancel } from "@oh-my-pi/pi-coding-agent/async/job-control";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls/parse";
import { ProcProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/proc-protocol";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { sessionNameOf } from "@oh-my-pi/pi-coding-agent/irc/owner-report";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { attachIrcWakeTurnMonitor } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WaitTool } from "@oh-my-pi/pi-coding-agent/tools/wait";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { useRouteRows } from "../helpers/model-route-rows";

const rows = useRouteRows({ name: "wake-owner-kill-moved" });
const parent = "WakeParent";
const child = "WakeChild";
const marker = "REPORT-FOR-THE-SECOND-CONVERSATION-4471";

afterEach(() => {
	vi.restoreAllMocks();
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

function holdStep(name: string) {
	const ready = Promise.withResolvers<void>();
	const go = Promise.withResolvers<void>();
	const step: AgentTool = {
		name,
		label: "hold",
		description: "hold until released",
		parameters: type({}),
		execute: async () => {
			ready.resolve();
			await go.promise;
			return { content: [{ type: "text", text: "done" }] };
		},
	};
	return { ready, go, step };
}

const called = (name: string) => ({ content: [{ type: "toolCall" as const, name, arguments: {} }] });

/** A parent conversation under the owner's name; with `busy`, its first prompt runs a held tool call. */
async function parentSession(manager: AsyncJobManager, title: string, busy?: AgentTool): Promise<AgentSession> {
	let calls = 0;
	const { live } = rows.session({
		model: rows.sol,
		...(busy ? { tools: [busy] } : {}),
		extra: { agentId: parent, agentKind: "main", asyncJobManager: manager },
		answer: (): MockResponse => {
			calls++;
			if (busy && calls === 1) return called(busy.name);
			return { content: ["parent acknowledges"] };
		},
	});
	AgentRegistry.global().register({ id: parent, kind: "main", displayName: parent, status: "idle", session: live });
	await live.sessionManager.setSessionName(title, "user");
	return live;
}

function heldChild(manager: AsyncJobManager) {
	const held = holdStep("hold_step");
	let calls = 0;
	const { live } = rows.session({
		model: rows.sol,
		tools: [held.step],
		extra: { agentId: child, agentKind: "sub", asyncJobManager: manager },
		answer: (): MockResponse => {
			const call = ++calls;
			if (call === 1) return called(held.step.name);
			return { content: [marker] };
		},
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
	});
	return { live, ...held };
}

function askFrom(asker: AgentSession, body: string) {
	return IrcBus.global().send({
		from: parent,
		to: child,
		body,
		fromInstance: asker.instanceId,
		fromSession: sessionNameOf(asker),
	});
}

function ownerToolSession(live: AgentSession, manager: AsyncJobManager): ToolSession {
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

function markerCount(live: AgentSession): number {
	return live.agent.state.messages.filter(message => JSON.stringify(message).includes(marker)).length;
}

it("a kill by a conversation the settled job moved away from neither hands its result over nor takes it from the conversation it moved to", async () => {
	const manager = new AsyncJobManager({});
	const first = await parentSession(manager, "first owner");
	const { live, ready, go } = heldChild(manager);
	const busy = holdStep("second_busy");
	try {
		expect((await askFrom(first, "initial work")).outcome).toBe("woken");
		await withTimeout(ready.promise, 3_000, "the wake did not start");
		expect(manager.getJob(child)?.ownerInstanceId).toBe(first.instanceId);
		const second = await parentSession(manager, "second owner", busy.step);
		expect((await askFrom(second, "send me your report")).outcome).toBe("injected");
		const secondTurn = second.prompt("long work of the second conversation");
		await withTimeout(busy.ready.promise, 3_000, "the second conversation's tool did not start");
		go.resolve();
		await withTimeout(live.waitForIdle(), 5_000, "the child did not finish");
		await withTimeout(live.waitForIrcReplies(), 5_000, "the child's relay did not settle");
		await manager.waitForAll();
		const job = manager.getJob(child);
		const before = {
			boundToSecond: job?.ownerInstanceId === second.instanceId,
			status: job?.status,
			consumed: manager.isJobResultConsumed(child),
		};
		const killed = await executeCancel(ownerToolSession(first, manager), manager, parent, [child]);
		const killText = killed.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
		busy.go.resolve();
		await secondTurn;
		await withTimeout(second.waitForIdle(), 5_000, "the second conversation did not finish");
		await manager.drainDeliveries({ filter: { ownerId: parent } });
		await withTimeout(second.waitForIdle(), 5_000, "the second conversation did not finish");
		const state = {
			before,
			killHandsItOver: killText.includes(marker),
			atSecond: markerCount(second),
			atFirst: markerCount(first),
		};
		console.log(`kill-moved: ${JSON.stringify(state)}\n--- kill text ---\n${killText}`);
		expect(state).toEqual({
			before: { boundToSecond: true, status: "completed", consumed: false },
			killHandsItOver: false,
			atSecond: 1,
			atFirst: 0,
		});
	} finally {
		go.resolve();
		busy.go.resolve();
		await manager.dispose({ timeoutMs: 1_000 });
	}
}, 20_000);

/**
 * After a real `/new`, a `proc://` kill acts on the caller's conversation only: a running job still bound to the
 * instance the `/new` left keeps running, its abort signal unfired, and the kill says whose job it is (that
 * instance); one bound to the current instance is cancelled.
 */
it.each(["old", "current"] as const)(
	"a proc kill after /new stops a running job only when it is bound to the caller's instance (%s)",
	async binding => {
		const manager = new AsyncJobManager({});
		const main = await parentSession(manager, "owner before new");
		const previous = main.instanceId;
		const guard = Promise.withResolvers<string>();
		let signal: AbortSignal | undefined;
		try {
			expect(await main.newSession()).toBe(true);
			expect(main.instanceId).not.toBe(previous);
			const ownerInstanceId = binding === "old" ? previous : main.instanceId;
			const id = manager.register(
				"task",
				"worker registered with a captured owner",
				context => {
					signal = context.signal;
					return guard.promise;
				},
				{ id: "instance-bound-running", ownerId: parent, ownerInstanceId },
			);
			expect(manager.getJob(id)?.status).toBe("running");
			const killed = await new ProcProtocolHandler().write(parseInternalUrl(`proc://${id}/kill`), "", {
				session: ownerToolSession(main, manager),
			});
			const text = killed.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
			const observed = {
				status: manager.getJob(id)?.status,
				aborted: signal?.aborted === true,
				outcome: text.includes("Did not cancel")
					? "refused"
					: text.includes("Cancelled background job")
						? "cancelled"
						: text,
				namesTheOldInstance: text.includes(previous),
			};
			console.log(`proc kill (${binding}): ${JSON.stringify({ ...observed, text })}`);
			expect(observed).toEqual(
				binding === "old"
					? { status: "running", aborted: false, outcome: "refused", namesTheOldInstance: true }
					: { status: "cancelled", aborted: true, outcome: "cancelled", namesTheOldInstance: false },
			);
		} finally {
			guard.resolve("done");
			await manager.dispose({ timeoutMs: 1_000 });
		}
	},
);

/**
 * A marked report the IRC bus admits into a pending owner wait that ends before the hand-off completes is kept in
 * the owner's mailbox (`IrcDeliveryReceipt.kept`): the report keeps its claim, so the owner gets the result once,
 * from its next read, and no later `wait` hands it over again. A wait that takes the report keeps it once too.
 */
it.each(["waiter aborts", "waiter accepts"] as const)(
	"delivers one report when an IRC admission race ends and the %s",
	async mode => {
		const manager = new AsyncJobManager({});
		const main = await parentSession(manager, "owner during admission");
		const publisher = new AsyncJobManager({});
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const settled = Promise.withResolvers<boolean>();
		const controller = new AbortController();
		const waiting = IrcBus.global()
			.wait(
				parent,
				{
					from: child,
					instanceId: main.instanceId,
					admit: async () => {
						entered.resolve();
						await release.promise;
						return "injected";
					},
				},
				0,
				controller.signal,
			)
			.catch(() => null);
		const settle = publisher.settleResultClaim.bind(publisher);
		vi.spyOn(publisher, "settleResultClaim").mockImplementation((ref, delivered) => {
			settle(ref, delivered);
			settled.resolve(delivered);
		});
		try {
			const id = publisher.publishCompleted(
				"task",
				"bound result",
				{ text: marker },
				{
					id: "buffered-owner-report",
					ownerId: parent,
					agentId: child,
					ownerInstanceId: main.instanceId,
					ownerConversation: { instanceId: main.instanceId },
				},
			);
			await withTimeout(entered.promise, 5_000, "the real bus did not admit the report into its pending wait");
			expect(publisher.resultClaimHolder(id)).toBe("reporting");
			if (mode === "waiter aborts") controller.abort();
			release.resolve();
			const directly = await withTimeout(waiting, 5_000, "the first bus wait did not settle");
			const delivered = await withTimeout(settled.promise, 5_000, "the report did not settle its real claim");
			const tool = new WaitTool(ownerToolSession(main, publisher));
			const first = await tool.execute("first", {});
			const second = await tool.execute("second", {});
			const saw = {
				directly: directly?.body.includes(marker) ?? false,
				first: JSON.stringify(first.content).includes(marker),
				second: JSON.stringify(second.content).includes(marker),
				delivered,
				holder: publisher.resultClaimHolder(id),
			};
			console.log(`admission race (${mode}): ${JSON.stringify(saw)}`);
			expect(saw).toEqual(
				mode === "waiter aborts"
					? { directly: false, first: true, second: false, delivered: true, holder: "reported" }
					: { directly: true, first: false, second: false, delivered: true, holder: "reported" },
			);
		} finally {
			controller.abort();
			release.resolve();
			await publisher.dispose({ timeoutMs: 1_000 });
			await manager.dispose({ timeoutMs: 1_000 });
		}
	},
	20_000,
);

/**
 * A committed `/new` retires what the conversation it left still holds: a completed job a live `wait` watches, bound
 * to no entry, is not kept for that wait, so the replacement's `proc://` neither shows its result nor finds its row.
 */
it("a committed /new cannot expose a watched, unbound result from the previous conversation through proc", async () => {
	const manager = new AsyncJobManager({ retentionMs: 60_000 });
	const main = await parentSession(manager, "owner before new");
	const original = main.instanceId;
	const release = Promise.withResolvers<string>();
	const id = manager.register("task", "prior conversation work", () => release.promise, { ownerId: parent });
	manager.watchJobs([id]);
	try {
		release.resolve(marker);
		await manager.getJob(id)?.promise;
		expect(manager.getJob(id)?.status).toBe("completed");
		expect(await main.newSession()).toBe(true);
		expect(main.instanceId).not.toBe(original);
		const inspected = await new ProcProtocolHandler()
			.resolve(parseInternalUrl(`proc://${id}`), { session: ownerToolSession(main, manager) })
			.then(
				resource => resource.content,
				error => String(error),
			);
		console.log(`replacement proc: ${JSON.stringify({ row: manager.getJob(id)?.status, inspected })}`);
		expect(inspected).not.toContain(marker);
		expect(manager.getJob(id)).toBeUndefined();
	} finally {
		manager.unwatchJobs([id]);
		await manager.dispose({ timeoutMs: 1_000 });
	}
});
