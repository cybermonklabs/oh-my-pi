/**
 * A real {@link IrcBus} in a worker thread, for the rows "sends no peer relay for a wake whose own reply to the peer
 * lands after-first-read of the bus" (`test/task/wake-relay-reply-race.test.ts`). The test's thread plays the subagent
 * worker: it reads this bus over `RpcLink.callSync`, as a worker reads main's bus, and asks for the reply's
 * reservation and delivery between its reads, blocking on an `Atomics` flag until the delivery has landed. The reply
 * then lands between two reads and never inside one.
 */
import { type MessagePort, parentPort } from "node:worker_threads";
import { IrcBus, type IrcBusApi, type IrcSend } from "../../src/irc/bus";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { type RpcFrame, RpcLink, type RpcMethod } from "../../src/thread/rpc";
import type { IrcBusProtocol } from "../../src/thread/services/agents-protocol";

/** What the test's thread asks this worker for. */
export type ReplyBusApi = {
	/** Register the peer `to` as conversation `toInstance`, and queue a reply to it from `from` by `run`. */
	reserve: RpcMethod<[from: string, to: string, toInstance: string, run: NonNullable<IrcSend["run"]>], void>;
	/** Deliver the queued reply; the flag the test's thread blocks on is set once the delivery ended. */
	deliver: RpcMethod<[], void>;
	/** The delivery's receipt, once it ended. */
	receipt: RpcMethod<[], string | undefined>;
	/** How many replies `from` queued for `to` at or after `sinceTs` are still in delivery here. */
	pending: RpcMethod<[from: string, to: string, sinceTs: number], number>;
	/** This worker's bus, as a proxy the test's thread reads with `callSync`. */
	bus: RpcMethod<[], IrcBusApi>;
};

/** The bus methods the test's thread reads: the one-step snapshot, and the sent half alone. */
export type ReplyBusProtocol = Pick<IrcBusProtocol, "repliesSince" | "sentRunsSince">;

const port = parentPort;
if (!port) throw new Error("wake-relay-reply-bus must run in a worker");

port.once("message", (init: { channel: MessagePort; counter: SharedArrayBuffer; delivered: SharedArrayBuffer }) => {
	const delivered = new Int32Array(init.delivered);
	const link = new RpcLink<ReplyBusApi, Record<string, never>>(
		{
			send: frame => port.postMessage(frame),
			listen: handler => {
				const listener = (frame: RpcFrame): void => handler(frame);
				port.on("message", listener);
				return () => port.off("message", listener);
			},
		},
		{ name: "wake-relay-reply-bus", syncReplies: { port: init.channel, counter: new Int32Array(init.counter) } },
	);
	const bus = IrcBus.global();
	const settled = Promise.withResolvers<void>();
	let send: (() => Promise<void>) | undefined;
	let receipt: string | undefined;

	link.handle("reserve", (from, to, toInstance, run) => {
		AgentRegistry.global().register({
			id: to,
			displayName: to,
			kind: "sub",
			session: null,
			instanceId: toInstance,
			status: "idle",
		});
		bus.holdSentMarks(from);
		// The peer waits for the reply, so its delivery is received.
		void bus.wait(to, { from, instanceId: toInstance }, 8_000);
		const sequence = bus.trackQueuedSend(from, [to], settled.promise, { run, toInstances: { [to]: toInstance } });
		send = async () => {
			try {
				const sent = await bus.send({ from, to, toInstance, run, body: "the reply", sequence });
				receipt = sent.outcome;
			} finally {
				Atomics.store(delivered, 0, 1);
				Atomics.notify(delivered, 0);
			}
		};
	});
	link.handle("deliver", () => {
		void send?.();
	});
	link.handle("receipt", () => receipt);
	link.handle("pending", (from, to, sinceTs) => bus.pendingReplyDeliveries(from, to, sinceTs).length);
	link.exportClass<IrcBus, ReplyBusProtocol>("bus", (value): value is IrcBus => value instanceof IrcBus, {
		repliesSince: (served, ...args) => served.repliesSince(...args),
		sentRunsSince: (served, ...args) => served.sentRunsSince(...args),
	});
	link.handle("bus", () => bus);
	port.postMessage({ ready: true });
});
