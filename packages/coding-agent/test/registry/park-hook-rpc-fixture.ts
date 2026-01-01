/**
 * Child process for park-hook-rpc.test.ts: a park hook that is a function of another thread, reached over a real
 * RPC link, called after that link has closed — the order a worker's death gives, since the link closes because
 * the thread is gone. Prints one JSON line: what the worker saw, whether the hook was a proxy, the rejections that
 * reached the process unhandled, those the fixture's own catch read, and the ref's status.
 *
 * `argv[2]`: `catch` wraps the hook in a catch of its own (the control: the rejection is read by the caller),
 * `actual` hands the proxy straight to the adoption, as a session on another thread does.
 */
import { MessageChannel } from "node:worker_threads";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import {
	isRpcProxy,
	type RpcApi,
	type RpcEndpoint,
	type RpcFrame,
	type RpcMethod,
	RpcLink,
} from "@oh-my-pi/pi-coding-agent/thread/rpc";

const rejected: string[] = [];
const caught: string[] = [];
process.on("unhandledRejection", error => rejected.push(String(error)));

const { port1, port2 } = new MessageChannel();
function endpoint(port: typeof port1): RpcEndpoint {
	return {
		send: frame => port.postMessage(frame),
		listen: handler => {
			const listener = (frame: RpcFrame) => handler(frame);
			port.on("message", listener);
			return () => port.off("message", listener);
		},
	};
}

type Peer = { getPark: RpcMethod<[], () => Promise<void>> };
const fromMain = new RpcLink<RpcApi, Peer>(endpoint(port1), { name: "main↔worker" });
const fromWorker = new RpcLink<Peer, RpcApi>(endpoint(port2), { name: "worker↔main" });
let workerCalls = 0;
fromWorker.handle("getPark", () => async () => {
	workerCalls++;
});

const remoteCallback = await fromMain.call("getPark");
await remoteCallback();

const registry = AgentRegistry.global();
const manager = new AgentLifecycleManager(registry);
const ref = registry.register({ id: "ParkRpc", displayName: "ParkRpc", kind: "sub", session: null, status: "idle" });
manager.adopt(
	ref.id,
	{
		idleTtlMs: 0,
		onPark:
			process.argv[2] === "catch"
				? () => {
						void remoteCallback().catch(error => caught.push(String(error)));
					}
				: remoteCallback,
	},
	ref,
);

fromMain.close("worker exited");
manager.parkUntil(ref.id, ref, Promise.resolve());
registry.setStatus(ref.id, "parked", ref);
// Three event-loop turns, not a duration: a rejection nothing reads is flagged when the microtask queue drains.
for (let turn = 0; turn < 3; turn++) {
	const drained = Promise.withResolvers<void>();
	setImmediate(drained.resolve);
	await drained.promise;
}
console.log(JSON.stringify({ workerCalls, proxy: isRpcProxy(remoteCallback), rejected, caught, status: ref.status }));
fromWorker.close();
port1.close();
port2.close();
