/**
 * A wake-turn relay reaches its waker on every path a session takes an IRC message in with its route stop typed
 * (`IrcMessage.routeStop`), and a relay the waker refused while it was changing conversation reaches it once that
 * change rolls back, never the conversation a committed change started. An owner report the waker refused in the
 * same change is sent again beside it, and each reaches the waker once; also on the held path, where the bus holds an
 * earlier message for the waker after a route stop and each send is held until the bus replays them.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { Agent, AgentMessage, AgentTool } from "@oh-my-pi/pi-agent-core";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { IrcBus, isInstanceChangedRefusal, transitionRefusalReason } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { conversationOf } from "@oh-my-pi/pi-coding-agent/irc/owner-report";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { IrcBridge, type IrcBridgeHost, ircRecordsForModel } from "@oh-my-pi/pi-coding-agent/session/irc-bridge";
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
	const REPORTER = "ReportingChild";
	const REPORT = "JOB-REPORT-FOR-THE-PEER-4127";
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
	 * wake turn ends there and its relay goes out; with `report`, a job of {@link REPORTER}'s bound to the conversation
	 * that asked completes there first, and its owner report goes out. Then the `/new` goes on and commits, or fails
	 * at the new file and rolls back to the conversation that asked, as `end` says. With `held`, the bus holds an
	 * earlier message for the peer from before the wake (a route stop's hand-back), so each send to it is a held write.
	 */
	async function relayDuringNew(end: "roll back" | "commit", report = false, held = false) {
		const manager = new AsyncJobManager({});
		rows.onCleanup(async () => {
			await manager.dispose({ timeoutMs: 1_000 });
		});
		const peer = askingPeer(manager);
		const bus = IrcBus.global();
		if (held) {
			bus.holdUndelivered(
				PEER,
				[{ id: "held-for-the-peer", from: "EarlierSender", to: PEER, body: "an earlier message", ts: Date.now() }],
				{
					retryAtMs: Date.now() + 3_600_000,
					reason: "model cooling (test)",
					conversation: peer.sessionManager.getSessionId(),
				},
			);
		}
		// The child's sends to the peer, each receipt as it comes.
		const relays: Promise<IrcDeliveryReceipt>[] = [];
		const firstRelay = Promise.withResolvers<IrcDeliveryReceipt>();
		// The owner report's sends to the peer, the first two of them as they come.
		const reports: Promise<IrcDeliveryReceipt>[] = [];
		const reportSends = [Promise.withResolvers<IrcDeliveryReceipt>(), Promise.withResolvers<IrcDeliveryReceipt>()];
		const send = bus.send.bind(bus);
		vi.spyOn(bus, "send").mockImplementation((message, signal, onKept) => {
			const receipt = send(message, signal, onKept);
			if (message.from === CHILD && message.to === PEER) {
				relays.push(receipt);
				if (relays.length === 1) void receipt.then(firstRelay.resolve, firstRelay.reject);
			}
			if (message.from === REPORTER && message.to === PEER) {
				const waiting = reportSends[reports.push(receipt) - 1];
				if (waiting) void receipt.then(waiting.resolve, waiting.reject);
			}
			return receipt;
		});
		const child = heldChild(manager);
		rows.onCleanup(() => child.go.resolve());
		const asking = peer.instanceId;
		const asked = conversationOf(peer)!;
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
		// The job completes inside the change: the peer's sink refuses it, its owner report goes out and the peer
		// refuses that too.
		let reportRefused: IrcDeliveryReceipt | undefined;
		if (report) {
			manager.publishCompleted(
				"task",
				REPORTER,
				{ text: REPORT },
				{ id: REPORTER, agentId: REPORTER, ownerId: PEER, ownerInstanceId: asking, ownerConversation: asked },
			);
			reportRefused = await withTimeout(reportSends[0]!.promise, 5_000, "the job manager sent no owner report");
		}
		// The child's turn ends inside the change: its relay goes out and the peer refuses it.
		child.go.resolve();
		const refused = await withTimeout(firstRelay.promise, 5_000, "the child sent no relay");
		proceed.resolve();
		const ended = await withTimeout(newing, 5_000, "the /new did not end");
		await withTimeout(child.live.waitForIdle(), 5_000, "the child did not finish");
		await withTimeout(child.live.waitForIrcReplies(), 5_000, "the child's relay did not settle");
		if (report) await withTimeout(reportSends[1]!.promise, 5_000, "the owner report was not sent again");
		await withTimeout(peer.waitForIdle(), 5_000, "the peer did not finish");
		const receipts = await Promise.all(relays);
		const reportReceipts = await Promise.all(reports);
		const records: AgentMessage[] = [];
		const reportRecords: AgentMessage[] = [];
		for (const message of peer.agent.state.messages) {
			if (message.role !== "custom" || !isRecord(message.details)) continue;
			if (message.details.from === CHILD) records.push(message);
			if (message.details.from === REPORTER) reportRecords.push(message);
		}
		return {
			peer,
			asking,
			during,
			now: peer.instanceId,
			ended,
			refused,
			receipts,
			records,
			reportRefused,
			reportReceipts,
			reportRecords,
		};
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

	it("sends an owner report and a relay it refused during one /new again once it rolls back, each delivered once", async () => {
		const run = await relayDuringNew("roll back", true);
		expect(run.during).not.toBe(run.asking);
		expect(run.ended).toBe(ROLLBACK);
		expect(run.now).toBe(run.asking);
		// Both met the one open change, and the peer refused each with the transition's reason.
		const refusal = transitionRefusalReason("a /new");
		expect([run.reportRefused?.error, run.refused.error]).toEqual([
			expect.stringContaining(refusal),
			expect.stringContaining(refusal),
		]);
		// Each went again once the change ended, was delivered that once, and the peer's transcript holds it once.
		expect({
			report: run.reportReceipts.map(receipt => receipt.outcome !== "failed"),
			relay: run.receipts.map(receipt => receipt.outcome !== "failed"),
		}).toEqual({ report: [false, true], relay: [false, true] });
		expect(
			[...run.reportRecords, ...run.records].map(record =>
				record.role === "custom" && isRecord(record.details) ? record.details : {},
			),
		).toMatchObject([
			{ from: REPORTER, message: expect.stringContaining(REPORT) },
			{ from: CHILD, wakeRelay: true, message: expect.stringContaining(MARKER) },
		]);
	}, 30_000);

	it("with a message held for the waker, sends a relay and an owner report it refused during one /new again, held, and the replay gives each to it once", async () => {
		const run = await relayDuringNew("roll back", true, true);
		expect(run.ended).toBe(ROLLBACK);
		expect(run.now).toBe(run.asking);
		// Both met the open change on the held path, and the peer refused each with the change's reason.
		const refusal = transitionRefusalReason("a /new");
		expect([run.reportRefused?.error ?? "", run.refused.error ?? ""].map(error => error.includes(refusal))).toEqual([
			true,
			true,
		]);
		expect([isInstanceChangedRefusal(run.reportRefused!), isInstanceChangedRefusal(run.refused)]).toEqual([
			true,
			true,
		]);
		// Each went again once the change ended, and the bus held it behind the earlier message.
		expect({
			report: run.reportReceipts.map(receipt => receipt.outcome),
			relay: run.receipts.map(receipt => receipt.outcome),
		}).toEqual({ report: ["failed", "held"], relay: ["failed", "held"] });
		// The stop's end: the bus replays what it holds, and the peer's model reads each once.
		const bus = IrcBus.global() as IrcBus;
		const seen = () => {
			const records = ircRecordsForModel(run.peer.agent.state.messages, bus.heldEpoch());
			const from = (sender: string, needle: string) =>
				records.filter(
					record =>
						record.role === "custom" &&
						isRecord(record.details) &&
						record.details.from === sender &&
						String(record.details.message ?? "").includes(needle),
				).length;
			return { report: from(REPORTER, REPORT), relay: from(CHILD, MARKER) };
		};
		bus.deliverHeld(PEER);
		const end = Date.now() + 5_000;
		while (Date.now() < end && (seen().report === 0 || seen().relay === 0 || bus.hasPendingDeliveries(PEER))) {
			await Bun.sleep(20);
		}
		await withTimeout(run.peer.waitForIdle(), 5_000, "the peer did not finish");
		// Nothing signals that no second copy is coming: give one the time a turn takes.
		await Bun.sleep(300);
		expect({ ...seen(), held: bus.hasPendingDeliveries(PEER) }).toEqual({ report: 1, relay: 1, held: false });
	}, 30_000);
});
