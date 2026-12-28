/**
 * A woken subagent's relay to the peer that woke it, when the turn's own reply to that peer lands between the relay's
 * reads of the bus. The bus runs in another thread (`test/fixtures/wake-relay-reply-bus.ts`), as main's bus does for a
 * subagent worker; this thread plays the worker. The relay (`relayWakeTurnOutput`) first reads what this agent still
 * has queued for the peer (`pendingReplyDeliveries`), then what the turn's runs sent and queued (`repliesSince`), and
 * sends at once only when neither read holds a queued reply. Each case is a race one half of that guards:
 * - "checked": the reply the turn queued is delivered right after the relay's first read. Only both halves undone
 *   (the sent read first, and a send at once on an empty queue read) answer the peer twice.
 * - "unchecked": as "checked", where main is older than the worker and serves no `repliesSince`, so whether a reply
 *   is queued cannot be checked. The read order keeps the reply: a queue read after the sent read finds it delivered,
 *   and the sent read was made before it landed.
 * - "queued-after-first-read": main takes the turn's reply in only after the relay's first read, and delivers it after
 *   the second. The condition keeps it: the queue read was empty, and the snapshot says it is queued.
 */
import { afterEach, expect, it, vi } from "bun:test";
import { MessageChannel } from "node:worker_threads";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { IrcBus, type IrcSend } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentRegistry, refInstanceId } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { attachIrcWakeTurnMonitor } from "@oh-my-pi/pi-coding-agent/task/executor";
import { type RpcFrame, RpcLink } from "@oh-my-pi/pi-coding-agent/thread/rpc";
import type { IrcBusProtocol } from "@oh-my-pi/pi-coding-agent/thread/services/agents-protocol";
import { RemoteIrcBus } from "@oh-my-pi/pi-coding-agent/thread/services/agents-remote";
import { withTimeout } from "@oh-my-pi/pi-utils";
import type { ReplyBusApi } from "../fixtures/wake-relay-reply-bus";
import { useRouteRows } from "../helpers/model-route-rows";

const rows = useRouteRows({ name: "wake-relay-reply-race" });
const parent = "WakeParent";
const peer = "WakePeer";
const child = "WakeChild";

afterEach(() => {
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

it.each(["checked", "unchecked", "queued-after-first-read"] as const)(
	"sends no peer relay for a wake whose own reply to the peer lands after-first-read of the bus: %s",
	async race => {
		const peerLive = rows.session({ model: rows.sol, answer: () => ({ content: ["Unused peer"] }) }).live;
		AgentRegistry.global().register({ id: peer, displayName: peer, kind: "sub", session: peerLive, status: "idle" });
		const peerInstance = refInstanceId(AgentRegistry.global().get(peer))!;
		const worker = new Worker(new URL("../fixtures/wake-relay-reply-bus.ts", import.meta.url).href, {
			type: "module",
		});
		const channel = new MessageChannel();
		const counter = new SharedArrayBuffer(4);
		const flag = new SharedArrayBuffer(4);
		const delivered = new Int32Array(flag);
		const ready = Promise.withResolvers<void>();
		const onReady = (event: MessageEvent): void => {
			if (!event.data?.ready) return;
			worker.removeEventListener("message", onReady);
			ready.resolve();
		};
		worker.addEventListener("message", onReady);
		worker.postMessage({ channel: channel.port2, counter, delivered: flag }, [channel.port2]);
		const bus = IrcBus.global();
		const manager = new AsyncJobManager({});
		// Every sync read has a short deadline, and the link closes before the worker ends: a read the relay makes
		// after the row ended fails instead of blocking this thread.
		const link = new RpcLink<Record<string, never>, ReplyBusApi>(
			{
				send: frame => worker.postMessage(frame),
				listen: handler => {
					const listener = (event: MessageEvent<RpcFrame>): void => handler(event.data);
					worker.addEventListener("message", listener);
					return () => worker.removeEventListener("message", listener);
				},
			},
			{
				name: "wake-relay-reply-reader",
				sync: { port: channel.port1, counter: new Int32Array(counter) },
				syncTimeoutMs: 3_000,
			},
		);
		try {
			await withTimeout(ready.promise, 6_000, "The bus worker did not start");
			link.importClass<RemoteIrcBus, IrcBusProtocol>("bus", remote => new RemoteIrcBus(remote));
			const remote = await withTimeout(link.call("bus"), 3_000, "The bus worker did not answer");
			// The relay's reads of what this agent sent the peer, in order; the turn's end reads its owner's too.
			const reads: string[] = [];
			let landedAfterRead: number | undefined;
			let ownRun: number | undefined;
			const reserve = (): void => {
				if (ownRun === undefined) throw new Error("The reply was not sent from a run");
				link.callSync("reserve", child, peer, peerInstance, { sessionKey: live.instanceKey, run: ownRun });
			};
			const deliverAndWait = (): void => {
				link.callSync("deliver");
				Atomics.wait(delivered, 0, 0, 3_000);
				landedAfterRead = reads.length;
			};
			const afterRead = (to: string, read: string): void => {
				if (to !== peer) return;
				reads.push(read);
				if (race !== "queued-after-first-read") {
					if (reads.length === 1) deliverAndWait();
				} else if (reads.length === 1) reserve();
				else if (reads.length === 2) deliverAndWait();
			};
			vi.spyOn(bus, "repliesSince").mockImplementation((from, to, ...rest) => {
				// A main older than the worker serves no snapshot: the call fails before it reads anything.
				if (race === "unchecked") throw new Error("This main thread serves no repliesSince");
				const value = remote.repliesSince(from, to, ...rest);
				afterRead(to, `repliesSince ${JSON.stringify(value)}`);
				return value;
			});
			vi.spyOn(bus, "sentRunsSince").mockImplementation((from, to, ...rest) => {
				const value = remote.sentRunsSince(from, to, ...rest);
				afterRead(to, `sentRunsSince ${JSON.stringify(value)}`);
				return value;
			});
			vi.spyOn(bus, "pendingReplyDeliveries").mockImplementation((from, to, sinceTs) => {
				const count = link.callSync("pending", from, to, sinceTs);
				afterRead(to, `pendingReplyDeliveries ${count}`);
				return Array.from({ length: count }, () => Promise.resolve());
			});
			const relays: IrcSend[] = [];
			const realSend = bus.send.bind(bus);
			vi.spyOn(bus, "send").mockImplementation(async (msg, signal, onKept) => {
				if (!msg.wakeRelay || msg.from !== child) return realSend(msg, signal, onKept);
				relays.push(msg);
				return { to: msg.to, outcome: "injected" };
			});
			let called = false;
			const send: AgentTool = {
				name: "send_reserved",
				label: "Send",
				description: "Queue a reply to the peer on the other thread's bus",
				parameters: type({}),
				execute: async () => {
					ownRun = Agent.executingRunOrdinal(live.agent);
					// Main takes the reply in during the turn, except where it does only after the relay's first read.
					if (race !== "queued-after-first-read") reserve();
					called = true;
					return { content: [{ type: "text", text: "Queued." }] };
				},
			};
			const { live } = rows.session({
				model: rows.sol,
				tools: [send],
				extra: { agentId: child, agentKind: "sub", ownedAsyncJobManager: manager },
				answer: () =>
					called
						? { content: [], stopReason: "stop" }
						: { content: [{ type: "toolCall", name: send.name, arguments: {} }] },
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
			const woke = await bus.send({ from: peer, to: child, body: "A question.", fromInstance: peerInstance });
			expect(woke.outcome).toBe("woken");
			await withTimeout(live.waitForIdle(), 5_000, "The woken turn did not end");
			await withTimeout(live.waitForIrcReplies(), 5_000, "The relay was left unresolved");
			const receipt = link.callSync("receipt");
			expect({
				landed: Atomics.load(delivered, 0),
				received: receipt !== undefined && receipt !== "failed",
				// The reply landed after one of the relay's reads and before another.
				betweenReads: landedAfterRead !== undefined && landedAfterRead > 0 && reads.length > landedAfterRead,
				// The peer already has the turn's own reply: a relay after it is a second answer.
				relays: relays.filter(relay => relay.to === peer).map(relay => relay.body),
				reads,
			}).toEqual({ landed: 1, received: true, betweenReads: true, relays: [], reads: expect.any(Array) });
		} finally {
			// What the relay still reads after the row goes to this thread's own bus, not to the closed link.
			vi.restoreAllMocks();
			link.close();
			channel.port1.close();
			worker.terminate();
			await manager.dispose({ timeoutMs: 1_000 });
		}
	},
	16_000,
);
