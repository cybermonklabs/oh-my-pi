/**
 * A wake-turn relay reaches its waker on every path a session takes an IRC message in with its route stop typed
 * (`IrcMessage.routeStop`), and a relay the waker refused while it was changing conversation reaches it once that
 * change rolls back, never the conversation a committed change started.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { Agent, AgentMessage, AgentTool } from "@oh-my-pi/pi-agent-core";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { IrcBus, isInstanceChangedRefusal } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { IrcBridge, type IrcBridgeHost } from "@oh-my-pi/pi-coding-agent/session/irc-bridge";
import type { CustomMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { attachIrcWakeTurnMonitor } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { IrcDeliveryReceipt, IrcMessage } from "@oh-my-pi/pi-tui/tools/irc";
import { isRecord, withTimeout } from "@oh-my-pi/pi-utils";
import { useRouteRows } from "../helpers/model-route-rows";

const rows = useRouteRows({ name: "wake-relay-delivery-paths" });

afterEach(() => {
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

describe("a wake relay's route stop on each path into the waker's session", () => {
	const STOP = "Every model this turn can use is cooling (usage: the waker's hour)";
	const BODY = `Wake turn stopped: ${STOP}`;

	/** A relay of a wake turn that ended on a route stop, its body naming the stop in prose. */
	function stopRelay(from: string): IrcMessage {
		return { id: `relay-${from}`, from, to: "Waker", body: BODY, ts: Date.now(), wakeRelay: true, routeStop: STOP };
	}

	/**
	 * The waker's IRC bridge over a host that records what it steers, appends, stores and wakes with. The waker is a
	 * subagent of `Lead`, itself a subagent: a parent that can run a wake turn and relay it.
	 */
	function waker(state: { streaming: boolean; planMode?: boolean }) {
		const steered: AgentMessage[] = [];
		const appended: AgentMessage[] = [];
		const stored: CustomMessage[] = [];
		const woken: AgentMessage[] = [];
		const host = {
			agent: {
				steer: (message: AgentMessage) => steered.push(message),
				appendMessage: (message: AgentMessage) => appended.push(message),
			} as unknown as Agent,
			sessionManager: { appendCustomMessage: (message: CustomMessage) => stored.push(message) },
			isDisposed: () => false,
			isStreaming: () => state.streaming,
			planModeEnabled: () => state.planMode === true,
			emitSessionEvent: async () => {},
			wakeForIrc: (records: AgentMessage[]) => woken.push(...records),
		} as unknown as IrcBridgeHost;
		const registry = AgentRegistry.global();
		registry.register({ id: "Lead", displayName: "task", kind: "sub", parentId: "Main", session: null });
		registry.register({
			id: "Waker",
			displayName: "task",
			kind: "sub",
			status: state.streaming ? "running" : "idle",
			parentId: "Lead",
			session: {} as AgentSession,
		});
		return { bridge: new IrcBridge(host), steered, appended, stored, woken };
	}

	const detailsOf = (message: AgentMessage | undefined) =>
		message?.role === "custom" && isRecord(message.details) ? message.details : undefined;

	it("keeps it in the record an idle waker wakes with", async () => {
		const { bridge, woken } = waker({ streaming: false });
		expect(await bridge.deliver(stopRelay("Reporter"))).toBe("woken");
		expect(woken.map(detailsOf)).toMatchObject([{ message: BODY, wakeRelay: true, routeStop: STOP }]);
	});

	it("keeps it in the relay a busy waker reads with `wait`", async () => {
		const { bridge, steered } = waker({ streaming: true });
		expect(await bridge.deliver(stopRelay("Reporter"))).toBe("injected");
		// Queued for the waker's next step, not steered: `wait` reads it out of the queue.
		expect(steered).toHaveLength(0);
		expect(bridge.drainInboxMessages("Waker")).toMatchObject([
			{ from: "Reporter", body: BODY, wakeRelay: true, routeStop: STOP },
		]);
	});

	it("keeps it in the steer a busy child takes its parent's relay as", async () => {
		const { bridge, steered } = waker({ streaming: true });
		expect(await bridge.deliver(stopRelay("Lead"))).toBe("injected");
		expect(steered).toHaveLength(1);
		const steer = steered[0];
		expect(steer?.role === "user" ? steer.parentIrc : undefined).toEqual({
			from: "Lead",
			body: BODY,
			routeStop: STOP,
		});
	});

	it("keeps it in the record a waker in plan mode is given and stores", async () => {
		const { bridge, appended, stored } = waker({ streaming: false, planMode: true });
		expect(await bridge.deliver(stopRelay("Reporter"))).toBe("injected");
		expect(appended.map(detailsOf)).toMatchObject([{ message: BODY, wakeRelay: true, routeStop: STOP }]);
		expect(stored.map(detailsOf)).toMatchObject([{ routeStop: STOP }]);
	});
});

describe("a relay the waker refused while it was changing conversation", () => {
	const PEER = "AskingPeer";
	const CHILD = "WokenChild";
	const MARKER = "ANSWER-FOR-THE-PEER-6180";
	const ROLLBACK = "Error: disk failed";

	/** The waker: an idle top-level session of its own. */
	function askingPeer(manager: AsyncJobManager): AgentSession {
		const { live } = rows.session({
			model: rows.sol,
			extra: { agentId: PEER, agentKind: "main", asyncJobManager: manager },
			answer: () => ({ content: ["peer acknowledges"] }),
		});
		AgentRegistry.global().register({ id: PEER, kind: "main", displayName: PEER, status: "idle", session: live });
		return live;
	}

	/** A kept-alive subagent whose wake turn holds in a tool call until `go`, then answers with {@link MARKER}. */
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
			extra: { agentId: CHILD, agentKind: "sub", asyncJobManager: manager },
			answer: (): MockResponse => {
				calls++;
				if (calls === 1) return { content: [{ type: "toolCall" as const, name: step.name, arguments: {} }] };
				return { content: [MARKER] };
			},
		});
		AgentRegistry.global().register({
			id: CHILD,
			displayName: CHILD,
			kind: "sub",
			parentId: "AbsentOwner",
			session: live,
			status: "idle",
		});
		attachIrcWakeTurnMonitor(live, {
			id: CHILD,
			agent: { name: "task", description: "test", systemPrompt: "test", source: "bundled" },
			structured: false,
			storeMaskCwd: rows.dir,
		});
		return { live, ready, go };
	}

	/**
	 * The peer wakes the child, then starts a `/new` held at its flush, inside its change of conversation. The child's
	 * wake turn ends there and its relay goes out; then the `/new` goes on and commits, or fails at the new file and
	 * rolls back to the conversation that asked, as `end` says.
	 */
	async function relayDuringNew(end: "roll back" | "commit") {
		const manager = new AsyncJobManager({});
		rows.onCleanup(async () => {
			await manager.dispose({ timeoutMs: 1_000 });
		});
		const peer = askingPeer(manager);
		const bus = IrcBus.global();
		// The child's sends to the peer, each receipt as it comes.
		const relays: Promise<IrcDeliveryReceipt>[] = [];
		const firstRelay = Promise.withResolvers<IrcDeliveryReceipt>();
		const send = bus.send.bind(bus);
		vi.spyOn(bus, "send").mockImplementation((message, signal, onKept) => {
			const receipt = send(message, signal, onKept);
			if (message.from === CHILD && message.to === PEER) {
				relays.push(receipt);
				if (relays.length === 1) void receipt.then(firstRelay.resolve, firstRelay.reject);
			}
			return receipt;
		});
		const child = heldChild(manager);
		rows.onCleanup(() => child.go.resolve());
		const asking = peer.instanceId;
		const woke = await bus.send({ from: PEER, to: CHILD, body: "question from the peer", fromInstance: asking });
		expect(woke.outcome).toBe("woken");
		await withTimeout(child.ready.promise, 3_000, "the message did not wake the child");
		// The `/new`, held at its flush: the peer names the conversation it would start, and admits no IRC message.
		const reached = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		rows.onCleanup(() => proceed.resolve());
		const flush = peer.sessionManager.flush.bind(peer.sessionManager);
		let armed = true;
		vi.spyOn(peer.sessionManager, "flush").mockImplementation(async () => {
			if (armed) {
				armed = false;
				reached.resolve();
				await proceed.promise;
			}
			return flush();
		});
		if (end === "roll back") {
			// askingPeer does not return its manager. The session's manager is the same object, so the cast reaches its writers.
			vi.spyOn(peer.sessionManager as SessionManager, "newSession").mockRejectedValueOnce(new Error("disk failed"));
		}
		const newing = peer.newSession().then(
			committed => (committed ? "committed" : "declined"),
			(error: unknown) => String(error),
		);
		await withTimeout(reached.promise, 3_000, "the /new did not reach its flush");
		const during = peer.instanceId;
		// The child's turn ends inside the change: its relay goes out and the peer refuses it.
		child.go.resolve();
		const refused = await withTimeout(firstRelay.promise, 5_000, "the child sent no relay");
		proceed.resolve();
		const ended = await withTimeout(newing, 5_000, "the /new did not end");
		await withTimeout(child.live.waitForIdle(), 5_000, "the child did not finish");
		await withTimeout(child.live.waitForIrcReplies(), 5_000, "the child's relay did not settle");
		await withTimeout(peer.waitForIdle(), 5_000, "the peer did not finish");
		const receipts = await Promise.all(relays);
		const records = peer.agent.state.messages.filter(
			message => message.role === "custom" && isRecord(message.details) && message.details.from === CHILD,
		);
		return { asking, during, now: peer.instanceId, ended, refused, receipts, records };
	}

	it("reaches the waker once, after its /new rolls back", async () => {
		const run = await relayDuringNew("roll back");
		// The relay met the open change and was refused; the change rolled back to the conversation that asked.
		expect(run.during).not.toBe(run.asking);
		expect(isInstanceChangedRefusal(run.refused)).toBe(true);
		expect(run.ended).toBe(ROLLBACK);
		expect(run.now).toBe(run.asking);
		// Sent again once the change ended, and delivered that once.
		expect(run.receipts[0]?.outcome).toBe("failed");
		expect(run.receipts.filter(receipt => receipt.outcome !== "failed")).toHaveLength(1);
		expect(
			run.records.map(record => (record.role === "custom" && isRecord(record.details) ? record.details : {})),
		).toMatchObject([{ wakeRelay: true, message: expect.stringContaining(MARKER) }]);
	}, 30_000);

	it("never reaches the conversation a committed /new started", async () => {
		const run = await relayDuringNew("commit");
		expect(run.during).not.toBe(run.asking);
		expect(isInstanceChangedRefusal(run.refused)).toBe(true);
		expect(run.ended).toBe("committed");
		expect(run.now).not.toBe(run.asking);
		// Not sent again: the waker is another conversation now, which the relay does not answer.
		expect(run.receipts.map(receipt => receipt.outcome)).toEqual(["failed"]);
		expect(run.records).toHaveLength(0);
	}, 30_000);
});
