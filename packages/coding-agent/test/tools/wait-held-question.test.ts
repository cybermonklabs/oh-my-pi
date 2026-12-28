/**
 * A reply wait whose question the agent asked took, but could not answer: its run ended on a route stop, and the
 * agent handed the question back to the IRC bus, which delivers it again once the stop ends
 * (`IrcBusApi.holdUndelivered`). The asking agent can still get its answer, so its wait keeps waiting, and an elapsed
 * wait says when the answer can come.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus, type IrcSend } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WaitTool } from "@oh-my-pi/pi-coding-agent/tools/wait";
import type { IrcMessage } from "@oh-my-pi/pi-tui/tools/irc";
import type { CoordinationDetails } from "@oh-my-pi/pi-tui/tools/wait";

/** The asked agent's route stop. */
const STOP = "Every model route is cooling down after a rate limit.";

function session(agentId: string): ToolSession {
	return {
		cwd: process.cwd(),
		settings: Settings.isolated({ "launch.enabled": false }),
		agentRegistry: AgentRegistry.global(),
		asyncJobManager: new AsyncJobManager({}),
		getAgentId: () => agentId,
	} as unknown as ToolSession;
}

// Lets every pending continuation run, so the wait reaches its next block before the test acts.
async function flushMicrotasks(): Promise<void> {
	for (let i = 0; i < 100; i++) await Promise.resolve();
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

/** Lets queued work run, a macrotask turn at a time, until `done` holds. */
async function waitFor(what: string, done: () => boolean): Promise<void> {
	const deadline = Date.now() + 5_000;
	while (!done()) {
		if (Date.now() > deadline) throw new Error(`${what} did not happen within 5 s`);
		const turn = Promise.withResolvers<void>();
		setImmediate(turn.resolve);
		await turn.promise;
	}
}

/** A live session that takes IRC deliveries and can end its turn on demand. */
function liveSession() {
	const listeners = new Set<(state: "running" | "idle") => void>();
	const state = { isStreaming: true, runStartedAt: 0 };
	const received: IrcMessage[] = [];
	const session = {
		get isStreaming() {
			return state.isStreaming;
		},
		get runStartedAt() {
			return state.runStartedAt;
		},
		deliverIrcMessage: async (msg: IrcMessage) => {
			received.push(msg);
			return "injected";
		},
		waitForIrcReplies: async () => {},
		hasQueuedIrcFrom: () => false,
		subscribeRunState: (listener: (state: "running" | "idle") => void) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	};
	return {
		session: session as unknown as AgentSession,
		received,
		endTurn: () => {
			state.isStreaming = false;
			for (const listener of listeners) listener("idle");
		},
	};
}

describe("a reply wait on a question the agent asked handed back to the IRC bus", () => {
	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
	});
	afterEach(() => {
		vi.useRealTimers();
		IrcBus.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	/**
	 * Main and its running child; Main's question `extra` reaches the child, whose run then ends on its route stop
	 * and hands the question back to the bus until `until`. Returns the question as the child took it.
	 */
	async function handedBackQuestion(until: number, extra: Record<string, unknown> = {}) {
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
		const bus = IrcBus.global() as IrcBus;
		const question = { from: "Main", to: "Child", body: "which codeword?", ...extra } as IrcSend;
		expect((await bus.send(question)).outcome).toBe("injected");
		const [accepted] = child.received;
		if (!accepted) throw new Error("the question did not reach the child");
		bus.holdUndelivered("Child", [accepted], { retryAtMs: until, reason: STOP });
		child.endTurn();
		registry.setStatus("Child", "idle");
		return { registry, bus, child, accepted };
	}

	test("keeps waiting while the agent asked holds the question, idle and then parked", async () => {
		// If this regresses, the wait reads the held question as one the agent finished its turn without answering,
		// and the caller gives up on an answer the bus will still bring.
		const { registry, bus } = await handedBackQuestion(Date.now() + 3_600_000);
		const waiting = new WaitTool(session("Main")).execute("held-question", {});

		expect(await stillPending(waiting)).toBe(true);
		registry.detachSession("Child");
		registry.setStatus("Child", "parked");
		expect(await stillPending(waiting)).toBe(true);

		await bus.send({ from: "Child", to: "Main", body: "heliotrope" });
		expect((await waiting).details?.waited).toMatchObject([{ from: "Child", body: "heliotrope" }]);
	});

	// Fake timers: the wait's window elapses without real time passing, and the held question's own timer stays put.
	test("an elapsed wait names when the held question's cooldown ends", async () => {
		vi.useFakeTimers();
		const until = Date.now() + 3_600_000;
		await handedBackQuestion(until);
		let settled = false;
		const waiting = new WaitTool(session("Main")).execute("held-question", {}).finally(() => {
			settled = true;
		});
		await flushMicrotasks();
		vi.advanceTimersByTime(4_999);
		await flushMicrotasks();
		expect(settled).toBe(false);
		vi.advanceTimersByTime(1);
		const result = await waiting;

		const text = result.content.find(block => block.type === "text")?.text ?? "";
		expect(text).toContain("No reply within");
		expect(text).toContain(
			`\`Child\` holds your question until its model route's cooldown ends at ${new Date(until).toISOString()}`,
		);
		expect(text).not.toContain("finished its turn without replying");
	});

	test("sends a held question again as the very message the agent took, every field kept, open until answered", async () => {
		// The message object goes out again as it was: a field this revision does not name (a later one stamps the
		// asking conversation's instance) reaches the agent again, and the reply ledger keys on it there.
		const { bus, child, accepted } = await handedBackQuestion(Date.now() + 3_600_000, {
			askingConversation: "conversation-1",
		});
		expect(accepted).toMatchObject({ askingConversation: "conversation-1" });
		// The stopped run's relay is no answer while the bus holds the question.
		await bus.send({ from: "Child", to: "Main", body: "Stopped: rate limited.", wakeRelay: true });
		expect(bus.unansweredSends("Main", 0)).toMatchObject([{ to: "Child", heldUntil: expect.any(Number) }]);

		bus.deliverHeld("Child");
		await waitFor("the held question's delivery", () => !bus.hasPendingDeliveries("Child"));

		expect(child.received).toHaveLength(2);
		expect(child.received[1]).toBe(accepted);
		expect(child.received[1]).toMatchObject({ askingConversation: "conversation-1" });
		expect(bus.unansweredSends("Main", 0)).toEqual([{ to: "Child", sentAt: accepted.ts, promised: false }]);
		await bus.send({ from: "Child", to: "Main", body: "heliotrope" });
		expect(bus.unansweredSends("Main", 0)).toEqual([]);
	});

	test("keeps waiting while the agent asked is revived to take the held question again", async () => {
		// If this regresses, a wait during the revival reads the parked agent as done and gives up on the answer.
		const { registry, bus, child } = await handedBackQuestion(Date.now() + 3_600_000);
		const allowRevive = Promise.withResolvers<void>();
		const revived = liveSession();
		let reviving = false;
		registry.detachSession("Child");
		registry.setStatus("Child", "parked");
		AgentLifecycleManager.global().adopt("Child", {
			idleTtlMs: 0,
			revive: async () => {
				reviving = true;
				await allowRevive.promise;
				return revived.session;
			},
		});
		bus.deliverHeld("Child");
		let waiting: Promise<AgentToolResult<CoordinationDetails>> | undefined;
		try {
			await waitFor("the held question's revival", () => reviving);
			expect(registry.get("Child")?.session).toBeNull();
			expect(bus.unansweredSends("Main", 0)).toMatchObject([{ to: "Child" }]);
			waiting = new WaitTool(session("Main")).execute("held-during-revival", {});
			const pending = await stillPending(waiting);
			const early = pending ? undefined : (await waiting).content;
			expect(pending, JSON.stringify(early)).toBe(true);
		} finally {
			allowRevive.resolve();
		}
		await waitFor("the held question's delivery to the revived agent", () => revived.received.length === 1);
		expect(revived.received[0]?.id).toBe(child.received[0]?.id);
		await bus.send({ from: "Child", to: "Main", body: "heliotrope" });
		expect((await waiting)?.details?.waited).toMatchObject([{ from: "Child", body: "heliotrope" }]);
	});
});
