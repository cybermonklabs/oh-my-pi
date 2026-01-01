/**
 * Contract: a reply `wait` waits for the conversation that called it. When the asked agent's answer comes as a
 * job result for that conversation (a wake turn the question joined registers its job only then, after the wait
 * began), the wait returns that result, once. A question another conversation of the caller's name asked, and a
 * progress note promised to that conversation, are not the caller's to wait on.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WaitTool } from "@oh-my-pi/pi-coding-agent/tools/wait";

/** A live session of conversation `instanceId` that takes IRC deliveries and can end its turn on demand. */
function liveSession(instanceId: string, streaming: boolean) {
	const listeners = new Set<(state: "running" | "idle") => void>();
	const state = { isStreaming: streaming };
	const session = {
		instanceId,
		runStartedAt: 0,
		get isStreaming() {
			return state.isStreaming;
		},
		deliverIrcMessage: async () => "injected",
		waitForIrcReplies: async () => {},
		hasQueuedIrcFrom: () => false,
		subscribeRunState: (listener: (state: "running" | "idle") => void) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	};
	return {
		session: session as unknown as AgentSession,
		endTurn: () => {
			state.isStreaming = false;
			for (const listener of listeners) listener("idle");
		},
	};
}

/** `Main`'s wait, called from its conversation `conversation`. */
function mainWait(manager: AsyncJobManager, conversation: AgentSession): WaitTool {
	return new WaitTool({
		cwd: process.cwd(),
		settings: Settings.isolated({ "launch.enabled": false }),
		agentRegistry: AgentRegistry.global(),
		asyncJobManager: manager,
		getAgentId: () => "Main",
		getAgentSession: () => conversation,
	} as unknown as ToolSession);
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

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	const [first] = result.content;
	return first?.type === "text" ? (first.text ?? "") : "";
}

/** `Main` in conversation `mainInstance`, and its subagent `Child`. */
function registerMainAndChild(mainInstance: string, streaming: boolean) {
	const registry = AgentRegistry.global();
	const main = liveSession(mainInstance, streaming);
	const child = liveSession("child-1", streaming);
	const status = streaming ? "running" : "idle";
	registry.register({ id: "Main", displayName: "Main", kind: "main", session: main.session, status });
	registry.register({
		id: "Child",
		displayName: "Child",
		kind: "sub",
		parentId: "Main",
		session: child.session,
		status,
	});
	return { registry, main, child };
}

describe("a reply wait answers to its own conversation", () => {
	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
	});
	afterEach(() => {
		AgentRegistry.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
	});

	test("returns, once, the job result the asked agent's turn registers for this conversation after the wait began", async () => {
		// If this regresses, the wait reads the jobs only when it starts, says the agent asked finished its turn
		// without replying, and the answer arrives later as a separate delivery.
		const { main, child } = registerMainAndChild("main-1", true);
		const manager = new AsyncJobManager({});
		const delivered: string[] = [];
		manager.registerDeliverySink("Main", (_id, text) => {
			delivered.push(text);
		});
		const run = Promise.withResolvers<string>();
		try {
			await IrcBus.global().send({ from: "Main", to: "Child", body: "which file?", fromInstance: "main-1" });
			const waiting = mainWait(manager, main.session).execute("reply-wait", {});
			expect(await stillPending(waiting)).toBe(true);
			// The question joins Child's running turn, whose wake job takes the report for this conversation.
			manager.register("task", "Child", async () => run.promise, {
				id: "Child",
				agentId: "Child",
				ownerId: "Main",
				ownerInstanceId: "main-1",
			});
			child.endTurn();
			expect(await stillPending(waiting)).toBe(true);
			run.resolve("src/a.ts");
			const result = await waiting;
			expect(textOf(result)).not.toContain("finished its turn without replying");
			expect(textOf(result)).toContain("Delivery: delivered by this wait");
			expect(result.details?.jobs).toMatchObject([{ id: "Child", status: "completed", resultText: "src/a.ts" }]);
			await manager.drainDeliveries({ filter: { ownerId: "Main" } });
			expect(delivered).toEqual([]);
		} finally {
			run.resolve("cleanup");
			await manager.dispose();
		}
	});

	test("does not take a job the asked agent registers for another conversation of the caller's name", async () => {
		// If this regresses, a report bound to the conversation that held the name before is handed to this one.
		const { main, child } = registerMainAndChild("main-1", true);
		const manager = new AsyncJobManager({});
		const run = Promise.withResolvers<string>();
		try {
			await IrcBus.global().send({ from: "Main", to: "Child", body: "which file?", fromInstance: "main-1" });
			const waiting = mainWait(manager, main.session).execute("reply-wait", {});
			expect(await stillPending(waiting)).toBe(true);
			manager.register("task", "Child", async () => run.promise, {
				id: "Child",
				agentId: "Child",
				ownerId: "Main",
				ownerInstanceId: "main-0",
			});
			child.endTurn();
			const result = await waiting;
			expect(textOf(result)).toContain("`Child` finished its turn without replying");
			expect(result.details?.jobs).toEqual([]);
		} finally {
			run.resolve("cleanup");
			await manager.dispose();
		}
	});

	test("an idle replacement conversation does not wait on a progress note promised to the one before it", async () => {
		// If this regresses, the replacement's wait blocks for the whole window on a reply owed to another
		// conversation of its name.
		const { registry } = registerMainAndChild("main-old", false);
		const bus = IrcBus.global();
		await bus.send({ from: "Main", to: "Child", body: "which file?", fromInstance: "main-old" });
		await bus.send({ from: "Child", to: "Main", body: "looking", progress: true, toInstance: "main-old" });
		// The conversation that asked is still owed the reply the note promised.
		expect(bus.unansweredSends("Main", 0, "main-old")).toMatchObject([{ to: "Child", promised: true }]);
		const replacement = liveSession("main-new", false);
		registry.register({
			id: "Main",
			displayName: "Main",
			kind: "main",
			session: replacement.session,
			status: "idle",
		});
		const abort = new AbortController();
		const tool = mainWait(new AsyncJobManager({}), replacement.session);
		const waiting = tool.execute("replacement-wait", {}, abort.signal);
		try {
			expect(await stillPending(waiting)).toBe(false);
			const result = await waiting;
			expect(textOf(result)).toContain("no agent you messaged this run owes a reply");
			expect(result.useless).toBe(true);
			expect(bus.unansweredSends("Main", 0, "main-new")).toEqual([]);
		} finally {
			abort.abort();
			await waiting.catch(() => undefined);
		}
	});
});
